"""Secret loading, redaction, and subprocess environment isolation."""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

SECRET_ENV_KEYS = (
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_OWNER_ID",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "EXA_API_KEY",
    "BOX_TOKEN",
    "SEARCH_API_KEY",
    "GITHUB_BACKUP_TOKEN",
    "GITHUB_TOKEN",
)

SENSITIVE_VAR_PATTERNS = (
    "KEY",
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASS",
    "AUTH",
    "CREDENTIAL",
    "PRIVATE",
)

# Common credential token prefixes to redact even if not loaded in SecretManager
CREDENTIAL_REGEXES = [
    re.compile(r"\bsk-or-v1-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bsk-ant-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bci_[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z\-_]{25,}\b"),
    re.compile(r"\bcb_[A-Za-z0-9_-]{12,}\b"),
    re.compile(r"\b\d{8,12}:[A-Za-z0-9_-]{30,}\b"),  # Telegram bot token pattern
    re.compile(r"(?i)(bearer\s+)[A-Za-z0-9\-._~+/]+=*"),
]


def _try_colab_userdata(key: str) -> str | None:
    """Attempt to read a secret from Google Colab's userdata store."""
    try:
        from google.colab import userdata  # type: ignore

        val = userdata.get(key)
        return str(val).strip() if val is not None else None
    except Exception:
        return None


