# Security Policy

## Supported Versions

Security updates are applied directly to the `main` branch and tagged releases (`v1.x`).

| Version | Supported |
| ------- | --------- |
| `main`  | Yes       |
| `1.0.x` | Yes       |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/agaboo1981/multi_agent_bot/security/advisories/new) with:
- A clear description of the vulnerability and potential impact
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation

## Security Architecture Highlights

- **Owner-Only Telegram Control**: Every Telegram command, callback, document upload, and text handler enforces `TELEGRAM_OWNER_ID` matching (`_guard_owner`).
- **Explicit Approval Gate**: Sensitive operations (`external_message`, `publish`, `purchase`, `delete`, `account_change`, `shell_exec`, etc.) pause and require owner approval via `/approve` or inline confirmation.
- **Secret Redaction & Encrypted Vault**: `SecretManager` redacts API keys and tokens across logs, SQLite persistence, Telegram replies, and stripped subprocess environments, backed by `rust_core` when compiled.
- **Tamper-Evident Audit Chain**: `SecurityAuditLogger` records SHA-256 hash-chained audit events (`security_audit_log`) verifiable via `/audit verify`.
- **SSRF & AST Guards**: `node_worker` enforces private-IP/metadata SSRF guards on outbound probes, and `SelfImprovementEngine` performs AST checks and sandboxed execution before any generated Python tool can be approved.
