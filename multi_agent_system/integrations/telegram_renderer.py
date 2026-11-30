"""Markdown-to-Telegram-HTML converter and Grok-style expandable thought-bubble formatter."""

from __future__ import annotations

import html
import re

TELEGRAM_MAX_MESSAGE_LEN = 3900


def _escape_attr(url: str) -> str:
    return html.escape(url.strip(), quote=True)


def markdown_to_telegram_html(text: str) -> str:
    """Convert standard LLM Markdown into clean, valid Telegram HTML.

    Converts:
      - ```lang ... ```  -> <pre><code class="language-lang">...</code></pre>
      - `inline`         -> <code>inline</code>
      - # / ## / ###     -> <b>Heading</b>
      - **bold** / __b__ -> <b>bold</b>
      - *italic* / _i_   -> <i>italic</i> (preserves snake_case identifiers)
      - ~~strike~~       -> <s>strike</s>
      - [text](url)      -> <a href="url">text</a>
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

    # 1. Extract fenced code blocks first so inner markdown isn't touched
    def _code_block_repl(match: re.Match[str]) -> str:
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

    # 2. Extract inline code
    def _inline_code_repl(match: re.Match[str]) -> str:
        code = html.escape(match.group(1))
        return _store_placeholder(f"<code>{code}</code>")

    working = re.sub(r"`([^`\n]+)`", _inline_code_repl, working)

    # 3. Extract markdown links [label](https://...)
    def _link_repl(match: re.Match[str]) -> str:
        label = html.escape(match.group(1))
        url = match.group(2).strip()
        if url.startswith(("http://", "https://", "tg://")):
            return _store_placeholder(f'<a href="{_escape_attr(url)}">{label}</a>')
        return f"{label} ({html.escape(url)})"

    working = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", _link_repl, working)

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


def format_expandable_thoughts(
    steps: list[str],
    active_status: str | None = None,
    collapsed: bool = False,
) -> str:
    """Format Grok-style collapsible thought/activity trace using Telegram <blockquote expandable>."""
    clean_steps = [html.escape(s.strip()) for s in steps if s.strip()]
    if not clean_steps and not active_status:
        return ""

    if not collapsed:
        status_line = (
            f"💭 <b>Thinking</b> — <i>{html.escape(active_status)}</i>"
            if active_status
            else "💭 <b>Thinking...</b>"
        )
        if not clean_steps:
            return status_line
        body = "\n".join(f"• {s}" for s in clean_steps[-12:])
        return f"{status_line}\n<blockquote expandable>{body}</blockquote>"

    # Completed: collapse neatly at top of the final message
    if not clean_steps:
        return ""
    body = "\n".join(f"• {s}" for s in clean_steps[-15:])
    return (
        f"<blockquote expandable>💭 <b>Thought process ({len(clean_steps)} steps)</b>\n"
        f"{body}</blockquote>"
    )


def strip_markdown_fallback(text: str) -> str:
    """Fallback plaintext cleaner if Telegram ever rejects HTML formatting."""
    if not text:
        return "(empty response)"
    cleaned = re.sub(r"</?blockquote[^>]*>", "", text)
    cleaned = re.sub(r"\*\*(.+?)\*\*", r"\1", cleaned)
    cleaned = re.sub(r"__(.+?)__", r"\1", cleaned)
    return cleaned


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
