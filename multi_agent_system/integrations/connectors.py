"""Direct REST, OAuth-Bearer, and Webhook Connector Hub (GitHub, Notion, Slack, Airtable, Google, Custom)."""

from __future__ import annotations

import json
import logging
import re
from typing import Any

import httpx
from pydantic import BaseModel, Field

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.permissions import PermissionManager

logger = logging.getLogger(__name__)


class ConnectorConfig(BaseModel):
    """Persistent non-secret connector definition."""

    name: str
    kind: str = "rest"  # github | notion | slack | airtable | google_workspace | webhook | rest
    base_url: str
    auth_secret_key: str | None = None
    auth_scheme: str = "Bearer"  # Bearer | header:<HeaderName> | none
    default_headers: dict[str, str] = Field(default_factory=dict)
    description: str = ""
    actions: list[str] = Field(default_factory=list)


BUILTIN_CONNECTORS: list[ConnectorConfig] = [
    ConnectorConfig(
        name="github",
        kind="github",
        base_url="https://api.github.com",
        auth_secret_key="GITHUB_TOKEN",
        auth_scheme="Bearer",
        default_headers={"Accept": "application/vnd.github+json"},
        description="GitHub REST API (search repos, read files, list issues/PRs, create issue).",
        actions=["get_user", "list_repos", "search_repos", "list_issues", "get_file", "create_issue"],
    ),
    ConnectorConfig(
        name="notion",
        kind="notion",
        base_url="https://api.notion.com/v1",
        auth_secret_key="NOTION_API_KEY",
        auth_scheme="Bearer",
        default_headers={"Notion-Version": "2022-06-28"},
        description="Notion API (search pages/databases, read page, append block).",
        actions=["search", "get_page", "get_block_children"],
    ),
    ConnectorConfig(
        name="slack",
        kind="slack",
        base_url="https://slack.com/api",
        auth_secret_key="SLACK_BOT_TOKEN",
        auth_scheme="Bearer",
        description="Slack Web API (list channels, read history, post message).",
        actions=["list_channels", "post_message", "channel_history"],
    ),
    ConnectorConfig(
        name="airtable",
        kind="airtable",
        base_url="https://api.airtable.com/v0",
        auth_secret_key="AIRTABLE_API_KEY",
        auth_scheme="Bearer",
        description="Airtable REST API (list bases, list records, create record).",
        actions=["list_bases", "list_records", "create_record"],
    ),
    ConnectorConfig(
        name="google_workspace",
        kind="google_workspace",
        base_url="https://www.googleapis.com",
        auth_secret_key="GOOGLE_ACCESS_TOKEN",
        auth_scheme="Bearer",
        description="Google Workspace REST API (Drive files, Gmail messages, Calendar events via OAuth token).",
        actions=["drive_list", "gmail_list", "calendar_events"],
    ),
]


