# Troubleshooting Guide

## 1. Colab Runtime Disconnected or Restarted
- **Symptom:** Bot stops responding in Telegram; Colab shows "Reconnect".
- **Fix:** Reconnect the runtime and run the **Single-Cell Quick Startup & Recovery** cell.
- **What happens:** Google Drive data (`db/system_memory.sqlite3`, `config/runtime_config.yaml`, `files/`, `skills/`) is restored automatically. Any task that was `running` when Colab disconnected is safely transitioned to `paused` without re-executing non-idempotent external actions. Inspect paused tasks via `/status`.

## 2. `TELEGRAM_OWNER_ID` Errors or Access Denied
- **Symptom:** Bot replies `⛔ Access Denied` to you.
- **Fix:** Confirm your numeric Telegram ID via `@userinfobot`, update `TELEGRAM_OWNER_ID` in Colab Secrets, ensure Notebook access is ON, and restart the startup cell.

## 3. Provider Fails or Falls Back Unexpectedly
- **Symptom:** Telegram reports `⚠️ Provider fallback activated...`.
- **Causes:** Expired/missing API key, quota/rate limit (HTTP 429), or an invalid model name.
- **Fix:** Run `/models` in Telegram to inspect discovered models for Gemini/OpenRouter and switch an agent via `/models <agent> <provider> <model>`.

## 4. Caffeine Provider Compatibility (`https://inference.caffeine.ai`)
- **Symptom:** `401 invalid_api_key` or `404`.
- **Fix:** Ensure `ANTHROPIC_AUTH_TOKEN` is set in Colab Secrets (not `ANTHROPIC_API_KEY`). Default model is `router`. Run Stage 5 or `--health-check` to validate connectivity.

## 5. Simular Box Connection / OAuth Issues
- **Symptom:** `BoxMCPIntegration` reports `401 Unauthorized` or `Simular Box not authenticated`.
- **Fix:**
  - Verify `BOX_TOKEN` (`cb_...`) from `https://box.simular.ai/access` is enabled in Colab Secrets, **OR**
  - Run `/box_auth` in Telegram to complete the manual PKCE OAuth flow.
  - Check live Box screen state at [https://box.simular.ai/box](https://box.simular.ai/box).

## 6. SQLite Locked Errors on Google Drive
- **Symptom:** Occasional `database is locked` on Drive FUSE mount.
- **Fix:** `DatabaseManager` sets `busy_timeout=10000` and falls back from WAL to `DELETE` journal mode automatically if Google Drive FUSE rejects WAL. If a stale lock persists after a hard crash, restart the Colab runtime and re-run startup.

## 7. xAI (Grok) Provider
- **Symptom:** `401`, `404`, or `429` from provider `xai`, or request timeouts.
- **Fix:** Confirm `XAI_API_KEY` is set (keys start with `xai-`), use model id `grok-4.7`, and run `/models` to inspect discovered models. xAI Grok is the default route when the key is set; if the key is absent, the router skips xAI and uses the other configured providers. A `429` means rate limiting or quota, so retry later or switch the agent to another provider. `grok-4.7` reasons by default, so xAI requests use a 300s default timeout (`xai_request_timeout_seconds`); raise it (xAI documents long timeouts, even ≥900s) if requests still time out.
- **Changing the preference:** with auto-routing on (the default), `/models <agent> xai grok-4.7` is the default preference and wins for supported task types when the key is set; use `/models <agent> <provider> <model>` to pin another provider. `/models` rewrites `runtime_config.yaml` without `auto_routing_enabled`, so re-set that flag after `/models` if you need it to survive a restart.
