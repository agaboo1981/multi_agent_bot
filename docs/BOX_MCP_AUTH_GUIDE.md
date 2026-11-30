# Simular Box MCP Authentication Guide (Google Colab)

Box by Simular (`https://mcp.box.simular.ai/mcp`) is a cloud Linux desktop with Chrome, a shell, and persistent state exposed over **Streamable HTTP MCP**.

## Why Browser OAuth Redirects Behave Differently in Colab

Live discovery against `https://mcp.box.simular.ai/.well-known/oauth-authorization-server` confirms Simular Box uses OAuth 2.0 + PKCE (`S256`) with Dynamic Client Registration (`/oauth/register`) and browser authorization (`/cb/oauth/authorize`).

In a local desktop app, an MCP client opens your browser and listens on `http://localhost:<port>/callback`. **Inside Google Colab, Python runs in a remote Google cloud container**, so your personal browser cannot reach Colab's `localhost` callback listener automatically.

This system supports **two documented, compliant ways** to authenticate Simular Box in Colab:

## Method 1: Personal Access Key (`BOX_TOKEN`) — Recommended for Colab

Per Simular's headless/server documentation:
1. Visit [https://box.simular.ai/access](https://box.simular.ai/access) in your browser and sign in.
2. Under **Keys and devices / Personal keys**, click **Create key** (e.g., `Colab-MultiAgent-OS`).
3. Copy the key immediately (it starts with `cb_` and is shown only once).
4. Add `BOX_TOKEN` to **Google Colab Secrets** and toggle **Notebook access ON**.
5. The `BoxMCPIntegration` client automatically attaches `Authorization: Bearer <BOX_TOKEN>` to the Streamable HTTP MCP transport without ever printing or persisting the key in Drive files or logs.

## Method 2: Interactive Manual PKCE OAuth Flow (Telegram `/box_auth` or Colab Stage 7)

If you prefer interactive OAuth sign-in instead of a Personal Access Key:
1. In Telegram, send `/box_auth` (or run Stage 7 in the Colab notebook).
2. The system performs Dynamic Client Registration with `https://mcp.box.simular.ai/oauth/register` and prints your personal authorization URL (`https://mcp.box.simular.ai/cb/oauth/authorize?...`).
3. Open that URL in your browser, sign in to Simular, and click **Allow**.
4. Your browser will redirect to `http://localhost:8765/callback?code=...&state=...` (the page itself won't load in Colab, which is expected).
5. Copy the **full URL from your browser's address bar** and send `/box_auth <pasted_url>` in Telegram (or paste it into the Colab Stage 7 prompt).
6. The system exchanges the code + PKCE verifier at `https://mcp.box.simular.ai/oauth/token` and stores the resulting OAuth tokens in `<Drive>/PersonalMultiAgentOS/config/box_oauth_tokens.json` so future Colab restarts reconnect automatically.

## Shared Computer Resource & Locking

- Box uses **one shared MCP connection** across authorized agents (Jarvis does not spawn duplicate Box sessions).
- An `asyncio.Lock` ensures only one task/agent uses Box's browser/desktop at a time.
- Agents are instructed to use `web_search` / `fetch_webpage` / `python_exec` first and only invoke Box when a real Chrome browser, visual screen inspection, or cloud desktop shell is genuinely required.
