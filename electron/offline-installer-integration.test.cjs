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
  assert.ok(main.indexOf("authorizeOfflineDownload({") < main.indexOf("const bundle = await extract(String(id), false)"));
});

test('Staging and Production offline authorization route to their isolated JWT/RLS Workers', () => {
  assert.ok(main.includes("edall-offline-download-auth-staging.anasaglan2011.workers.dev"));
  assert.ok(main.includes("edall-offline-download-auth.anasaglan2011.workers.dev"));
  assert.ok(main.includes("host === 'c--4d956767-2768-416c-981b-79ff624686eb-prod.lovable.cloud'"));
  assert.ok(main.includes("host === 'atpltvpwfammcnxcpvop.supabase.co'"));
  assert.ok(main.includes("host === 'iuaddjoofgrirzslzqfy.supabase.co'"));
  assert.ok(main.includes("if (productionBackend) requestHeaders.Origin = ORIGIN"));
  assert.ok(!main.includes("'/functions/v1/authorize-offline-download'"));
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

test('installer copies all runtime modules and requires explicit release confirmation', () => {
  for (const file of [
    'main.cjs','preload.cjs','offline-library.cjs','offline-vault.cjs',
    'safe-storage-adapter.cjs','offline.html','offline.js'
  ]) assert.ok(workflow.includes(`'${file}'`), `installer source list is missing ${file}`);
  assert.ok(workflow.includes('confirm_build'));
  assert.ok(publishWorkflow.includes('confirm_public_release'));
  assert.ok(publishWorkflow.includes('contents: write'));
});
