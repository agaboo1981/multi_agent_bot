---
name: mobile_release_engineering
description: Mobile release automation with Gradle, xcodebuild, Fastlane, and Expo EAS, covering signing hygiene, staged rollouts, monitoring, and approval gates.
allowed_agents: []
triggers: [release, fastlane, gradle, xcodebuild, eas, expo, signing, testflight, play store, rollout, ota, ci]
---

# Mobile Release Engineering Skill

When you automate or operate mobile releases, follow this guidance.

1. **Build Automation**
   - Android: use Gradle with explicit build variants and flavors; signing configs reference secrets from environment or CI variables only, never from committed files.
   - iOS: use `xcodebuild` with named scheme and configuration; keep build settings in xcconfig files or the project, and pass signing credentials through the CI keychain or environment.

2. **Fastlane**
   - Structure a Fastfile with lanes for build, test, beta distribution, and release; keep lane logic declarative and parameters overridable per environment.
   - Use `match` for iOS code signing so certificates and profiles are managed in one place rather than per-machine.
   - Use `supply` for Play Store uploads (AAB to internal/beta/production tracks) and `deliver` for App Store/TestFlight submission and metadata.
   - Keep all Fastlane secrets in CI keychain or environment; never commit them.

3. **Expo EAS**
   - Use `eas build` for cloud builds, `eas submit` for store submission, and `eas update` for over-the-air (OTA) JS updates with named channels or branches.
   - Pin the runtime version (app version or explicit runtimeVersion policy) so OTA updates never reach binaries whose native code is incompatible with the new JS bundle.
   - Use EAS Workflows for CI pipelines when the project builds on EAS.

4. **Signing Hygiene**
   - Maintain clear custody of keystores and provisioning profiles: one owner, tracked location, and access limited to the release pipeline.
   - Have a documented rotation plan for compromised or expiring signing material, including the app-update consequences on each platform.
   - Never regenerate, replace, or upload signing material without explicit human approval.

5. **Release Gates**
   - Enforce version and build-number discipline: versions increment monotonically, build numbers never repeat per platform.
   - Roll out in stages: internal testing first, then beta/TestFlight, then a percentage-based production rollout.
   - Define a halt and rollback plan before rollout: who halts, what metrics trigger a halt, and what the rollback path is (store rollback, OTA revert, hotfix).
   - Ship release notes with each distribution; keep store metadata changes separate from binary releases when possible.

6. **Monitoring After Rollout**
   - Confirm crash reporting is live and symbols are uploaded: dSYMs for iOS, ProGuard/R8 mapping files for Android, so crashes read as real stack traces.
   - Watch startup time, crash-free session rate, and Android ANR rate for a defined window after each rollout before widening it.

7. **Approval Rule**
   - App Store or Play Store submission, production OTA updates, and any signing-key operation always require explicit human approval before execution; prepare everything up to the approval boundary, then stop and wait.
