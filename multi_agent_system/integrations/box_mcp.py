"""Simular Box cloud computer integration over remote Streamable HTTP MCP.

Supports:
1. Personal Access Key authentication (BOX_TOKEN=cb_...) — recommended for Google Colab / headless.
2. OAuth 2.0 + PKCE dynamic client registration flow against https://mcp.box.simular.ai
   with Drive-persisted token storage for environments without a local callback server.
3. Dynamic tool discovery (never hardcoding assumed tool names).
4. Shared single-connection session with task-level mutual-exclusion locking.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import parse_qs, urlencode, urlparse

import httpx
from mcp.client.auth import PKCEParameters, TokenStorage
from mcp.shared.auth import OAuthClientInformationFull, OAuthToken

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.integrations.mcp_manager import MCPManager, MCPToolInfo

logger = logging.getLogger(__name__)

BOX_SERVER_NAME = "box"
BOX_MCP_ENDPOINT = "https://mcp.box.simular.ai/mcp"
BOX_OAUTH_METADATA_URL = "https://mcp.box.simular.ai/.well-known/oauth-authorization-server"
BOX_PROTECTED_RESOURCE_URL = "https://mcp.box.simular.ai/.well-known/oauth-protected-resource/mcp"
BOX_ACCESS_KEYS_URL = "https://box.simular.ai/access"


class DriveOAuthTokenStorage(TokenStorage):
    """Persists MCP OAuth client registration and tokens to Google Drive JSON."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def _read(self) -> dict[str, Any]:
        if not self.path.exists():
            return {}
        try:
            return json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def _write(self, data: dict[str, Any]) -> None:
        self.path.write_text(json.dumps(data, indent=2), encoding="utf-8")

    async def get_tokens(self) -> OAuthToken | None:
        data = self._read().get("tokens")
        return OAuthToken.model_validate(data) if data else None

    async def set_tokens(self, tokens: OAuthToken) -> None:
        store = self._read()
        store["tokens"] = tokens.model_dump(mode="json")
        self._write(store)

    async def get_client_info(self) -> OAuthClientInformationFull | None:
        data = self._read().get("client_info")
        return OAuthClientInformationFull.model_validate(data) if data else None

    async def set_client_info(self, client_info: OAuthClientInformationFull) -> None:
        store = self._read()
        store["client_info"] = client_info.model_dump(mode="json")
        self._write(store)


@dataclass
class PendingPKCEFlow:
    """State held while awaiting user browser sign-in & callback URL paste in Colab/Telegram."""

    authorization_url: str
    redirect_uri: str
    state: str
    pkce: PKCEParameters
    client_id: str
    token_endpoint: str
    created_at: float


