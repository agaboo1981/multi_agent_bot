"""Milestone 4 continued learning: natural profile fact updates and configurable contextual check-ins."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from multi_agent_system.core.memory_extractor import (
    ConversationMemoryExtractor,
    _contains_credential,
)

PRIORITY_SHIFT_PATTERNS = (
    re.compile(r"(?i)\b(my\s+(top|main|new|current)\s+priority\s+(now\s+)?is|now\s+prioritizing|shifting\s+focus\s+to)\b"),
)
GOAL_PATTERNS = (
    re.compile(r"(?i)\b(my\s+(new\s+)?goal\s+is|i\s+am\s+trying\s+to\s+achieve|aiming\s+to)\b"),
)
CHALLENGE_PATTERNS = (
    re.compile(r"(?i)\b(i'?m\s+struggling\s+with|my\s+biggest\s+challenge\s+is|bottleneck\s+is|blocked\s+by)\b"),
)
COMM_PATTERNS = (
    re.compile(r"(?i)\b(from\s+now\s+on,?\s+please|keep\s+.*concise|prefer\s+.*format|explain\s+.*step-by-step)\b"),
)
TWIN_PREF_PATTERNS = (
    re.compile(r"(?i)\b(always\s+avoid|never\s+assume|act\s+as\s+my)\b"),
)

CORE_GAP_DOMAINS: tuple[tuple[str, str, str], ...] = (
    ("goals", "immediate_priorities", "What are your top priorities right now so I can align my recommendations?"),
    ("challenges", "active_challenges", "Are there any current challenges or bottlenecks I should keep in mind?"),
    ("communication", "communication_style", "How should I adjust my tone or detail level when working with you?"),
    ("twin_preferences", "twin_role", "What role would you most like me to play for your current work?"),
)


@dataclass
class ProfileUpdateCandidate:
    """Inferred profile fact update detected from natural conversation."""

    domain: str
    key: str
    value: str
    confidence: float = 0.8
    sensitivity: str = "low"


@dataclass
class CheckInPrompt:
    """Targeted contextual check-in prompt for confirming, refreshing, or filling profile gaps."""

    reason: str  # confirm_inferred | stale_fact | missing_gap
    domain: str
    key: str
    question: str
    fact_id: str | None = None
    current_value: str | None = None


def _parse_iso(ts: Any) -> datetime | None:
    if not ts or not isinstance(ts, str):
        return None
    try:
        parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed
    except ValueError:
        return None


class ContinuedLearningEngine:
    """Detects natural profile updates and generates non-repetitive contextual check-ins."""

    STALE_FACT_DAYS = 30
    MAX_PROMPTS_PER_CHECKIN = 3

    def extract_profile_updates(self, user_message: str) -> list[ProfileUpdateCandidate]:
        raw = (user_message or "").strip()
        if not raw or ConversationMemoryExtractor.has_opt_out(raw):
            return []

        sentences = [
            s.strip()
            for s in re.split(r"(?<=[.!?])\s+|\n+", raw)
            if len(s.strip()) >= 12
        ]
        updates: list[ProfileUpdateCandidate] = []
        seen_keys: set[tuple[str, str]] = set()

        for sentence in sentences:
            if _contains_credential(sentence):
                continue

            domain_key: tuple[str, str] | None = None
            if any(p.search(sentence) for p in PRIORITY_SHIFT_PATTERNS):
                domain_key = ("goals", "immediate_priorities")
            elif any(p.search(sentence) for p in GOAL_PATTERNS):
                domain_key = ("goals", "core_objectives")
            elif any(p.search(sentence) for p in CHALLENGE_PATTERNS):
                domain_key = ("challenges", "active_challenges")
            elif any(p.search(sentence) for p in COMM_PATTERNS):
                domain_key = ("communication", "communication_style")
            elif any(p.search(sentence) for p in TWIN_PREF_PATTERNS):
                domain_key = ("twin_preferences", "guardrails_and_constraints")

            if domain_key is None or domain_key in seen_keys:
                continue

            seen_keys.add(domain_key)
            sensitivity, _ = ConversationMemoryExtractor.classify_sensitivity(sentence)
            updates.append(
                ProfileUpdateCandidate(
                    domain=domain_key[0],
                    key=domain_key[1],
                    value=sentence[:1200],
                    confidence=0.82,
                    sensitivity=sensitivity,
                )
            )

        return updates

    def generate_check_in_prompts(
        self,
        domains: dict[str, list[dict[str, Any]]],
        settings: dict[str, Any],
        now: datetime | None = None,
    ) -> list[CheckInPrompt]:
        if not settings.get("checkInsEnabled", True):
            return []

        current_time = now or datetime.now(timezone.utc)
        freq_days = max(1, int(settings.get("checkInFrequencyDays") or 7))
        last_check_in = _parse_iso(settings.get("lastCheckInAt"))
        if last_check_in is not None and (current_time - last_check_in) < timedelta(days=freq_days):
            return []

        prompts: list[CheckInPrompt] = []
        seen_facts: set[str] = set()

        # 1. Confirm unconfirmed inferred facts first
        for domain_name, facts in domains.items():
            for fact in facts:
                if fact.get("status") == "inferred":
                    fid = str(fact.get("id") or "")
                    if fid and fid in seen_facts:
                        continue
                    if fid:
                        seen_facts.add(fid)
                    val = str(fact.get("value") or "").strip()
                    prompts.append(
                        CheckInPrompt(
                            reason="confirm_inferred",
                            domain=domain_name,
                            key=str(fact.get("key") or "fact"),
                            fact_id=fid or None,
                            current_value=val,
                            question=f"I inferred from our recent chats ({domain_name}): \"{val}\". Should I keep this on your profile?",
                        )
                    )
                    if len(prompts) >= self.MAX_PROMPTS_PER_CHECKIN:
                        return prompts

        # 2. Check stale facts (> STALE_FACT_DAYS since lastObservedAt)
        stale_cutoff = current_time - timedelta(days=self.STALE_FACT_DAYS)
        for domain_name, facts in domains.items():
            for fact in facts:
                if fact.get("status") == "superseded":
                    continue
                fid = str(fact.get("id") or "")
                if fid and fid in seen_facts:
                    continue
                observed = _parse_iso(fact.get("lastObservedAt") or fact.get("updatedAt"))
                if observed is not None and observed < stale_cutoff:
                    if fid:
                        seen_facts.add(fid)
                    val = str(fact.get("value") or "").strip()
                    prompts.append(
                        CheckInPrompt(
                            reason="stale_fact",
                            domain=domain_name,
                            key=str(fact.get("key") or "fact"),
                            fact_id=fid or None,
                            current_value=val,
                            question=f"It has been a while since we checked on {domain_name} ({fact.get('key')}): is \"{val}\" still accurate?",
                        )
                    )
                    if len(prompts) >= self.MAX_PROMPTS_PER_CHECKIN:
                        return prompts

        # 3. Meaningful gaps in core domains
        for domain_name, fact_key, question in CORE_GAP_DOMAINS:
            active_facts = [
                f for f in (domains.get(domain_name) or []) if f.get("status") != "superseded"
            ]
            if not active_facts:
                prompts.append(
                    CheckInPrompt(
                        reason="missing_gap",
                        domain=domain_name,
                        key=fact_key,
                        question=question,
                    )
                )
                if len(prompts) >= self.MAX_PROMPTS_PER_CHECKIN:
                    return prompts

        return prompts[: self.MAX_PROMPTS_PER_CHECKIN]
