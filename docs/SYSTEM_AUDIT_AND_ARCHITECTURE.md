# System Audit & Autonomous Polyglot Multi-Agent AI Architecture

## 1. Phase 1 Codebase Audit Summary

### What Existed & Was Reused
- **Control Plane & Persistence:** `multi_agent_system/memory/database.py` (SQLite WAL), `multi_agent_system/memory/cloud_sync.py` (Fernet-encrypted GitHub Gist sync), `multi_agent_system/config/secrets.py` (Fernet token vault + log/output redaction), `multi_agent_system/core/permissions.py` (`PermissionManager`, approval gates, sandboxed execution boundaries).
- **Integrations:** `multi_agent_system/integrations/telegram.py` (`TelegramControlCentre` owner lock, live progress "thought bubbles", document ingestion, OTA `/update` hot-reload), `mcp_manager.py` / `mcp_catalog.py` / `box_mcp.py` / `connectors.py` / `web_research.py`.
- **Provider Implementations:** `multi_agent_system/providers/` (`caffeine.py`, `openrouter.py`, `gemini.py`, `anthropic.py`) and tool-calling `BaseAgent` loop (`multi_agent_system/agents/base_agent.py`).
- **Task & Recovery Lifecycle:** `multi_agent_system/core/task_manager.py` (`TaskManager`, pause/resume, cancellation, Colab disconnect recovery).

### What Was Removed or Redesigned
- **Removed Fixed Personas:** Deleted `jarvis.py`, `stark.py`, `friday.py`, and `bond.py` along with all static persona routing in `Orchestrator`, `TelegramControlCentre`, `SystemSettings`, and `TaskManager`.
- **Replaced with Dynamic AI Organisation:** Replaced static 4-persona routing with a single **Central Manager** (`ManagerAgent`) coordinating dynamically created domain specialists (`DynamicAgent`), tracked in `AgentRegistry` (`dynamic_agents` table) and instantiated proportionally by `AgentFactory`.
- **Upgraded Memory Architecture:** Added `CortexMemoryEngine` alongside existing SQLite storage, combining budgeted Markdown memory, native **SQLite FTS5** BM25 indexing (`cortex_memory_fts`), and selective retrieval instead of unbounded prompt injection.
- **Added Polyglot Performance & Security Runtimes:** Added **Rust** (`rust_core/` compiled `cortex_guard`) for high-speed secret redaction, prompt-injection boundary firewalling, and BM25 document scoring; **TypeScript / Node.js** (`node_worker/`) for non-blocking concurrent HTTP/MCP probing with strict SSRF IP/scheme filtering; and `PolyglotBridge` with automatic Python fallback for constrained environments.
- **Upgraded Model Gateway:** Added deterministic `ModelRouter` classification, capability/context/cost scoring, context trimming, cooldown-based cross-model fallback, and official CLI/OAuth adapters (`ClaudeCodeCLIProvider`, `GeminiCLIProvider`, `OpenAICompatibleProvider`).
- **Added Multi-Agent Collaboration, Discovery & Sub-Bots:** Added `CollaborationEngine`, `AIDiscoveryService` + `AITestingAgent`, `BackgroundScheduler`, and `TelegramBotFactory`.

---

## 2. Target Polyglot Architecture

```text
User (Telegram Main Bot / Sub-Bots)
  └── TelegramControlCentre (Python, owner-locked, /team, /meeting, /bots, /discover, /autonomy, /memory cortex)
        └── Orchestrator (Python Control Plane)
              ├── ManagerAgent ("manager") — central coordinator & team assembler
              ├── AgentRegistry + AgentFactory ──▶ DynamicAgent instances (role, skills, least-privilege tools)
              ├── CollaborationEngine — inter-agent messages + 3-round virtual meetings & synthesis
              ├── CortexMemoryEngine — Budgeted Markdown memory/ + SQLite FTS5 BM25 (cortex_memory_fts)
              ├── PolyglotBridge
              │     ├── Rust Core (`rust_core/src/main.rs` -> `cortex_guard`) — secret redaction, injection sanitize, BM25
              │     ├── TypeScript / Node.js Worker (`node_worker/probe_worker.mjs`) — concurrent HTTP/MCP probe + SSRF guard
              │     └── Pure-Python Fallback — guaranteed portability on minimal Colab/Heroku dynos
              ├── ModelGateway + ModelRouter — deterministic classifier, scorer, fallback, CLI/OAuth & OpenAI-compat
              ├── AIDiscoveryService + AITestingAgent — OpenRouter :free & web free API probing + approval gating
              ├── BackgroundScheduler — bounded periodic maintenance & discovery under daily token budget
              └── TelegramBotFactory — guided @BotFather setup, encrypted sub-bot polling & alert forwarding
```

### Core Subsystem Details

1. **Dynamic Team Assembly (`core/agent_registry.py`, `core/agent_factory.py`, `agents/dynamic_agent.py`, `agents/manager.py`):**
   - `ManagerAgent` handles simple tasks directly (0 unnecessary specialists) and uses `create_specialist_agent`, `assemble_project_team`, `manage_agent`, `delegate_to_agent`, and `convene_meeting` for multi-domain objectives.
   - `AgentFactory` matches `SkillManager.recommend_skills_for_role(...)` over built-in and custom `SKILL.md` skills (`nigerian_market_analysis`, `security_code_audit`, `competitive_research`, `software_architecture`, `test_driven_qa`, `product_requirements`, `regulatory_compliance`, `backend_api_engineering`, `browser_automation`) and assigns least-privilege tool profiles per department.

