'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createDesktopUpdater, compareVersions, releaseVersion } = require('./updater.cjs');

function makeRelease(bytes, digestOverride) {
  const digest = digestOverride || crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    name: 'EdAll Desktop v2.6.5',
    draft: false,
    prerelease: false,
    assets: [{
      name: 'EdAll-Setup.exe',
      state: 'uploaded',
      size: bytes.length,
      browser_download_url: 'https://github.com/AnasAglan/ED-ALL/releases/download/Education/EdAll-Setup.exe',
      digest: 'sha256:' + digest
    }]
  };
}

async function makeFixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'edall-updater-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const installer = Buffer.from('ED-ALL verified installer test fixture');
  const release = makeRelease(installer, options.digest);
  const calls = [];
  const child = new EventEmitter();
  child.unref = () => {};
  const bits = { jobId: '6b7fef12-48d0-4b77-bc71-10b9df2d58e9', state: 'Transferring', bytesTransferred: 0, bytesTotal: installer.length };
  let now = 1000;
  let spawnedPath = null;
  let quit = false;
  const runBits = async (action, payload = {}) => {
    calls.push({ action, payload });
    if (action === 'start') {
      bits.state = 'Transferring';
      bits.bytesTransferred = 0;
      bits.destination = payload.destination;
      return { jobId: bits.jobId, state: bits.state, bytesTransferred: 0, bytesTotal: bits.bytesTotal };
    }
    if (action === 'get') {
      if (bits.state === 'Missing') return { exists: false };
      return { exists: true, jobId: bits.jobId, state: bits.state, bytesTransferred: bits.bytesTransferred, bytesTotal: bits.bytesTotal, errorDescription: '' };
    }
    if (action === 'pause') bits.state = 'Suspended';
    if (action === 'resume') bits.state = 'Transferring';
    if (action === 'cancel') bits.state = 'Cancelled';
    if (action === 'complete') {
      await fs.mkdir(path.dirname(bits.destination), { recursive: true });
      await fs.writeFile(bits.destination, installer);
      bits.state = 'Acknowledged';
    }
    return { success: true };
  };
  const createUpdater = () => createDesktopUpdater({
    platform: 'win32',
    userDataDirectory: () => directory,
    now: () => now,
    app: {
      isPackaged: true,
      getVersion: () => '2.6.4',
      quit: () => { quit = true; }
    },
    net: {
      async fetch(url) {
        assert.equal(url, 'https://api.github.com/repos/AnasAglan/ED-ALL/releases/tags/Education');
        return new Response(JSON.stringify(release), { status: 200 });
      }
    },
    dialog: { async showMessageBox() { return { response: 1 }; } },
    runBits,
    spawn(file, args, spawnOptions) {
      spawnedPath = file;
      assert.deepEqual(args, []);
      assert.equal(spawnOptions.shell, false);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }
  });
  return {
    directory, installer, release, bits, calls, createUpdater,
    advance(ms) { now += ms; },
    get spawnedPath() { return spawnedPath; },
    get quit() { return quit; }
  };
}

test('compares semantic versions correctly, including multi-digit patch versions', () => {
  assert.equal(compareVersions('2.6.10', '2.6.3'), 1);
  assert.equal(compareVersions('2.6.3', '2.6.3'), 0);
  assert.equal(compareVersions('2.6.2', '2.6.3'), -1);
  assert.equal(compareVersions('not-a-version', '2.6.3'), null);
  assert.equal(releaseVersion({ name: 'EdAll Desktop v2.6.5' }), '2.6.5');
});

test('shows an available update, starts a persistent BITS job, and restores progress after recreating the updater', async t => {
  const fixture = await makeFixture(t);
  const updater = fixture.createUpdater();
  const available = await updater.checkForUpdates();
  assert.equal(available.status, 'available');
  assert.equal(available.remoteVersion, '2.6.5');

  const started = await updater.startDownload();
  assert.equal(started.status, 'downloading');
  assert.ok(fixture.calls.some(call => call.action === 'start'));

  fixture.bits.bytesTransferred = 12;
  fixture.advance(1000);
  const progress = await updater.getState();
  assert.equal(progress.status, 'downloading');
  assert.equal(progress.bytesDownloaded, 12);
  assert.equal(progress.totalBytes, fixture.installer.length);
  assert.equal(progress.percent, Math.floor(12 * 100 / fixture.installer.length));
  assert.ok(progress.speedBytesPerSecond > 0);

  await updater.pauseDownload();
  assert.equal((await updater.getState()).status, 'paused');
  await updater.resumeDownload();
  assert.equal((await updater.getState()).status, 'downloading');

  // A fresh main-process updater instance must reconnect to the existing BITS job.
  fixture.bits.bytesTransferred = 24;
  fixture.advance(1000);
  const reopened = fixture.createUpdater();
  const restored = await reopened.getState();
  assert.equal(restored.status, 'downloading');
  assert.equal(restored.remoteVersion, '2.6.5');
  assert.equal(restored.bytesDownloaded, 24);
  assert.ok(fixture.calls.some(call => call.action === 'get'));
});

test('only exposes Install now after the BITS job completes and SHA-256 is verified', async t => {
  const fixture = await makeFixture(t);
  const updater = fixture.createUpdater();
  await updater.checkForUpdates();
  await updater.startDownload();

  fixture.bits.bytesTransferred = fixture.installer.length;
  fixture.bits.state = 'Transferred';
  const ready = await updater.getState();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.percent, 100);
  assert.ok(fixture.calls.some(call => call.action === 'complete'));
  assert.equal(fixture.spawnedPath, null);
  assert.equal(fixture.quit, false);

  const installed = await updater.installNow();
  assert.equal(installed.status, 'installer-launched');
  assert.ok(fixture.spawnedPath.endsWith('ED-ALL-Update-2.6.5.exe'));
  assert.equal(fixture.quit, true);
});

test('pausing and cancelling update leaves a resumable available state, but cancellation removes the BITS job', async t => {
  const fixture = await makeFixture(t);
  const updater = fixture.createUpdater();
  await updater.checkForUpdates();
  await updater.startDownload();
  fixture.bits.bytesTransferred = 10;
  await updater.pauseDownload();
  assert.equal((await updater.getState()).status, 'paused');
  await updater.cancelDownload();
  const state = await updater.getState();
  assert.equal(state.status, 'available');
  assert.ok(fixture.calls.some(call => call.action === 'cancel'));
  assert.equal(fixture.spawnedPath, null);
});

test('refuses an installer with an invalid SHA-256 digest and never runs it', async t => {
  const fixture = await makeFixture(t, { digest: '0'.repeat(64) });
  const updater = fixture.createUpdater();
  await updater.checkForUpdates();
  await updater.startDownload();
  fixture.bits.bytesTransferred = fixture.installer.length;
  fixture.bits.state = 'Transferred';
  const failed = await updater.getState();
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /SHA-256/);
  assert.equal(fixture.spawnedPath, null);
  assert.equal(fixture.quit, false);
  await assert.rejects(updater.installNow(), /التحقق|verified|SHA-256/i);
});

test('skips Windows updater in unpackaged, non-Windows execution', async () => {
  const updater = createDesktopUpdater({
    platform: 'linux',
    app: { isPackaged: false, getVersion: () => '2.6.4' },
    net: { async fetch() { throw new Error('must not request network'); } }
  });
  assert.deepEqual(await updater.checkForUpdates(), { status: 'not-packaged-windows' });
});
