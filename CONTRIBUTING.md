# Contributing to Personal Multi-Agent AI OS

Contributions, bug reports, new Teams of Experts, and skill improvements are welcome.

## Local Development Setup

```bash
git clone https://github.com/agaboo1981/multi_agent_bot.git
cd multi_agent_bot
python -m venv .venv
# Linux / macOS: source .venv/bin/activate
# Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
cp .env.example .env
```

Optional polyglot runtimes:
- **Rust (`rust_core`)**: `cargo build --release --manifest-path rust_core/Cargo.toml`
- **Node.js (`node_worker`)**: `node node_worker/probe_worker.mjs --mode health`

## Running Verification Checks

Always run the offline test suite and bytecode check before opening a Pull Request:

```bash
python -m compileall -q multi_agent_system
pytest multi_agent_system/tests -k "not live" -q
```

If you modify `rust_core/` or `node_worker/`:

```bash
cargo check --manifest-path rust_core/Cargo.toml
cargo test --manifest-path rust_core/Cargo.toml
node node_worker/probe_worker.mjs --mode health
```

## Adding a Custom Team of Experts

Expert Team packages live in `multi_agent_system/core/expert_teams.py` or on disk under `<PMAS_DATA_DIR>/expert_teams/<team-id>/`:
1. Use kebab-case `team_id` and a prefixed `lead_agent_id` (never generic `team-lead`).
2. Provide a valid `category_id` from `VALID_CATEGORY_IDS`, 3 `tags`, and 3 `quick_prompts` (matching `default_init_prompt`).
3. Ensure workflows follow Hub-and-Spoke rules (Lead is never spawned inside a workflow phase; `input_from_phases` only references earlier phases).
4. Validate with `validate_expert_team_package(pkg)` and include unit tests.

## Pull Request Checklist

- Never commit `.env`, API keys, tokens, or `.sqlite3` database files.
- Keep functions focused and add tests for new features or bug fixes.
- Ensure CI (`python-tests`, `rust-core`, `node-worker`, `repo-hygiene`) passes cleanly.
