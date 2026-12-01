"""Controlled multi-agent communication, virtual meetings, peer critique, and brainstorming."""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

from multi_agent_system.agents.base_agent import AgentExecutionResult, ExecutionContext
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.agent_registry import AgentRegistry
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.memory.hermes_memory import HermesMemoryEngine, slugify

VALID_MESSAGE_TYPES = {
    "INFO_REQUEST",
    "RESEARCH_FINDING",
    "PEER_CRITIQUE",
    "BRAINSTORM_PROPOSAL",
    "TASK_HANDOVER",
    "ESCALATION",
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class AgentMessage:
    message_id: str
    from_agent: str
    to_agent: str
    message_type: str
    content: str
    project_slug: str = "general"
    task_id: str | None = None
    subject: str = ""
    depth: int = 0
    reply_to_id: str | None = None
    created_at: str = ""


@dataclass
class MeetingSummary:
    meeting_id: str
    project_slug: str
    topic: str
    participants: list[str]
    rounds: list[dict[str, Any]] = field(default_factory=list)
    consensus: str = ""
    minority_opinions: list[str] = field(default_factory=list)
    action_items: list[str] = field(default_factory=list)
    total_tokens: int = 0


class CollaborationEngine:
    """Orchestrates bounded inter-agent messaging, virtual meetings, and constructive critique."""

    def __init__(
        self,
        settings: SystemSettings,
        db: DatabaseManager,
        registry: AgentRegistry,
        hermes: HermesMemoryEngine,
        invoke_agent_fn: Callable[[str, str, ExecutionContext], Awaitable[AgentExecutionResult]],
    ) -> None:
        self.settings = settings
        self.db = db
        self.registry = registry
        self.hermes = hermes
        self._invoke_agent = invoke_agent_fn

    def post_message(
        self,
        from_agent: str,
        to_agent: str,
        message_type: str,
        content: str,
        project_slug: str = "general",
        task_id: str | None = None,
        subject: str = "",
        depth: int = 0,
        reply_to_id: str | None = None,
    ) -> AgentMessage:
        """Persist a controlled agent-to-agent message with depth enforcement."""
        if depth > self.settings.max_collaboration_depth:
            raise PermissionError(
                f"Maximum collaboration depth ({self.settings.max_collaboration_depth}) exceeded; "
                "escalating to manager instead."
            )
        mtype = message_type.upper().strip()
        if mtype not in VALID_MESSAGE_TYPES:
            mtype = "INFO_REQUEST"

        msg = AgentMessage(
            message_id=f"msg_{uuid.uuid4().hex[:8]}",
            task_id=task_id,
            project_slug=slugify(project_slug),
            from_agent=from_agent.lower(),
            to_agent=to_agent.lower(),
            message_type=mtype,
            subject=subject[:200],
            content=content,
            depth=depth,
            reply_to_id=reply_to_id,
            created_at=_now_iso(),
        )
        self.db.execute(
            """
            INSERT INTO agent_messages (
                message_id, task_id, project_slug, from_agent, to_agent,
                message_type, subject, content, depth, reply_to_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                msg.message_id,
                msg.task_id,
                msg.project_slug,
                msg.from_agent,
                msg.to_agent,
                msg.message_type,
                msg.subject,
                msg.content,
                msg.depth,
                msg.reply_to_id,
                msg.created_at,
            ),
        )
        return msg

    def get_messages(
        self,
        project_slug: str | None = None,
        agent_id: str | None = None,
        limit: int = 25,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if project_slug:
            clauses.append("project_slug = ?")
            params.append(slugify(project_slug))
        if agent_id:
            clauses.append("(from_agent = ? OR to_agent = ?)")
            params.extend([agent_id.lower(), agent_id.lower()])
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(limit)
        return self.db.fetchall(
            f"SELECT * FROM agent_messages {where} ORDER BY created_at DESC LIMIT ?",
            tuple(params),
        )

    async def send_and_request_reply(
        self,
        from_agent: str,
        to_agent: str,
        message_type: str,
        content: str,
        ctx: ExecutionContext,
        project_slug: str = "general",
    ) -> AgentExecutionResult:
        """Send an explicit message to another agent and collect a bounded response."""
        target = to_agent.lower().strip()
        if target in ctx.call_stack:
            err = f"Collaboration loop prevented: {' -> '.join(ctx.call_stack)} -> {target}."
            return AgentExecutionResult(
                agent_name=target,
                task_id=ctx.task_id,
                success=False,
                summary=err,
                error=err,
            )

        next_depth = ctx.delegation_depth + 1
        msg = self.post_message(
            from_agent=from_agent,
            to_agent=target,
            message_type=message_type,
            content=content,
            project_slug=project_slug,
            task_id=ctx.task_id,
            depth=next_depth,
        )

        if ctx.progress_callback:
            await ctx.progress_callback(f"{from_agent} messaged {target} ({msg.message_type})")

        child_ctx = ExecutionContext(
            task_id=ctx.task_id,
            session_id=f"{ctx.session_id}:collab:{target}",
            user_id=ctx.user_id,
            project_slug=project_slug,
            delegation_depth=next_depth,
            call_stack=[*ctx.call_stack, target],
            agent_call_count=ctx.agent_call_count + 1,
            artifacts=ctx.artifacts,
            sources=ctx.sources,
            progress_callback=ctx.progress_callback,
        )
        prompt = (
            f"[{msg.message_type} from `{from_agent}` | Project: `{project_slug}`]\n"
            f"{content}\n\n"
            "Respond from your specialist perspective. If you disagree, find flaws, or spot missing facts, "
            "state them explicitly with evidence."
        )
        reply = await self._invoke_agent(target, prompt, child_ctx)
        self.post_message(
            from_agent=target,
            to_agent=from_agent,
            message_type="RESEARCH_FINDING" if reply.success else "ESCALATION",
            content=reply.summary,
            project_slug=project_slug,
            task_id=ctx.task_id,
            depth=next_depth,
            reply_to_id=msg.message_id,
        )
        return reply

    async def convene_meeting(
        self,
        topic: str,
        participant_ids: list[str],
        ctx: ExecutionContext,
        project_slug: str = "general",
        convened_by: str = "manager",
        max_rounds: int = 3,
    ) -> MeetingSummary:
        """Run a bounded multi-round meeting: Proposals -> Constructive Critique -> Manager Synthesis."""
        meeting_id = f"mtg_{uuid.uuid4().hex[:8]}"
        proj = slugify(project_slug)
        participants = [p.lower().strip() for p in participant_ids if p.strip()][:6]
        rounds_cap = max(2, min(max_rounds, self.settings.max_meeting_rounds))
        rounds_log: list[dict[str, Any]] = []
        total_tokens = 0

        if ctx.progress_callback:
            await ctx.progress_callback(
                f"Convening meeting ({len(participants)} specialists) on: {topic[:80]}"
            )

        # Round 1: Domain Proposals
        proposals: dict[str, str] = {}
        for pid in participants:
            child_ctx = ExecutionContext(
                task_id=ctx.task_id,
                session_id=f"{meeting_id}:r1:{pid}",
                user_id=ctx.user_id,
                project_slug=proj,
                delegation_depth=ctx.delegation_depth + 1,
                call_stack=[*ctx.call_stack, pid],
                agent_call_count=ctx.agent_call_count + 1,
                progress_callback=ctx.progress_callback,
            )
            prompt = (
                f"[MEETING {meeting_id} — ROUND 1: INITIAL PROPOSAL]\n"
                f"Project: `{proj}`\nAgenda: {topic}\n\n"
                "Present your concrete technical/domain proposal, key assumptions, and risks from your professional role."
            )
            res = await self._invoke_agent(pid, prompt, child_ctx)
            proposals[pid] = res.summary
            total_tokens += res.token_usage.total_tokens
            self.post_message(
                from_agent=pid,
                to_agent=convened_by,
                message_type="BRAINSTORM_PROPOSAL",
                content=res.summary,
                project_slug=proj,
                task_id=ctx.task_id,
                subject=f"Meeting {meeting_id} R1",
            )
        rounds_log.append({"round": 1, "stage": "proposals", "contributions": proposals})

        # Round 2: Independent Constructive Criticism & Contradiction Check
        critiques: dict[str, str] = {}
        if rounds_cap >= 2 and len(participants) >= 2:
            if ctx.progress_callback:
                await ctx.progress_callback(f"Meeting {meeting_id}: Round 2 peer critique...")
            combined_proposals = "\n\n".join(
                f"--- {pid} ---\n{text}" for pid, text in proposals.items()
            )
            for pid in participants:
                child_ctx = ExecutionContext(
                    task_id=ctx.task_id,
                    session_id=f"{meeting_id}:r2:{pid}",
                    user_id=ctx.user_id,
                    project_slug=proj,
                    delegation_depth=ctx.delegation_depth + 1,
                    call_stack=[*ctx.call_stack, pid],
                    agent_call_count=ctx.agent_call_count + 1,
                    progress_callback=ctx.progress_callback,
                )
                critique_prompt = (
                    f"[MEETING {meeting_id} — ROUND 2: CONSTRUCTIVE CRITIQUE & CONTRADICTION CHECK]\n"
                    f"Agenda: {topic}\n\n"
                    f"Peer Proposals:\n{combined_proposals}\n\n"
                    "Critically evaluate the other specialists' proposals from YOUR area of expertise.\n"
                    "- Do NOT blindly agree.\n"
                    "- Point out contradictions, hidden assumptions, security/regulatory flaws, or cost risks.\n"
                    "- Propose concrete improvements or record any dissenting/minority view."
                )
                c_res = await self._invoke_agent(pid, critique_prompt, child_ctx)
                critiques[pid] = c_res.summary
                total_tokens += c_res.token_usage.total_tokens
                self.post_message(
                    from_agent=pid,
                    to_agent=convened_by,
                    message_type="PEER_CRITIQUE",
                    content=c_res.summary,
                    project_slug=proj,
                    task_id=ctx.task_id,
                    subject=f"Meeting {meeting_id} R2 Critique",
                )
            rounds_log.append({"round": 2, "stage": "peer_critique", "contributions": critiques})

        # Round 3: Manager Synthesis & Decision Recording
        if ctx.progress_callback:
            await ctx.progress_callback(f"Meeting {meeting_id}: Manager synthesizing consensus...")
        synthesis_input = (
            f"[MEETING {meeting_id} — FINAL SYNTHESIS]\n"
            f"Project: `{proj}` | Agenda: {topic}\n\n"
            f"Proposals:\n{json.dumps(proposals, indent=2)}\n\n"
            f"Peer Critiques:\n{json.dumps(critiques, indent=2)}\n\n"
            "Synthesize the discussion into:\n"
            "1. Consensus Decisions\n"
            "2. Unresolved Risks / Minority Opinions\n"
            "3. Concrete Action Items with assigned agent IDs."
        )
        synth_ctx = ExecutionContext(
            task_id=ctx.task_id,
            session_id=f"{meeting_id}:r3:{convened_by}",
            user_id=ctx.user_id,
            project_slug=proj,
            delegation_depth=ctx.delegation_depth + 1,
            call_stack=[*ctx.call_stack, convened_by],
            agent_call_count=ctx.agent_call_count + 1,
            progress_callback=ctx.progress_callback,
        )
        synth_res = await self._invoke_agent(convened_by, synthesis_input, synth_ctx)
        total_tokens += synth_res.token_usage.total_tokens
        rounds_log.append(
            {"round": 3, "stage": "manager_synthesis", "synthesis": synth_res.summary}
        )

        minority = [
            f"{pid}: {txt[:240]}"
            for pid, txt in critiques.items()
            if any(w in txt.lower() for w in ("risk", "flaw", "disagree", "concern", "contradict", "warning", "alternative"))
        ]
        action_items = [
            ln.strip("-*• ").strip()
            for ln in synth_res.summary.splitlines()
            if ln.strip().startswith(("-", "*", "•", "1.", "2.", "3."))
        ][:8]

        self.db.execute(
            """
            INSERT INTO meeting_sessions (
                meeting_id, project_slug, topic, convened_by, participants_json,
                rounds_json, consensus, minority_opinions_json, action_items_json,
                status, token_usage, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)
            """,
            (
                meeting_id,
                proj,
                topic,
                convened_by,
                json.dumps(participants),
                json.dumps(rounds_log),
                synth_res.summary,
                json.dumps(minority),
                json.dumps(action_items),
                total_tokens,
                _now_iso(),
            ),
        )
        self.hermes.record_decision(
            title=f"Meeting: {topic[:80]}",
            decision=synth_res.summary[:900],
            rationale=f"Synthesized across {len(participants)} specialists in {len(rounds_log)} bounded rounds.",
            author=f"{convened_by} (with {', '.join(participants)})",
            project_slug=proj,
            minority_opinions=minority[:3],
        )
        return MeetingSummary(
            meeting_id=meeting_id,
            project_slug=proj,
            topic=topic,
            participants=participants,
            rounds=rounds_log,
            consensus=synth_res.summary,
            minority_opinions=minority,
            action_items=action_items,
            total_tokens=total_tokens,
        )
