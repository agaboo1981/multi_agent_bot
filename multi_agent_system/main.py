"""Unified system startup, health verification, crash recovery, and graceful shutdown."""

from __future__ import annotations

import argparse
import asyncio
import logging
import signal
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.orchestrator import Orchestrator
from multi_agent_system.integrations.telegram import TelegramControlCentre
from multi_agent_system.memory.database import DatabaseManager


@dataclass
class SystemRuntime:
    """Holds live handles for the running multi-agent OS."""

    settings: SystemSettings
    secrets: SecretManager
    db: DatabaseManager
    orchestrator: Orchestrator
    telegram: TelegramControlCentre
    recovered_tasks: list[Any]


def configure_logging(settings: SystemSettings, secrets: SecretManager) -> None:
    """Configure root logging with mandatory secret redaction."""
    settings.ensure_directories()
    log_file = settings.logs_dir / "system.log"
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=[
            logging.StreamHandler(),
            logging.FileHandler(log_file, encoding="utf-8"),
        ],
        force=True,
    )
    secrets.install_log_filter(logging.getLogger())
    # Prevent third-party HTTP libraries from logging raw Telegram Bot API request URLs
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpx2").setLevel(logging.WARNING)


async def startup_system(
    base_data_dir: Path | str | None = None,
    validate_providers: bool = True,
    connect_mcp: bool = True,
) -> SystemRuntime:
    """Single-call startup & recovery procedure for Google Colab, Heroku, or local Python."""
    secrets = SecretManager()
    settings = SystemSettings.load_or_create(base_data_dir=base_data_dir, secrets=secrets)
    configure_logging(settings, secrets)
    logger = logging.getLogger(__name__)

    db = DatabaseManager(settings.db_path)
    orchestrator = Orchestrator(settings=settings, secrets=secrets, db=db)

    # Recover any tasks interrupted by a previous Colab runtime disconnect
    recovered = orchestrator.tasks.recover_interrupted_tasks()
    if recovered:
        logger.warning(
            "Recovered %d interrupted task(s) into PAUSED state.", len(recovered)
        )

    if validate_providers:
        prov_results = await orchestrator.gateway.validate_all_providers()
        for name, (ok, msg) in prov_results.items():
            logger.info("Provider %-10s: %s (%s)", name, "OK" if ok else "UNAVAILABLE", msg)

    if connect_mcp:
        box_ok, box_msg = await orchestrator.box.connect()
        logger.info("Simular Box MCP : %s (%s)", "CONNECTED" if box_ok else "NOT CONNECTED", box_msg)
        for srv_name in list(orchestrator.mcp_manager.servers.keys()):
            if srv_name != "box":
                ok, msg = await orchestrator.mcp_manager.connect_server(srv_name)
                logger.info("MCP %-12s: %s (%s)", srv_name, "CONNECTED" if ok else "UNAVAILABLE", msg)

    telegram = TelegramControlCentre(orchestrator=orchestrator)
    orchestrator.scheduler.set_notify_callback(telegram.send_proactive_notice)
    orchestrator.discovery.set_callbacks(notify_callback=telegram.send_proactive_notice)
    return SystemRuntime(
        settings=settings,
        secrets=secrets,
        db=db,
        orchestrator=orchestrator,
        telegram=telegram,
        recovered_tasks=recovered,
    )


async def shutdown_system(runtime: SystemRuntime) -> None:
    """Gracefully stop Telegram, scheduler, sub-bots, MCP sessions, and flush SQLite checkpoints."""
    logger = logging.getLogger(__name__)
    logger.info("Shutting down Personal Multi-Agent AI Operating System...")
    await runtime.orchestrator.scheduler.stop()
    await runtime.orchestrator.bot_factory.stop_all()
    await runtime.telegram.stop_async()
    await runtime.orchestrator.mcp_manager.disconnect_all()
    runtime.settings.save_runtime_config()
    runtime.db.close()

    logger.info("Shutdown complete. Persistent data safely checkpointed.")
    for handler in list(logging.getLogger().handlers):
        if isinstance(handler, logging.FileHandler):
            handler.close()
            logging.getLogger().removeHandler(handler)