class BoxMCPIntegration:
    """Shared Simular Box cloud computer client with task-level locking."""

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager,
        mcp_manager: MCPManager,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.mcp_manager = mcp_manager
        self.token_storage = DriveOAuthTokenStorage(settings.box_oauth_tokens_path)
        self._box_lock = asyncio.Lock()
        self._lock_owner_task: str | None = None
        self._lock_owner_agent: str | None = None
        self._pending_oauth: PendingPKCEFlow | None = None

    def auth_mode(self) -> str:
        """Report which authentication mechanism is currently available."""
        if self.secrets.has("BOX_TOKEN"):
            return "personal_access_key"
        if self.settings.box_oauth_tokens_path.exists():
            return "oauth_cached_token"
        return "unauthenticated"

    async def probe_oauth_discovery(self) -> dict[str, Any]:
        """Verify live reachability of Simular Box's OAuth protected resource & server metadata."""
        async with httpx.AsyncClient(timeout=15.0) as client:
            res_meta = await client.get(BOX_PROTECTED_RESOURCE_URL)
            auth_meta = await client.get(BOX_OAUTH_METADATA_URL)
            return {
                "protected_resource_status": res_meta.status_code,
                "protected_resource": res_meta.json() if res_meta.status_code == 200 else {},
                "auth_server_status": auth_meta.status_code,
                "auth_server": auth_meta.json() if auth_meta.status_code == 200 else {},
            }

    async def start_manual_oauth_flow(
        self,
        redirect_uri: str = "http://localhost:8765/callback",
    ) -> PendingPKCEFlow:
        """Initiate OAuth 2.0 Dynamic Client Registration + PKCE for Colab/Telegram users.

        Because Google Colab containers cannot bind a localhost port directly reachable
        from the user's personal browser, this generates the Simular authorization URL
        for the user to open personally, approve, and paste back the resulting callback URL
        (or `?code=...` parameter) into `complete_manual_oauth_flow()`.
        """
        async with httpx.AsyncClient(timeout=20.0) as client:
            meta_resp = await client.get(BOX_OAUTH_METADATA_URL)
            meta_resp.raise_for_status()
            meta = meta_resp.json()

            client_info = await self.token_storage.get_client_info()
            if client_info is None:
                reg_resp = await client.post(
                    meta["registration_endpoint"],
                    json={
                        "client_name": "PersonalMultiAgentOS-Colab",
                        "redirect_uris": [redirect_uri],
                        "grant_types": ["authorization_code", "refresh_token"],
                        "response_types": ["code"],
                        "token_endpoint_auth_method": "none",
                        "scope": "boxes connect",
                    },
                )
                reg_resp.raise_for_status()
                client_info = OAuthClientInformationFull.model_validate(reg_resp.json())
                await self.token_storage.set_client_info(client_info)

        pkce = PKCEParameters.generate()
        state = f"box_{int(time.time())}"
        query = urlencode(
            {
                "response_type": "code",
                "client_id": client_info.client_id,
                "redirect_uri": redirect_uri,
                "scope": "boxes connect",
                "state": state,
                "code_challenge": pkce.code_challenge,
                "code_challenge_method": "S256",
                "resource": self.settings.box_mcp_url,
            }
        )
        auth_url = f"{meta['authorization_endpoint']}?{query}"
        flow = PendingPKCEFlow(
            authorization_url=auth_url,
            redirect_uri=redirect_uri,
            state=state,
            pkce=pkce,
            client_id=client_info.client_id,
            token_endpoint=meta["token_endpoint"],
            created_at=time.time(),
        )
        self._pending_oauth = flow
        return flow

    async def complete_manual_oauth_flow(self, callback_url_or_code: str) -> OAuthToken:
        """Exchange the user-pasted OAuth callback URL or authorization code for tokens."""
        if self._pending_oauth is None:
            raise RuntimeError("No pending Box OAuth flow. Call start_manual_oauth_flow() first.")
        flow = self._pending_oauth
        raw = callback_url_or_code.strip()
        if raw.startswith("http"):
            parsed = urlparse(raw)
            qs = parse_qs(parsed.query)
            if "error" in qs:
                raise RuntimeError(f"OAuth authorization error: {qs['error'][0]}")
            code = qs.get("code", [""])[0]
            returned_state = qs.get("state", [None])[0]
            if returned_state and returned_state != flow.state:
                raise RuntimeError("OAuth state mismatch; aborting token exchange.")
        else:
            code = raw

        if not code:
            raise ValueError("Authorization code could not be parsed from callback input.")

        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(
                flow.token_endpoint,
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": flow.redirect_uri,
                    "client_id": flow.client_id,
                    "code_verifier": flow.pkce.code_verifier,
                    "resource": self.settings.box_mcp_url,
                },
            )
            resp.raise_for_status()
            token = OAuthToken.model_validate(resp.json())

        await self.token_storage.set_tokens(token)
        self.secrets.set_runtime_secret("BOX_OAUTH_ACCESS_TOKEN", token.access_token)
        self._pending_oauth = None
        return token

    async def _refresh_oauth_token(self, refresh_token: str) -> OAuthToken | None:
        """Attempt OAuth refresh_token grant and persist updated tokens to Drive."""
        client_info = await self.token_storage.get_client_info()
        if not client_info or not refresh_token:
            return None
        try:
            async with httpx.AsyncClient(timeout=20.0) as client:
                meta_resp = await client.get(BOX_OAUTH_METADATA_URL)
                meta_resp.raise_for_status()
                token_endpoint = meta_resp.json()["token_endpoint"]
                resp = await client.post(
                    token_endpoint,
                    data={
                        "grant_type": "refresh_token",
                        "refresh_token": refresh_token,
                        "client_id": client_info.client_id,
                        "resource": self.settings.box_mcp_url,
                    },
                )
                resp.raise_for_status()
                new_token = OAuthToken.model_validate(resp.json())
            await self.token_storage.set_tokens(new_token)
            self.secrets.set_runtime_secret("BOX_OAUTH_ACCESS_TOKEN", new_token.access_token)
            return new_token
        except Exception as exc:
            logger.warning("Box OAuth token refresh failed: %s", exc)
            return None

    async def connect(self) -> tuple[bool, str]:
        """Connect the shared Simular Box MCP client using BOX_TOKEN or cached OAuth tokens."""
        box_token = self.secrets.get("BOX_TOKEN")
        if box_token:
            return await self.mcp_manager.connect_server(
                BOX_SERVER_NAME,
                extra_headers={"Authorization": f"Bearer {box_token}"},
            )

        cached_tokens = await self.token_storage.get_tokens()
        if cached_tokens and cached_tokens.access_token:
            self.secrets.set_runtime_secret(
                "BOX_OAUTH_ACCESS_TOKEN", cached_tokens.access_token
            )
            ok, msg = await self.mcp_manager.connect_server(
                BOX_SERVER_NAME,
                extra_headers={"Authorization": f"Bearer {cached_tokens.access_token}"},
            )
            if ok:
                return ok, msg

            # If cached access_token failed (e.g., expired), try refresh_token once
            if cached_tokens.refresh_token:
                refreshed = await self._refresh_oauth_token(cached_tokens.refresh_token)
                if refreshed and refreshed.access_token:
                    return await self.mcp_manager.connect_server(
                        BOX_SERVER_NAME,
                        extra_headers={"Authorization": f"Bearer {refreshed.access_token}"},
                    )
            return ok, msg

        return (
            False,
            f"Simular Box not authenticated. Set BOX_TOKEN from {BOX_ACCESS_KEYS_URL} "
            "or complete the interactive OAuth flow.",
        )

    def is_connected(self) -> bool:
        state = self.mcp_manager.servers.get(BOX_SERVER_NAME)
        return bool(state and state.connected)

    def get_discovered_tools(self) -> list[MCPToolInfo]:
        state = self.mcp_manager.servers.get(BOX_SERVER_NAME)
        if not state:
            return []
        return list(state.tools.values())

    def status_dict(self) -> dict[str, Any]:
        state = self.mcp_manager.servers.get(BOX_SERVER_NAME)
        return {
            "connected": bool(state and state.connected),
            "auth_mode": self.auth_mode(),
            "status": state.status_message if state else "Not registered",
            "discovered_tools": sorted(state.tools.keys()) if state else [],
            "locked": self._box_lock.locked(),
            "lock_owner_task": self._lock_owner_task,
            "lock_owner_agent": self._lock_owner_agent,
        }

    @asynccontextmanager
    async def acquire_computer_lock(
        self, task_id: str, agent_name: str, timeout: float = 60.0
    ) -> AsyncIterator[None]:
        """Task-level exclusive lock preventing concurrent agents from colliding on Box."""
        acquired = False
        try:
            await asyncio.wait_for(self._box_lock.acquire(), timeout=timeout)
            acquired = True
            self._lock_owner_task = task_id
            self._lock_owner_agent = agent_name.lower()
            yield
        finally:
            if acquired:
                self._lock_owner_task = None
                self._lock_owner_agent = None
                self._box_lock.release()

    @staticmethod
    def is_high_risk_box_action(tool_name: str, arguments: dict[str, Any] | None = None) -> bool:
        """Detect Box actions that submit forms, send messages, pay/checkout, or enter credentials."""
        tname = (tool_name or "").lower()
        args_blob = json.dumps(arguments or {}, default=str).lower()
        high_risk_verbs = (
            "submit",
            "checkout",
            "purchase",
            "pay",
            "buy",
            "delete",
            "remove",
            "send",
            "publish",
            "post",
            "login",
            "signin",
            "sign_in",
            "transfer",
        )
        if any(v in tname for v in high_risk_verbs):
            return True
        if any(v in args_blob for v in ("password", "credit_card", "cvv", "submit", "confirm purchase", "checkout")):
            return True
        return False

    @staticmethod
    def extract_and_save_images(
        tool_result: dict[str, Any],
        output_dir: Path,
        prefix: str = "box_shot",
    ) -> list[Path]:
        """Extract base64 PNG/JPEG image payloads returned by Box MCP and persist them to Drive."""
        output_dir.mkdir(parents=True, exist_ok=True)
        saved: list[Path] = []
        raw_images = list(tool_result.get("images") or [])
        text_out = str(tool_result.get("output") or "")
        for m in re.finditer(r"data:(image/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)", text_out):
            raw_images.append({"mime": m.group(1), "data": m.group(2)})

        for idx, img in enumerate(raw_images[:5], start=1):
            b64_data = str(img.get("data") or "").strip()
            if not b64_data:
                continue
            mime = str(img.get("mime") or "image/png").lower()
            ext = "jpg" if "jpeg" in mime or "jpg" in mime else "png"
            try:
                raw_bytes = base64.b64decode(b64_data, validate=False)
                if not raw_bytes:
                    continue
                fname = f"{prefix}_{uuid.uuid4().hex[:8]}_{idx}.{ext}"
                out_path = output_dir / fname
                out_path.write_bytes(raw_bytes)
                saved.append(out_path)
            except Exception as exc:
                logger.warning("Failed decoding Box image payload: %s", exc)
        return saved

    async def invoke_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        task_id: str,
        agent_name: str,
    ) -> dict[str, Any]:
        """Safely invoke a dynamically discovered Box MCP tool under task-level lock."""
        if not self.is_connected():
            ok, msg = await self.connect()
            if not ok:
                raise RuntimeError(f"Simular Box is unavailable: {msg}")

        async with self.acquire_computer_lock(task_id=task_id, agent_name=agent_name):
            result = await self.mcp_manager.call_tool(
                server_name=BOX_SERVER_NAME,
                tool_name=tool_name,
                arguments=arguments,
                reconnect_on_error=True,
            )
            saved_imgs = self.extract_and_save_images(
                result, output_dir=self.settings.generated_dir, prefix=f"box_{tool_name}"
            )
            if saved_imgs:
                result["image_paths"] = [str(p) for p in saved_imgs]
            return result
