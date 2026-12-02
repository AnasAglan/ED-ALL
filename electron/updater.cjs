'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawn: systemSpawn } = require('node:child_process');

const RELEASE_API = 'https://api.github.com/repos/AnasAglan/ED-ALL/releases/tags/Education';
const USER_AGENT = 'ED-ALL-Desktop-Updater';

function parseVersion(value) {
  const match = String(value || '').match(/(?:^|[^0-9])v?(\d+)\.(\d+)\.(\d+)(?:$|[^0-9])/i);
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return 1;
    if (a[i] < b[i]) return -1;
  }
  return 0;
}

function releaseVersion(release) {
  const fromName = parseVersion(release && release.name);
  if (fromName) return fromName.join('.');
  const fromBody = parseVersion(release && release.body);
  return fromBody ? fromBody.join('.') : null;
}

async function digestFile(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function createDesktopUpdater(dependencies = {}) {
  const app = dependencies.app || require('electron').app;
  const dialog = dependencies.dialog || require('electron').dialog;
  const net = dependencies.net || require('electron').net;
  const spawn = dependencies.spawn || systemSpawn;
  const platform = dependencies.platform || process.platform;
  const tempDirectory = dependencies.tempDirectory || (() => app.getPath('temp'));
  const getWindow = dependencies.getWindow || (() => null);
  const logger = dependencies.logger || console;

  async function showMessage(options) {
    const parent = getWindow();
    return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
  }

  async function downloadAndVerify(asset, version) {
    const downloadUrl = new URL(asset.browser_download_url);
    if (downloadUrl.protocol !== 'https:' || downloadUrl.hostname !== 'github.com') {
      throw new Error('The update download URL is not an approved HTTPS GitHub release URL.');
    }
    const expectedDigest = String(asset.digest || '').match(/^sha256:([a-f0-9]{64})$/i);
    if (!expectedDigest) throw new Error('GitHub did not provide a valid SHA-256 digest for this installer.');

    const response = await net.fetch(downloadUrl.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(180000),
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/octet-stream' },
      bypassCustomProtocolHandlers: true
    });
    if (!response.ok || !response.body) {
      throw new Error('The ED-ALL installer download failed with HTTP ' + response.status + '.');
    }

    const directory = tempDirectory();
    await fsp.mkdir(directory, { recursive: true });
    const installerPath = path.join(directory, 'ED-ALL-Update-' + version + '.exe');
    const partialPath = installerPath + '.partial';
    await fsp.rm(partialPath, { force: true });
    try {
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(partialPath, { flags: 'wx' }));
      const actualDigest = await digestFile(partialPath);
      if (actualDigest.toLowerCase() !== expectedDigest[1].toLowerCase()) {
        throw new Error('The downloaded installer failed SHA-256 verification. It will not be run.');
      }
      await fsp.rm(installerPath, { force: true });
      await fsp.rename(partialPath, installerPath);
      return installerPath;
    } catch (error) {
      await fsp.rm(partialPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function checkForUpdates() {
    if (platform !== 'win32' || !app.isPackaged) return { status: 'not-packaged-windows' };

    const response = await net.fetch(RELEASE_API, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/vnd.github+json' },
      bypassCustomProtocolHandlers: true
    });
    if (!response.ok) throw new Error('Could not check ED-ALL updates (HTTP ' + response.status + ').');

    const release = await response.json();
    if (!release || release.draft || release.prerelease) return { status: 'no-stable-release' };
    const remoteVersion = releaseVersion(release);
    const currentVersion = app.getVersion();
    const comparison = remoteVersion ? compareVersions(remoteVersion, currentVersion) : null;
    if (comparison === null) throw new Error('The latest ED-ALL desktop release has no valid semantic version.');
    if (comparison <= 0) return { status: 'up-to-date', currentVersion, remoteVersion };

    const asset = Array.isArray(release.assets)
      ? release.assets.find(item => item && item.name === 'EdAll-Setup.exe' && item.state === 'uploaded')
      : null;
    if (!asset || !asset.browser_download_url || !asset.digest) {
      throw new Error('The latest ED-ALL desktop release does not contain a verifiable Windows installer.');
    }

    const answer = await showMessage({
      type: 'info',
      title: 'يتوفر تحديث جديد لـ ED-ALL',
      message: 'الإصدار ' + remoteVersion + ' متاح الآن (الإصدار الحالي ' + currentVersion + ').',
      detail: 'هل تريد تنزيل التحديث والتحقق منه ثم تشغيل مُثبّت Windows؟ يمكنك اختيار «لاحقًا»، وسيظهر التنبيه مجددًا عند فتح التطبيق.',
      buttons: ['تنزيل وتثبيت الآن', 'لاحقًا'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (answer.response !== 0) return { status: 'deferred', remoteVersion };

    const installerPath = await downloadAndVerify(asset, remoteVersion);
    const child = spawn(installerPath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      shell: false
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    app.quit();
    return { status: 'installer-launched', remoteVersion };
  }

  return { checkForUpdates };
}

module.exports = { createDesktopUpdater, compareVersions, releaseVersion };
