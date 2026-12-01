---
name: test_driven_qa
description: QA test planning, edge-case matrices, automated pytest execution, regression verification, and reliability checks.
allowed_agents: []
triggers: [qa, quality, test, testing, pytest, verification, bug, edge case, regression, automation, performance]
---

# Test-Driven QA & Verification Skill

1. **Test Strategy & Edge-Case Matrix**
   - Cover happy paths, boundary values, null/empty inputs, concurrency races, auth failures, and network timeouts.
   - Separate unit tests (mocked external I/O) from live integration tests.

2. **Test Implementation & Execution**
   - Write self-contained `pytest` suites using `python_exec` or workspace files.
   - Verify actual pass/fail output; never claim tests pass without executing them.

3. **Defect Reporting**
   - Report exact reproduction steps, observed vs. expected output, severity, and root cause.