class ConnectorManager:
    """Manages lightweight API & webhook connectors backed by SecretManager + Drive JSON."""

    def __init__(self, settings: SystemSettings, secrets: SecretManager) -> None:
        self.settings = settings
        self.secrets = secrets
        self.connectors: dict[str, ConnectorConfig] = {}
        self._load_or_seed()

    def _load_or_seed(self) -> None:
        for c in BUILTIN_CONNECTORS:
            self.connectors[c.name] = c
        path = self.settings.connectors_config_path
        if path.exists():
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
                for item in raw.get("connectors", []):
                    cfg = ConnectorConfig.model_validate(item)
                    self.connectors[cfg.name.lower()] = cfg
            except Exception as exc:
                logger.warning("Failed loading connectors.json: %s", exc)
        else:
            self.save()

    def save(self) -> None:
        self.settings.ensure_directories()
        payload = {"connectors": [c.model_dump() for c in self.connectors.values()]}
        self.settings.connectors_config_path.write_text(
            json.dumps(payload, indent=2), encoding="utf-8"
        )

    def register_connector(self, cfg: ConnectorConfig) -> ConnectorConfig:
        clean_name = re.sub(r"[^a-zA-Z0-9_-]+", "_", cfg.name.strip().lower()).strip("_")
        if not clean_name:
            raise ValueError("Invalid connector name.")
        cfg.name = clean_name
        self.connectors[clean_name] = cfg
        self.save()
        return cfg

    def list_connectors(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for name, cfg in sorted(self.connectors.items()):
            has_auth = (
                True
                if not cfg.auth_secret_key
                else self.secrets.has(cfg.auth_secret_key)
            )
            out.append(
                {
                    "name": name,
                    "kind": cfg.kind,
                    "base_url": cfg.base_url,
                    "auth_secret_key": cfg.auth_secret_key,
                    "configured": has_auth,
                    "actions": cfg.actions,
                    "description": cfg.description,
                }
            )
        return out

    def _build_headers(self, cfg: ConnectorConfig) -> dict[str, str]:
        headers = dict(cfg.default_headers)
        if cfg.auth_secret_key:
            secret = self.secrets.get(cfg.auth_secret_key)
            if not secret:
                raise RuntimeError(
                    f"Connector '{cfg.name}' requires secret '{cfg.auth_secret_key}'. "
                    f"Set it via `/connectors auth {cfg.auth_secret_key} <value>`."
                )
            if cfg.auth_scheme == "Bearer":
                headers["Authorization"] = f"Bearer {secret}"
            elif cfg.auth_scheme.startswith("header:"):
                hname = cfg.auth_scheme.split(":", 1)[1].strip()
                headers[hname] = secret
        return headers

    async def call_connector(
        self,
        connector_name: str,
        action: str,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Execute a connector action or generic REST request (method/path/json/query)."""
        key = connector_name.strip().lower()
        if key not in self.connectors:
            raise ValueError(
                f"Unknown connector '{connector_name}'. Available: {', '.join(sorted(self.connectors))}"
            )
        cfg = self.connectors[key]
        args = params or {}
        headers = self._build_headers(cfg)

        method, url, json_body, query_params = self._resolve_request(cfg, action, args)

        async with httpx.AsyncClient(timeout=25.0) as client:
            resp = await client.request(
                method=method,
                url=url,
                headers=headers,
                params=query_params or None,
                json=json_body,
            )
            text = self.secrets.redact(resp.text[:12000])
            wrapped = PermissionManager.wrap_untrusted_data(
                f"connector:{cfg.name}:{action}", text
            )
            return {
                "connector": cfg.name,
                "action": action,
                "status_code": resp.status_code,
                "ok": resp.status_code < 400,
                "output": wrapped,
            }

    @staticmethod
    def _resolve_request(
        cfg: ConnectorConfig, action: str, args: dict[str, Any]
    ) -> tuple[str, str, Any, dict[str, Any]]:
        base = cfg.base_url.rstrip("/")
        act = action.strip().lower()

        if cfg.kind == "github":
            if act == "get_user":
                return "GET", f"{base}/user", None, {}
            if act == "list_repos":
                return "GET", f"{base}/user/repos", None, {"per_page": args.get("limit", 15)}
            if act == "search_repos":
                return "GET", f"{base}/search/repositories", None, {"q": args.get("query", ""), "per_page": args.get("limit", 10)}
            if act == "list_issues":
                owner, repo = args["owner"], args["repo"]
                return "GET", f"{base}/repos/{owner}/{repo}/issues", None, {"state": args.get("state", "open")}
            if act == "get_file":
                owner, repo, path = args["owner"], args["repo"], args["path"].lstrip("/")
                return "GET", f"{base}/repos/{owner}/{repo}/contents/{path}", None, {}
            if act == "create_issue":
                owner, repo = args["owner"], args["repo"]
                return "POST", f"{base}/repos/{owner}/{repo}/issues", {"title": args["title"], "body": args.get("body", "")}, {}

        elif cfg.kind == "notion":
            if act == "search":
                return "POST", f"{base}/search", {"query": args.get("query", "")}, {}
            if act == "get_page":
                return "GET", f"{base}/pages/{args['page_id']}", None, {}
            if act == "get_block_children":
                return "GET", f"{base}/blocks/{args['block_id']}/children", None, {}

        elif cfg.kind == "slack":
            if act == "list_channels":
                return "GET", f"{base}/conversations.list", None, {"limit": args.get("limit", 25)}
            if act == "post_message":
                return "POST", f"{base}/chat.postMessage", {"channel": args["channel"], "text": args["text"]}, {}
            if act == "channel_history":
                return "GET", f"{base}/conversations.history", None, {"channel": args["channel"], "limit": args.get("limit", 15)}

        elif cfg.kind == "airtable":
            if act == "list_bases":
                return "GET", f"{base}/meta/bases", None, {}
            if act == "list_records":
                return "GET", f"{base}/{args['base_id']}/{args['table']}", None, {"maxRecords": args.get("limit", 20)}
            if act == "create_record":
                return "POST", f"{base}/{args['base_id']}/{args['table']}", {"fields": args.get("fields", {})}, {}

        elif cfg.kind == "google_workspace":
            if act == "drive_list":
                return "GET", f"{base}/drive/v3/files", None, {"pageSize": args.get("limit", 15)}
            if act == "gmail_list":
                return "GET", f"{base}/gmail/v1/users/me/messages", None, {"maxResults": args.get("limit", 10)}
            if act == "calendar_events":
                return "GET", f"{base}/calendar/v3/calendars/primary/events", None, {"maxResults": args.get("limit", 10)}

        # Generic REST / Webhook fallback: action="request" or any HTTP method/path
        method = str(args.get("method") or ("POST" if act == "webhook" else "GET")).upper()
        path = str(args.get("path") or "").lstrip("/")
        target_url = f"{base}/{path}" if path else base
        return method, target_url, args.get("json"), dict(args.get("query") or {})
