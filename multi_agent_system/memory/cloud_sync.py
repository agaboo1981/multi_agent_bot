"""Encrypted cloud state snapshot sync for ephemeral hosts like Heroku dynos."""

from __future__ import annotations

import base64
import io
import logging
import tarfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings

logger = logging.getLogger(__name__)

GIST_DESCRIPTION = "PMAS_ENCRYPTED_STATE_SNAPSHOT"
GIST_FILENAME = "pmas_state.enc"


class CloudStateSync:
    """Packs, Fernet-encrypts, and syncs SQLite DB + Drive configs via a private GitHub Gist."""

    def __init__(self, settings: SystemSettings, secrets: SecretManager) -> None:
        self.settings = settings
        self.secrets = secrets
        self._cached_gist_id: str | None = None

    def get_token(self) -> str | None:
        return self.secrets.get("GITHUB_BACKUP_TOKEN") or self.secrets.get("GITHUB_TOKEN")

    def is_configured(self) -> bool:
        return bool(self.get_token())

    def pack_encrypted_snapshot(self) -> bytes:
        """Bundle SQLite DB, configs, and custom skills into a Fernet-encrypted payload."""
        buf = io.BytesIO()
        base = self.settings.base_data_dir.resolve()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            candidates = [
                self.settings.db_path,
                self.settings.runtime_config_path,
                self.settings.mcp_servers_config_path,
                self.settings.connectors_config_path,
                self.settings.box_oauth_tokens_path,
                self.settings.db_dir / ".vault_key",
            ]
            for p in candidates:
                if p.exists() and p.is_file():
                    tar.add(p, arcname=p.resolve().relative_to(base).as_posix())

            if self.settings.skills_dir.exists():
                for skill_file in self.settings.skills_dir.rglob("SKILL.md"):
                    if skill_file.is_file():
                        tar.add(
                            skill_file,
                            arcname=skill_file.resolve().relative_to(base).as_posix(),
                        )

            if self.settings.memory_dir.exists():
                for md_file in self.settings.memory_dir.rglob("*.md"):
                    if md_file.is_file():
                        tar.add(
                            md_file,
                            arcname=md_file.resolve().relative_to(base).as_posix(),
                        )

        fernet = self.secrets._get_vault_fernet(self.settings.db_dir)
        return fernet.encrypt(buf.getvalue())

    def unpack_encrypted_snapshot(self, encrypted_bytes: bytes) -> list[str]:
        """Decrypt and safely restore snapshot files into base_data_dir."""
        fernet = self.secrets._get_vault_fernet(self.settings.db_dir)
        raw_tar = fernet.decrypt(encrypted_bytes)
        base = self.settings.base_data_dir.resolve()
        base.mkdir(parents=True, exist_ok=True)
        restored: list[str] = []

        with tarfile.open(fileobj=io.BytesIO(raw_tar), mode="r:gz") as tar:
            for member in tar.getmembers():
                if not member.isfile():
                    continue
                clean = member.name
                while clean.startswith("./"):
                    clean = clean[2:]
                clean = clean.lstrip("/")
                if not clean or ".." in Path(clean).parts:
                    raise PermissionError(f"Blocked unsafe snapshot path: {member.name}")
                dest = (base / clean).resolve()
                if base not in dest.parents and dest != base:
                    raise PermissionError(f"Snapshot path escaped base_data_dir: {member.name}")
                dest.parent.mkdir(parents=True, exist_ok=True)
                extracted = tar.extractfile(member)
                if extracted is not None:
                    dest.write_bytes(extracted.read())
                    restored.append(clean)
        return restored

    async def _find_snapshot_gist(self, client: httpx.AsyncClient, headers: dict[str, str]) -> dict[str, Any] | None:
        if self._cached_gist_id:
            resp = await client.get(
                f"https://api.github.com/gists/{self._cached_gist_id}", headers=headers
            )
            if resp.status_code == 200:
                return resp.json()

        resp = await client.get(
            "https://api.github.com/gists", params={"per_page": 50}, headers=headers
        )
        resp.raise_for_status()
        for gist in resp.json():
            files = gist.get("files") or {}
            if gist.get("description") == GIST_DESCRIPTION or GIST_FILENAME in files:
                self._cached_gist_id = gist["id"]
                return gist
        return None

    async def backup_to_gist(self, db: Any = None) -> tuple[bool, str]:
        """Encrypt current persistent state and upload it to a private GitHub Gist."""
        token = self.get_token()
        if not token:
            return False, "GITHUB_BACKUP_TOKEN (or GITHUB_TOKEN) not configured."

        if db is not None and hasattr(db, "checkpoint"):
            db.checkpoint()

        encrypted = self.pack_encrypted_snapshot()
        b64_payload = base64.b64encode(encrypted).decode("ascii")
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
        }

        async with httpx.AsyncClient(timeout=30.0) as client:
            existing = await self._find_snapshot_gist(client, headers)
            body = {
                "description": GIST_DESCRIPTION,
                "files": {GIST_FILENAME: {"content": b64_payload}},
            }
            if existing:
                resp = await client.patch(
                    f"https://api.github.com/gists/{existing['id']}",
                    headers=headers,
                    json=body,
                )
            else:
                body["public"] = False
                resp = await client.post(
                    "https://api.github.com/gists",
                    headers=headers,
                    json=body,
                )
            resp.raise_for_status()
            gist_id = resp.json().get("id")
            self._cached_gist_id = gist_id
            ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            return True, f"Encrypted cloud snapshot saved ({len(encrypted)} bytes) at {ts}."

    async def restore_from_gist(self) -> tuple[bool, str]:
        """Download and decrypt the latest state snapshot from the private GitHub Gist."""
        token = self.get_token()
        if not token:
            return False, "GITHUB_BACKUP_TOKEN (or GITHUB_TOKEN) not configured."

        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
        }
        async with httpx.AsyncClient(timeout=30.0) as client:
            gist = await self._find_snapshot_gist(client, headers)
            if not gist:
                return False, "No existing cloud backup snapshot found yet."
            file_info = (gist.get("files") or {}).get(GIST_FILENAME)
            if not file_info:
                return False, "Backup gist found, but snapshot file is missing."

            if file_info.get("truncated") and file_info.get("raw_url"):
                raw_resp = await client.get(file_info["raw_url"], headers=headers)
                raw_resp.raise_for_status()
                b64_content = raw_resp.text.strip()
            else:
                b64_content = (file_info.get("content") or "").strip()

            if not b64_content:
                return False, "Backup snapshot content is empty."

            encrypted = base64.b64decode(b64_content.encode("ascii"))
            restored_files = self.unpack_encrypted_snapshot(encrypted)
            return True, f"Restored {len(restored_files)} encrypted state files from cloud backup."
