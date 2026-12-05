# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- xAI Grok is now the default model route: `grok-4.7` via the xAI API (`https://api.x.ai/v1`) when `XAI_API_KEY` is set, with fallback to Caffeine, OpenRouter, and Gemini when the key is absent. Adds an OpenAI-compatible Chat Completions provider (`multi_agent_system/providers/xai.py`), `grok-4.7` registration, a 300s xAI request timeout, and `XAI_API_KEY` secret redaction.
- **Web Development Department v2**: nine specialists (product, project, business analysis, UI/UX, frontend, backend, QA, DevOps, SEO) under the existing coordinator, with the independent QA reviewer preserved as the quality gate. Adds deterministic tiered activation, forward-only delegation DAG, bounded structured meetings with evidence-based disagreement resolution, persisted checkpoints with `POST /api/v1/tasks/:taskId/resume`, recovery retries, and a verification gate (`WEB_DEV_TEAM_V2_ENABLED`, default off).
- Pinned, hash-verified vendored Agent Skills (`multi_agent_system/skills/vendor_sync.py`, `MANIFEST.json`) for Superpowers, Anthropic, Supabase, SEO Skills, Playwright CLI, and the UI/UX Pro Max design catalog, plus a read-only `ui_ux_catalog_search` tool.
- WorkBuddy-inspired **Teams of Experts** subsystem (`multi_agent_system/core/expert_teams.py`) with 5 built-in teams (`software-company`, `deep-research-team`, `product-strategy-team`, `investment-analysis-team`, `security-audit-team`), strict package validation, `.codebuddy-plugin/plugin.json` + `agents/*.md` disk export/import, Hub-and-Spoke SOP workflows (`parallel` and `serial` phases), single-agent fast-path routing, and `/experts` Telegram command.
- Clean milestone-only Telegram chat UI (`telegram_renderer.py`, `telegram.py`): removed expandable chain-of-thought dropdowns, removed sources/URLs, stripped code snippet boxes from conversational replies, and prevented quoting the user's question while preparing responses.
- Professional GitHub repository infrastructure: `LICENSE`, `pyproject.toml`, `Dockerfile`, `.dockerignore`, `.editorconfig`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, GitHub Actions CI/CD (`ci.yml`, `release.yml`), Dependabot, and Issue/PR templates.

## [1.0.0] - 2026-12-01

### Added
- Central `Orchestrator` and `ManagerAgent` with dynamic specialist creation (`AgentFactory`, `AgentRegistry`), `CollaborationEngine` peer meetings, and `TaskManager`.
- Unified `ModelGateway` supporting OpenRouter, Google Gemini, Caffeine, and CLI OAuth adapters with explicit fallback reporting.
- Persistent SQLite WAL + Cortex Markdown/FTS5 memory (`DatabaseManager`, `CortexMemoryEngine`, `CloudStateSync`).
- Polyglot Rust (`rust_core` `cortex_guard`) and Node.js (`node_worker` `probe_worker.mjs`) acceleration bridges.
- Universal `MCPManager`, Simular Box integration, REST/Webhook `ConnectorManager`, `ContentStudio`, `AIDiscoveryService`, `SelfImprovementEngine`, and `SecurityAuditLogger`.
- Owner-locked Telegram Control Centre (`TelegramControlCentre`).