async def run_health_check(base_data_dir: Path | str | None = None) -> dict[str, Any]:
    """Run non-destructive health diagnostics across all subsystems."""
    runtime = await startup_system(
        base_data_dir=base_data_dir,
        validate_providers=True,
        connect_mcp=False,
    )
    try:
        box_discovery = await runtime.orchestrator.box.probe_oauth_discovery()
        return {
            "base_data_dir": str(runtime.settings.base_data_dir),
            "secrets_present": runtime.secrets.status_summary(),
            "telegram_owner_configured": runtime.settings.telegram_owner_id is not None,
            "providers": runtime.orchestrator.gateway.get_provider_status(),
            "skills_discovered": [s.name for s in runtime.orchestrator.skills.list_skills()],
            "box_auth_mode": runtime.orchestrator.box.auth_mode(),
            "box_oauth_discovery": box_discovery,
            "recovered_interrupted_tasks": len(runtime.recovered_tasks),
        }
    finally:
        await shutdown_system(runtime)


async def run_bot_forever(base_data_dir: Path | str | None = None) -> None:
    """Start the complete system and keep the Telegram bot polling until interrupted."""
    runtime = await startup_system(base_data_dir=base_data_dir)
    stop_event = asyncio.Event()

    def _signal_handler(*_: Any) -> None:
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _signal_handler)
        except (ValueError, OSError):
            pass

    await runtime.telegram.start_async()
    try:
        await stop_event.wait()
    finally:
        await shutdown_system(runtime)


async def run_internal_api(
    base_data_dir: Path | str | None = None,
    host: str | None = None,
    port: int | None = None,
) -> None:
    """Start the HMAC-authenticated FastAPI internal server without Telegram."""
    import os
    import uvicorn
    from multi_agent_system.integrations.internal_api import create_internal_app

    secret = (os.environ.get("INTERNAL_SERVICE_SECRET") or "").strip()
    if len(secret) < 32:
        raise RuntimeError(
            "INTERNAL_SERVICE_SECRET (at least 32 characters) is required for --mode internal-api."
        )

    bind_host = (host or os.environ.get("AI_ENGINE_HOST") or "127.0.0.1").strip()
    bind_port = int(port or os.environ.get("AI_ENGINE_PORT") or 8100)

    runtime = await startup_system(
        base_data_dir=base_data_dir,
        validate_providers=True,
        connect_mcp=False,
    )
    app = create_internal_app(orchestrator=runtime.orchestrator, secret=secret)
    config = uvicorn.Config(app, host=bind_host, port=bind_port, log_level="info")
    server = uvicorn.Server(config)
    try:
        await server.serve()
    finally:
        await shutdown_system(runtime)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Personal Multi-Agent AI Operating System"
    )
    parser.add_argument(
        "--data-dir",
        type=str,
        default=None,
        help="Override persistent data directory (defaults to Drive in Colab or ./data_workspace).",
    )
    parser.add_argument(
        "--health-check",
        action="store_true",
        help="Run diagnostics and exit without starting Telegram polling.",
    )
    parser.add_argument(
        "--mode",
        choices=["telegram", "internal-api"],
        default="telegram",
        help="Run mode: telegram bot (default) or internal-api HTTP server.",
    )
    parser.add_argument(
        "--host",
        type=str,
        default=None,
        help="Bind host for --mode internal-api (defaults to AI_ENGINE_HOST or 127.0.0.1).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        help="Bind port for --mode internal-api (defaults to AI_ENGINE_PORT or 8100).",
    )
    args = parser.parse_args()

    if args.health_check:
        import json

        report = asyncio.run(run_health_check(base_data_dir=args.data_dir))
        print(json.dumps(report, indent=2, default=str))
    elif args.mode == "internal-api":
        asyncio.run(
            run_internal_api(
                base_data_dir=args.data_dir,
                host=args.host,
                port=args.port,
            )
        )
    else:
        asyncio.run(run_bot_forever(base_data_dir=args.data_dir))


if __name__ == "__main__":
    main()
