"""Markdown-to-Telegram-HTML converter and Grok-style expandable thought-bubble formatter."""

from __future__ import annotations

import html
import re

TELEGRAM_MAX_MESSAGE_LEN = 3900


def _escape_attr(url: str) -> str:
    return html.escape(url.strip(), quote=True)


def _pipe_table_to_bullets(table_lines: list[str]) -> str:
    """Convert a Markdown pipe table into plain readable bullet lines without <pre> blocks."""
    parsed_rows: list[list[str]] = []
    for raw_ln in table_lines:
        cells = [c.strip() for c in raw_ln.strip().strip("|").split("|")]
        if all(re.match(r"^:?-{2,}:?$", c) or not c for c in cells):
            continue
        parsed_rows.append([c for c in cells if c])
    if not parsed_rows:
        return ""
    if len(parsed_rows) == 1:
        return "• " + " — ".join(parsed_rows[0])
    headers = parsed_rows[0]
    bullets: list[str] = []
    for row in parsed_rows[1:]:
        parts = []
        for idx, cell in enumerate(row):
            if idx < len(headers) and headers[idx]:
                parts.append(f"{headers[idx]}: {cell}")
            else:
                parts.append(cell)
        if parts:
            bullets.append("• " + " · ".join(parts))
    return "\n".join(bullets)


