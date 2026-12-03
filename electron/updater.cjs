'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn: systemSpawn, execFile: systemExecFile } = require('node:child_process');

const RELEASE_API = 'https://api.github.com/repos/AnasAglan/ED-ALL/releases/tags/Education';
const USER_AGENT = 'ED-ALL-Desktop-Updater';
const UPDATE_DIRECTORY = 'updates';
const UPDATE_STATE_FILE = 'update-state.json';
const ALLOWED_JOB_STATES = new Set([
  'Queued', 'Connecting', 'Transferring', 'TransientError',
  'Suspended', 'Transferred', 'Acknowledged', 'Error', 'Cancelled'
]);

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

function isTrustedReleaseAsset(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && url.hostname === 'github.com' &&
      url.username === '' && url.password === '' && !url.port &&
      url.pathname === '/AnasAglan/ED-ALL/releases/download/Education/EdAll-Setup.exe';
  } catch {
    return false;
  }
}

async function digestFile(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function execFileAsync(execFile, file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 500);
        reject(new Error(detail || 'Windows Background Intelligent Transfer Service failed.'));
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

function createPowerShellBitsRunner(execFile = systemExecFile) {
  return async function runBits(action, payload = {}) {
    if (!['start', 'get', 'pause', 'resume', 'cancel', 'complete'].includes(action)) {
      throw new Error('Unsupported Windows update transfer operation.');
    }
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Import-Module BitsTransfer -ErrorAction Stop",
      "$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('" + encodedPayload + "'))",
      '$p = ConvertFrom-Json -InputObject $json',
      "switch ('" + action + "') {",
      "  'start' {",
      "    $job = Start-BitsTransfer -Source ([string]$p.url) -Destination ([string]$p.destination) -Asynchronous -DisplayName ([string]$p.displayName) -Description 'ED-ALL application update' -Priority Foreground",
      "    [pscustomobject]@{ jobId = $job.JobId.ToString(); state = [string]$job.JobState; bytesTransferred = [long]$job.BytesTransferred; bytesTotal = [long]$job.BytesTotal } | ConvertTo-Json -Compress",
      '  }',
      "  'get' {",
      "    $job = Get-BitsTransfer -Id ([guid]$p.jobId) -ErrorAction SilentlyContinue",
      "    if ($null -eq $job) { [pscustomobject]@{ exists = $false } | ConvertTo-Json -Compress }",
      "    else { [pscustomobject]@{ exists = $true; jobId = $job.JobId.ToString(); state = [string]$job.JobState; bytesTransferred = [long]$job.BytesTransferred; bytesTotal = [long]$job.BytesTotal; errorDescription = [string]$job.ErrorDescription } | ConvertTo-Json -Compress }",
      '  }',
      "  'pause' { $job = Get-BitsTransfer -Id ([guid]$p.jobId); Suspend-BitsTransfer -BitsJob $job -Confirm:$false | Out-Null; [pscustomobject]@{ success = $true } | ConvertTo-Json -Compress }",
      "  'resume' { $job = Get-BitsTransfer -Id ([guid]$p.jobId); Resume-BitsTransfer -BitsJob $job -Asynchronous | Out-Null; [pscustomobject]@{ success = $true } | ConvertTo-Json -Compress }",
      "  'cancel' { $job = Get-BitsTransfer -Id ([guid]$p.jobId) -ErrorAction SilentlyContinue; if ($null -ne $job) { Remove-BitsTransfer -BitsJob $job -Confirm:$false | Out-Null }; [pscustomobject]@{ success = $true } | ConvertTo-Json -Compress }",
      "  'complete' { $job = Get-BitsTransfer -Id ([guid]$p.jobId); Complete-BitsTransfer -BitsJob $job -Confirm:$false | Out-Null; [pscustomobject]@{ success = $true } | ConvertTo-Json -Compress }",
      '}'
    ].join('; ');
    const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
    const stdout = await execFileAsync(
      execFile,
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
      { timeout: 30000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }
    );
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error('Windows returned an unreadable update-transfer status.');
    }
  };
}

