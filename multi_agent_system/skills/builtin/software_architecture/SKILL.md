---
name: software_architecture
description: System design, component boundaries, database schema modeling, scalability trade-offs, and technical RFC authoring.
allowed_agents: []
triggers: [architect, architecture, system design, database, schema, infrastructure, scalability, technical design, blueprint]
---

# Software Architecture & System Design Skill

1. **System Boundaries & Data Flow**
   - Define clear module boundaries, synchronous vs. asynchronous flows, and failure isolation zones.
   - Specify persistence guarantees (ACID transactions, idempotency keys, dead-letter queues, caching layers).

2. **API & Data Contract Specification**
   - Document primary entities, indexes, foreign keys, and migration safety.
   - Define error envelopes, versioning, authentication/authorization boundaries, and rate limits.

3. **Trade-off & Risk Analysis**
   - Compare at least two viable architectural approaches (cost, latency, operational complexity, lock-in).
   - Document concrete failure modes and mitigation strategies in `decisions.md`.
