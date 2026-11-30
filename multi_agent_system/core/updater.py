"""Over-the-air updater for Google Drive repo sync (git pull or tar.gz bundle) and hot reload."""

from __future__ import annotations

import importlib
import io
import logging
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


def resolve_repo_dir() -> Path:
    """Locate the active multi_agent_system repository root."""
    return Path(__file__).resolve().parents[2]


def apply_tar_bundle_bytes(data: bytes, repo_dir: Path | None = None) -> list[str]:
    """Safely extract a pmas_update.tar.gz archive into repo_dir (blocking path traversal)."""
    target_root = (repo_dir or resolve_repo_dir()).resolve()
    updated_files: list[str] = []
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for member in tar.getmembers():
            if not member.isfile():
                continue
            clean_name = member.name
            while clean_name.startswith("./"):
                clean_name = clean_name[2:]
            clean_name = clean_name.lstrip("/")
            if not clean_name or ".." in Path(clean_name).parts:
                raise PermissionError(f"Blocked unsafe archive path: {member.name}")
            if Path(clean_name).name == ".env" or Path(clean_name).name.startswith(".env."):
                raise PermissionError("Refusing to overwrite .env from update bundle.")
            dest = (target_root / clean_name).resolve()
            if target_root not in dest.parents and dest != target_root:
                raise PermissionError(f"Archive path escaped repo_dir: {member.name}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            extracted = tar.extractfile(member)
            if extracted is not None:
                dest.write_bytes(extracted.read())
                updated_files.append(clean_name)
    return updated_files


def git_pull_update(
    repo_dir: Path | None = None, repo_url: str | None = None
) -> tuple[bool, str]:
    """Pull latest changes from Git remote into Google Drive repo_dir."""
    target = (repo_dir or resolve_repo_dir()).resolve()
    if repo_url and not (target / ".git").exists():
        init_res = subprocess.run(
            ["git", "init"], cwd=str(target), capture_output=True, text=True
        )
        if init_res.returncode != 0:
            return False, f"git init failed: {init_res.stderr}"
        subprocess.run(
            ["git", "remote", "add", "origin", repo_url],
            cwd=str(target),
            capture_output=True,
            text=True,
        )
        fetch_res = subprocess.run(
            ["git", "fetch", "origin"], cwd=str(target), capture_output=True, text=True
        )
        if fetch_res.returncode != 0:
            return False, f"git fetch failed: {fetch_res.stderr}"
        chk = subprocess.run(
            ["git", "checkout", "-B", "main", "origin/main"],
            cwd=str(target),
            capture_output=True,
            text=True,
        )
        if chk.returncode != 0:
            return False, f"git checkout failed: {chk.stderr}"
        return True, f"Synced {target} from {repo_url}"

    if not (target / ".git").exists():
        return (
            False,
            "No .git directory in Drive repo. Either upload `pmas_update.tar.gz` in Telegram "
            "or run `/update <github_repo_url>`.",
        )

    fetch = subprocess.run(
        ["git", "fetch", "origin"], cwd=str(target), capture_output=True, text=True
    )
    if fetch.returncode != 0:
        return False, f"git fetch failed: {fetch.stderr or fetch.stdout}"

    reset = subprocess.run(
        ["git", "reset", "--hard", "origin/main"],
        cwd=str(target),
        capture_output=True,
        text=True,
    )
    if reset.returncode != 0:
        return False, f"git reset failed: {reset.stderr or reset.stdout}"

    log_proc = subprocess.run(
        ["git", "log", "-1", "--oneline"],
        cwd=str(target),
        capture_output=True,
        text=True,
    )
    head_info = (log_proc.stdout or "Updated to origin/main").strip()
    return True, head_info


def hot_reload_modules() -> list[str]:
    """Reload loaded multi_agent_system submodules in dependency-safe order."""
    importlib.invalidate_caches()
    reloaded: list[str] = []
    # Reload leaf modules first so parent modules pick up updated symbols
    loaded_names = sorted(
        (name for name in list(sys.modules) if name.startswith("multi_agent_system.")),
        key=lambda n: n.count("."),
        reverse=True,
    )
    for mod_name in loaded_names:
        mod = sys.modules.get(mod_name)
        if mod is not None:
            try:
                importlib.reload(mod)
                reloaded.append(mod_name)
            except Exception as exc:
                logger.warning("Skipped reload of %s: %s", mod_name, exc)
    return reloaded
