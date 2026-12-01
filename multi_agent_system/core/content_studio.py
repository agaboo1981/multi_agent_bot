"""Content, Media & Approval-Gated Social Publishing Studio."""

from __future__ import annotations

import json
import re
import struct
import uuid
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.core.security_audit import SecurityAuditLogger
from multi_agent_system.integrations.connectors import ConnectorManager
from multi_agent_system.memory.database import DatabaseManager


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _render_png_bar_chart_pure(data: dict[str, float], width: int = 480, height: int = 240) -> bytes:
    """Zero-dependency valid RGB PNG bar chart renderer (guaranteed fallback if matplotlib is absent)."""
    bg = (248, 250, 252)
    axis = (71, 85, 105)
    bar_rgb = (37, 99, 235)
    grid_rgb = (226, 232, 240)

    # Pixel buffer: list of RGB rows
    buf = [[bg for _ in range(width)] for _ in range(height)]

    pad_l, pad_r, pad_t, pad_b = 40, 20, 20, 30
    plot_w = width - pad_l - pad_r
    plot_h = height - pad_t - pad_b

    # Horizontal gridlines
    for frac in (0.25, 0.5, 0.75):
        gy = pad_t + int(plot_h * frac)
        for x in range(pad_l, width - pad_r):
            buf[gy][x] = grid_rgb

    # X and Y axes
    base_y = height - pad_b
    for x in range(pad_l, width - pad_r):
        buf[base_y][x] = axis
    for y in range(pad_t, base_y + 1):
        buf[y][pad_l] = axis

    items = list(data.items())[:12]
    if items:
        max_val = max(max(float(v) for _, v in items), 1e-6)
        slot_w = max(8, plot_w // len(items))
        bar_w = max(4, int(slot_w * 0.65))
        for idx, (_, raw_v) in enumerate(items):
            val = max(0.0, float(raw_v))
            bar_h = int((val / max_val) * (plot_h - 4))
            x0 = pad_l + idx * slot_w + (slot_w - bar_w) // 2
            x1 = min(width - pad_r - 1, x0 + bar_w)
            y0 = max(pad_t, base_y - bar_h)
            for y in range(y0, base_y):
                for x in range(x0, x1):
                    buf[y][x] = bar_rgb

    raw_scanlines = bytearray()
    for row in buf:
        raw_scanlines.append(0)  # filter type 0
        for r, g, b in row:
            raw_scanlines.extend((r, g, b))

    def _chunk(ctype: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
        return struct.pack("!I", len(payload)) + ctype + payload + struct.pack("!I", crc)

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(raw_scanlines), level=6)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


class ContentStudio:
    """Manages content drafts, visual chart rendering, and approval-gated social publishing."""

    def __init__(
        self,
        settings: SystemSettings,
        db: DatabaseManager,
        permissions: PermissionManager,
        connectors: ConnectorManager,
        audit: SecurityAuditLogger,
    ) -> None:
        self.settings = settings
        self.db = db
        self.permissions = permissions
        self.connectors = connectors
        self.audit = audit

    def create_draft(
        self,
        platform: str,
        title: str,
        body: str,
        media_paths: list[str] | None = None,
        connector_name: str = "",
        scheduled_for: str | None = None,
    ) -> dict[str, Any]:
        draft_id = f"draft_{uuid.uuid4().hex[:8]}"
        now = _now_iso()
        clean_plat = re.sub(r"[^a-zA-Z0-9_-]+", "_", (platform or "general").strip().lower())
        safe_title = self.audit.secrets.redact(title.strip())
        safe_body = self.audit.secrets.redact(body.strip())
        self.db.execute(
            """
            INSERT INTO content_queue (
                draft_id, platform, title, body, media_paths_json, connector_name,
                status, scheduled_for, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)
            """,
            (
                draft_id,
                clean_plat,
                safe_title,
                safe_body,
                json.dumps(media_paths or []),
                connector_name.strip().lower(),
                scheduled_for,
                now,
                now,
            ),
        )
        return {
            "draft_id": draft_id,
            "platform": clean_plat,
            "title": safe_title,
            "body": safe_body,
            "media_paths": media_paths or [],
            "status": "draft",
        }

    def list_drafts(self, status: str | None = None, limit: int = 15) -> list[dict[str, Any]]:
        if status:
            return self.db.fetchall(
                "SELECT * FROM content_queue WHERE status = ? ORDER BY updated_at DESC LIMIT ?",
                (status, limit),
            )
        return self.db.fetchall(
            "SELECT * FROM content_queue ORDER BY updated_at DESC LIMIT ?",
            (limit,),
        )

    def render_bar_chart(self, title: str, data: dict[str, float]) -> Path:
        """Render a PNG bar chart into generated_dir using matplotlib if available or pure-Python PNG."""
        self.settings.generated_dir.mkdir(parents=True, exist_ok=True)
        slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", title.strip().lower()).strip("_")[:40] or "chart"
        out_path = self.settings.generated_dir / f"{slug}_{uuid.uuid4().hex[:6]}.png"

        try:
            import matplotlib

            matplotlib.use("Agg")
            import matplotlib.pyplot as plt

            fig, ax = plt.subplots(figsize=(7, 4), dpi=120)
            labels = list(data.keys())
            values = [float(data[k]) for k in labels]
            ax.bar(labels, values, color="#2563eb")
            ax.set_title(title)
            ax.tick_params(axis="x", rotation=25)
            fig.tight_layout()
            fig.savefig(out_path)
            plt.close(fig)
            return out_path
        except Exception:
            out_path.write_bytes(_render_png_bar_chart_pure(data))
            return out_path

    def queue_for_approval(self, draft_id: str, connector_name: str = "") -> Any:
        row = self.db.fetchone("SELECT * FROM content_queue WHERE draft_id = ?", (draft_id,))
        if not row:
            raise ValueError(f"Draft '{draft_id}' not found.")
        conn_name = (connector_name or row["connector_name"] or "").strip().lower()
        req = self.permissions.create_approval_request(
            task_id="content_publish",
            agent_name="content_studio",
            operation_type="publish_content",
            description=(
                f"Publish `{row['platform']}` content draft `{draft_id}` ('{row['title'][:80]}')"
                + (f" via connector `{conn_name}`" if conn_name else " (export ready-to-post)")
            ),
            payload={"draft_id": draft_id, "connector_name": conn_name},
        )
        self.db.execute(
            "UPDATE content_queue SET status='pending_approval', connector_name=?, approval_id=?, updated_at=? WHERE draft_id=?",
            (conn_name, req.approval_id, _now_iso(), draft_id),
        )
        self.audit.log_event(
            event_type="content_queued_for_approval",
            actor="content_studio",
            severity="info",
            details={"draft_id": draft_id, "platform": row["platform"], "approval_id": req.approval_id},
        )
        return req

    async def publish_approved_draft(self, draft_id: str) -> tuple[bool, str]:
        row = self.db.fetchone("SELECT * FROM content_queue WHERE draft_id = ?", (draft_id,))
        if not row:
            return False, f"Draft '{draft_id}' not found."
        conn_name = (row["connector_name"] or "").strip().lower()
        if conn_name and conn_name in self.connectors.connectors:
            res = await self.connectors.call_connector(
                conn_name,
                method="POST",
                json_body={
                    "platform": row["platform"],
                    "title": row["title"],
                    "body": row["body"],
                    "media_paths": json.loads(row["media_paths_json"] or "[]"),
                },
            )
            self.db.execute(
                "UPDATE content_queue SET status='published', updated_at=? WHERE draft_id=?",
                (_now_iso(), draft_id),
            )
            self.audit.log_event(
                event_type="content_published_via_connector",
                actor="owner_approval",
                severity="info",
                details={"draft_id": draft_id, "connector": conn_name, "status": res.get("status_code")},
            )
            return True, f"Published draft `{draft_id}` via connector `{conn_name}` (HTTP {res.get('status_code')})."

        self.db.execute(
            "UPDATE content_queue SET status='approved_ready_to_post', updated_at=? WHERE draft_id=?",
            (_now_iso(), draft_id),
        )
        self.audit.log_event(
            event_type="content_approved_manual_export",
            actor="owner_approval",
            severity="info",
            details={"draft_id": draft_id, "platform": row["platform"]},
        )
        return (
            True,
            f"Draft `{draft_id}` approved and marked ready to post ({row['platform']}):\n\n"
            f"**{row['title']}**\n{row['body']}",
        )

    def reject_draft(self, draft_id: str) -> None:
        self.db.execute(
            "UPDATE content_queue SET status='rejected', updated_at=? WHERE draft_id=?",
            (_now_iso(), draft_id),
        )
