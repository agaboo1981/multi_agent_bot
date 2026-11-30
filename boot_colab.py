"""Ultra-short Colab bootstrap helper so Colab only needs a 1-line import."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


async def boot() -> object:
    """Mount Drive, pull latest GitHub code, install deps, boot OS, and start Telegram."""
    try:
        from google.colab import drive  # type: ignore

        drive.mount("/content/drive", force_remount=False)
        drive_base = Path("/content/drive/MyDrive/PersonalMultiAgentOS")
    except ImportError:
        drive_base = Path.cwd() / "data_workspace"

    drive_base.mkdir(parents=True, exist_ok=True)
    os.environ["PMAS_DATA_DIR"] = str(drive_base)

    repo_dir = drive_base / "repo"
    if (repo_dir / ".git").exists():
        subprocess.run(["git", "fetch", "origin"], cwd=str(repo_dir), check=False)
        subprocess.run(
            ["git", "reset", "--hard", "origin/main"], cwd=str(repo_dir), check=False
        )

    if str(repo_dir) not in sys.path:
        sys.path.insert(0, str(repo_dir))

    req = repo_dir / "requirements.txt"
    if req.exists():
        subprocess.check_call(
            [sys.executable, "-m", "pip", "install", "-q", "-r", str(req)]
        )

    from multi_agent_system.main import startup_system

    runtime = await startup_system(
        base_data_dir=drive_base,
        validate_providers=True,
        connect_mcp=True,
    )
    print("Recovered interrupted tasks:", len(runtime.recovered_tasks))
    print("Providers:", runtime.orchestrator.gateway.get_provider_status())
    print("Simular Box:", runtime.orchestrator.box.status_dict())
    await runtime.telegram.start_async()
    print("Telegram Control Centre is LIVE! Send /start in Telegram.")
    return runtime
