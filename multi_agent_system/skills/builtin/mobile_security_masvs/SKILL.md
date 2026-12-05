---
name: mobile_security_masvs
description: Mobile security audit framework structured around OWASP MASVS control groups, covering storage, crypto, network, authentication, platform interaction, and privacy.
allowed_agents: []
triggers: [masvs, mastg, mobile security, owasp, keychain, keystore, appsec, pinning, permissions, privacy]
---

# Mobile Security Audit Skill (MASVS-Aligned)

When you audit a mobile application's security, follow this guidance. Frame the audit around the OWASP MASVS control groups: storage, cryptography, authentication and session, network, platform interaction, code quality and build settings, resilience against tampering, and privacy. Consult MASVS and the OWASP Mobile Application Security Testing Guide (MASTG) by name for current requirements; do not reproduce their text verbatim and do not invent control identifiers.

1. **Secure Storage**
   - iOS: store secrets in the Keychain with an appropriate accessibility class; prefer the most restrictive class that still fits the app's lifecycle needs.
   - Android: store secrets in the Android Keystore, or use EncryptedSharedPreferences backed by it.
   - Flag any token, credential, or secret stored in plain UserDefaults, plain plists, SharedPreferences, SQLite databases, or log output as a high-severity finding.
   - Check that caches, screenshots of sensitive screens, and app backups do not leak stored secrets.

2. **Credentials and Secrets**
   - No signing keys, keystores, certificates, or API keys in source control or build configuration; they must come from CI secrets or a secure store.
   - Verify debug builds use separate credentials from release builds and that debug endpoints are disabled in release.

3. **Network**
   - TLS must be enforced for all traffic; no cleartext HTTP. Check Android's network security configuration and iOS App Transport Security settings for exceptions.
   - Review certificate or SPKI pinning implementations; confirm a rotation plan exists (backup pins, remote kill switch) so pinning cannot brick the app on CA rotation.

4. **Authentication and Sessions**
   - Review token lifetimes, refresh token rotation and reuse detection, and server-side session invalidation on logout and password change.
   - Biometric gating must fall back safely: define what happens on biometric failure or unenrollment, and never let a fallback path bypass the protected operation entirely.

5. **Platform Interaction**
   - Validate every deep link, universal link, and URL scheme: check parameter validation, authentication state, and whether a link can trigger sensitive actions without user confirmation.
   - Minimize exported Android components; review Intent handling and IPC surfaces for spoofable inputs.
   - Harden WebViews: disable JavaScript interfaces not needed, restrict file access, and validate postMessage handlers.

6. **Privacy and Permissions**
   - Request the minimum permissions at the point of use, not at first launch.
   - Require written justification for every sensitive permission (location, contacts, microphone, camera, notifications) found in the manifests.
   - Verify no PII, tokens, or user content is written to logs, crash reports, or analytics payloads.

7. **Tooling and Reporting**
   - Use static and dynamic analysis: MobSF can be run in the project's own CI as a containerised scanner, complemented by manual review of the highest-risk flows.
   - State every finding as severity plus concrete evidence (file, line, or reproduction steps) plus a recommended fix.
   - Order findings by exploitability and impact, not by tool output order.
