'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const main = read('main.cjs');
const preload = read('preload.cjs');
const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'build-desktop.yml'), 'utf8');
const publishWorkflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'publish-desktop-release.yml'), 'utf8');

test('offline download is authorized against the current ED-ALL account and exact lesson before yt-dlp extraction', () => {
  for (const marker of [
    "require('./offline-library.cjs')",
    "require('./safe-storage-adapter.cjs')",
    "authorizeOfflineDownload({",
    "new URL('/auth/v1/user', backend.origin)",
    "profile.id !== userId",
    "ipcMain.handle('edall:set-offline-account'",
    "ipcMain.handle('edall:clear-offline-account'",
    "ipcMain.handle('edall:download-offline'",
    "offlineLibrary.list(activeOfflineUserId)",
    "offlineLibrary.remove(id, activeOfflineUserId)"
  ]) assert.ok(main.includes(marker), `main process is missing ${marker}`);
  const downloadStart = main.indexOf("async function downloadOfflineVideo(");
  const downloadEnd = main.indexOf("\nasync function prepareTools()", downloadStart);
  assert.ok(downloadStart >= 0 && downloadEnd > downloadStart, "offline download function is missing");
  const downloadSource = main.slice(downloadStart, downloadEnd);
  assert.ok(downloadSource.indexOf("authorizeOfflineDownload({") < downloadSource.indexOf("for (let attempt = 0; attempt < 2; attempt++)"),
    "authorization must happen before any extractor request");
  assert.ok(downloadSource.includes("const bundle = await extract(String(id), attempt > 0)"),
    "the first quality lookup must reuse fresh yt-dlp cache and refresh only on retry");
  assert.match(main, /acodec\s*!==\s*\x27none\x27/);
  assert.match(main, /hasAudio:\s*false/);
  assert.match(main, /audioFormat/);;
});

test('Production and Staging offline downloads use their isolated JWT/RLS authorization Workers', () => {
  assert.ok(main.includes("edall-offline-download-auth.anasaglan2011.workers.dev"));
  assert.ok(main.includes("edall-offline-download-auth-staging.anasaglan2011.workers.dev"));
  assert.ok(main.includes("host === 'c--4d956767-2768-416c-981b-79ff624686eb-prod.lovable.cloud'"));
  assert.ok(main.includes("host === 'atpltvpwfammcnxcpvop.supabase.co'"));
  assert.equal(main.includes("functions/v1/authorize-offline-download"), false);
  const start = main.indexOf("async function authorizeOfflineDownload(");
  const end = main.indexOf("async function verifyOfflineAccountSession(", start);
  assert.ok(start >= 0 && end > start);
  const authorization = main.slice(start, end);
  assert.ok(authorization.includes("Authorization: 'Bearer ' + accessToken"));
  assert.equal(authorization.includes("apikey:"), false);
  assert.equal(authorization.includes("Origin:"), false);
  // Publishable key is still used only by the separate Supabase Auth identity check.
  assert.ok(main.includes("apikey: publishableKey"));
});

test('the media protocol serves encrypted offline tracks and desktop extraction stays yt-dlp-only', () => {
  assert.ok(main.includes("url.hostname === 'offline-v'"));
  assert.ok(main.includes("url.hostname === 'offline-a'"));
  assert.ok(main.includes("offlineLibrary.createResponse"));
  assert.ok(main.includes("'yt-dlp.exe'"));
  assert.ok(main.includes("'deno.exe'"));
  assert.equal(main.includes('Piped'), false);
  assert.equal(main.includes('Invidious'), false);
});

test('preload exposes bounded download, account-sync and local library operations', () => {
  for (const marker of [
    "downloadOffline:",
    "openOfflineLibrary:",
    "setOfflineAccount:",
    "clearOfflineAccount:",
    "listOfflineDownloads:",
    "deleteOfflineDownload:",
    "returnToPlatform:"
  ]) assert.ok(preload.includes(marker), `preload bridge is missing ${marker}`);
});

