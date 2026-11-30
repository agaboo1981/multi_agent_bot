# Personal Multi-Agent AI Operating System

A persistent, extensible multi-agent AI operating system built for **Google Colab** (with **Google Drive** persistence) and controlled remotely via **Telegram**, portable to any Python 3.11+ environment.

## Architecture Overview

- **4 Specialized Agents (invoked on demand)**:
  - **JARVIS** — Main coordinator: plans multi-step workflows, delegates to specialists, combines structured results, asks clarifying questions when needed.
  - **STARK** — CTO & Engineering Agent: software development, code review, architecture, security audits, controlled Python/shell execution, Simular Box operations.
  - **FRIDAY** — Research & Intelligence Agent: live web search, page extraction, competitor analysis, cited reports.
  - **BOND** — Business & Financial Agent: strategy, revenue models, unit economics, risk assessment, Nigerian market analysis.
- **3 AI Providers behind a Unified ModelGateway**:
  - **OpenRouter** (`openai` SDK, dynamic models, streaming)
  - **Google Gemini** (`google-genai` SDK, dynamic model discovery, tool calling)
  - **Caffeine** (`anthropic` SDK against `https://inference.caffeine.ai`, `ANTHROPIC_AUTH_TOKEN`, default `router`)
  - Explicit fallback reporting (never silent switching) + per-agent model persistence.
- **Simular Box Cloud Computer & General MCP Ecosystem**:
  - Single shared remote Streamable HTTP MCP connection to `https://mcp.box.simular.ai/mcp` with dynamic tool discovery and task-level locking.
  - Extensible `MCPManager` configured via `mcp_servers.json` on Google Drive.
- **Persistent SQLite Memory & Checkpointing**:
  - Stored on Google Drive (`db/system_memory.sqlite3`) using WAL mode with explicit checkpoints across 7 memory domains + tasks + approvals + audit logs.
- **Security & Approval Gate**:
  - Owner-only Telegram access (`TELEGRAM_OWNER_ID`).
  - Mandatory `/approve` or inline button confirmation for external messages, publishing, purchases, important deletes, account changes, and sensitive commands.
  - Secret redaction across logs, SQLite, Telegram replies, and stripped subprocess environments.

## Quick Start (Google Colab)

1. Configure your secrets in **Colab Secrets** (see [docs/COLAB_SECRETS_GUIDE.md](docs/COLAB_SECRETS_GUIDE.md)).
2. Upload or clone this repository into Google Drive (e.g., `/content/drive/MyDrive/PersonalMultiAgentOS/repo`) or Colab workspace.
3. Open [`Personal_Multi_Agent_OS_Colab.ipynb`](Personal_Multi_Agent_OS_Colab.ipynb).
4. Run the **Single-Cell Quick Startup & Recovery** cell (or run Stages 1–10 sequentially).
5. Open your Telegram bot and send `/start`.

## Local / CLI Usage

```bash
pip install -r requirements.txt
# Export TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID, and at least one LLM key
python -m multi_agent_system.main --health-check
python -m multi_agent_system.main
```

## Documentation

- [24/7 Heroku Deployment Guide](docs/HEROKU_DEPLOYMENT_GUIDE.md)
- [Google Colab Secrets Setup Guide](docs/COLAB_SECRETS_GUIDE.md)
- [Simular Box MCP Authentication Guide](docs/BOX_MCP_AUTH_GUIDE.md)
- [Troubleshooting Guide](docs/TROUBLESHOOTING_GUIDE.md)
- [Testing Report](docs/TESTING_REPORT.md)