function createDesktopUpdater(dependencies = {}) {
  const app = dependencies.app || require('electron').app;
  const net = dependencies.net || require('electron').net;
  const spawn = dependencies.spawn || systemSpawn;
  const platform = dependencies.platform || process.platform;
  const userDataDirectory = dependencies.userDataDirectory || (() => app.getPath('userData'));
  const runBits = dependencies.runBits || createPowerShellBitsRunner(dependencies.execFile || systemExecFile);
  const now = dependencies.now || Date.now;
  const logger = dependencies.logger || console;
  const speedSamples = new Map();

  function getDirectory() {
    return path.join(userDataDirectory(), UPDATE_DIRECTORY);
  }

  function getStatePath() {
    return path.join(getDirectory(), UPDATE_STATE_FILE);
  }

  async function readSavedState() {
    try {
      const raw = await fsp.readFile(getStatePath(), 'utf8');
      const state = JSON.parse(raw);
      if (!state || typeof state !== 'object' || !['available', 'downloading', 'paused', 'ready', 'failed'].includes(state.status) ||
          !parseVersion(state.remoteVersion) || !isTrustedReleaseAsset(state.downloadUrl) ||
          !/^sha256:[a-f0-9]{64}$/i.test(state.digest || '') ||
          !path.basename(String(state.installerPath || '')).startsWith('ED-ALL-Update-')) {
        throw new Error('Saved update metadata is invalid.');
      }
      return state;
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      logger.warn('[ED-ALL Desktop] Ignoring invalid update metadata:', error && error.message);
      await fsp.rm(getStatePath(), { force: true }).catch(() => {});
      return null;
    }
  }

  async function writeSavedState(state) {
    await fsp.mkdir(getDirectory(), { recursive: true });
    const destination = getStatePath();
    const temporary = destination + '.partial';
    await fsp.writeFile(temporary, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(temporary, destination);
  }

  async function removeSavedState() {
    const state = await readSavedState();
    if (state && state.jobId) {
      try { await runBits('cancel', { jobId: state.jobId }); } catch (_) {}
    }
    if (state && state.installerPath) await fsp.rm(state.installerPath, { force: true }).catch(() => {});
    await fsp.rm(getStatePath(), { force: true }).catch(() => {});
    speedSamples.clear();
  }

  function installerPathFor(version) {
    return path.join(getDirectory(), 'ED-ALL-Update-' + version + '.exe');
  }

  function publicState(state, speed = 0) {
    const bytesDownloaded = Math.max(0, Number(state.bytesDownloaded) || 0);
    const totalBytes = Math.max(0, Number(state.totalBytes) || 0);
    const percent = totalBytes > 0 ? Math.min(100, Math.floor(bytesDownloaded * 100 / totalBytes)) : null;
    return {
      status: state.status,
      currentVersion: app.getVersion(),
      remoteVersion: state.remoteVersion,
      bytesDownloaded,
      totalBytes,
      percent,
      speedBytesPerSecond: Math.max(0, Number(speed) || 0),
      error: state.error || null
    };
  }

  async function verifyInstaller(state) {
    const installerPath = state.installerPath;
    const stat = await fsp.stat(installerPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0 || (state.totalBytes > 0 && stat.size !== state.totalBytes)) {
      throw new Error('ملف التحديث غير مكتمل. أعد تنزيل التحديث.');
    }
    const actual = await digestFile(installerPath);
    const expected = state.digest.slice('sha256:'.length).toLowerCase();
    if (actual.toLowerCase() !== expected) {
      await fsp.rm(installerPath, { force: true }).catch(() => {});
      throw new Error('فشل التحقق من SHA-256 لملف التحديث. لن يتم تثبيته.');
    }
  }

  async function getState() {
    const state = await readSavedState();
    if (!state) return { status: 'none', currentVersion: app.getVersion() };

    if (compareVersions(state.remoteVersion, app.getVersion()) <= 0) {
      await removeSavedState();
      return { status: 'up-to-date', currentVersion: app.getVersion(), remoteVersion: state.remoteVersion };
    }

    if (state.status !== 'downloading' && state.status !== 'paused') return publicState(state);
    if (!state.jobId) {
      state.status = 'failed';
      state.error = 'تعذر العثور على مهمة تنزيل التحديث المحفوظة.';
      await writeSavedState(state);
      return publicState(state);
    }

    let job;
    try {
      job = await runBits('get', { jobId: state.jobId });
    } catch (error) {
      state.status = 'failed';
      state.error = error && error.message ? error.message : 'تعذر قراءة حالة تنزيل التحديث.';
      await writeSavedState(state);
      return publicState(state);
    }

    if (!job || job.exists === false || job.state === 'Acknowledged') {
      // Recover the narrow crash window where BITS completed the transfer and the
      // installer file was committed, but this process exited before saving "ready".
      try {
        await verifyInstaller(state);
        const stat = await fsp.stat(state.installerPath);
        state.status = 'ready';
        state.bytesDownloaded = stat.size;
        state.totalBytes = stat.size;
        state.jobId = null;
        state.error = null;
        speedSamples.clear();
        await writeSavedState(state);
        return publicState(state);
      } catch (_) {
        state.status = 'failed';
        state.error = 'لم تعد مهمة تنزيل التحديث موجودة، وتعذر التحقق من ملف التثبيت. يمكنك إعادة التنزيل.';
        state.jobId = null;
        await fsp.rm(state.installerPath, { force: true }).catch(() => {});
        await writeSavedState(state);
        return publicState(state);
      }
    }

    if (!ALLOWED_JOB_STATES.has(job.state)) {
      state.status = 'failed';
      state.error = 'أعاد Windows حالة غير معروفة لعملية التنزيل.';
      await writeSavedState(state);
      return publicState(state);
    }

    state.bytesDownloaded = Math.max(0, Number(job.bytesTransferred) || 0);
    state.totalBytes = Math.max(0, Number(job.bytesTotal) || Number(state.assetSize) || 0);

    if (job.state === 'Transferred') {
      try {
        await runBits('complete', { jobId: state.jobId });
        await verifyInstaller(state);
        state.status = 'ready';
        state.bytesDownloaded = state.totalBytes || state.bytesDownloaded;
        state.error = null;
        speedSamples.delete(state.jobId);
        await writeSavedState(state);
        return publicState(state);
      } catch (error) {
        state.status = 'failed';
        state.error = error && error.message ? error.message : 'تعذر التحقق من ملف التحديث.';
        state.jobId = null;
        await fsp.rm(state.installerPath, { force: true }).catch(() => {});
        await writeSavedState(state);
        return publicState(state);
      }
    }

    if (job.state === 'Suspended') state.status = 'paused';
    else if (job.state === 'Error' || job.state === 'Cancelled' || job.state === 'Acknowledged') {
      state.status = 'failed';
      state.error = String(job.errorDescription || 'توقف تنزيل التحديث قبل اكتماله.').slice(0, 500);
      state.jobId = null;
    } else {
      state.status = 'downloading';
      state.error = job.state === 'TransientError' ? String(job.errorDescription || 'انقطع الاتصال مؤقتًا؛ سيحاول Windows الاستكمال.') : null;
    }

    let speed = 0;
    if (state.status === 'downloading' && state.jobId) {
      const current = { at: now(), bytes: state.bytesDownloaded };
      const previous = speedSamples.get(state.jobId);
      if (previous && current.at > previous.at) {
        speed = Math.max(0, (current.bytes - previous.bytes) * 1000 / (current.at - previous.at));
      }
      speedSamples.set(state.jobId, current);
    } else if (state.jobId) {
      speedSamples.delete(state.jobId);
    }
    await writeSavedState(state);
    return publicState(state, speed);
  }

  async function checkForUpdates() {
    if (platform !== 'win32' || !app.isPackaged) return { status: 'not-packaged-windows' };

    const existing = await getState();
    if (['downloading', 'paused', 'ready', 'failed'].includes(existing.status)) return existing;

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
    if (!asset || !asset.browser_download_url || !asset.digest || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest) ||
        !isTrustedReleaseAsset(asset.browser_download_url) || !Number.isFinite(Number(asset.size)) || Number(asset.size) <= 0) {
      throw new Error('The latest ED-ALL desktop release does not contain a verifiable Windows installer.');
    }

    await fsp.mkdir(getDirectory(), { recursive: true });
    const state = {
      status: 'available',
      remoteVersion,
      downloadUrl: asset.browser_download_url,
      digest: asset.digest,
      assetSize: Number(asset.size),
      bytesDownloaded: 0,
      totalBytes: Number(asset.size),
      jobId: null,
      installerPath: installerPathFor(remoteVersion),
      error: null
    };
    await writeSavedState(state);
    return publicState(state);
  }

  async function startDownload() {
    const current = await readSavedState();
    if (!current || !['available', 'failed'].includes(current.status)) {
      throw new Error('لا يوجد تحديث متاح لبدء تنزيله.');
    }
    if (current.jobId) {
      try { await runBits('cancel', { jobId: current.jobId }); } catch (_) {}
    }
    await fsp.mkdir(getDirectory(), { recursive: true });
    await fsp.rm(current.installerPath, { force: true });
    const started = await runBits('start', {
      url: current.downloadUrl,
      destination: current.installerPath,
      displayName: 'ED-ALL Update v' + current.remoteVersion
    });
    if (!started || !started.jobId) throw new Error('تعذر على Windows إنشاء مهمة تنزيل التحديث.');
    current.jobId = String(started.jobId);
    current.status = 'downloading';
    current.bytesDownloaded = Math.max(0, Number(started.bytesTransferred) || 0);
    current.totalBytes = Math.max(0, Number(started.bytesTotal) || Number(current.assetSize) || 0);
    current.error = null;
    speedSamples.delete(current.jobId);
    await writeSavedState(current);
    return getState();
  }

  async function pauseDownload() {
    const state = await readSavedState();
    if (!state || state.status !== 'downloading' || !state.jobId) {
      throw new Error('لا يوجد تنزيل نشط لإيقافه مؤقتًا.');
    }
    await runBits('pause', { jobId: state.jobId });
    state.status = 'paused';
    state.error = null;
    await writeSavedState(state);
    speedSamples.delete(state.jobId);
    return publicState(state);
  }

  async function resumeDownload() {
    const state = await readSavedState();
    if (!state || state.status !== 'paused' || !state.jobId) {
      throw new Error('لا يوجد تنزيل متوقف مؤقتًا لاستكماله.');
    }
    await runBits('resume', { jobId: state.jobId });
    state.status = 'downloading';
    state.error = null;
    await writeSavedState(state);
    speedSamples.delete(state.jobId);
    return publicState(state);
  }

  async function cancelDownload() {
    const state = await readSavedState();
    if (!state) return { status: 'none' };
    if (state.jobId) {
      try { await runBits('cancel', { jobId: state.jobId }); } catch (_) {}
    }
    await fsp.rm(state.installerPath, { force: true }).catch(() => {});
    const next = {
      ...state,
      status: 'available',
      jobId: null,
      bytesDownloaded: 0,
      totalBytes: Number(state.assetSize) || 0,
      error: null
    };
    await writeSavedState(next);
    speedSamples.clear();
    return publicState(next);
  }

  async function installNow() {
    const current = await getState();
    if (current.status !== 'ready') {
      throw new Error('لن يتم تثبيت التحديث قبل اكتمال التنزيل والتحقق من سلامته.');
    }
    const state = await readSavedState();
    await verifyInstaller(state);
    const child = spawn(state.installerPath, [], {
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
    return { status: 'installer-launched', remoteVersion: state.remoteVersion };
  }

  return { checkForUpdates, getState, startDownload, pauseDownload, resumeDownload, cancelDownload, installNow };
}

module.exports = { createDesktopUpdater, compareVersions, releaseVersion, createPowerShellBitsRunner, isTrustedReleaseAsset };
