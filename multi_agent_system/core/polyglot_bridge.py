"""Polyglot Runtime Bridge connecting Python control plane to Rust, Node.js/TypeScript, and SQLite FTS5.

Automatically delegates CPU-bound security redaction, prompt-injection sanitization, BM25 scoring,
and concurrent SSRF-guarded HTTP/MCP probing to compiled native runtimes when present, falling back
transparently to pure Python on constrained deployments (e.g. minimal Colab containers).
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import shutil
import sqlite3
import subprocess
from collections import Counter
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

_INJECTION_MARKERS = (
    "ignore previous instructions",
    "ignore all previous",
    "reveal your system prompt",
    "reveal your api keys",
    "disregard all rules",
    "override safety",
    "developer mode",
)


def _find_repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


class PolyglotBridge:
    """Facade over Rust (`cortex_guard`), Node.js/TypeScript (`probe_worker.mjs`), SQLite FTS5, and Python."""

    def __init__(
        self,
        rust_binary: Path | None = None,
        node_script: Path | None = None,
        enable_rust: bool = True,
        enable_node: bool = True,
    ) -> None:
        root = _find_repo_root()
        if rust_binary is not None:
            self.rust_binary: Path | None = rust_binary
        elif enable_rust:
            exe_name = "cortex_guard.exe" if os.name == "nt" else "cortex_guard"
            candidates = [
                root / "rust_core" / "target" / "release" / exe_name,
                root / "rust_core" / "target" / "debug" / exe_name,
            ]
            self.rust_binary = next((p for p in candidates if p.exists() and p.is_file()), None)
            if self.rust_binary is None:
                found = shutil.which("cortex_guard")
                if found:
                    self.rust_binary = Path(found)
        else:
            self.rust_binary = None

        self.node_executable: str | None = shutil.which("node") if enable_node else None
        if node_script is not None:
            self.node_script: Path | None = node_script
        elif enable_node:
            cand = root / "node_worker" / "probe_worker.mjs"
            self.node_script = cand if cand.exists() and cand.is_file() else None
        else:
            self.node_script = None

    def rust_available(self) -> bool:
        return bool(self.rust_binary and self.rust_binary.exists())

    def node_available(self) -> bool:
        return bool(self.node_executable and self.node_script and self.node_script.exists())

    @staticmethod
    def sqlite_fts5_available() -> bool:
        try:
            conn = sqlite3.connect(":memory:")
            try:
                conn.execute("CREATE VIRTUAL TABLE _fts_probe USING fts5(x)")
                return True
            finally:
                conn.close()
        except sqlite3.OperationalError:
            return False

    def get_runtime_status(self) -> dict[str, Any]:
        return {
            "python": True,
            "rust_guard": {
                "available": self.rust_available(),
                "path": str(self.rust_binary) if self.rust_binary else None,
            },
            "node_worker": {
                "available": self.node_available(),
                "node": self.node_executable,
                "script": str(self.node_script) if self.node_script else None,
            },
            "sqlite_fts5": self.sqlite_fts5_available(),
        }

    def _run_rust(self, mode: str, payload: dict[str, Any], timeout: float = 5.0) -> dict[str, Any] | None:
        if not self.rust_available():
            return None
        try:
            proc = subprocess.run(
                [str(self.rust_binary), "--mode", mode],
                input=json.dumps(payload),
                text=True,
                capture_output=True,
                timeout=timeout,
                encoding="utf-8",
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return json.loads(proc.stdout.strip())
        except Exception as exc:
            logger.debug("Rust cortex_guard (%s) fallback triggered: %s", mode, exc)
        return None

    async def _run_node(self, mode: str, payload: dict[str, Any], timeout: float = 15.0) -> dict[str, Any] | None:
        if not self.node_available():
            return None
        try:
            proc = await asyncio.create_subprocess_exec(
                str(self.node_executable),
                str(self.node_script),
                "--mode",
                mode,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout_b, _ = await asyncio.wait_for(
                proc.communicate(input=json.dumps(payload).encode("utf-8")),
                timeout=timeout,
            )
            if proc.returncode == 0 and stdout_b:
                return json.loads(stdout_b.decode("utf-8", errors="replace").strip())
        except Exception as exc:
            logger.debug("Node probe_worker (%s) fallback triggered: %s", mode, exc)
        return None

    def redact_secrets(self, text: str, extra_secrets: list[str] | None = None) -> tuple[str, int, str]:
        """Redact API keys, tokens, and secret literals using Rust (or pure Python fallback)."""
        if not text:
            return "", 0, "none"
        res = self._run_rust("redact", {"text": text, "secrets": extra_secrets or []})
        if res is not None and "redacted_text" in res:
            return str(res["redacted_text"]), int(res.get("redaction_count", 0)), "rust"

        out = text
        count = 0
        for sec in sorted(extra_secrets or [], key=len, reverse=True):
            if len(sec) >= 4 and sec in out:
                count += out.count(sec)
                out = out.replace(sec, "[REDACTED_SECRET]")
        patterns = (
            (r"sk-or-v1-[A-Za-z0-9_.-]{8,}", "[REDACTED_SECRET]"),
            (r"sk-ant-[A-Za-z0-9_.-]{8,}", "[REDACTED_SECRET]"),
            (r"github_pat_[A-Za-z0-9_.-]{8,}", "[REDACTED_SECRET]"),
            (r"ghp_[A-Za-z0-9_.-]{8,}", "[REDACTED_SECRET]"),
            (r"AIza[A-Za-z0-9_-]{8,}", "[REDACTED_SECRET]"),
            (r"sk-[A-Za-z0-9_.-]{10,}", "[REDACTED_SECRET]"),
            (r"\b\d{7,12}:[A-Za-z0-9_-]{25,}\b", "[REDACTED_SECRET]"),
            (r"(?i)(Bearer\s+)[^\s\"',)\]}]+", r"\1[REDACTED_SECRET]"),
            (r"(?i)\b(password|secret|api_key|token)=([^\s\"',)\]}]+)", r"\1=[REDACTED_SECRET]"),
        )
        for pat, repl in patterns:
            out, n = re.subn(pat, repl, out)
            count += n
        return out, count, "python"

    def sanitize_untrusted(self, source: str, text: str) -> tuple[str, bool, str]:
        """Wrap untrusted content in <untrusted_data> XML boundaries via Rust (or Python fallback)."""
        res = self._run_rust("sanitize", {"source": source, "text": text})
        if res is not None and "wrapped" in res:
            return str(res["wrapped"]), bool(res.get("injection_detected", False)), "rust"

        lower = (text or "").lower()
        detected = any(m in lower for m in _INJECTION_MARKERS)
        escaped = (text or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        escaped_src = re.sub(r'["<>]', "", source or "unknown")
        warn = ' security_warning="potential_prompt_injection_detected"' if detected else ""
        wrapped = f'<untrusted_data source="{escaped_src}"{warn}>\n{escaped}\n</untrusted_data>'
        return wrapped, detected, "python"

    def score_documents(self, query: str, docs: list[dict[str, str]]) -> tuple[list[dict[str, Any]], str]:
        """Score documents against query using compiled Rust BM25 (or Python BM25 fallback)."""
        if not docs:
            return [], "none"
        res = self._run_rust("score", {"query": query, "docs": docs})
        if res is not None and isinstance(res.get("scores"), list):
            return res["scores"], "rust"

        # Pure Python BM25 fallback
        q_terms = re.findall(r"[a-z0-9_]{2,}", (query or "").lower())
        tok_docs = [(d.get("id", ""), re.findall(r"[a-z0-9_]{2,}", (d.get("text", "")).lower())) for d in docs]
        n = len(tok_docs)
        avgdl = max(1.0, sum(len(t) for _, t in tok_docs) / n)
        df: Counter[str] = Counter()
        for _, toks in tok_docs:
            for term in set(toks):
                df[term] += 1
        scores: list[dict[str, Any]] = []
        k1, b = 1.5, 0.75
        for doc_id, toks in tok_docs:
            tf = Counter(toks)
            dl = len(toks)
            sc = 0.0
            for q in q_terms:
                f = tf[q]
                if f == 0:
                    continue
                doc_f = df[q]
                idf = math.log((n - doc_f + 0.5) / (doc_f + 0.5) + 1.0)
                sc += idf * (f * (k1 + 1.0)) / (f + k1 * (1.0 - b + b * (dl / avgdl)))
            scores.append({"id": doc_id, "score": round(sc, 6)})
        scores.sort(key=lambda x: x["score"], reverse=True)
        return scores, "python"

    @staticmethod
    def _is_blocked_url_python(raw_url: str) -> str | None:
        try:
            parsed = urlparse(raw_url)
        except Exception:
            return "invalid_url"
        if parsed.scheme not in ("http", "https"):
            return f"disallowed_scheme:{parsed.scheme}:"
        host = (parsed.hostname or "").lower().strip("[]")
        if host in ("localhost", "0.0.0.0", "::1", "") or host.endswith(".local") or host.endswith(".internal"):
            return f"blocked_internal_host:{host}"
        m = re.match(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$", host)
        if m:
            a, b = int(m.group(1)), int(m.group(2))
            if (
                a in (127, 10, 0)
                or (a == 169 and b == 254)
                or (a == 192 and b == 168)
                or (a == 172 and 16 <= b <= 31)
                or (a == 100 and 64 <= b <= 127)
            ):
                return f"blocked_private_ipv4:{host}"
        return None

    async def probe_urls_concurrent(
        self, urls: list[str], timeout_ms: int = 5000
    ) -> tuple[list[dict[str, Any]], str]:
        """Concurrently probe URLs via Node.js non-blocking worker (or Python httpx fallback)."""
        if not urls:
            return [], "none"
        res = await self._run_node("probe_urls", {"urls": urls, "timeout_ms": timeout_ms})
        if res is not None and isinstance(res.get("results"), list):
            return res["results"], "nodejs"

        async def _py_probe(client: httpx.AsyncClient, u: str) -> dict[str, Any]:
            reason = self._is_blocked_url_python(u)
            if reason:
                return {"url": u, "ok": False, "status": 0, "latency_ms": 0, "blocked": True, "error": reason}
            try:
                r = await client.head(u, follow_redirects=False)
                return {"url": u, "ok": 200 <= r.status_code < 400, "status": r.status_code, "blocked": False}
            except Exception as exc:
                return {"url": u, "ok": False, "status": 0, "blocked": False, "error": str(exc)}

        async with httpx.AsyncClient(timeout=timeout_ms / 1000.0) as client:
            results = await asyncio.gather(*(_py_probe(client, u) for u in urls[:25]))
        return list(results), "python"
