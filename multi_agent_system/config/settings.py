"""System settings, Drive/local workspace resolution, and agent defaults."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, Field

from multi_agent_system.config.secrets import SecretManager

DEFAULT_COLAB_DRIVE_DIR = Path("/content/drive/MyDrive/PersonalMultiAgentOS")


def is_colab_environment() -> bool:
    """Return True if running inside Google Colab."""
    try:
        import google.colab  # type: ignore  # noqa: F401

        return True
    except ImportError:
        return "COLAB_RELEASE_TAG" in os.environ or "COLAB_GPU" in os.environ


def resolve_default_base_dir() -> Path:
    """Resolve persistent storage directory (Google Drive in Colab, local folder otherwise)."""
    env_dir = os.environ.get("PMAS_DATA_DIR") or os.environ.get("BASE_DATA_DIR")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    if Path("/content/drive/MyDrive").exists():
        return DEFAULT_COLAB_DRIVE_DIR
    return (Path.cwd() / "data_workspace").resolve()


class AgentModelConfig(BaseModel):
    """Per-agent model and budget configuration."""

    provider: str = "gemini"
    model: str = "gemini-2.5-flash"
    max_output_tokens: int = 2048
    temperature: float = 0.2
    max_steps: int = 6


class MCPServerConfig(BaseModel):
    """Configuration for a registered MCP server (no raw secrets stored here)."""

    name: str
    transport: str = "streamable_http"  # streamable_http | sse | stdio
    url: str | None = None
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    headers: dict[str, str] = Field(default_factory=dict)
    env_vars: dict[str, str] = Field(default_factory=dict)
    auth_secret_key: str | None = None  # SecretManager key name attached as Bearer token
    enabled: bool = True
    require_auth: bool = False
    description: str = ""


class SystemSettings(BaseModel):
    """Central system configuration persisted on Google Drive / local storage."""

    base_data_dir: Path = Field(default_factory=resolve_default_base_dir)
    telegram_owner_id: int | None = None

    # Provider endpoints & defaults
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    caffeine_base_url: str = "https://inference.caffeine.ai"
    caffeine_default_model: str = "router"
    xai_base_url: str = "https://api.x.ai/v1"
    xai_default_model: str = "grok-4.7"
    xai_request_timeout_seconds: float = 300.0
    box_mcp_url: str = "https://mcp.box.simular.ai/mcp"

    # Execution & cost limits
    request_timeout_seconds: float = 60.0
    task_timeout_seconds: float = 300.0
    max_retries: int = 2
    max_delegation_depth: int = 3
    max_agent_calls_per_task: int = 16
    max_collaboration_depth: int = 3
    max_meeting_rounds: int = 3
    max_meeting_participants: int = 5
    web_dev_team_v2_enabled: bool = False
    app_dev_team_v2_enabled: bool = False
    default_task_token_budget: int = 250000
    daily_background_token_budget: int = 15000
    auto_routing_enabled: bool = True
    max_upload_file_bytes: int = 20 * 1024 * 1024  # 20 MB
    python_exec_timeout_seconds: int = 30
    shell_exec_timeout_seconds: int = 20
    exec_output_char_limit: int = 16000
    context_history_limit: int = 14
    context_summary_trigger: int = 18

    # Provider fallback order
    provider_fallback_order: list[str] = Field(
        default_factory=lambda: ["xai", "caffeine", "openrouter", "gemini"]
    )

    # Central Manager default model config (dynamic specialists inherit/override via ModelRouter)
    agent_configs: dict[str, AgentModelConfig] = Field(
        default_factory=lambda: {
            "manager": AgentModelConfig(
                provider="xai",
                model="grok-4.7",
                max_output_tokens=3072,
                temperature=0.2,
                max_steps=10,
            ),
        }
    )

    # Directory accessors
    @property
    def db_dir(self) -> Path:
        return self.base_data_dir / "db"

    @property
    def db_path(self) -> Path:
        return self.db_dir / "system_memory.sqlite3"

    @property
    def files_dir(self) -> Path:
        return self.base_data_dir / "files"

    @property
    def uploads_dir(self) -> Path:
        return self.files_dir / "uploads"

    @property
    def generated_dir(self) -> Path:
        return self.files_dir / "generated"

    @property
    def workspaces_dir(self) -> Path:
        return self.files_dir / "workspaces"

    @property
    def config_dir(self) -> Path:
        return self.base_data_dir / "config"

    @property
    def skills_dir(self) -> Path:
        return self.base_data_dir / "skills"

    @property
    def logs_dir(self) -> Path:
        return self.base_data_dir / "logs"

    @property
    def memory_dir(self) -> Path:
        return self.base_data_dir / "memory"

    @property
    def runtime_config_path(self) -> Path:
        return self.config_dir / "runtime_config.yaml"

    @property
    def mcp_servers_config_path(self) -> Path:
        return self.config_dir / "mcp_servers.json"

    @property
    def connectors_config_path(self) -> Path:
        return self.config_dir / "connectors.json"

    @property
    def box_oauth_tokens_path(self) -> Path:
        return self.config_dir / "box_oauth_tokens.json"

    def ensure_directories(self) -> None:
        """Create isolated storage directories on Google Drive / local filesystem."""
        for path in (
            self.base_data_dir,
            self.db_dir,
            self.files_dir,
            self.uploads_dir,
            self.generated_dir,
            self.workspaces_dir,
            self.config_dir,
            self.skills_dir,
            self.logs_dir,
            self.memory_dir,
        ):
            path.mkdir(parents=True, exist_ok=True)
        (self.workspaces_dir / "manager").mkdir(parents=True, exist_ok=True)

    def agent_workspace(self, agent_name: str) -> Path:
        """Return and ensure the isolated workspace directory for an agent."""
        ws = self.workspaces_dir / agent_name.lower()
        ws.mkdir(parents=True, exist_ok=True)
        return ws

    def load_owner_id_from_secrets(self, secrets: SecretManager) -> None:
        """Populate telegram_owner_id from SecretManager if not explicitly set."""
        if self.telegram_owner_id is None:
            raw = secrets.get("TELEGRAM_OWNER_ID")
            if raw:
                try:
                    self.telegram_owner_id = int(raw)
                except ValueError as exc:
                    raise ValueError(
                        "TELEGRAM_OWNER_ID must be a numeric Telegram user ID."
                    ) from exc

    def save_runtime_config(self) -> None:
        """Persist non-secret runtime settings to YAML on Drive."""
        self.ensure_directories()
        payload: dict[str, Any] = {
            "telegram_owner_id": self.telegram_owner_id,
            "openrouter_base_url": self.openrouter_base_url,
            "caffeine_base_url": self.caffeine_base_url,
            "caffeine_default_model": self.caffeine_default_model,
            "xai_base_url": self.xai_base_url,
            "xai_default_model": self.xai_default_model,
            "xai_request_timeout_seconds": self.xai_request_timeout_seconds,
            "box_mcp_url": self.box_mcp_url,
            "request_timeout_seconds": self.request_timeout_seconds,
            "task_timeout_seconds": self.task_timeout_seconds,
            "max_retries": self.max_retries,
            "max_delegation_depth": self.max_delegation_depth,
            "max_agent_calls_per_task": self.max_agent_calls_per_task,
            "default_task_token_budget": self.default_task_token_budget,
            "provider_fallback_order": self.provider_fallback_order,
            "agent_configs": {
                k: v.model_dump() for k, v in self.agent_configs.items()
            },
        }
        self.runtime_config_path.write_text(
            yaml.safe_dump(payload, sort_keys=False), encoding="utf-8"
        )

    @classmethod
    def load_or_create(
        cls,
        base_data_dir: Path | str | None = None,
        secrets: SecretManager | None = None,
    ) -> "SystemSettings":
        """Load persisted runtime configuration if present, or initialize defaults."""
        resolved_dir = (
            Path(base_data_dir).expanduser().resolve()
            if base_data_dir is not None
            else resolve_default_base_dir()
        )
        settings = cls(base_data_dir=resolved_dir)
        settings.ensure_directories()

        if settings.runtime_config_path.exists():
            raw = yaml.safe_load(
                settings.runtime_config_path.read_text(encoding="utf-8")
            )
            if isinstance(raw, dict):
                raw["base_data_dir"] = resolved_dir
                settings = cls.model_validate(raw)
                if settings.default_task_token_budget < 200000:
                    settings.default_task_token_budget = 250000
                    settings.save_runtime_config()
                settings.ensure_directories()

        if secrets is not None:
            settings.load_owner_id_from_secrets(secrets)

        settings.ensure_default_mcp_config()
        return settings

    def ensure_default_mcp_config(self) -> list[MCPServerConfig]:
        """Ensure mcp_servers.json exists with Simular Box as the primary MCP server."""
        if not self.mcp_servers_config_path.exists():
            default_servers = [
                MCPServerConfig(
                    name="box",
                    transport="streamable_http",
                    url=self.box_mcp_url,
                    enabled=True,
                    require_auth=True,
                    description="Simular Box cloud Linux desktop (Chrome, shell, GUI, files)",
                )
            ]
            self.save_mcp_servers(default_servers)
            return default_servers
        return self.load_mcp_servers()

    def load_mcp_servers(self) -> list[MCPServerConfig]:
        """Load configured MCP servers from Drive config JSON."""
        if not self.mcp_servers_config_path.exists():
            return []
        data = json.loads(self.mcp_servers_config_path.read_text(encoding="utf-8"))
        return [MCPServerConfig.model_validate(item) for item in data.get("servers", [])]

    def save_mcp_servers(self, servers: list[MCPServerConfig]) -> None:
        """Persist configured MCP servers to Drive config JSON (without secrets)."""
        self.ensure_directories()
        payload = {"servers": [s.model_dump() for s in servers]}
        self.mcp_servers_config_path.write_text(
            json.dumps(payload, indent=2), encoding="utf-8"
        )
