# Persistent App Update Experience — Design

## Intent
When a user chooses to download an available ED-ALL desktop or Android update, show live progress, current speed, and pause/resume/cancel controls. Once the download finishes and its SHA-256 digest is verified, offer an explicit **Install now** action. Closing and reopening ED-ALL must restore the exact update state instead of starting over or hiding the update.

## Goals
- Preserve update jobs and partial bytes across app-process exits and device restarts where the operating system supports it.
- Show version, downloaded/total size, percentage, progress bar, and current transfer speed.
- Support pause, resume, cancel, and explicit installation.
- Re-verify the official GitHub Release SHA-256 before installation.
- Keep existing release tags, asset names, Windows NSIS installer flow, Android APK signing, and update-version metadata compatible.

## Non-goals
- No database, Lovable Cloud, Cloudflare Worker, or website changes.
- No automatic installation after download; the user must tap **Install now**.
- No alteration to Windows yt-dlp or Android NewPipe video-download paths.

## Approaches
1. **OS-managed persistent transfer (chosen):** Windows uses BITS jobs; Android uses a long-running WorkManager worker with a foreground notification. Both survive closing the app, expose progress, and support pause/resume. This is the closest match to the request and uses native platform facilities.
2. **In-process downloader with saved partial files:** simpler, but downloading stops when the app exits; on restart the app can only resume later. This does not fully meet the background requirement.
3. **One shared Electron-style downloader on both platforms:** not compatible with the native Android lifecycle and would duplicate platform responsibilities.

## Architecture
- Windows: create and persist a user-scoped BITS job for the verified GitHub release asset. Poll job byte counts, compute speed, map BITS states to the UI, complete the job only when transferred, verify SHA-256, then expose the installer path. Store metadata in Electron `userData`; reattach to the BITS job on every launch.
- Android: enqueue a unique WorkManager download worker using the GitHub release URL and digest. The worker writes to a private persistent partial file, supports HTTP Range resume, reports WorkInfo progress, updates a foreground notification, verifies SHA-256, then marks the APK ready. Persist release metadata and the WorkRequest identity in app-private files/preferences.
- Both platforms provide a dedicated update UI with Download, Pause, Resume, Cancel, and Install now states. Closing the UI or app does not cancel the OS-managed transfer.

## Constraints and security
- Accept only HTTPS GitHub release asset URLs and the existing expected asset names.
- Validate version metadata and a 64-character SHA-256 release digest before starting.
- Never invoke an installer or Android package installer until the complete APK/EXE passes SHA-256 verification.
- Keep update installers/APKs in application data, not the temporary cache.
- Do not expose file paths, job IDs, or update commands to web content; all controls go through isolated native IPC / Android Java code.
- BITS runs for the logged-in Windows user; it pauses when that user logs off or the network is unavailable and resumes when conditions return.
- Android WorkManager uses a foreground notification for the long-running transfer; force-stopping the app from system settings is outside the normal process-restart guarantee.

## Calls left to the implementer
- Keep the existing Electron 33.2.1 runtime and existing release workflow.
- Use WorkManager 2.12.0 (Java API; minSdk 24 already matches the app).
- Compute display speed from periodically sampled byte counts; reset the sample window after app restart.