test('installer packages every local dependency required by the offline library', () => {
  const offlineLibrary = read('offline-library.cjs');
  assert.ok(offlineLibrary.includes("require('./offline-transfer-policy.cjs')"),
    'offline-library.cjs must keep its retry policy dependency explicit');
  const runtimeSources = workflow.match(/\\$runtimeSources = @\\(([^)]*)\\)/);
  assert.ok(runtimeSources, 'installer runtime source allowlist must be present');
  for (const file of ['offline-library.cjs','offline-vault.cjs','safe-storage-adapter.cjs','offline-transfer-policy.cjs']) {
    assert.ok(runtimeSources[1].includes("'" + file + "'"), 'installer source list is missing ' + file);
  }
  assert.ok(workflow.includes("const { OfflineLibrary } = require('./offline-library.cjs')"),
    'installer must load the staged offline-library module and resolve its dependencies before packaging');
});

test('installer copies all runtime modules and requires explicit release confirmation', () => {
  for (const file of [
    'main.cjs','preload.cjs','updater.cjs','updater-preload.cjs','updater-ui.js','updater.html','offline-library.cjs','offline-vault.cjs',
    'safe-storage-adapter.cjs','offline-transfer-policy.cjs','offline.html','offline.js','offline-start.html','offline-start.js'
  ]) assert.ok(workflow.includes(`'${file}'`), `installer source list is missing ${file}`);
  assert.ok(workflow.includes('confirm_build'));
  assert.ok(publishWorkflow.includes('confirm_public_release'));
  assert.ok(publishWorkflow.includes('contents: write'));
});


test('Windows desktop bundle pins a current yt-dlp build and verifies native-tool checksums', () => {
  assert.ok(workflow.includes('2026.11.23/yt-dlp.exe'));
  assert.ok(workflow.includes('622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c'));
  assert.ok(workflow.includes('Get-FileHash -Algorithm SHA256'));
  assert.ok(workflow.includes('denoAsset.sha256sum'));
  assert.ok(workflow.includes('Deno archive SHA-256 mismatch'));
});

test('public Windows release rejects feature-branch or stale installer artifacts before download', () => {
  for (const marker of [
    'Verify selected or completed main build run is the current successful installer build',
    '.head_branch',
    '.head_sha',
    '.workflow_id',
    'actions/runs/$BUILD_RUN_ID/artifacts',
    'EdAll-Desktop-Installer-v2.6.5',
    'expired'
  ]) assert.ok(publishWorkflow.includes(marker), `release gate is missing ${marker}`);
});


test('packaged Windows app checks stable GitHub releases on every launch and preserves verifiable update state', () => {
  const updater = read('updater.cjs');
  assert.ok(main.includes("require('./updater.cjs')"));
  assert.ok(main.includes('desktopUpdater.checkForUpdates()'));
  assert.ok(updater.includes('/releases/tags/Education'));
  assert.ok(updater.includes('asset.digest'));
  assert.ok(updater.includes('SHA-256'));
  assert.ok(updater.includes('createPowerShellBitsRunner'));
  assert.ok(updater.includes('BitsTransfer'));
  for (const method of ['getState', 'startDownload', 'pauseDownload', 'resumeDownload', 'cancelDownload', 'installNow']) {
    assert.ok(updater.includes(method));
  }
  assert.ok(updater.includes('writeSavedState'));
  assert.ok(updater.includes('app.quit()'));
});
test('Windows installer uses the version-controlled icon rather than fetching it through production Cloudflare', () => {
  assert.ok(workflow.includes("Copy-Item 'assets\\edall.ico' 'staging\\icon.ico'"));
  assert.equal(workflow.includes('edall.lovable.app/__l5e/assets-v1/'), false);
});


test('Windows installer fetches its offline platform snapshot from a pinned source commit, not production Cloudflare', () => {
  assert.ok(workflow.includes('raw.githubusercontent.com/AnasAglan/edall/'));
  assert.ok(workflow.includes('$platformCommit = "cc207082ca5ad2ce4173fcb9e56240018248edb0"'));
  assert.ok(workflow.includes('$platformUri = "https://raw.githubusercontent.com/AnasAglan/edall/$platformCommit/public/ed_master.html"'));
  assert.equal(workflow.includes('edall.lovable.app/ed_master.html'), false);
});
