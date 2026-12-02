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
    name: 'EdAll Desktop v2.6.4',
    draft: false,
    prerelease: false,
    assets: [{
      name: 'EdAll-Setup.exe',
      state: 'uploaded',
      browser_download_url: 'https://github.com/AnasAglan/ED-ALL/releases/download/Education/EdAll-Setup.exe',
      digest: 'sha256:' + digest
    }]
  };
}

test('compares semantic versions correctly, including multi-digit patch versions', () => {
  assert.equal(compareVersions('2.6.10', '2.6.3'), 1);
  assert.equal(compareVersions('2.6.3', '2.6.3'), 0);
  assert.equal(compareVersions('2.6.2', '2.6.3'), -1);
  assert.equal(compareVersions('not-a-version', '2.6.3'), null);
  assert.equal(releaseVersion({ name: 'EdAll Desktop v2.6.4' }), '2.6.4');
});

test('checks GitHub on launch, asks the user, verifies installer SHA-256, and launches only after approval', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'edall-updater-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const installer = Buffer.from('ED-ALL verified installer test fixture');
  const release = makeRelease(installer);
  const child = new EventEmitter();
  child.unref = () => {};
  let requests = 0;
  let prompts = 0;
  let spawnedPath = null;
  let quit = false;

  const updater = createDesktopUpdater({
    platform: 'win32',
    tempDirectory: () => directory,
    app: { isPackaged: true, getVersion: () => '2.6.3', quit: () => { quit = true; } },
    dialog: { async showMessageBox(options) {
      prompts++;
      assert.match(options.message, /2\.6\.4/);
      assert.deepEqual(options.buttons, ['تنزيل وتثبيت الآن', 'لاحقًا']);
      return { response: 0 };
    } },
    net: { async fetch(url) {
      requests++;
      if (url.includes('/releases/tags/')) return new Response(JSON.stringify(release), { status: 200 });
      return new Response(installer, { status: 200 });
    } },
    spawn(file, args, options) {
      spawnedPath = file;
      assert.deepEqual(args, []);
      assert.equal(options.shell, false);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }
  });

  const result = await updater.checkForUpdates();
  assert.equal(result.status, 'installer-launched');
  assert.equal(requests, 2);
  assert.equal(prompts, 1);
  assert.equal(quit, true);
  assert.ok(spawnedPath.endsWith('ED-ALL-Update-2.6.4.exe'));
  assert.deepEqual(await fs.readFile(spawnedPath), installer);
});

test('does not download or install when the user defers the update', async () => {
  let requests = 0;
  let spawnCalled = false;
  let quit = false;
  const updater = createDesktopUpdater({
    platform: 'win32',
    app: { isPackaged: true, getVersion: () => '2.6.3', quit: () => { quit = true; } },
    dialog: { async showMessageBox() { return { response: 1 }; } },
    net: { async fetch() {
      requests++;
      return new Response(JSON.stringify(makeRelease(Buffer.from('fixture'))), { status: 200 });
    } },
    spawn() { spawnCalled = true; throw new Error('installer must not start after deferral'); }
  });

  const result = await updater.checkForUpdates();
  assert.equal(result.status, 'deferred');
  assert.equal(requests, 1);
  assert.equal(spawnCalled, false);
  assert.equal(quit, false);
});

test('refuses an installer with an invalid SHA-256 digest and never runs it', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'edall-updater-bad-digest-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let spawnCalled = false;
  let quit = false;
  const updater = createDesktopUpdater({
    platform: 'win32',
    tempDirectory: () => directory,
    app: { isPackaged: true, getVersion: () => '2.6.3', quit: () => { quit = true; } },
    dialog: { async showMessageBox() { return { response: 0 }; } },
    net: { async fetch(url) {
      if (url.includes('/releases/tags/')) {
        return new Response(JSON.stringify(makeRelease(Buffer.from('fixture'), '0'.repeat(64))), { status: 200 });
      }
      return new Response(Buffer.from('tampered installer'), { status: 200 });
    } },
    spawn() { spawnCalled = true; throw new Error('unverified installer must not run'); }
  });

  await assert.rejects(updater.checkForUpdates(), /SHA-256 verification/);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal(spawnCalled, false);
  assert.equal(quit, false);
});

test('skips Windows updater in unpackaged, non-Windows execution', async () => {
  const updater = createDesktopUpdater({
    platform: 'linux',
    app: { isPackaged: false, getVersion: () => '2.6.3' },
    dialog: { async showMessageBox() { throw new Error('must not prompt'); } },
    net: { async fetch() { throw new Error('must not request network'); } }
  });
  assert.deepEqual(await updater.checkForUpdates(), { status: 'not-packaged-windows' });
});
