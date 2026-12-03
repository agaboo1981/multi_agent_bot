"""Milestone 4 tests: Python natural profile learning and configurable contextual check-in planning."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone


def test_extract_profile_updates_detects_priority_shifts_and_respects_privacy() -> None:
    from multi_agent_system.core.continued_learning import ContinuedLearningEngine

    engine = ContinuedLearningEngine()

    updates = engine.extract_profile_updates(
        user_message=(
            "My top priority now is launching our enterprise API before Q2. "
            "Also I'm struggling with onboarding drop-off on mobile. "
            "From now on, please keep architecture notes concise."
        )
    )

    domains = {u.domain for u in updates}
    assert "goals" in domains
    assert "challenges" in domains
    assert "communication" in domains
    assert any(u.key == "immediate_priorities" for u in updates)

    # Opt-out and raw secrets produce no updates
    assert engine.extract_profile_updates("Don't remember this: my top priority now is stealth launch.") == []
    secret_updates = engine.extract_profile_updates(
        "My top priority now is rotating sk-or-v1-secretkey1234567890"
    )
    assert secret_updates == []


def test_generate_check_in_prompts_respects_config_cooldown_and_caps_at_three() -> None:
    from multi_agent_system.core.continued_learning import ContinuedLearningEngine

    engine = ContinuedLearningEngine()
    now = datetime(2026, 12, 3, 12, 0, 0, tzinfo=timezone.utc)
    stale_iso = (now - timedelta(days=45)).isoformat()
    recent_iso = (now - timedelta(days=1)).isoformat()

    domains = {
        "identity": [{"id": "f1", "key": "background_summary", "value": "Founder", "status": "confirmed", "lastObservedAt": stale_iso}],
        "goals": [{"id": "f2", "key": "immediate_priorities", "value": "Launch v2", "status": "inferred", "lastObservedAt": now.isoformat()}],
        "challenges": [],
        "behaviour": [],
        "communication": [],
        "interests": [],
        "resources": [],
        "twin_preferences": [],
    }

    # Disabled check-ins -> empty
    disabled = engine.generate_check_in_prompts(
        domains=domains,
        settings={"checkInsEnabled": False, "checkInFrequencyDays": 7, "lastCheckInAt": None},
        now=now,
    )
    assert disabled == []

    # Active cooldown -> empty
    cooldown = engine.generate_check_in_prompts(
        domains=domains,
        settings={"checkInsEnabled": True, "checkInFrequencyDays": 7, "lastCheckInAt": recent_iso},
        now=now,
    )
    assert cooldown == []

    # Due -> prioritizes unconfirmed inferred + stale + meaningful gaps, capped at 3
    prompts = engine.generate_check_in_prompts(
        domains=domains,
        settings={"checkInsEnabled": True, "checkInFrequencyDays": 7, "lastCheckInAt": None},
        now=now,
    )
    assert 1 <= len(prompts) <= 3
    reasons = {p.reason for p in prompts}
    assert "confirm_inferred" in reasons
    assert "stale_fact" in reasons
