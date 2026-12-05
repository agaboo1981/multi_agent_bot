---
name: mobile_e2e_testing
description: Mobile UI automation strategy and execution with Maestro, Detox, Appium, and native test frameworks for Android and iOS end-to-end testing.
allowed_agents: []
triggers: [android, ios, mobile, maestro, detox, appium, e2e, ui test, xctest, espresso, regression]
---

# Mobile E2E Testing Skill

When you run end-to-end tests for a mobile app, follow this guidance.

1. **Choosing the Test Level**
   - Prefer unit and widget tests for business logic, state transitions, form validation, and rendering of individual components; they are fast and pin failures precisely.
   - Reserve UI automation for flows that cross screens, integrate build configuration, exercise real navigation, or carry the highest regression risk (onboarding, login, checkout, sync).
   - Keep the E2E suite small and stable: a broad, flaky UI suite destroys trust faster than no suite. Aim for critical-path coverage, not exhaustive coverage.

2. **Maestro**
   - Define flows as YAML: `appId` to select the app, `launchApp` to start it, then `tapOn`, `inputText`, `assertVisible`, `swipe`, and `takeScreenshot` steps.
   - Compose larger suites with `runFlow` referencing sub-flow files, so each flow stays readable and reusable.
   - Run `maestro test <flow.yaml>` against a booted emulator or simulator; it drives both Android and iOS devices.
   - `maestro mcp` exposes device control to an agent-driven loop; use it to iterate on flows without rewriting YAML for every probe.
   - Physical iOS devices are not supported; target simulators and emulators only.

3. **Detox**
   - Use Detox for React Native apps: it is a gray-box framework that synchronizes with the app's internals and timers, so it waits for animations and async work instead of polling.
   - It integrates with Jest for test structure and assertions.
   - It requires a built app binary for a specific configuration on a simulator or emulator; build in release-like configuration for realistic performance.
   - Prefer Detox over black-box tools when RN internals (timers, gesture handlers, reanimated worklets) cause false failures in black-box suites.

4. **Appium**
   - Appium is a W3C WebDriver-compatible server; it needs a per-platform driver (UiAutomator2 for Android, XCUITest for iOS) and a running server process before tests start.
   - Use it only when the repository already mandates it (existing suites, shared WebDriver tooling, cross-platform matrix with other drivers); otherwise prefer Maestro or Detox for lower maintenance.

5. **Native Frameworks**
   - iOS: write XCTests for logic and XCUITest for UI; run with `xcodebuild test` against a simulator destination.
   - Android: write Espresso tests for views and Compose UI tests (`compose-test`) for Jetpack Compose; run with Gradle connected checks on an emulator.
   - Native tests give the tightest integration and best failure diagnostics; choose them when the suite must live inside the app's test targets.

6. **Fragmentation Matrix**
   - Test the supported OS range at both ends: the minimum supported version and the latest shipping version, on phone form factors of both size classes.
   - Track vendor-specific behavior (Android OEM permission prompts, background restrictions, keyboard quirks) as separate matrix rows when the user base is exposed to it.

7. **Flake Control**
   - Assert on stable, user-visible text or semantic identifiers, never on coordinates or raw indexes.
   - Set generous but finite per-step timeouts; retry the suite once on failure and record whether the retry passed.
   - Quarantine flaky flows rather than letting them fail CI silently; every flake gets a ticket.

8. **Interruption and Offline Testing**
   - Exercise airplane mode mid-flow, network reconnect, backgrounding and foregrounding the app, incoming permission dialogs, and deep links that land mid-navigation.
   - Verify state is not lost and the app recovers to a usable screen after each interruption.

9. **Evidence Rule**
   - Report the exact commands run and their observed output; never claim a suite passed without observed output naming the passing test count.
