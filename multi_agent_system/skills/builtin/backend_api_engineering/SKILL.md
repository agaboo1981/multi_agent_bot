---
name: backend_api_engineering
description: Production backend engineering for Python/REST APIs, webhooks, idempotency, payment rails, and database integrity.
allowed_agents: []
triggers: [backend, api, developer, engineer, python, webhook, payment, database, integration, code, microservice]
---

# Backend & API Engineering Skill

1. **Idempotency & Financial Safety**
   - Require idempotency keys on all state-mutating payment/ledger endpoints.
   - Verify webhook HMAC signatures and handle duplicate/out-of-order deliveries safely.

2. **Reliability & Observability**
   - Enforce timeouts, bounded retries with exponential backoff, structured error codes, and secret redaction.
   - Use parameterized SQL queries and explicit transaction boundaries.