def sanitize_chat_reply_markdown(text: str) -> str:
    """Strip code snippets, source sections, and URLs from conversational Telegram replies."""
    if not text:
        return ""

    # 1. Remove fenced code blocks completely so no code snippets appear in replies
    working = re.sub(r"```[^\n]*\n?.*?```", "", text, flags=re.DOTALL)

    # 2. Unwrap inline code spans (`foo` -> foo)
    working = re.sub(r"`([^`\n]+)`", r"\1", working)

    # 3. Strip Markdown links [label](url): keep non-URL labels, drop URL-only labels
    def _clean_md_link(match: re.Match[str]) -> str:
        label = match.group(1).strip()
        url = match.group(2).strip()
        if label.startswith(("http://", "https://", "tg://")) or label == url:
            return ""
        return label

    working = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", _clean_md_link, working)

    # 4. Strip standalone Sources / References sections and bare URLs
    working = re.sub(
        r"(?im)^(?:#{1,6}\s*|\*{1,2})?(?:sources|references|citations)\s*:?\*{0,2}\s*(?:\n(?:[-*\u2022]|\d+\.)\s+.*)*",
        "",
        working,
    )
    working = re.sub(r"https?://[^\s<>)\]]+", "", working)
    # Clean empty brackets/parentheses left behind after URL stripping
    working = re.sub(r"\(\s*\)|\[\s*\]|\(\s*,\s*\)", "", working)

    # 5. Convert Markdown pipe tables into clean bullet rows (avoiding <pre> boxes)
    lines = working.splitlines()
    out_lines: list[str] = []
    tbl_buf: list[str] = []
    for ln in lines:
        if ln.strip().startswith("|") and "|" in ln.strip()[1:]:
            tbl_buf.append(ln)
        else:
            if len(tbl_buf) >= 2:
                converted = _pipe_table_to_bullets(tbl_buf)
                if converted:
                    out_lines.append(converted)
            elif tbl_buf:
                out_lines.extend(tbl_buf)
            tbl_buf.clear()
            out_lines.append(ln)
    if len(tbl_buf) >= 2:
        converted = _pipe_table_to_bullets(tbl_buf)
        if converted:
            out_lines.append(converted)
    elif tbl_buf:
        out_lines.extend(tbl_buf)

    cleaned = "\n".join(out_lines)
    # Remove bullet lines that became empty after URL stripping
    cleaned = re.sub(r"(?m)^\s*(?:[-*•]|\d+\.)\s*$", "", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip()


def markdown_to_telegram_html(
    text: str,
    *,
    allow_code_blocks: bool = True,
    allow_links: bool = True,
) -> str:
    """Convert standard LLM Markdown into clean, valid Telegram HTML.

    Converts:
      - ```lang ... ```  -> <pre><code class="language-lang">...</code></pre> (when allow_code_blocks=True)
      - `inline`         -> <code>inline</code> (when allow_code_blocks=True)
      - # / ## / ###     -> <b>Heading</b>
      - **bold** / __b__ -> <b>bold</b>
      - *italic* / _i_   -> <i>italic</i> (preserves snake_case identifiers)
      - ~~strike~~       -> <s>strike</s>
      - [text](url)      -> <a href="url">text</a> (when allow_links=True)
      - > quote          -> <blockquote>quote</blockquote>
      - - item / * item  -> • item
    """
    if not text:
        return ""

    placeholders: dict[str, str] = {}

    def _store_placeholder(rendered: str) -> str:
        token = f"\x00PH{len(placeholders)}\x00"
        placeholders[token] = rendered
        return token

    # 1. Extract or strip fenced code blocks first so inner markdown isn't touched
    def _code_block_repl(match: re.Match[str]) -> str:
        if not allow_code_blocks:
            return ""
        lang = (match.group(1) or "").strip()
        code = html.escape(match.group(2).strip("\n"))
        if lang:
            safe_lang = html.escape(lang, quote=True)
            return _store_placeholder(
                f'<pre><code class="language-{safe_lang}">{code}</code></pre>'
            )
        return _store_placeholder(f"<pre><code>{code}</code></pre>")

    working = re.sub(
        r"```([a-zA-Z0-9_+-]*)\n?(.*?)```",
        _code_block_repl,
        text,
        flags=re.DOTALL,
    )

    # 2. Extract or unwrap inline code
    def _inline_code_repl(match: re.Match[str]) -> str:
        raw_code = match.group(1)
        if not allow_code_blocks:
            return html.escape(raw_code)
        return _store_placeholder(f"<code>{html.escape(raw_code)}</code>")

    working = re.sub(r"`([^`\n]+)`", _inline_code_repl, working)

    # 3. Extract or strip markdown links [label](https://...)
    def _link_repl(match: re.Match[str]) -> str:
        label = html.escape(match.group(1))
        url = match.group(2).strip()
        if not allow_links:
            if match.group(1).strip().startswith(("http://", "https://", "tg://")):
                return ""
            return label
        if url.startswith(("http://", "https://", "tg://")):
            return _store_placeholder(f'<a href="{_escape_attr(url)}">{label}</a>')
        return f"{label} ({html.escape(url)})"

    working = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", _link_repl, working)
    if not allow_links:
        working = re.sub(r"https?://[^\s<>)\]]+", "", working)

    # 3b. Extract Markdown pipe tables (| col | col |)
    def _format_table_block(table_lines: list[str]) -> str:
        if not allow_code_blocks:
            return _pipe_table_to_bullets(table_lines)
        parsed_rows: list[list[str]] = []
        for raw_ln in table_lines:
            cells = [c.strip() for c in raw_ln.strip().strip("|").split("|")]
            if all(re.match(r"^:?-{2,}:?$", c) or not c for c in cells):
                continue
            parsed_rows.append(cells)
        if not parsed_rows:
            return "\n".join(table_lines)
        col_count = max(len(r) for r in parsed_rows)
        widths = [0] * col_count
        for row in parsed_rows:
            for idx, cell in enumerate(row):
                widths[idx] = min(28, max(widths[idx], len(cell)))
        formatted: list[str] = []
        for r_idx, row in enumerate(parsed_rows):
            padded = [
                html.escape((row[i] if i < len(row) else "")[:28]).ljust(widths[i])
                for i in range(col_count)
            ]
            formatted.append(" | ".join(padded))
            if r_idx == 0 and len(parsed_rows) > 1:
                formatted.append("-+-".join("-" * w for w in widths))
        return _store_placeholder("<pre>" + "\n".join(formatted) + "</pre>")

    raw_lines = working.splitlines()
    table_processed: list[str] = []
    tbl_buf: list[str] = []
    for ln in raw_lines:
        if ln.strip().startswith("|") and "|" in ln.strip()[1:]:
            tbl_buf.append(ln)
        else:
            if len(tbl_buf) >= 2:
                table_processed.append(_format_table_block(tbl_buf))
            elif tbl_buf:
                table_processed.extend(tbl_buf)
            tbl_buf.clear()
            table_processed.append(ln)
    if len(tbl_buf) >= 2:
        table_processed.append(_format_table_block(tbl_buf))
    elif tbl_buf:
        table_processed.extend(tbl_buf)
    working = "\n".join(table_processed)

    # 4. Escape remaining HTML characters safely
    working = html.escape(working, quote=False)

    # 5. Convert line-level Markdown (headings, blockquotes, bullet lists)
    out_lines: list[str] = []
    quote_buffer: list[str] = []

    def _flush_quotes() -> None:
        if quote_buffer:
            joined = "\n".join(quote_buffer)
            out_lines.append(f"<blockquote>{joined}</blockquote>")
            quote_buffer.clear()

    for line in working.splitlines():
        # Blockquotes (> escaped as &gt;)
        q_match = re.match(r"^\s*&gt;\s?(.*)$", line)
        if q_match:
            quote_buffer.append(q_match.group(1))
            continue
        _flush_quotes()

        # Headings (# .. ######)
        h_match = re.match(r"^\s*#{1,6}\s+(.+?)\s*#*$", line)
        if h_match:
            out_lines.append(f"<b>{h_match.group(1)}</b>")
            continue

        # Horizontal rule
        if re.match(r"^\s*([-*_])\1{2,}\s*$", line):
            out_lines.append("──────────")
            continue

        # Unordered bullet list (* item or - item)
        b_match = re.match(r"^(\s*)[-*]\s+(.+)$", line)
        if b_match:
            indent = "  " if len(b_match.group(1)) >= 2 else ""
            out_lines.append(f"{indent}• {b_match.group(2)}")
            continue

        out_lines.append(line)

    _flush_quotes()
    working = "\n".join(out_lines)

    # 6. Inline emphasis: bold (**...** or __...__), strike (~~...~~), italic (*...* or _..._)
    working = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", working, flags=re.DOTALL)
    working = re.sub(r"__(.+?)__", r"<b>\1</b>", working, flags=re.DOTALL)
    working = re.sub(r"~~(.+?)~~", r"<s>\1</s>", working, flags=re.DOTALL)
    working = re.sub(r"(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)", r"<i>\1</i>", working)
    # Only italicize _word_ when bounded by non-word chars so snake_case_var stays untouched
    working = re.sub(
        r"(?<![A-Za-z0-9_])_(?!\s)(.+?)(?<!\s)_(?![A-Za-z0-9_])",
        r"<i>\1</i>",
        working,
    )

    # 7. Restore placeholders
    for token, rendered in placeholders.items():
        working = working.replace(token, rendered)

    return working


def format_milestone_status(
    milestones: list[str],
    current: str | None = None,
    elapsed_seconds: float | None = None,
) -> str:
    """Format clean live milestone progress lines without expandable CoT dropdowns."""
    deduped: list[str] = []
    for item in milestones:
        clean = (item or "").strip()
        if clean and (not deduped or deduped[-1] != clean):
            deduped.append(clean)

    cur = (current or "").strip()
    if cur and (not deduped or deduped[-1] != cur):
        deduped.append(cur)

    if not deduped:
        return ""

    visible = deduped[-6:]
    lines: list[str] = []
    for idx, step in enumerate(visible):
        is_last = idx == len(visible) - 1
        prefix = "▸" if is_last else "✓"
        lines.append(f"{prefix} {html.escape(step)}")

    if elapsed_seconds is not None and elapsed_seconds >= 1.0:
        lines[-1] = f"{lines[-1]} <i>({elapsed_seconds:.0f}s)</i>"
    return "\n".join(lines)


def format_expandable_thoughts(
    steps: list[str],
    active_status: str | None = None,
    collapsed: bool = False,
    elapsed_seconds: float | None = None,
) -> str:
    """Format Grok-style collapsible thought/activity trace using Telegram <blockquote expandable>."""
    clean_steps = [html.escape(s.strip()) for s in steps if s.strip()]
    if not clean_steps and not active_status:
        return ""

    elapsed_tag = f" · {elapsed_seconds:.1f}s" if elapsed_seconds is not None and elapsed_seconds > 0 else ""

    if not collapsed:
        if active_status:
            status_line = f"<b>Thinking</b>{f' ({elapsed_seconds:.1f}s)' if elapsed_seconds is not None and elapsed_seconds > 0 else ''} — <i>{html.escape(active_status)}</i>"
        else:
            status_line = f"<b>Thinking...</b>{f' ({elapsed_seconds:.1f}s)' if elapsed_seconds is not None and elapsed_seconds > 0 else ''}"
        if not clean_steps:
            return status_line
        body = "\n".join(f"• {s}" for s in clean_steps[-12:])
        return f"{status_line}\n<blockquote expandable>{body}</blockquote>"

    # Completed: collapse neatly at top of the final message
    if not clean_steps:
        return ""
    body = "\n".join(f"• {s}" for s in clean_steps[-15:])
    return (
        f"<blockquote expandable><b>Thought process ({len(clean_steps)} steps{elapsed_tag})</b>\n"
        f"{body}</blockquote>"
    )


def format_expandable_sources(sources: list[str]) -> str:
    """Format deduplicated source URLs/citations inside a collapsible Telegram blockquote."""
    unique: list[str] = []
    seen: set[str] = set()
    for src in sources:
        clean = (src or "").strip()
        if clean and clean not in seen:
            seen.add(clean)
            unique.append(clean)
        if len(unique) >= 10:
            break
    if not unique:
        return ""

    rendered_items: list[str] = []
    for idx, src in enumerate(unique, start=1):
        if src.startswith(("http://", "https://", "tg://")):
            rendered_items.append(f'{idx}. <a href="{_escape_attr(src)}">{html.escape(src)}</a>')
        else:
            rendered_items.append(f"{idx}. {html.escape(src)}")
    body = "\n".join(rendered_items)
    return f"<blockquote expandable><b>Sources ({len(unique)})</b>\n{body}</blockquote>"


def strip_markdown_fallback(text: str) -> str:
    """Fallback plaintext cleaner if Telegram ever rejects HTML formatting."""
    if not text:
        return "(empty response)"
    cleaned = re.sub(r"</?blockquote[^>]*>", "", text)
    cleaned = re.sub(r"\*\*(.+?)\*\*", r"\1", cleaned)
    cleaned = re.sub(r"__(.+?)__", r"\1", cleaned)
    return cleaned


def format_token_count(tokens: int) -> str:
    """Format token count concisely for UI footers (e.g. 12450 -> '12.5k')."""
    if tokens >= 1000:
        return f"{tokens / 1000.0:.1f}k"
    return str(max(0, int(tokens)))


def split_text_chunks(text: str, chunk_size: int = TELEGRAM_MAX_MESSAGE_LEN) -> list[str]:
    """Split text on line boundaries within Telegram's message limit."""
    if not text:
        return ["(empty response)"]
    if len(text) <= chunk_size:
        return [text]
    chunks: list[str] = []
    remaining = text
    while len(remaining) > chunk_size:
        split_at = remaining.rfind("\n", 0, chunk_size)
        if split_at <= 0:
            split_at = chunk_size
        chunks.append(remaining[:split_at])
        remaining = remaining[split_at:].lstrip("\n")
    if remaining:
        chunks.append(remaining)
    return chunks
