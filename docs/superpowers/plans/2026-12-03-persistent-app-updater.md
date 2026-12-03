# Persistent App Update Experience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add persistent progress-aware update downloads with pause/resume/cancel and explicit installation to Windows and Android.

**Architecture:** Windows delegates downloads to BITS and stores the BITS job metadata in Electron userData. Android delegates downloads to WorkManager with a foreground notification and a resumable private APK partial file. Both use the existing GitHub Releases and SHA-256 verification.

**Tech Stack:** Electron 33.2.1, Node.js built-in test runner, Windows BITS PowerShell module, Android Java 17, WorkManager 2.12.0, OkHttp 4.12.0, Gradle 8.6.

**Spec:** `docs/superpowers/specs/2026-12-03-persistent-app-updater-design.md`

## Global Constraints
- Preserve existing release tags `Education` and `Android`.
- Preserve asset names `EdAll-Setup.exe` and `EdAll.apk`.
- Do not install before SHA-256 verification.
- User confirmation via **Install now** is required on both platforms.
- No Lovable, database, Cloudflare, or web platform changes.
- Android minSdk remains 24, targetSdk remains 34, Java remains 17.

## Review Focus
- App closes during transfer: BITS/WorkManager continue or retain resumable partial data; restart reattaches to the same update.
- Network interruption: transfer resumes without corrupting the final installer/APK.
- Remote release replaces an asset while a partial download exists: validator/digest mismatch causes safe restart or refusal, never installation.
- User cancels rather than pauses: job and partial file are removed and UI returns to the available state.
- Corrupted or tampered payload: hash mismatch prevents install and deletes the unsafe final file.

---

### Task 1: Persistent Windows BITS update service

**Files:**
- Modify: `electron/updater.cjs`
- Modify: `electron/updater.test.cjs`

**Interfaces:**
- `createDesktopUpdater(dependencies)` returns `checkForUpdates()`, `getState()`, `startDownload()`, `pauseDownload()`, `resumeDownload()`, `cancelDownload()`, and `installNow()`.
- `getState()` returns a normalized status among `up-to-date`, `available`, `downloading`, `paused`, `ready`, or `failed`, with version, bytes, total bytes, percentage, speed, and safe error text.

- [ ] **Step 1: Add failing tests** for BITS job creation/state recovery after recreating the updater instance, pause/resume/cancel, progress speed, digest verification, and install only after explicit `installNow()`.
- [ ] **Step 2: Run** `node --test electron/updater.test.cjs`; expected RED because the new updater API and state recovery are missing.
- [ ] **Step 3: Implement** the BITS adapter, atomic metadata persistence under `app.getPath('userData')/updates`, BITS state normalization, speed sampling, and the explicit install handoff.
- [ ] **Step 4: Run** `node --test electron/updater.test.cjs`; expected all updater tests PASS.

### Task 2: Windows update window and protected IPC

**Files:**
- Modify: `electron/main.cjs`
- Create: `electron/updater.html`
- Create: `electron/updater-preload.cjs`
- Create: `electron/updater-ui.cjs`
- Modify: `.github/workflows/validate-desktop-offline.yml`

**Interfaces:**
- IPC exposes only `getState`, `startDownload`, `pauseDownload`, `resumeDownload`, `cancelDownload`, and `installNow` to the isolated updater window.
- The updater window shows version, downloaded/total size, speed, percentage and a progress bar; its controls reflect the normalized status.

- [ ] **Step 1: Add a UI/IPC contract test** to updater tests, proving only the approved updater actions are exposed and close does not cancel BITS.
- [ ] **Step 2: Run** `node --test electron/updater.test.cjs`; expected RED until the UI contract is implemented.
- [ ] **Step 3: Implement** an isolated local updater window and main-process handlers; restore it on launch whenever an update is available, downloading, paused, ready, or failed.
- [ ] **Step 4: Run** JavaScript syntax checks and `node --test electron/updater.test.cjs`; expected PASS.

### Task 3: Android persistent WorkManager APK downloader

**Files:**
- Modify: `android/AppUpdateManager.java`
- Create: `android/AppUpdateDownloadWorker.java`
- Create: `android/UpdateTransferPolicy.java`
- Create: `android-test/UpdateTransferPolicyTest.java`
- Modify: `android/res/xml/update_paths.xml`
- Modify: `.github/workflows/build-android.yml`

**Interfaces:**
- `AppUpdateManager` owns release discovery, the update dialog, enqueue/pause/resume/cancel/install actions, and reattachment to persisted WorkManager state.
- `AppUpdateDownloadWorker` downloads one APK using Range/If-Range, exposes `bytesDownloaded`, `totalBytes`, `percent`, and `speedBytesPerSecond` in WorkInfo progress, updates a foreground notification, and verifies SHA-256 before `SUCCEEDED`.
- `UpdateTransferPolicy` decides when an HTTP response may append to an existing partial file.

- [ ] **Step 1: Add JUnit tests** for valid 206 range append, invalid Content-Range restart, 200 response restart, and safe final-byte/hash promotion.
- [ ] **Step 2: Add the test source to the generated Gradle project and run** `gradle :app:testReleaseUnitTest`; expected RED while the policy class is absent.
- [ ] **Step 3: Implement** WorkManager 2.12.0 dependency, foreground data-sync service permissions, persistent update storage, resumable worker, state restoration, speed/progress UI, and the explicit install button.
- [ ] **Step 4: Run** `gradle :app:testReleaseUnitTest` and `gradle :app:assembleRelease`; expected PASS.

### Task 4: CI wiring and cross-platform verification

**Files:**
- Modify: `.github/workflows/validate-desktop-offline.yml`
- Modify: `.github/workflows/build-android.yml`

- [ ] **Step 1: Add guards** checking all updater source files, BITS state handling, WorkManager persistence/foreground progress, manifest declarations, and SHA verification.
- [ ] **Step 2: Run the Windows validation and Android build workflows** on the feature branch; expected all required jobs succeed.
- [ ] **Step 3: Review the entire branch diff** for updater security, lifecycle handling, state restoration, and preservation of existing media extraction paths.
- [ ] **Step 4: Open a PR**; do not merge or publish until the PR checks pass.
