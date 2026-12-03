"""Milestone 3 tests: Python conversation memory extraction, classification, deduplication, conflict detection, and sensitivity rules."""

from __future__ import annotations

import pytest


def test_opt_out_and_secret_rejection() -> None:
    from multi_agent_system.core.memory_extractor import ConversationMemoryExtractor

    extractor = ConversationMemoryExtractor()

    opt_out = extractor.extract_candidates(
        user_message="Please don't remember this: I am meeting Acme Corp tomorrow.",
        assistant_message="Understood, I won't save that.",
    )
    assert opt_out == []

    off_record = extractor.extract_candidates(
        user_message="Off the record, my budget is $5,000.",
        assistant_message="Noted off the record.",
    )
    assert off_record == []

    secret_msg = extractor.extract_candidates(
        user_message="My OpenRouter key is sk-or-v1-secretkey1234567890 and password=MyPassword123!",
        assistant_message="Do not paste secrets in chat.",
    )
    assert all("sk-or-v1-" not in c.content and "MyPassword123" not in c.content for c in secret_msg)


def test_classification_into_profile_episodic_and_working_context() -> None:
    from multi_agent_system.core.memory_extractor import ConversationMemoryExtractor

    extractor = ConversationMemoryExtractor()
    candidates = extractor.extract_candidates(
        user_message=(
            "I prefer short bullet-point summaries over long essays. "
            "We decided to use PostgreSQL with Prisma for the backend. "
            "Right now on project alpha-api, the deadline is Friday to finish the webhook handler."
        ),
        assistant_message="Got it.",
        project_slug="alpha-api",
    )

    categories = {c.category for c in candidates}
    assert "profile" in categories
    assert "episodic" in categories
    assert "working_context" in categories

    working = [c for c in candidates if c.category == "working_context"]
    assert all(c.project_slug == "alpha-api" for c in working)


def test_high_sensitivity_requires_confirmation() -> None:
    from multi_agent_system.core.memory_extractor import ConversationMemoryExtractor

    extractor = ConversationMemoryExtractor()
    candidates = extractor.extract_candidates(
        user_message="I have a medical appointment for my chronic knee condition next Tuesday, and my bank account routing is under review.",
        assistant_message="Thanks for sharing.",
    )

    assert len(candidates) >= 1
    assert any(c.sensitivity == "high" and c.requires_confirmation is True for c in candidates)


def test_deduplication_and_conflict_detection() -> None:
    from multi_agent_system.core.memory_extractor import (
        ConversationMemoryExtractor,
        ExtractedMemoryCandidate,
    )

    extractor = ConversationMemoryExtractor()
    existing = [
        {
            "id": "mem-1",
            "category": "profile",
            "title": "communication_preference",
            "content": "User prefers detailed academic essays.",
            "status": "confirmed",
        },
        {
            "id": "mem-2",
            "category": "episodic",
            "title": "architecture_decision",
            "content": "Decided to use PostgreSQL for persistence.",
            "status": "confirmed",
        },
    ]

    incoming = [
        ExtractedMemoryCandidate(
            category="episodic",
            title="architecture_decision",
            content="Decided to use PostgreSQL for persistence.",
        ),
        ExtractedMemoryCandidate(
            category="profile",
            title="communication_preference",
            content="User prefers concise executive bullet points.",
        ),
    ]

    accepted = extractor.dedupe_and_detect_conflicts(incoming, existing)
    assert len(accepted) == 1
    assert accepted[0].content == "User prefers concise executive bullet points."
    assert accepted[0].supersedes_id == "mem-1"


def test_format_user_twin_context_includes_retrieved_memories() -> None:
    from multi_agent_system.core.user_twin_context import UserTwinContext, format_user_twin_context

    ctx = UserTwinContext.from_api_payload(
        {
            "user": {"id": "u-1", "displayName": "Ada"},
            "workspaceId": "w-1",
            "onboarding": {"status": "completed", "answeredQuestionKeys": ["identity_intro"]},
            "domains": {"identity": [{"key": "background", "value": "Software founder", "status": "confirmed"}]},
            "memories": [
                {
                    "id": "m-1",
                    "category": "episodic",
                    "title": "architecture_decision",
                    "content": "Selected Fastify + Postgres for control plane.",
                    "status": "confirmed",
                },
                {
                    "id": "m-2",
                    "category": "working_context",
                    "projectSlug": "twin-v1",
                    "title": "sprint_goal",
                    "content": "Finish memory extraction pipeline.",
                    "status": "inferred",
                },
            ],
        }
    )

    rendered = format_user_twin_context(ctx)
    assert "Selected Fastify + Postgres for control plane." in rendered
    assert "Finish memory extraction pipeline." in rendered
    assert "twin-v1" in rendered
