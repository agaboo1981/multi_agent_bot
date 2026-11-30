"""Build an over-the-air update bundle (pmas_update.tar.gz) and optionally push via Git.

Usage:
    python scripts/push_update.py [--git-push]
"""

from __future__ import annotations

import argparse
import re
import subprocess
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_BUNDLE = ROOT / "pmas_update.tar.gz"


def build_update_tar(out_path: Path = OUT_BUNDLE) -> list[str]:
    """Package source files (excluding .env, caches, tests, and data_workspace)."""
    included: list[str] = []
    with tarfile.open(out_path, mode="w:gz") as tar:
        for rel in ("requirements.txt", "config.sample.yaml"):
            p = ROOT / rel
            if p.exists():
                tar.add(p, arcname=rel)
                included.append(rel)

        pkg_root = ROOT / "multi_agent_system"
        for p in sorted(pkg_root.rglob("*")):
            if not p.is_file():
                continue
            if "__pycache__" in p.parts or ".pytest_cache" in p.parts or "tests" in p.parts:
                continue
            if p.suffix not in (".py", ".md", ".yaml", ".json"):
                continue
            rel = p.relative_to(ROOT).as_posix()
            text = p.read_text(encoding="utf-8", errors="replace")
            for pat in (r"sk-or-v1-[A-Za-z0-9_-]{20,}", r"AIza[0-9A-Za-z\-_]{28,}", r"cb_[A-Za-z0-9_-]{20,}"):
                if re.search(pat, text):
                    raise RuntimeError(f"Refusing to bundle potential secret in {rel}")
            tar.add(p, arcname=rel)
            included.append(rel)
    return included


def main() -> None:
    parser = argparse.ArgumentParser(description="Create OTA update bundle and optionally git push")
    parser.add_argument("--git-push", action="store_true", help="Run git push origin if remote exists")
    args = parser.parse_args()

    files = build_update_tar()
    print(f"Built {OUT_BUNDLE} ({OUT_BUNDLE.stat().st_size} bytes, {len(files)} files).")
    print("Send this file in Telegram to your bot to update Google Drive live without re-uploading the .ipynb!")

    if args.git_push:
        res = subprocess.run(["git", "push"], cwd=str(ROOT), capture_output=True, text=True)
        print("git push:", res.returncode, res.stdout or res.stderr)


if __name__ == "__main__":
    main()