2. **Cortex Dual-Layer Markdown + SQLite FTS5 Memory (`memory/cortex_memory.py`):**
   - Stores persistent Markdown files under `<base_data_dir>/memory/`: `SOUL.md`, `USER.md` (<=1,375 chars), `MEMORY.md` (<=2,200 chars), `preferences.md`, `projects/<slug>.md`, `decisions/decisions.md`, `knowledge/<topic>.md`, and `agents/<id>.md`.
   - Indexes files into both `markdown_memory_index` and SQLite FTS5 (`cortex_memory_fts` with `porter unicode61` tokenizer), using BM25 + project/agent metadata ranking for selective retrieval without loading unrelated projects.
   - Periodic `maintain_and_consolidate()` deduplicates entries, enforces char ceilings by archiving to `knowledge/`, and syncs via encrypted `CloudStateSync`.

3. **Polyglot Security & Concurrency Layer (`rust_core/`, `node_worker/`, `core/polyglot_bridge.py`):**
   - **Rust (`cortex_guard`):** Memory-safe compiled release binary with zero external crate dependencies; accelerates token/PEM/URL secret redaction, `<untrusted_data>` XML prompt-injection escaping, and BM25 lexical scoring.
   - **TypeScript / Node.js (`probe_worker.mjs` / `src/probe_worker.ts`):** Zero-dependency ESM worker leveraging non-blocking `fetch` + `Promise.allSettled` + `AbortSignal.timeout` for concurrent URL/MCP reachability checks with strict SSRF IPv4/IPv6/scheme blocking.
   - **SQLite FTS5:** C-level full-text BM25 retrieval directly inside SQLite WAL storage.

4. **Inter-Agent Communication & Virtual Meetings (`core/collaboration.py`):**
   - Bounded agent-to-agent messaging (`agent_messages` table, respecting `max_collaboration_depth`, `max_agent_calls_per_task`, and call-stack cycle checks).
   - Multi-round virtual meetings (`convene_meeting`, capped by `max_meeting_rounds=3`): Round 1 Domain Proposals -> Round 2 Independent Constructive Critique -> Round 3 Central Manager Synthesis, persisting consensus and minority/open risks in `meeting_sessions` and `memory/decisions/decisions.md`.

5. **Intelligent Model Router & CLI Adapters (`core/model_router.py`, `core/model_gateway.py`, `providers/cli_oauth_adapter.py`):**
   - Classifies task domain (coding, architecture reasoning, research, financial analysis, document analysis, general), scores registered models by capability/context/cost/cooldown, trims overflowing message history, and falls back across providers/models on rate limits or transient failures.
   - Integrates `ClaudeCodeCLIProvider`, `GeminiCLIProvider`, and dynamic `OpenAICompatibleProvider` instances.

6. **Autonomous AI Discovery, Testing & Scheduler (`core/ai_discovery.py`, `core/scheduler.py`):**
   - Indexes OpenRouter `:free` models and discovers external free APIs.
   - `AITestingAgent` validates endpoint reachability, authentication behaviour, inference completion, latency, basic reliability, and tool-calling support before tier-gated integration (Tier-1 auto-registered on `openrouter`, Tier-2 external providers staged in `discovered_providers` for owner `/approve <id>`).
   - `BackgroundScheduler` executes registered maintenance/discovery jobs within `daily_background_token_budget`.

7. **Telegram Bot Factory (`integrations/bot_factory.py`):**
   - Guides `@BotFather` creation (`/bots create <role>`), deletes sensitive token messages immediately on `/bots register`, stores encrypted tokens in SQLite vault (`secrets.py`), runs sub-bot polling loops tied to `Orchestrator`, and supports discovery forwarding toggles.

8. **Security Audit Chain & Budget Watchdog (`core/security_audit.py`):**
   - SHA-256 hash-chained `security_audit_log` table verifying integrity across reboots (`/audit verify`, `/audit recent`, `/audit watchdog`), project/daily token budget monitoring, and Rust `cortex_guard` hot-path acceleration inside `SecretManager.redact()`.

9. **Tiered Self-Improvement Engine (`core/self_improvement.py`):**
   - **Tier 1 (`propose_new_skill`):** Validates prompt-injection safety and installs `SKILL.md` skills dynamically.
   - **Tier 2 (`propose_python_tool`):** Scans Python AST against banned imports/calls/dunders, executes inline unit tests in `PythonRunner` sandbox, and stages owner `/approve` before binding into `tool_registry` (`generated_tools`).

10. **Simular Box Visual Delivery & Pre-Submit Approval Gates (`integrations/box_mcp.py`):**
    - Extracts base64 screenshot PNG/JPEG payloads returned from Box MCP into `generated_dir` and delivers them directly via Telegram `reply_photo`; pauses high-risk form/checkout/publish Box actions behind explicit owner `/approve`.

11. **Content, Media & Social Studio (`core/content_studio.py`):**
    - Manages platform drafts (`content_queue`), renders visual PNG bar charts (`render_bar_chart`), and queues posts for `/approve` before connector publishing or formatted export (`/content`).
