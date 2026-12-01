# System Audit & Autonomous Multi-Agent AI Architecture

## 1. Phase 1 Codebase Audit Summary

### What Existed & Was Reused
- **Control Plane & Persistence:** `multi_agent_system/memory/database.py` (SQLite WAL), `multi_agent_system/memory/cloud_sync.py` (Fernet-encrypted GitHub Gist sync), `multi_agent_system/config/secrets.py` (Fernet token vault + log/output redaction), `multi_agent_system/core/permissions.py` (`PermissionManager`, approval gates, sandboxed execution boundaries).
- **Integrations:** `multi_agent_system/integrations/telegram.py` (`TelegramControlCentre` owner lock, live progress "thought bubbles", document ingestion, OTA `/update` hot-reload), `mcp_manager.py` / `mcp_catalog.py` / `box_mcp.py` / `connectors.py` / `web_research.py`.
- **Provider Implementations:** `multi_agent_system/providers/` (`caffeine.py`, `openrouter.py`, `gemini.py`, `anthropic.py`) and tool-calling `BaseAgent` loop (`multi_agent_system/agents/base_agent.py`).
- **Task & Recovery Lifecycle:** `multi_agent_system/core/task_manager.py` (`TaskManager`, pause/resume, cancellation, Colab disconnect recovery).

### What Was Removed or Redesigned
- **Removed Fixed Personas:** Deleted `jarvis.py`, `stark.py`, `friday.py`, and `bond.py` along with all static persona routing in `Orchestrator`, `TelegramControlCentre`, `SystemSettings`, and `TaskManager`.
- **Replaced with Dynamic AI Organisation:** Replaced static 4-persona routing with a single **Central Manager** (`ManagerAgent`) coordinating dynamically created domain specialists (`DynamicAgent`), tracked in `AgentRegistry` (`dynamic_agents` table) and instantiated proportionally by `AgentFactory`.
- **Upgraded Memory Architecture:** Added `HermesMemoryEngine` alongside existing SQLite storage, implementing budgeted Markdown memory + SQLite keyword/tag indexing and selective retrieval instead of unbounded prompt injection.
- **Upgraded Model Gateway:** Added deterministic `ModelRouter` classification, capability/context/cost scoring, context trimming, cooldown-based cross-model fallback, and official CLI/OAuth adapters (`ClaudeCodeCLIProvider`, `GeminiCLIProvider`, `OpenAICompatibleProvider`).
- **Added Multi-Agent Collaboration, Discovery & Sub-Bots:** Added `CollaborationEngine`, `AIDiscoveryService` + `AITestingAgent`, `BackgroundScheduler`, and `TelegramBotFactory`.

---

## 2. Target Architecture

```text
User (Telegram Main Bot / Sub-Bots)
  └── TelegramControlCentre (owner-locked, streaming updates, /team, /meeting, /bots, /discover, /autonomy)
        └── Orchestrator
              ├── ManagerAgent ("manager") — central coordinator & team assembler
              ├── AgentRegistry + AgentFactory ──▶ DynamicAgent instances (role, skills, least-privilege tools)
              ├── CollaborationEngine — inter-agent messages + 3-round virtual meetings & synthesis
              ├── HermesMemoryEngine — Markdown memory/ + markdown_memory_index (SQLite FTS/keyword index)
              ├── ModelGateway + ModelRouter — deterministic classifier, scorer, fallback, CLI/OAuth & OpenAI-compat
              ├── AIDiscoveryService + AITestingAgent — OpenRouter :free & web free API probing + approval gating
              ├── BackgroundScheduler — bounded periodic maintenance & discovery under daily token budget
              └── TelegramBotFactory — guided @BotFather setup, encrypted sub-bot polling & alert forwarding
```

### Core Subsystem Details

1. **Dynamic Team Assembly (`core/agent_registry.py`, `core/agent_factory.py`, `agents/dynamic_agent.py`, `agents/manager.py`):**
   - `ManagerAgent` handles simple tasks directly (0 unnecessary specialists) and uses `create_specialist`, `create_team_for_project`, `assign_skill_to_agent`, `delegate_to_agent`, `convene_meeting`, and `dissolve_agent` for multi-domain objectives.
   - `AgentFactory` matches `SkillManager.recommend_skills_for_role(...)` over built-in and custom `SKILL.md` skills (`nigerian_market_analysis`, `security_code_audit`, `competitive_research`, `software_architecture`, `test_driven_qa`, `product_requirements`, `regulatory_compliance`, `backend_api_engineering`, `browser_automation`) and assigns least-privilege tool profiles per department.

2. **Hermes-Inspired Markdown Memory (`memory/hermes_memory.py`):**
   - Stores persistent Markdown files under `<base_data_dir>/memory/`: `SOUL.md`, `USER.md` (<=1,375 chars), `MEMORY.md` (<=2,200 chars), `preferences.md`, `projects/<slug>.md`, `decisions/decisions.md`, `knowledge/<topic>.md`, and `agents/<id>.md`.
   - Builds a bounded **frozen snapshot** for system prompts and runs `retrieve_relevant_context(query, project_slug)` against `markdown_memory_index` so only relevant project/decision/knowledge files enter context.
   - Periodic `consolidate_maintenance()` deduplicates entries and keeps memory synchronized with encrypted `CloudStateSync` backups.

3. **Inter-Agent Communication & Virtual Meetings (`core/collaboration.py`):**
   - Bounded agent-to-agent messaging (`agent_messages` table, respecting `max_collaboration_depth`, `max_agent_calls_per_task`, and call-stack cycle checks).
   - Multi-round virtual meetings (`convene_meeting`, capped by `max_meeting_rounds=3`): Round 1 Domain Proposals -> Round 2 Independent Constructive Critique -> Round 3 Central Manager Synthesis, persisting consensus and minority/open risks in `meeting_sessions` and `memory/decisions/decisions.md`.

4. **Intelligent Model Router & CLI Adapters (`core/model_router.py`, `core/model_gateway.py`, `providers/cli_oauth_adapter.py`):**
   - Classifies task domain (coding, research, reasoning, general, long_context), scores registered models by capability/context/cost/cooldown, trims overflowing message history, and falls back across providers/models on rate limits or transient failures.
   - Integrates `ClaudeCodeCLIProvider`, `GeminiCLIProvider`, and dynamic `OpenAICompatibleProvider` instances.

5. **Autonomous AI Discovery, Testing & Scheduler (`core/ai_discovery.py`, `core/scheduler.py`):**
   - Indexes OpenRouter `:free` models and discovers external free APIs.
   - `AITestingAgent` validates endpoint reachability, authentication behaviour, inference completion, latency, basic reliability, and JSON/context handling before tier-gated integration:
     - **Tier-1** (OpenRouter `:free` via trusted `openrouter` provider): auto-registered after validation.
     - **Tier-2** (new external base URL/provider): persisted in `discovered_providers` and queued for owner `/approve <id>` in Telegram, with optional forwarding to subscribed sub-bots.
   - `BackgroundScheduler` executes registered maintenance/discovery jobs within `daily_background_token_budget`.

6. **Telegram Bot Factory (`integrations/bot_factory.py`):**
   - Guides `@BotFather` creation (`/bots create <role>`), deletes sensitive token messages immediately on `/bots register`, stores encrypted tokens in SQLite vault (`secrets.py`), runs sub-bot polling loops tied to `Orchestrator`, and supports discovery forwarding toggles.
