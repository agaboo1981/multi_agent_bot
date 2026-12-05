"""Department-agnostic structured collaboration: bounded meetings, critique rounds, and evidence-based resolution."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from multi_agent_system.core.secure_execution import redact_sensitive_text

MAX_MEETING_PARTICIPANTS = 5
MAX_MEETING_ROUNDS = 3
OBJECTION_SEVERITIES = ("blocking", "non_blocking")

_ROLE_CALL = Callable[[str, str], Awaitable[str]]


def _parse_json_object(raw: str) -> dict[str, Any] | None:
    text = (raw or "").strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    match = re.search(r"\{.*\}", text, re.DOTALL)
    if not match:
        return None
    try:
        parsed = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _str_list(value: Any, limit: int = 8) -> list[str]:
    items: list[str] = []
    if isinstance(value, (list, tuple)):
        for item in value:
            text = redact_sensitive_text(str(item)).strip()
            if text and text not in items:
                items.append(text)
            if len(items) >= limit:
                break
    elif isinstance(value, str) and value.strip():
        items.append(redact_sensitive_text(value.strip()))
    return items


@dataclass
class MeetingOutcome:
    """Structured result of a bounded specialist meeting."""

    topic: str
    participants: tuple[str, ...]
    rounds: list[dict[str, Any]] = field(default_factory=list)
    decisions: list[str] = field(default_factory=list)
    action_items: list[dict[str, Any]] = field(default_factory=list)
    objections: list[dict[str, Any]] = field(default_factory=list)
    escalation_required: bool = False
    escalation_reason: str | None = None
    rounds_used: int = 0

    def to_payload(self) -> dict[str, Any]:
        return {
            "topic": self.topic,
            "participants": list(self.participants),
            "roundsUsed": self.rounds_used,
            "decisions": list(self.decisions),
            "actionItems": list(self.action_items),
            "objections": list(self.objections),
            "escalationRequired": self.escalation_required,
            "escalationReason": self.escalation_reason,
            "rounds": list(self.rounds),
        }


def select_participants(
    candidates: list[str],
    *,
    required: tuple[str, ...] = (),
    limit: int = MAX_MEETING_PARTICIPANTS,
) -> tuple[str, ...]:
    """Pick the smallest relevant participant set, preserving candidate order."""
    bounded = max(2, min(limit, MAX_MEETING_PARTICIPANTS))
    chosen: list[str] = []
    for role in required:
        if role in candidates and role not in chosen:
            chosen.append(role)
    for role in candidates:
        if len(chosen) >= bounded:
            break
        if role not in chosen:
            chosen.append(role)
    return tuple(chosen[:bounded])


class SpecialistCollaborationEngine:
    """Runs bounded, evidence-oriented specialist meetings using an injected role-call callback."""

    def __init__(
        self,
        *,
        max_rounds: int = MAX_MEETING_ROUNDS,
        max_participants: int = MAX_MEETING_PARTICIPANTS,
    ) -> None:
        self.max_rounds = max(2, min(int(max_rounds), 3))
        self.max_participants = max(2, min(int(max_participants), MAX_MEETING_PARTICIPANTS))

    async def run_meeting(
        self,
        *,
        topic: str,
        participants: tuple[str, ...],
        context_block: str,
        call_role: _ROLE_CALL,
        resolve_role: _ROLE_CALL | None = None,
        resolver_role_key: str = "web_architect_engineer",
    ) -> MeetingOutcome:
        """Run independent positions, structured critique, then lead resolution.

        ``resolver_role_key`` names the department coordinator that arbitrates round three,
        so the same engine serves every department without hardcoding one team's lead.
        """
        bounded = participants[: self.max_participants]
        outcome = MeetingOutcome(topic=topic, participants=bounded)
        if len(bounded) < 2:
            return outcome

        positions: list[dict[str, Any]] = []
        position_prompt = (
            f"Internal specialist meeting on: {topic}\n\n{context_block}\n\n"
            "You are submitting your INDEPENDENT position before seeing peers. "
            "Do not assume agreement. Return strict JSON with keys: proposal (string), "
            "evidence (string array), risks (string array), dependencies (string array), "
            "selfCritique (string)."
        )
        for role in bounded:
            raw = await call_role(role, position_prompt)
            parsed = _parse_json_object(raw) or {"proposal": redact_sensitive_text(raw)[:800]}
            positions.append(
                {
                    "role": role,
                    "proposal": redact_sensitive_text(str(parsed.get("proposal") or ""))[:1200],
                    "evidence": _str_list(parsed.get("evidence"), 6),
                    "risks": _str_list(parsed.get("risks"), 6),
                    "dependencies": _str_list(parsed.get("dependencies"), 6),
                    "selfCritique": redact_sensitive_text(str(parsed.get("selfCritique") or ""))[:800],
                }
            )
        outcome.rounds.append({"round": 1, "kind": "independent_positions", "positions": positions})
        outcome.rounds_used = 1

        if self.max_rounds < 2:
            return outcome

        peer_block = json.dumps(
            [{"role": p["role"], "proposal": p["proposal"], "evidence": p["evidence"]} for p in positions],
            indent=2,
        )
        critiques: list[dict[str, Any]] = []
        critique_prompt = (
            f"Internal specialist meeting on: {topic}\n\n{context_block}\n\n"
            f"Peer positions:\n{peer_block}\n\n"
            "Critique peers constructively. Do NOT agree merely to avoid conflict: challenge "
            "unsupported assumptions with concrete evidence. Return strict JSON with keys: "
            "agreements (string array), objections (array of objects with claim, evidence, "
            "proposedAlternative, severity=blocking|non_blocking), revisedPosition (string)."
        )
        for role in bounded:
            raw = await call_role(role, critique_prompt)
            parsed = _parse_json_object(raw) or {}
            objections: list[dict[str, Any]] = []
            for item in parsed.get("objections") or []:
                if not isinstance(item, dict):
                    continue
                severity = str(item.get("severity") or "non_blocking").strip().lower()
                if severity not in OBJECTION_SEVERITIES:
                    severity = "non_blocking"
                claim = redact_sensitive_text(str(item.get("claim") or "")).strip()
                if not claim:
                    continue
                objections.append(
                    {
                        "raisedBy": role,
                        "claim": claim[:600],
                        "evidence": redact_sensitive_text(str(item.get("evidence") or ""))[:600],
                        "proposedAlternative": redact_sensitive_text(
                            str(item.get("proposedAlternative") or "")
                        )[:400],
                        "severity": severity,
                    }
                )
            critiques.append(
                {
                    "role": role,
                    "agreements": _str_list(parsed.get("agreements"), 6),
                    "objections": objections,
                    "revisedPosition": redact_sensitive_text(
                        str(parsed.get("revisedPosition") or "")
                    )[:1200],
                }
            )
            outcome.objections.extend(objections)
        outcome.rounds.append({"round": 2, "kind": "peer_critique", "critiques": critiques})
        outcome.rounds_used = 2

        blocking = [o for o in outcome.objections if o.get("severity") == "blocking"]
        if self.max_rounds >= 3 and resolve_role is not None:
            resolution_prompt = (
                f"Resolve the specialist meeting on: {topic}\n\n{context_block}\n\n"
                f"Objections:\n{json.dumps(outcome.objections, indent=2)}\n\n"
                "Resolve using verifiable evidence and existing constraints. Return strict JSON with keys: "
                "decisions (string array), acceptedObjections (string array), rejectedObjections "
                "(array of objects with claim and rationale), actionItems (array of objects with "
                "ownerRole, deliverable, acceptanceCheck), escalate (boolean), escalationReason (string)."
            )
            raw = await resolve_role(resolver_role_key, resolution_prompt)
            parsed = _parse_json_object(raw) or {}
            outcome.decisions = _str_list(parsed.get("decisions"), 8)
            for item in parsed.get("actionItems") or []:
                if not isinstance(item, dict):
                    continue
                owner = redact_sensitive_text(str(item.get("ownerRole") or "")).strip()
                deliverable = redact_sensitive_text(str(item.get("deliverable") or "")).strip()
                if not owner or not deliverable:
                    continue
                outcome.action_items.append(
                    {
                        "ownerRole": owner[:100],
                        "deliverable": deliverable[:400],
                        "acceptanceCheck": redact_sensitive_text(
                            str(item.get("acceptanceCheck") or "")
                        )[:400],
                    }
                )
            if bool(parsed.get("escalate")):
                outcome.escalation_required = True
                outcome.escalation_reason = redact_sensitive_text(
                    str(parsed.get("escalationReason") or "Unresolved blocking specialist disagreement.")
                )[:600]
            outcome.rounds.append(
                {
                    "round": 3,
                    "kind": "resolution",
                    "decisions": outcome.decisions,
                    "actionItems": outcome.action_items,
                }
            )
            outcome.rounds_used = 3
        elif blocking:
            outcome.escalation_required = True
            outcome.escalation_reason = "Blocking objections remained unresolved."

        return outcome
