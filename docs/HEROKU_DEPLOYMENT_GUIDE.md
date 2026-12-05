# 24/7 Heroku Deployment Guide (GitHub Student Pack)

Running the Personal Multi-Agent AI Operating System on **Heroku** keeps your Telegram bot online **24/7**, even when your laptop is shut down and Google Colab is closed.

---

## Important Rule: Only Run ONE Poller at a Time
Telegram allows only **one** instance polling a single `TELEGRAM_BOT_TOKEN` at a time.
- Before turning on the Heroku `worker` dyno, **stop your Google Colab runtime** (`Runtime → Disconnect and delete runtime`) so Colab and Heroku don't fight over Telegram updates (`Conflict: terminated by other getUpdates request`).

---

## Step 1: Create the App on Heroku (Zero CLI Install Needed)
1. Log in to [https://dashboard.heroku.com](https://dashboard.heroku.com) using your GitHub Student Developer Pack account.
2. Click **New → Create new app** (e.g., `gigan-multi-agent-os`).
3. Go to the **Deploy** tab:
   - Choose **GitHub** as Deployment method.
   - Connect `agaboo1981/multi_agent_bot`.
   - Click **Enable Automatic Deploys** (so every `git push` from us automatically updates Heroku 24/7 without touching anything!).
   - Click **Deploy Branch** (`main`).

---

## Step 2: Set Buildpacks (Node.js + Python)
In the Heroku **Settings** tab → **Buildpacks**, make sure both buildpacks are added (in this order so `npx` MCP servers also work on Heroku):
1. `heroku/nodejs`
2. `heroku/python`

---

## Step 3: Add Config Vars (Your Secrets)
In **Settings → Config Vars → Reveal Config Vars**, add:
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_OWNER_ID`
- `XAI_API_KEY` *(xAI/Grok key for the default `grok-4.7` model from https://console.x.ai/team/default/api-keys)*
- `ANTHROPIC_AUTH_TOKEN`
- `OPENROUTER_API_KEY`
- `EXA_API_KEY`
- `GEMINI_API_KEY` *(optional, add when ready)*
- `BOX_TOKEN` *(optional `cb_...` key from https://box.simular.ai/access — recommended for Heroku, or use `/box_auth` in Telegram)*
- `GITHUB_BACKUP_TOKEN` *(Recommended for Heroku! A GitHub Personal Access Token with **`gist`** scope — keeps your SQLite memory, encrypted vault, and OAuth tokens permanently backed up in an encrypted private Gist across Heroku's 24-hour dyno restarts!)*

---

## Step 4: Turn ON the `worker` Dyno (and Keep `web` OFF)
1. Go to the **Resources** tab in Heroku Dashboard.
2. **Turn OFF `web`** (if shown).
3. **Turn ON `worker`** (`python -m multi_agent_system.main`) using `Eco` or `Basic` dyno.
   *(Using `worker` is critical: Heroku kills `web` dynos after 60s if they don't bind an HTTP `$PORT`, whereas `worker` runs continuously 24/7.)*

---

## Step 5: Verify & Back Up
1. Open `@gigan_jarvis_os_bot` in Telegram and send `/start`.
2. Send `/box_auth` (if you didn't set `BOX_TOKEN`) to link Simular Box, then send `/backup` to snapshot your encrypted state into your private GitHub Gist.
3. From now on, whenever we add features and push to GitHub, **Heroku automatically rebuilds and restarts with zero action from you**, restoring your memory and OAuth tokens seamlessly!
