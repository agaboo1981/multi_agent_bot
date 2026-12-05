<div align="center">

# Personal Multi-Agent AI Operating System

**An extensible, persistent multi-agent AI operating system controlled via Telegram — featuring WorkBuddy-style Teams of Experts, Cortex SQLite + FTS5 memory, Rust/Node polyglot runtimes, MCP integration, and tamper-evident security.**

[![CI](https://github.com/agaboo1981/multi_agent_bot/actions/workflows/ci.yml/badge.svg)](https://github.com/agaboo1981/multi_agent_bot/actions/workflows/ci.yml)
[![Release](https://github.com/agaboo1981/multi_agent_bot/actions/workflows/release.yml/badge.svg)](https://github.com/agaboo1981/multi_agent_bot/actions/workflows/release.yml)
[![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Rust Core](https://img.shields.io/badge/rust-cortex__guard-DEA584?logo=rust&logoColor=black)](rust_core/Cargo.toml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## Architecture Overview

```mermaid
flowchart TB
    User["Owner (Telegram Control Centre)"] --> Guard["Owner Auth & Approval Gate"]
    Guard --> Orch["Central Orchestrator & ManagerAgent"]

    Orch --> Experts["Teams of Experts Engine\n(Hub-and-Spoke SOPs + Fast-Path)"]
    Orch --> Factory["Dynamic Agent Factory & Collaboration"]
    Orch --> Gateway["Unified ModelGateway\n(OpenRouter · Gemini · Caffeine · xAI)"]
    Orch --> Memory["SQLite WAL + Cortex FTS5 Memory"]
    Orch --> Tools["Universal MCP Hub · Box · Connectors · ContentStudio"]
    Orch --> Polyglot["Polyglot Bridge"]

    Polyglot --> Rust["rust_core (cortex_guard)\nRedaction · Injection Guard · BM25"]
    Polyglot --> Node["node_worker (probe_worker.mjs)\nSSRF-Guarded Async HTTP/MCP Probes"]
```

---

## Key Capabilities

- **Central Coordinator & Dynamic Specialists**: `ManagerAgent` decomposes goals, dynamically creates least-privilege specialists (`AgentFactory` / `AgentRegistry`), and runs multi-round peer-critique meetings (`CollaborationEngine`).
- **Teams of Experts (`expert_teams.py`)**:
  - **5 Curated Teams Built-In**: `software-company`, `deep-research-team`, `product-strategy-team`, `investment-analysis-team`, and `security-audit-team`.
  - **Hub-and-Spoke Iron Laws**: Team Lead orchestrates `parallel` and `serial` SOP phases, relays verbatim phase outputs downstream, and synthesizes final deliverables without peer-bypassing or lead self-spawning.
  - **Single-Agent Fast-Path & Discovery**: Intent-based top-3 recommendations (`recommend_teams`), strict manifest validation (`validate_expert_team_package`), and `.codebuddy-plugin/plugin.json` + `agents/*.md` disk package round-tripping.
- **Clean Milestone Telegram Chat UI**:
  - Streams concise human-readable progress milestones while preparing (no expandable chain-of-thought dropdowns, no echoed user questions, no source links or code snippet boxes in conversational replies).
  - Supports inline action buttons, file uploads/downloads, and interactive `/approve` gates.
- **Unified `ModelGateway` & Smart Router**:
  - Integrates **OpenRouter**, **Google Gemini**, and **Caffeine** (`https://inference.caffeine.ai`) with per-agent model persistence, token budgets, and explicit fallback notices.
  - Optional **xAI (Grok)** support is enabled only when `XAI_API_KEY` is set; default models and fallback order are unchanged.
- **Persistent Cortex & SQLite WAL Memory**:
  - Crash-safe SQLite WAL persistence across memory domains, `task_history`, `expert_teams`, `expert_team_runs`, `agent_messages`, `pending_approvals`, and FTS5-indexed Cortex Markdown knowledge, plus optional encrypted GitHub Gist cloud sync.
- **Polyglot Native Acceleration**:
  - `rust_core` (`cortex_guard`) for high-speed secret redaction, prompt-injection scanning, and BM25 scoring (with transparent pure-Python fallback).
  - `node_worker` (`probe_worker.mjs`) for SSRF-protected async HTTP and MCP endpoint probing.
- **Security & Self-Improvement**:
  - `TELEGRAM_OWNER_ID` strict access lock, SHA-256 hash-chained `security_audit_log`, AST-checked & sandboxed custom Python tool proposals gated by owner `/approve`.

---

## Model Providers

| Provider | Env var | Notes |
| --- | --- | --- |
| Caffeine | `ANTHROPIC_AUTH_TOKEN` | Default routed provider (`router`) |
| OpenRouter | `OPENROUTER_API_KEY` | Multi-model OpenAI-compatible API |
| Google Gemini | `GEMINI_API_KEY` | Google AI Studio |
| xAI (Grok) | `XAI_API_KEY` | Optional and paid (per-token pricing); not in the default fallback order |

The xAI provider is disabled until `XAI_API_KEY` is set, and nothing changes for existing setups while the key is absent. Once the key is set and the bot restarted:

- With auto-routing on (the default), the router ranks configured providers by cost and capability. xAI is paid (cost tier 2), so it ranks behind the cheaper default providers even when preferred and mostly acts as a fallback. `/models <agent> xai grok-4.7` records a preference that adds a scoring bonus but does not force xAI.
- To force an agent onto xAI, set `auto_routing_enabled: false` in `runtime_config.yaml` and then run `/models <agent> xai grok-4.7`. Note that `/models` rewrites `runtime_config.yaml` without the `auto_routing_enabled` key, so set it again after running `/models` if you need it to survive a restart.
- You can also append `xai` to `provider_fallback_order` in `runtime_config.yaml` to make it an explicit fallback.

`grok-4.7` is the only xAI model id registered by default, as listed in the [xAI models docs](https://docs.x.ai/docs/models). The provider talks to `https://api.x.ai/v1` through the OpenAI-compatible Chat Completions endpoint, which xAI documents as a legacy endpoint; the newer Responses API is not used yet. `grok-4.7` reasons by default, so long requests can exceed the default `request_timeout_seconds` (60); raise it in `runtime_config.yaml` if you see timeouts.

---

## Quick Start

### 1. Local Python (Recommended)

```bash
git clone https://github.com/agaboo1981/multi_agent_bot.git
cd multi_agent_bot

python -m venv .venv
# Linux / macOS:
source .venv/bin/activate
# Windows PowerShell:
# .venv\Scripts\Activate.ps1

pip install -r requirements.txt
cp .env.example .env
# Fill in TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID, and at least one LLM API key

python -m multi_agent_system.main --health-check
python -m multi_agent_system.main
```

### 2. Docker

```bash
docker build -t personal-multi-agent-os .
docker run -d \
  --name pmas \
  --env-file .env \
  -v pmas_data:/app/data_workspace \
  personal-multi-agent-os
```

### 3. Google Colab & Heroku

- **Google Colab**: Open [`Personal_Multi_Agent_OS_Colab.ipynb`](Personal_Multi_Agent_OS_Colab.ipynb) and follow [Colab Secrets Setup Guide](docs/COLAB_SECRETS_GUIDE.md).
- **Heroku**: Use [`Procfile`](Procfile) & [`app.json`](app.json) and follow [24/7 Heroku Deployment Guide](docs/HEROKU_DEPLOYMENT_GUIDE.md).

---

## Telegram Commands

| Command | Description |
| --- | --- |
| `/start`, `/help` | Interactive dashboard and command reference |
| `/experts [list\|info\|recommend\|run\|runs]` | Browse, recommend, and run curated Teams of Experts SOPs |
| `/team <objective>` | Dynamically assemble a custom specialist team for an objective |
| `/meeting [project] <topic>` | Convene a bounded multi-round specialist meeting & critique |
| `/agents`, `/switch <agent_id>` | Inspect registered agents or switch active chat target |
| `/models [agent provider model]` | Inspect/update per-agent providers and smart routing |
| `/task <instruction>`, `/cancel <id>` | Run or cancel tracked tasks |
| `/status`, `/budget [tokens]` | System diagnostics, polyglot runtime status, and token budgets |
| `/memory <search\|list\|cortex>` | Query SQLite and Cortex FTS5 persistent memory |
| `/skills [list\|info\|add]` | Manage `SKILL.md` capability packs |
| `/mcp`, `/connectors`, `/box_auth` | Manage MCP servers, REST/Webhook connectors, and Simular Box |
| `/approve <id>`, `/reject <id>` | Approve or reject gated sensitive operations |
| `/audit [verify\|recent\|watchdog]` | Verify tamper-evident SHA-256 security audit chain |
| `/content`, `/discover`, `/autonomy`, `/bots`, `/files`, `/backup`, `/update` | Content Studio, API discovery, scheduler, sub-bots, files, Gist backup, Git hot-reload |

---

## Repository Structure

```text
.
├── .github/                  # CI/CD workflows, Dependabot, Issue & PR templates
├── docs/                     # Setup, Colab, Heroku, Box OAuth, and audit guides
├── multi_agent_system/
│   ├── agents/               # BaseAgent, ManagerAgent, DynamicAgent
│   ├── config/               # SystemSettings & encrypted SecretManager
│   ├── core/                 # Orchestrator, ExpertTeams, Collaboration, ModelGateway, SecurityAudit
│   ├── execution/            # Guarded Python & shell runners
│   ├── files/                # Drive/workspace file manager
│   ├── integrations/         # TelegramControlCentre, clean renderer, MCP, Box, Connectors
│   ├── memory/               # SQLite WAL DatabaseManager, CortexMemoryEngine, CloudStateSync
│   ├── providers/            # OpenRouter, Gemini, Caffeine, xAI, CLI OAuth adapters
│   ├── skills/               # SkillManager & built-in SKILL.md domain skills
│   └── tests/                # Offline & live verification test suites
├── node_worker/              # SSRF-guarded Node.js HTTP/MCP probe worker
├── rust_core/                # Rust native crate (cortex_guard)
├── Dockerfile                # Multi-stage container build (Rust + Python + Node)
├── pyproject.toml            # Packaging, pytest, and ruff configuration
└── requirements.txt          # Python runtime & test dependencies
```

---

## Testing & Verification

```bash
# Run offline unit & integration test suites
pytest multi_agent_system/tests -k "not live" -q

# Verify Python compilation
python -m compileall -q multi_agent_system

# Optional: verify Rust & Node.js workers
cargo test --manifest-path rust_core/Cargo.toml
node node_worker/probe_worker.mjs --mode health
```

---

## Documentation

- [System Audit & Architecture](docs/SYSTEM_AUDIT_AND_ARCHITECTURE.md)
- [Google Colab Secrets Setup Guide](docs/COLAB_SECRETS_GUIDE.md)
- [24/7 Heroku Deployment Guide](docs/HEROKU_DEPLOYMENT_GUIDE.md)
- [Simular Box MCP Authentication Guide](docs/BOX_MCP_AUTH_GUIDE.md)
- [Troubleshooting Guide](docs/TROUBLESHOOTING_GUIDE.md)
- [Testing Report](docs/TESTING_REPORT.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md) · [License (MIT)](LICENSE)
