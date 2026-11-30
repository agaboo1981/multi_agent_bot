"""CLI live-integration verifier for providers, Telegram Bot API, and Simular Box MCP.

Usage:
    python -m multi_agent_system.verify_live [--send-telegram-ping]
"""

from __future__ import annotations

import argparse
import asyncio
import json
import tempfile
from pathlib import Path
from typing import Any

from telegram import Bot

from multi_agent_system.main import shutdown_system, startup_system


async def verify_live_integrations(send_telegram_ping: bool = False) -> dict[str, Any]:
    """Validate all configured live credentials without printing or storing secret values."""
    with tempfile.TemporaryDirectory(
        prefix="pmas_live_verify_", ignore_cleanup_errors=True
    ) as tmp_dir:
        runtime = await startup_system(
            base_data_dir=Path(tmp_dir),
            validate_providers=True,
            connect_mcp=True,
        )
        try:
            report: dict[str, Any] = {
                "secrets_present": runtime.secrets.status_summary(),
                "providers": {},
                "telegram": {"configured": False, "ok": False, "details": "TELEGRAM_BOT_TOKEN missing"},
                "simular_box": runtime.orchestrator.box.status_dict(),
            }

            # 1. Providers
            for name, (ok, msg) in runtime.orchestrator.gateway.get_provider_status().items():
                report["providers"][name] = {
                    "ok": ok,
                    "message": runtime.secrets.redact(msg),
                }

            # 2. Exa / Web Search verification
            exa_key = runtime.secrets.get("EXA_API_KEY")
            if exa_key:
                try:
                    search_res = await runtime.orchestrator.web_research.search(
                        "Simular Box MCP", max_results=2
                    )
                    report["exa_search"] = {
                        "ok": search_res.get("count", 0) > 0,
                        "count": search_res.get("count", 0),
                        "limitations": search_res.get("limitations", []),
                    }
                except Exception as exc:
                    report["exa_search"] = {"ok": False, "details": runtime.secrets.redact(str(exc))}

            # 3. Telegram Bot API verification
            bot_token = runtime.secrets.get("TELEGRAM_BOT_TOKEN")
            owner_id = runtime.settings.telegram_owner_id
            if bot_token:
                report["telegram"]["configured"] = True
                try:
                    bot = Bot(token=bot_token)
                    async with bot:
                        me = await bot.get_me()
                        info = f"Authenticated as @{me.username} (id={me.id})"
                        if send_telegram_ping and owner_id is not None:
                            await bot.send_message(
                                chat_id=owner_id,
                                text=(
                                    "✅ Personal Multi-Agent AI OS CLI verification succeeded.\n"
                                    f"Bot: @{me.username}\n"
                                    f"Simular Box: {'Connected' if report['simular_box']['connected'] else 'Not connected'}"
                                ),
                            )
                            info += f" + sent test ping to owner {owner_id}"
                        report["telegram"]["ok"] = True
                        report["telegram"]["details"] = info
                except Exception as exc:
                    report["telegram"]["ok"] = False
                    report["telegram"]["details"] = runtime.secrets.redact(str(exc))

            return report
        finally:
            await shutdown_system(runtime)


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify live API keys via CLI")
    parser.add_argument(
        "--send-telegram-ping",
        action="store_true",
        help="Send a confirmation message to TELEGRAM_OWNER_ID if bot token is valid.",
    )
    args = parser.parse_args()
    result = asyncio.run(verify_live_integrations(send_telegram_ping=args.send_telegram_ping))
    print(json.dumps(result, indent=2, default=str))


if __name__ == "__main__":
    main()