class SecretRedactingFilter(logging.Filter):
    """Logging filter that strips known secret values from log records."""

    def __init__(self, secret_manager: "SecretManager") -> None:
        super().__init__()
        self._secret_manager = secret_manager

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = self._secret_manager.redact(record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(
                    self._secret_manager.redact(str(a))
                    if isinstance(a, str) or self._secret_manager.contains_secret(str(a))
                    else a
                    for a in record.args
                )
            elif isinstance(record.args, dict):
                record.args = {
                    k: (
                        self._secret_manager.redact(str(v))
                        if isinstance(v, str) or self._secret_manager.contains_secret(str(v))
                        else v
                    )
                    for k, v in record.args.items()
                }
        return True


def _try_load_dotenv() -> None:
    """Load local .env file if python-dotenv is installed and not inside Colab."""
    try:
        import google.colab  # type: ignore  # noqa: F401
        return
    except ImportError:
        pass
    try:
        from dotenv import load_dotenv

        load_dotenv(override=False)
    except Exception:
        pass


class SecretManager:
    """Loads credentials from Colab Secrets, local .env, or env vars and prevents leaks."""

    def __init__(self, extra_keys: Iterable[str] = (), load_env_file: bool = True) -> None:
        self._secrets: dict[str, str] = {}
        self._protected_values: set[str] = set()
        self._polyglot: Any = None
        if load_env_file:
            _try_load_dotenv()
        self.load_secrets(list(SECRET_ENV_KEYS) + list(extra_keys))

    def attach_polyglot_bridge(self, bridge: Any) -> None:
        """Attach PolyglotBridge so SecretManager.redact() can use Rust cortex_guard."""
        self._polyglot = bridge

    def load_secrets(self, keys: Iterable[str]) -> None:
        """Load secret keys from Colab userdata first, then environment variables."""
        for key in keys:
            val = _try_colab_userdata(key)
            if not val:
                val = os.environ.get(key, "").strip() or None
            if val:
                self._secrets[key] = val
                # Never treat short numeric IDs (like TELEGRAM_OWNER_ID) as token strings to redact everywhere,
                # only treat secrets >= 8 chars or non-numeric strings as secret tokens.
                if key != "TELEGRAM_OWNER_ID" and len(val) >= 6:
                    self._protected_values.add(val)

    def get(self, key: str, default: str | None = None) -> str | None:
        """Retrieve a secret value by name without logging it."""
        if key in self._secrets:
            return self._secrets[key]
        val = _try_colab_userdata(key) or os.environ.get(key, "").strip() or None
        if val:
            self._secrets[key] = val
            if key != "TELEGRAM_OWNER_ID" and len(val) >= 6:
                self._protected_values.add(val)
            return val
        return default

    def set_runtime_secret(self, key: str, value: str) -> None:
        """Register an in-memory secret (e.g., OAuth access token) for protection and retrieval."""
        clean = value.strip()
        if not clean:
            return
        self._secrets[key] = clean
        if key != "TELEGRAM_OWNER_ID" and len(clean) >= 6:
            self._protected_values.add(clean)

    def has(self, key: str) -> bool:
        """Return True if a non-empty secret is configured."""
        return bool(self.get(key))

    def status_summary(self) -> dict[str, bool]:
        """Return presence booleans for standard secret keys (never values)."""
        return {k: self.has(k) for k in SECRET_ENV_KEYS}

    def redact(self, text: str) -> str:
        """Redact any registered secret values or known credential patterns from text."""
        if not text:
            return text
        redacted = text
        if self._polyglot is not None and getattr(self._polyglot, "rust_available", lambda: False)():
            redacted, _, _ = self._polyglot.redact_secrets(
                redacted, extra_secrets=list(self._protected_values)
            )
            # Also catch provider-specific short prefixes (ci_, cb_) after Rust pass
            for pattern in CREDENTIAL_REGEXES:
                if pattern.groups:
                    redacted = pattern.sub(r"\1[REDACTED_SECRET]", redacted)
                else:
                    redacted = pattern.sub("[REDACTED_SECRET]", redacted)
            return redacted

        # Longest values first so substrings do not leave partial leaks
        for secret_val in sorted(self._protected_values, key=len, reverse=True):
            if secret_val in redacted:
                redacted = redacted.replace(secret_val, "[REDACTED_SECRET]")
        for pattern in CREDENTIAL_REGEXES:
            if pattern.groups:
                redacted = pattern.sub(r"\1[REDACTED_SECRET]", redacted)
            else:
                redacted = pattern.sub("[REDACTED_SECRET]", redacted)
        return redacted

    def contains_secret(self, text: str) -> bool:
        """Detect whether text appears to contain a registered secret or credential pattern."""
        if not text:
            return False
        for secret_val in self._protected_values:
            if secret_val in text:
                return True
        for pattern in CREDENTIAL_REGEXES:
            if pattern.search(text):
                return True
        return False

    def get_clean_env(self, base_env: dict[str, str] | None = None) -> dict[str, str]:
        """Build a sanitized environment dictionary for untrusted subprocesses."""
        source = dict(os.environ if base_env is None else base_env)
        clean: dict[str, str] = {}
        for k, v in source.items():
            upper = k.upper()
            if k in SECRET_ENV_KEYS or any(pat in upper for pat in SENSITIVE_VAR_PATTERNS):
                continue
            if self.contains_secret(v):
                continue
            clean[k] = v
        return clean

    def install_log_filter(self, logger: logging.Logger | None = None) -> None:
        """Attach SecretRedactingFilter to the target logger (or root logger) and its handlers."""
        target = logger or logging.getLogger()
        filt = SecretRedactingFilter(self)
        if not any(isinstance(f, SecretRedactingFilter) for f in target.filters):
            target.addFilter(filt)
        for handler in target.handlers:
            if not any(isinstance(f, SecretRedactingFilter) for f in handler.filters):
                handler.addFilter(filt)

    def _get_vault_fernet(self, vault_key_dir: Path | None = None) -> Any:
        """Build a Fernet cipher derived from bot credentials or a Drive master key file."""
        from cryptography.fernet import Fernet

        bot_tok = self.get("TELEGRAM_BOT_TOKEN") or ""
        owner_id = self.get("TELEGRAM_OWNER_ID") or ""
        if bot_tok and owner_id:
            digest = hashlib.pbkdf2_hmac(
                "sha256",
                f"{bot_tok}:{owner_id}".encode("utf-8"),
                b"pmas_vault_salt_v1",
                100_000,
                dklen=32,
            )
            return Fernet(base64.urlsafe_b64encode(digest))

        # Fallback to persisted master key file when bot/owner aren't configured (e.g. unit tests)
        key_dir = vault_key_dir or Path.cwd()
        key_file = key_dir / ".vault_key"
        if key_file.exists():
            raw_key = key_file.read_bytes().strip()
        else:
            raw_key = Fernet.generate_key()
            key_file.parent.mkdir(parents=True, exist_ok=True)
            key_file.write_bytes(raw_key)
        return Fernet(raw_key)

    def set_vault_secret(
        self, db: Any, key: str, value: str, vault_key_dir: Path | None = None
    ) -> str:
        """Fernet-encrypt and persist an MCP/connector credential into Drive SQLite."""
        clean_key = key.strip()
        clean_val = value.strip()
        if not clean_key or not clean_val:
            raise ValueError("Both secret key name and non-empty value are required.")
        fernet = self._get_vault_fernet(vault_key_dir or Path(db.db_path).parent)
        ciphertext = fernet.encrypt(clean_val.encode("utf-8")).decode("ascii")
        now = datetime.now(timezone.utc).isoformat()
        db.execute(
            """
            INSERT INTO encrypted_secrets_vault (secret_key, ciphertext, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(secret_key) DO UPDATE SET
                ciphertext = excluded.ciphertext,
                updated_at = excluded.updated_at;
            """,
            (clean_key, ciphertext, now),
        )
        db.checkpoint()
        self.set_runtime_secret(clean_key, clean_val)
        return clean_key

    def load_vault_secrets(
        self, db: Any, vault_key_dir: Path | None = None
    ) -> list[str]:
        """Load and decrypt all dynamically saved secrets from SQLite vault."""
        rows = db.fetchall("SELECT secret_key, ciphertext FROM encrypted_secrets_vault")
        if not rows:
            return []
        fernet = self._get_vault_fernet(vault_key_dir or Path(db.db_path).parent)
        loaded: list[str] = []
        for row in rows:
            k = row["secret_key"]
            try:
                val = fernet.decrypt(row["ciphertext"].encode("ascii")).decode("utf-8")
                # Only populate if not already overridden by Colab Secrets / env var
                if not self.get(k):
                    self.set_runtime_secret(k, val)
                else:
                    # Ensure value is still protected from redaction
                    if k != "TELEGRAM_OWNER_ID" and len(val) >= 6:
                        self._protected_values.add(val)
                loaded.append(k)
            except Exception as exc:
                logging.getLogger(__name__).warning(
                    "Could not decrypt vault secret '%s': %s", k, exc
                )
        return loaded

    def delete_vault_secret(self, db: Any, key: str) -> bool:
        """Delete a secret from the encrypted SQLite vault."""
        cur = db.execute(
            "DELETE FROM encrypted_secrets_vault WHERE secret_key = ?", (key.strip(),)
        )
        self._secrets.pop(key.strip(), None)
        return cur.rowcount > 0

    def list_vault_keys(self, db: Any) -> list[str]:
        """Return only secret key names stored in the vault (never values)."""
        rows = db.fetchall(
            "SELECT secret_key FROM encrypted_secrets_vault ORDER BY secret_key"
        )
        return [r["secret_key"] for r in rows]
