---
name: security_code_audit
description: Systematic checklist for auditing Python, APIs, authentication, secrets handling, and prompt-injection defenses.
allowed_agents: []
triggers: [security, audit, vulnerability, review code, pentest, exploit, auditor, appsec, compliance, auth]
---

# Security & Architecture Code Audit Skill

Follow this checklist when reviewing code or architecture:

1. **Secret & Credential Hygiene**
   - Verify zero hardcoded API keys, tokens, or passwords.
   - Confirm logs, exception messages, and database records redact sensitive values.
   - Check that subprocesses receive scrubbed environments.

2. **Input Validation & Injection**
   - Check SQL queries for parameterization (`?` placeholders, never string interpolation).
   - Inspect shell/command execution for metacharacter injection and path traversal (`..` escaping workspace).
   - Verify external web/file/MCP data is isolated from system instructions.

3. **Authentication & Authorization**
   - Verify every entrypoint enforces caller identity and least privilege.
   - Confirm destructive or external state-changing actions require explicit confirmation.

4. **Reliability & Resource Bounds**
   - Check timeouts, retries, max file sizes, output truncation, and lock release in `finally` blocks.
