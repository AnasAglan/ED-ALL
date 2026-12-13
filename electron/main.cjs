const { app, BrowserWindow, ipcMain, Menu, protocol, net, shell, safeStorage } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { fileURLToPath } = require('node:url');
const { OfflineLibrary } = require('./offline-library.cjs');
const { assertSafeStorageAvailable } = require('./safe-storage-adapter.cjs');
const { createDesktopUpdater } = require('./updater.cjs');
// Store builds are updated by Microsoft Store, never by the direct-download EXE updater.
const isMicrosoftStorePackage = fsSync.existsSync(path.join(__dirname, 'microsoft-store-package.json'));
const ORIGIN = 'https://edall.lovable.app';
const HOME = ORIGIN + '/ed_master.html';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const streams = new Map(), jobs = new Map(), cache = new Map();
let windowRef, downloadsWindowRef, updaterWindowRef, desktopUpdater, toolReady, offlineLibrary, activeOfflineUserId = null, offlineAccountSyncRevision = 0;
const offlineDownloadJobs = new Map();
let cachedPlatformHtml = null, platformRefreshPromise = null, platformRefreshStartedThisRun = false;
// Versioned cache prevents a stale cache from an older installer from overriding this build.
const getPlatformCachePath = () => path.join(app.getPath('userData'), 'platform-v2.6.5.html');
protocol.registerSchemesAsPrivileged([{ scheme: 'edmedia', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } }]);
const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
}
app.setAsDefaultProtocolClient('edall');
const run = (exe, args, timeout = 90000) => new Promise((resolve, reject) => {
  execFile(exe, args, { timeout, maxBuffer: 24 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
    if (err) reject(new Error('Video extraction unavailable; YouTube may require verification.'));
    else resolve(stdout);
  });
});
const mediaHost = hostname => hostname === 'googlevideo.com' || hostname.endsWith('.googlevideo.com');
const frameAllowed = raw => {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && [
      'edall.lovable.app', 'youtube.com', 'youtube-nocookie.com', 'dailymotion.com', 'mediadelivery.net', 'bunny.net'
    ].some(host => url.hostname === host || (host !== 'edall.lovable.app' && url.hostname.endsWith('.' + host)));
  } catch { return false; }
};
function isOfflineUiUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'file:') return false;
    const resolved = path.resolve(fileURLToPath(url));
    return resolved === path.resolve(__dirname, 'offline.html') ||
      resolved === path.resolve(__dirname, 'offline-start.html');
  } catch { return false; }
}
function assertMainFrame(event, allowOfflineUi = false) {
  if (
    !windowRef ||
    windowRef.isDestroyed() ||
    event.sender !== windowRef.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) throw new Error('Access denied');
  try {
    if (new URL(event.senderFrame.url).origin === ORIGIN) return;
  } catch {}
  if (allowOfflineUi && isOfflineUiUrl(event.senderFrame.url)) return;
  throw new Error('Access denied');
}

function assertDownloadsFrame(event) {
  if (
    !downloadsWindowRef ||
    downloadsWindowRef.isDestroyed() ||
    event.sender !== downloadsWindowRef.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    !isOfflineUiUrl(event.senderFrame.url)
  ) throw new Error('Access denied');
}


function isUpdaterUiUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'file:') return false;
    return path.resolve(fileURLToPath(url)) === path.resolve(__dirname, 'updater.html');
  } catch { return false; }
}

function assertUpdaterFrame(event) {
  if (
    !updaterWindowRef ||
    updaterWindowRef.isDestroyed() ||
    event.sender !== updaterWindowRef.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    !isUpdaterUiUrl(event.senderFrame.url)
  ) throw new Error('Access denied');
}

async function openUpdaterWindow() {
  if (updaterWindowRef && !updaterWindowRef.isDestroyed()) {
    updaterWindowRef.show();
    updaterWindowRef.focus();
    return true;
  }
  updaterWindowRef = new BrowserWindow({
    width: 640, height: 580, minWidth: 520, minHeight: 520,
    title: 'ED-ALL — تحديث البرنامج',
    icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true,
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'updater-preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      webviewTag: false, devTools: false
    }
  });
  updaterWindowRef.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  updaterWindowRef.webContents.on('will-navigate', (event, raw) => {
    if (!isUpdaterUiUrl(raw)) event.preventDefault();
  });
  updaterWindowRef.on('closed', () => { updaterWindowRef = null; });
  await updaterWindowRef.loadFile(path.join(__dirname, 'updater.html'));
  return true;
}

function publishOfflineDownload(job) {
  if (!job) return;
  const snapshot = job.snapshot();
  for (const target of [windowRef, downloadsWindowRef]) {
    if (!target || target.isDestroyed()) continue;
    try { target.webContents.send('edall:offline-download-update', snapshot); } catch (_) {}
  }
}

function createOfflineDownloadJob(videoId, height) {
  const controller = new AbortController();
  const id = crypto.randomUUID();
  let paused = false;
  let cancelled = false;
  let wakePaused = null;
  let bytesDownloaded = 0;
  let totalBytes = null;
  let speedBytesPerSecond = 0;
  let lastSpeedBytes = 0;
  let lastSpeedAt = Date.now();
  let stage = 'preparing';
  const job = {
    id, videoId: String(videoId), height: Number(height), title: 'Video',
    status: 'preparing', error: null, result: null,
    signal: controller.signal,
    isPaused() { return paused && !cancelled; },
    async checkpoint() {
      while (paused && !cancelled) {
        await new Promise(resolve => { wakePaused = resolve; });
        wakePaused = null;
      }
      if (cancelled || controller.signal.aborted) {
        const error = new Error('تم إلغاء التنزيل.');
        error.code = 'DOWNLOAD_CANCELLED';
        throw error;
      }
    },
    setMeta(values = {}) {
      if (values.title) job.title = String(values.title).slice(0, 160);
      if (Number.isFinite(Number(values.totalBytes)) && Number(values.totalBytes) > 0) totalBytes = Number(values.totalBytes);
      if (values.stage) stage = String(values.stage);
      if (!paused && !cancelled) job.status = stage === 'preparing' ? 'preparing' : 'downloading';
      publishOfflineDownload(job);
    },
    update(progress = {}) {
      if (Number.isFinite(Number(progress.bytesDownloaded))) bytesDownloaded = Math.max(bytesDownloaded, Number(progress.bytesDownloaded));
      if (Number.isFinite(Number(progress.totalBytes)) && Number(progress.totalBytes) > 0) totalBytes = Number(progress.totalBytes);
      if (progress.stage) stage = String(progress.stage);
      const now = Date.now();
      const elapsed = now - lastSpeedAt;
      if (elapsed >= 600) {
        speedBytesPerSecond = Math.max(0, (bytesDownloaded - lastSpeedBytes) * 1000 / elapsed);
        lastSpeedBytes = bytesDownloaded;
        lastSpeedAt = now;
      }
      if (!paused && !cancelled) job.status = 'downloading';
      publishOfflineDownload(job);
    },
    pause() {
      if (cancelled || job.status === 'completed' || paused) return false;
      paused = true;
      job.status = 'paused';
      publishOfflineDownload(job);
      return true;
    },
    resume() {
      if (cancelled || !paused) return false;
      paused = false;
      job.status = 'downloading';
      if (wakePaused) wakePaused();
      publishOfflineDownload(job);
      return true;
    },
    cancel() {
      if (cancelled || job.status === 'completed') return false;
      cancelled = true;
      paused = false;
      job.status = 'cancelled';
      controller.abort();
      if (wakePaused) wakePaused();
      publishOfflineDownload(job);
      return true;
    },
    complete(result) {
      job.status = 'completed';
      job.result = result || null;
      if (result && Number.isFinite(Number(result.sizeBytes))) bytesDownloaded = Number(result.sizeBytes);
      speedBytesPerSecond = 0;
      publishOfflineDownload(job);
    },
    fail(error) {
      job.error = String(error && error.message || error || 'Download failed').slice(0, 500);
      job.status = cancelled ? 'cancelled' : 'failed';
      speedBytesPerSecond = 0;
      publishOfflineDownload(job);
    },
    snapshot() {
      return {
        id, videoId: job.videoId, title: job.title, height: job.height,
        status: job.status, stage, bytesDownloaded, totalBytes,
        speedBytesPerSecond,
        percent: totalBytes > 0 ? Math.min(100, Math.floor(bytesDownloaded * 100 / totalBytes)) : null,
        error: job.error
      };
    }
  };
  return job;
}

function getActiveOfflineDownloads() {
  return [...offlineDownloadJobs.values()]
    .filter(job => ['preparing', 'downloading', 'paused'].includes(job.status))
    .map(job => job.snapshot());
}

async function openDownloadsWindow(userId = activeOfflineUserId) {
  if (!UUID_PATTERN.test(String(userId || ''))) {
    throw new Error('Sign in to ED-ALL before opening your downloads.');
  }
  if (downloadsWindowRef && !downloadsWindowRef.isDestroyed()) {
    downloadsWindowRef.show();
    downloadsWindowRef.focus();
    downloadsWindowRef.webContents.send('edall:offline-downloads-refresh');
    return true;
  }
  downloadsWindowRef = new BrowserWindow({
    width: 1120, height: 820, minWidth: 680, minHeight: 560,
    title: 'ED-ALL — التنزيلات',
    icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      webviewTag: false, devTools: false
    }
  });
  downloadsWindowRef.setContentProtection(true);
  downloadsWindowRef.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  downloadsWindowRef.webContents.on('will-navigate', (event, raw) => {
    if (!isOfflineUiUrl(raw)) event.preventDefault();
  });
  downloadsWindowRef.on('closed', () => { downloadsWindowRef = null; });
  await downloadsWindowRef.loadFile(path.join(__dirname, 'offline.html'), { query: { userId } });
  return true;
}
function withMediaIdleTimeout(source, timeoutMs = 90000, control = null) {
  let timer = null;
  const upstream = source;
  const output = new Transform({
    transform(chunk, encoding, callback) {
      resetTimer();
      callback(null, chunk);
    },
    flush(callback) {
      clearTimer();
      callback();
    },
    destroy(error, callback) {
      clearTimer();
      callback(error);
    }
  });
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const resetTimer = () => {
    clearTimer();
    timer = setTimeout(() => {
      if (control && typeof control.isPaused === 'function' && control.isPaused()) {
        resetTimer();
        return;
      }
      const error = new Error('The media stream stopped sending data for too long.');
      error.code = 'ETIMEDOUT';
      output.destroy(error);
    }, timeoutMs);
    timer.unref?.();
  };
  resetTimer();
  upstream.pipe(output);
  output.once('close', () => {
    clearTimer();
    if (!upstream.destroyed) upstream.destroy();
  });
  return output;
}

function getRegisteredStream(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Offline source is invalid.'); }
  if (url.protocol !== 'edmedia:' || url.hostname !== 'stream') {
    throw new Error('Only the active desktop yt-dlp stream can be saved.');
  }
  const stream = streams.get(url.pathname.slice(1));
  if (!stream || stream.expire < Date.now()) {
    const error = new Error('The media source expired; refresh the yt-dlp formats and try again.');
    error.status = 410;
    throw error;
  }
  return stream;
}
async function authorizeOfflineDownload({ courseId, lessonId, videoId, accessToken, supabaseUrl, publishableKey }) {
  if (!UUID_PATTERN.test(String(courseId || '')) || !UUID_PATTERN.test(String(lessonId || ''))) {
    throw new Error('A valid course and lesson are required for offline authorization.');
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))) {
    throw new Error('Invalid video ID.');
  }
  if (typeof accessToken !== 'string' || accessToken.length < 40 || accessToken.length > 8192) {
    throw new Error('Sign in to ED-ALL before saving this lesson.');
  }
  if (typeof publishableKey !== 'string' || !publishableKey.trim() || publishableKey.length > 2048) {
    throw new Error('The platform public backend key is unavailable.');
  }
  // Never accept a privileged service-role key from the renderer.
  if (publishableKey.split('.').length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(publishableKey.split('.')[1], 'base64url').toString('utf8'));
      if (payload.role === 'service_role') throw new Error('Privileged backend keys are not accepted.');
    } catch (error) {
      if (error && error.message === 'Privileged backend keys are not accepted.') throw error;
    }
  }
  let backend;
  try { backend = new URL(String(supabaseUrl || '')); }
  catch { throw new Error('The platform backend URL is invalid.'); }
  const host = backend.hostname.toLowerCase();
  if (
    backend.protocol !== 'https:' ||
    backend.username || backend.password ||
    !(host.endsWith('.supabase.co') || host.endsWith('.lovable.cloud')) ||
    backend.search || backend.hash
  ) throw new Error('The platform backend URL is not an approved HTTPS Supabase endpoint.');

  const stagingBackend =
    host === 'c--4d956767-2768-416c-981b-79ff624686eb-prod.lovable.cloud' ||
    host === 'atpltvpwfammcnxcpvop.supabase.co';
  // Both environments use their isolated Cloudflare JWT/RLS Worker.
  // The Worker owns its backend URL and publishable key; native clients send
  // only the caller's short-lived access token and exact lesson/video IDs.
  const endpoint = stagingBackend
    ? new URL('https://edall-offline-download-auth-staging.anasaglan2011.workers.dev/')
    : new URL('https://edall-offline-download-auth.anasaglan2011.workers.dev/');
  const requestHeaders = {
    Authorization: 'Bearer ' + accessToken,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
  // Native requests omit Origin and CORS preflight; the Worker still verifies
  // the bearer JWT and applies caller-scoped Supabase RLS before authorizing.
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(30000),
      headers: requestHeaders,
      body: JSON.stringify({
        course_id: courseId,
        lesson_id: lessonId,
        video_id: videoId
      })
    });
  } catch {
    throw new Error('Could not contact ED-ALL to authorize this offline download.');
  }

  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.authorized !== true) {
    const message = result && typeof result.error === 'string' ? result.error : '';
    throw new Error(message || 'This lesson is not authorized for offline download by the current account.');
  }
  if (
    !UUID_PATTERN.test(String(result.user_id || '')) ||
    result.course_id !== courseId ||
    result.lesson_id !== lessonId ||
    result.video_id !== videoId
  ) throw new Error('The authorization service returned an invalid account or lesson binding.');
  return result.user_id;
}

async function verifyOfflineAccountSession({ userId, accessToken, supabaseUrl, publishableKey }) {
  if (!UUID_PATTERN.test(String(userId || ''))) throw new Error('Invalid ED-ALL account ID.');
  if (typeof accessToken !== 'string' || accessToken.length < 40 || accessToken.length > 8192) {
    throw new Error('An active ED-ALL session is required.');
  }
  if (typeof publishableKey !== 'string' || !publishableKey.trim() || publishableKey.length > 2048) {
    throw new Error('The platform public backend key is unavailable.');
  }
  let backend;
  try { backend = new URL(String(supabaseUrl || '')); }
  catch { throw new Error('The platform backend URL is invalid.'); }
  const host = backend.hostname.toLowerCase();
  if (
    backend.protocol !== 'https:' || backend.username || backend.password ||
    !(host.endsWith('.supabase.co') || host.endsWith('.lovable.cloud')) ||
    backend.search || backend.hash
  ) throw new Error('The platform backend URL is not an approved HTTPS Supabase endpoint.');

  let response;
  try {
    response = await fetch(new URL('/auth/v1/user', backend.origin), {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: 'Bearer ' + accessToken,
        apikey: publishableKey,
        Accept: 'application/json'
      }
    });
  } catch {
    throw new Error('Could not verify the current ED-ALL account with the platform.');
  }
  const profile = await response.json().catch(() => null);
  if (!response.ok || !profile || profile.id !== userId) {
    throw new Error('The current ED-ALL session does not match this account.');
  }
  return userId;
}

async function estimateRemoteSize(reference) {
  if (!reference || typeof reference.url !== 'string') return null;
  const headers = reference.headers || {};
  try {
    const head = await net.fetch(reference.url, {
      method: 'HEAD',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
      bypassCustomProtocolHandlers: true
    });
    const value = Number(head.headers.get('content-length'));
    if (head.ok && Number.isFinite(value) && value > 0) return value;
  } catch (_) {}
  try {
    const rangeHeaders = { ...headers, Range: 'bytes=0-0' };
    const probe = await net.fetch(reference.url, {
      method: 'GET',
      headers: rangeHeaders,
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
      bypassCustomProtocolHandlers: true
    });
    const range = probe.headers.get('content-range') || '';
    const total = Number((range.match(/\/(\d+)$/) || [])[1]);
    if (probe.body) await probe.body.cancel().catch(() => {});
    if (probe.ok && Number.isFinite(total) && total > 0) return total;
  } catch (_) {}
  return null;
}

async function ensureOfflineDiskSpace(videoReference, audioReference) {
  await fs.mkdir(offlineLibrary.directory, { recursive: true });
  let available;
  try {
    const stats = await fs.statfs(offlineLibrary.directory);
    available = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    throw new Error('تعذر التحقق من المساحة الحرة على الجهاز. تحقق من مساحة القرص قبل التنزيل.');
  }
  const [videoSize, audioSize] = await Promise.all([
    estimateRemoteSize(videoReference),
    estimateRemoteSize(audioReference)
  ]);
  const knownEstimate = (videoSize || 0) + (audioSize || 0);
  const required = knownEstimate > 0
    ? Math.ceil(knownEstimate * 1.15 + 64 * 1024 * 1024)
    : 512 * 1024 * 1024;
  if (available < required) {
    const gb = value => (value / (1024 ** 3)).toFixed(2);
    throw new Error(
      'مساحة التخزين غير كافية. المساحة المتاحة: ' + gb(available) +
      ' GB، والمساحة المقدّرة المطلوبة مع هامش أمان: ' + gb(required) +
      ' GB. احذف بعض الملفات أو اختر جودة أقل ثم أعد المحاولة.'
    );
  }
  return {
    availableBytes: available,
    estimatedBytes: knownEstimate || null,
    videoBytes: videoSize || Number(videoReference.sizeBytes) || null,
    audioBytes: audioSize || Number(audioReference.sizeBytes) || null,
    requiredBytes: required
  };
}

async function downloadOfflineVideo(id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey, downloadJob) {
  if (process.platform !== 'win32') throw new Error('Encrypted offline downloads are currently supported on Windows only.');
  if (!offlineLibrary) throw new Error('Encrypted offline storage is unavailable.');
  await assertSafeStorageAvailable(safeStorage);
  if (!/^[a-zA-Z0-9_-]{11}$/.test(String(id))) throw new Error('Invalid video ID.');
  downloadJob.setMeta({ stage: 'preparing' });
  await downloadJob.checkpoint();
  const userId = await authorizeOfflineDownload({
    courseId, lessonId, videoId: String(id), accessToken, supabaseUrl, publishableKey
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await downloadJob.checkpoint();
    const bundle = await extract(String(id), attempt > 0);
    const selected = bundle.videos.find(item => item.h === Number(height) && item.hasAudio === false);
    if (!selected) throw new Error('The selected quality has no separate video-only stream.');
    if (!bundle.audio || !bundle.audio.url) throw new Error('This video has no compatible separate audio stream and cannot be saved.');
    try {
      // Validate the short-lived registered stream tokens inside the refreshable
      // attempt. If a token expires between the quality picker and Download,
      // the next pass forces yt-dlp to issue fresh URLs instead of failing early.
      const video = getRegisteredStream(selected.url);
      const audio = getRegisteredStream(bundle.audio.url);
      if (!video || !audio) throw new Error('The extracted media URLs expired. Please try the download again.');
      const disk = await ensureOfflineDiskSpace(video, audio);
      const totalBytes = Number(disk.estimatedBytes) > 0 ? Number(disk.estimatedBytes) : null;
      video.sizeBytes = Number(disk.videoBytes) > 0 ? Number(disk.videoBytes) : video.sizeBytes;
      audio.sizeBytes = Number(disk.audioBytes) > 0 ? Number(disk.audioBytes) : audio.sizeBytes;
      downloadJob.setMeta({ title: bundle.title, totalBytes, stage: 'downloading' });
      const saved = await offlineLibrary.save({
        userId,
        title: bundle.title,
        videoId: String(id),
        height: selected.h,
        video: { ...video, mimeType: selected.mimeType || video.mimeType || 'video/mp4' },
        audio: { ...audio, mimeType: bundle.audio.mimeType || audio.mimeType || 'audio/mp4' },
        control: downloadJob,
        onProgress: progress => downloadJob.update(progress)
      });
      await downloadJob.checkpoint();
      await offlineLibrary.rememberAccount(userId);
      activeOfflineUserId = userId;
      return saved;
    } catch (error) {
      if (attempt === 0 && (error && (error.status === 403 || error.status === 410))) continue;
      throw error;
    }
  }
  throw new Error('تعذر تجديد روابط الفيديو. أعد المحاولة.');
}

async function prepareTools() {
  // Use the pinned binaries bundled with the installer directly.
  // Avoid copying large EXEs to userData or updating them at runtime.
  const dir = path.join(__dirname, 'bin');
  for (const name of ['yt-dlp.exe', 'deno.exe']) {
    const file = path.join(dir, name);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size < 1000000) throw new Error(name + ' is missing or invalid');
  }
  return dir;
}
function registerStream(format, commonHeaders) {
  const url = new URL(format.url);
  if (url.protocol !== 'https:' || !mediaHost(url.hostname)) throw new Error('Unexpected video source');
  const token = crypto.randomBytes(24).toString('hex');
  const expire = Number(url.searchParams.get('expire')) * 1000 || Date.now() + 3600000;
  const headers = {};
  for (const [key, value] of Object.entries({ ...commonHeaders, ...format.http_headers })) {
    if (['user-agent', 'referer', 'origin', 'accept', 'accept-language'].includes(key.toLowerCase()) && typeof value === 'string' && !/[\r\n]/.test(value)) headers[key] = value;
  }
  const mimeType = format.vcodec === 'none'
    ? (format.ext === 'webm' ? 'audio/webm' : 'audio/mp4')
    : (format.ext === 'webm' ? 'video/webm' : 'video/mp4');
  const sizeBytes = Number(format.filesize || format.filesize_approx) || null;
  streams.set(token, { url: url.href, headers, expire, mimeType, sizeBytes });
  return { url: 'edmedia://stream/' + token, expire, mimeType, sizeBytes };
}
async function extract(id, force) {
  const previous = cache.get(id);
  if (!force && previous && previous.expiresAt > Date.now() + 180000) return previous;
  if (jobs.has(id)) return jobs.get(id);
  const task = (async () => {
    const dir = await toolReady;
    const raw = await run(path.join(dir, 'yt-dlp.exe'), [
      '--dump-single-json', '--no-playlist', '--skip-download', '--no-warnings',
      '--socket-timeout', '30', '--retries', '10', '--extractor-retries', '5', '--fragment-retries', '10',
      '--js-runtimes', 'deno:' + path.join(dir, 'deno.exe'), 'https://www.youtube.com/watch?v=' + id
    ]);
    const info = JSON.parse(raw);
    const usable = (info.formats || []).filter(f => f.url && /^https:\/\//.test(f.url) && !String(f.protocol || '').includes('m3u8') && !String(f.protocol || '').includes('dash'));
    const audioFormat = usable.filter(f => f.vcodec === 'none' && f.acodec && f.acodec !== 'none' && ['m4a','webm','mp4'].includes(f.ext)).sort((a,b) => (b.abr || 0) - (a.abr || 0))[0];
    const heights = new Map();
    const rank = f => (String(f.vcodec).startsWith('avc1') ? 300000 : String(f.vcodec).startsWith('vp9') ? 200000 : 0) + (f.tbr || 0);
    // Offline downloads are always split: video-only stream + audio-only stream.
    // Never silently fall back to a muxed stream, because the native library stores
    // each track in its own independently authenticated encrypted file.
    for (const f of usable) {
      if (!f.height || !f.vcodec || f.vcodec === 'none' || f.acodec !== 'none' || !['mp4','webm'].includes(f.ext)) continue;
      if (!audioFormat) continue;
      const old = heights.get(f.height);
      if (!old || rank(f) > rank(old)) heights.set(f.height, f);
    }
    if (!heights.size || !audioFormat) throw new Error('No separate video-only and audio-only formats are available for this video.');
    const videos = [...heights.values()].sort((a,b) => b.height - a.height).map(f => ({
      h: f.height,
      hasAudio: false,
      ...registerStream(f, info.http_headers)
    }));
    const audio = registerStream(audioFormat, info.http_headers);
    const result = { title: info.title || 'Video', videos, audio, expiresAt: Math.min(...videos.map(v => v.expire), audio ? audio.expire : Infinity) };
    cache.set(id, result);
    for (const [token, stream] of streams) if (stream.expire < Date.now()) streams.delete(token);
    if (cache.size > 30) cache.delete(cache.keys().next().value);
    return result;
  })();
  jobs.set(id, task);
  try { return await task; } finally { jobs.delete(id); }
}
const validPlatformHtml = html => typeof html === 'string'
  && html.length > 100000
  && html.includes('async function _edDesktopOpen')
  && html.includes('</html>');

async function readPlatformCache() {
  if (cachedPlatformHtml && validPlatformHtml(cachedPlatformHtml)) return cachedPlatformHtml;
  try {
    const saved = await fs.readFile(getPlatformCachePath(), 'utf8');
    if (validPlatformHtml(saved)) {
      cachedPlatformHtml = saved;
      return saved;
    }
  } catch (_) {}
  return null;
}

async function refreshPlatformCacheOnce() {
  if (platformRefreshPromise) return platformRefreshPromise;
  if (platformRefreshStartedThisRun) return null;
  platformRefreshStartedThisRun = true;
  platformRefreshPromise = (async () => {
    // A unique URL plus no-cache headers prevents reusing an old HTML response.
    // This check is awaited by platformSnapshot at every app launch.
    const response = await net.fetch(HOME + '?live_sync=' + Date.now(), {
      bypassCustomProtocolHandlers: true,
      signal: AbortSignal.timeout(12000),
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache, no-store', 'Pragma': 'no-cache' }
    });
    if (!response.ok) throw new Error('Platform refresh returned HTTP ' + response.status);
    const next = await response.text();
    if (!validPlatformHtml(next)) throw new Error('Downloaded platform HTML failed validation');
    const cachePath = getPlatformCachePath();
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    const tempPath = cachePath + '.tmp';
    await fs.writeFile(tempPath, next, 'utf8');
    try {
      await fs.rename(tempPath, cachePath);
    } catch (_) {
      await fs.writeFile(cachePath, next, 'utf8');
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
    cachedPlatformHtml = next;
    return next;
  })();
  try {
    return await platformRefreshPromise;
  } catch (error) {
    // Offline/time-out: keep the last validated cache or packaged copy usable.
    console.warn('Could not check for the latest EdAll website version:', error && error.message ? error.message : error);
    return null;
  } finally {
    platformRefreshPromise = null;
  }
}

async function platformSnapshot() {
  // Every app launch checks the currently deployed website before showing it.
  // If online, the newly downloaded HTML is saved and used immediately.
  // If the request fails, fall back to the last validated local copy.
  const latest = await refreshPlatformCacheOnce();
  if (latest && validPlatformHtml(latest)) {
    // Clear Chromium's HTTP cache only after a successful live check so fixed-name
    // JS/CSS assets are requested again instead of an older cached copy.
    try { await windowRef.webContents.session.clearCache(); } catch (_) {}
    return latest;
  }

  const saved = await readPlatformCache();
  if (saved) return saved;

  // First run while offline: use the HTML that was validated and bundled at build time.
  const packaged = await fs.readFile(path.join(__dirname, 'platform', 'ed_master.html'), 'utf8');
  if (validPlatformHtml(packaged)) {
    cachedPlatformHtml = packaged;
    return packaged;
  }
  throw new Error('The platform is unavailable and no valid offline copy exists.');
}

if (singleInstanceLock) app.whenReady().then(async () => {
  toolReady = prepareTools();
  offlineLibrary = new OfflineLibrary({
    directory: path.join(app.getPath('userData'), 'offline-media'),
    safeStorage,
    fetchMedia: async (reference, control) => {
      let lastStatus = 0;
      let upstreamRetryAfter = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const upstream = await net.fetch(reference.url, {
            headers: reference.headers,
            signal: control && control.signal && typeof AbortSignal.any === 'function'
              ? AbortSignal.any([control.signal, AbortSignal.timeout(6 * 60 * 60 * 1000)])
              : (control && control.signal ? control.signal : AbortSignal.timeout(6 * 60 * 60 * 1000)),
            redirect: 'follow',
            bypassCustomProtocolHandlers: true
          });
          lastStatus = upstream.status;
          upstreamRetryAfter = upstream.headers.get('retry-after');
          if (upstream.ok && upstream.body) {
            return {
              status: upstream.status,
              contentType: upstream.headers.get('content-type') || reference.mimeType,
              contentRange: upstream.headers.get('content-range'),
              retryAfter: upstream.headers.get('retry-after'),
              body: withMediaIdleTimeout(Readable.fromWeb(upstream.body), 90000, control)
            };
          }
          const shouldRetry = [408, 425, 429, 500, 502, 503, 504].includes(upstream.status);
          if (upstream.body) await upstream.body.cancel().catch(() => {});
          if (!shouldRetry || attempt === 7) {
            return {
              status: upstream.status,
              body: null,
              contentType: upstream.headers.get('content-type') || reference.mimeType,
              contentRange: upstream.headers.get('content-range'),
              retryAfter: upstream.headers.get('retry-after')
            };
          }
        } catch (error) {
          if ((control && control.signal && control.signal.aborted) || attempt === 7) throw error;
        }
        if (control && control.signal && control.signal.aborted) {
          throw new Error('تم إلغاء التنزيل.');
        }
        const retryAfter = Number(upstreamRetryAfter || 0);
        await new Promise(resolve => setTimeout(resolve, retryAfter > 0
          ? Math.min(15000, Math.max(250, retryAfter * 1000))
          : Math.min(8000, 750 * (2 ** attempt))));
      }
      return { status: lastStatus, body: null, contentType: reference.mimeType };
    }
  });
  activeOfflineUserId = await offlineLibrary.getRememberedAccount();
  await offlineLibrary.purgeExpired().catch(error => console.warn('[ED-ALL Desktop] Expiry cleanup failed:', error && error.message));

  ipcMain.handle('edall:set-offline-account', async (event, userId, accessToken, supabaseUrl, publishableKey, revision) => {
    assertMainFrame(event);
    if (!Number.isSafeInteger(revision) || revision <= offlineAccountSyncRevision) return false;
    const verifiedUserId = await verifyOfflineAccountSession({ userId, accessToken, supabaseUrl, publishableKey });
    if (revision <= offlineAccountSyncRevision) return false;
    offlineAccountSyncRevision = revision;
    await offlineLibrary.rememberAccount(verifiedUserId);
    activeOfflineUserId = verifiedUserId;
    return true;
  });
  ipcMain.handle('edall:clear-offline-account', async (event, revision) => {
    assertMainFrame(event);
    if (!Number.isSafeInteger(revision) || revision <= offlineAccountSyncRevision) return false;
    offlineAccountSyncRevision = revision;
    await offlineLibrary.clearRememberedAccount();
    activeOfflineUserId = null;
    return true;
  });
  ipcMain.handle('edall:formats', (event, id, force) => {
    assertMainFrame(event);
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) throw new Error('Access denied');
    return extract(id, force === true);
  });
  ipcMain.handle('edall:download-offline', async (event, id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey) => {
    assertMainFrame(event);
    const job = createOfflineDownloadJob(id, height);
    offlineDownloadJobs.set(job.id, job);
    publishOfflineDownload(job);
    try {
      const saved = await downloadOfflineVideo(id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey, job);
      job.complete(saved);
      if (downloadsWindowRef && !downloadsWindowRef.isDestroyed()) downloadsWindowRef.webContents.send('edall:offline-downloads-refresh');
      return saved;
    } catch (error) {
      job.fail(error);
      throw error;
    } finally {
      setTimeout(() => {
        if (['completed', 'failed', 'cancelled'].includes(job.status)) {
          offlineDownloadJobs.delete(job.id);
          publishOfflineDownload(job);
        }
      }, 12000).unref?.();
    }
  });
  ipcMain.handle('edall:find-offline', async (event, videoId) => {
    assertMainFrame(event);
    if (!UUID_PATTERN.test(String(activeOfflineUserId || ''))) return null;
    const found = await offlineLibrary.findByVideoId(activeOfflineUserId, String(videoId || ''));
    return found ? { found: true, id: found.id, title: found.title, height: found.height } : { found: false };
  });
  ipcMain.handle('edall:list-offline', async event => {
    assertDownloadsFrame(event);
    if (!UUID_PATTERN.test(String(activeOfflineUserId || ''))) {
      throw new Error('Open Saved Downloads from the signed-in ED-ALL account first.');
    }
    return offlineLibrary.list(activeOfflineUserId);
  });
  ipcMain.handle('edall:delete-offline', async (event, id) => {
    assertDownloadsFrame(event);
    if (!UUID_PATTERN.test(String(activeOfflineUserId || ''))) {
      throw new Error('No authenticated ED-ALL account is selected.');
    }
    return offlineLibrary.remove(id, activeOfflineUserId);
  });
  ipcMain.handle('edall:open-offline-library', async (event, userId) => {
    assertMainFrame(event);
    if (!UUID_PATTERN.test(String(userId || '')) || activeOfflineUserId !== userId) {
      throw new Error('Sign in to the ED-ALL account whose saved downloads you want to open.');
    }
    await offlineLibrary.rememberAccount(userId);
    return openDownloadsWindow(userId);
  });
  ipcMain.handle('edall:show-saved-downloads', async event => {
    assertMainFrame(event, true);
    if (!UUID_PATTERN.test(String(activeOfflineUserId || ''))) {
      activeOfflineUserId = await offlineLibrary.getRememberedAccount();
    }
    await offlineLibrary.purgeExpired().catch(() => {});
    return openDownloadsWindow(activeOfflineUserId);
  });
  const assertOfflineControlFrame = event => {
    if (windowRef && !windowRef.isDestroyed() && event.sender === windowRef.webContents) {
      assertMainFrame(event);
      return;
    }
    assertDownloadsFrame(event);
  };
  ipcMain.handle('edall:get-active-downloads', async event => {
    assertOfflineControlFrame(event);
    return getActiveOfflineDownloads();
  });
  ipcMain.handle('edall:pause-download', async (event, id) => {
    assertOfflineControlFrame(event);
    const job = offlineDownloadJobs.get(String(id || ''));
    return job ? job.pause() : false;
  });
  ipcMain.handle('edall:resume-download', async (event, id) => {
    assertOfflineControlFrame(event);
    const job = offlineDownloadJobs.get(String(id || ''));
    return job ? job.resume() : false;
  });
  ipcMain.handle('edall:cancel-download', async (event, id) => {
    assertOfflineControlFrame(event);
    const job = offlineDownloadJobs.get(String(id || ''));
    return job ? job.cancel() : false;
  });

  ipcMain.handle('edall-updater:get-state', async event => {
    assertUpdaterFrame(event);
    if (!desktopUpdater) return { status: 'none' };
    return desktopUpdater.getState();
  });
  ipcMain.handle('edall-updater:start', async event => {
    assertUpdaterFrame(event);
    if (!desktopUpdater) throw new Error('مدير تحديث Windows غير متاح.');
    return desktopUpdater.startDownload();
  });
  ipcMain.handle('edall-updater:pause', async event => {
    assertUpdaterFrame(event);
    if (!desktopUpdater) throw new Error('مدير تحديث Windows غير متاح.');
    return desktopUpdater.pauseDownload();
  });
  ipcMain.handle('edall-updater:resume', async event => {
    assertUpdaterFrame(event);
    if (!desktopUpdater) throw new Error('مدير تحديث Windows غير متاح.');
    return desktopUpdater.resumeDownload();
  });
  ipcMain.handle('edall-updater:cancel', async event => {
    assertUpdaterFrame(event);
    if (!desktopUpdater) throw new Error('مدير تحديث Windows غير متاح.');
    return desktopUpdater.cancelDownload();
  });
  ipcMain.handle('edall-updater:install', async event => {
    assertUpdaterFrame(event);
    if (!desktopUpdater) throw new Error('مدير تحديث Windows غير متاح.');
    return desktopUpdater.installNow();
  });
  ipcMain.handle('edall:restart-app', async event => {
    const isDownloadsWindow = downloadsWindowRef && !downloadsWindowRef.isDestroyed() && event.sender === downloadsWindowRef.webContents;
    if (isDownloadsWindow) assertDownloadsFrame(event);
    else assertMainFrame(event, true);
    app.relaunch();
    setTimeout(() => app.exit(0), 50);
    return true;
  });
  ipcMain.handle('edall:return-to-platform', async event => {
    assertDownloadsFrame(event);
    if (downloadsWindowRef && !downloadsWindowRef.isDestroyed()) downloadsWindowRef.close();
    return true;
  });
    ipcMain.handle('edall:video-fullscreen', (event, enabled) => {
    if (!windowRef || windowRef.isDestroyed() || event.sender !== windowRef.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Access denied');
    const fullscreen = enabled === true;
    if (fullscreen) {
      windowRef.setMenuBarVisibility(false);
      windowRef.setAutoHideMenuBar(true);
    }
    windowRef.setFullScreen(fullscreen);
    return true;
  });
  protocol.handle('https', async request => {
    const url = new URL(request.url);
    if (url.searchParams.has('desktop-update')) return net.fetch(request, { bypassCustomProtocolHandlers: true });
    if (url.origin === ORIGIN && (url.pathname === '/ed_master.html' || url.pathname === '/')) {
      return new Response(await platformSnapshot(), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    return net.fetch(request, { bypassCustomProtocolHandlers: true });
  });
  protocol.handle('edmedia', async request => {
    const url = new URL(request.url);
    const offlineRole = url.hostname === 'offline-v' ? 'video' : url.hostname === 'offline-a' ? 'audio' : null;
    if (offlineRole) {
      try {
        const id = url.pathname.slice(1);
        if (!UUID_PATTERN.test(String(activeOfflineUserId || ''))) {
          return new Response('Offline account authorization required', { status: 403 });
        }
        const saved = await offlineLibrary.createResponse(id, offlineRole, request.headers.get('range'), activeOfflineUserId);
        const headers = new Headers(saved.headers);
        const requestOrigin = request.headers.get('origin');
        if (requestOrigin && requestOrigin !== ORIGIN && requestOrigin !== 'null') {
          return new Response('Origin denied', { status: 403 });
        }
        headers.set('Access-Control-Allow-Origin', requestOrigin || ORIGIN);
        return new Response(Readable.toWeb(saved.body), { status: saved.status, headers });
      } catch (error) {
        if (error && error.statusCode === 416) {
          return new Response(null, {
            status: 416,
            headers: {
              'Content-Range': error.contentRange || 'bytes */0',
              'Access-Control-Allow-Origin': request.headers.get('origin') === 'null' ? 'null' : ORIGIN
            }
          });
        }
        return new Response('Offline media unavailable', {
          status: 404,
          headers: { 'Access-Control-Allow-Origin': ORIGIN, 'Cache-Control': 'no-store' }
        });
      }
    }
    const stream = url.hostname === 'stream' && streams.get(url.pathname.slice(1));
    if (!stream || stream.expire < Date.now()) return new Response('Expired', { status: 410 });
    const headers = { ...stream.headers };
    const range = request.headers.get('range');
    if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
    try {
      const upstream = await net.fetch(stream.url, { headers, signal: request.signal, redirect: 'follow', bypassCustomProtocolHandlers: true });
      const out = new Headers();
      for (const key of ['content-type','content-length','content-range','accept-ranges']) { const value = upstream.headers.get(key); if (value) out.set(key, value); }
      out.set('Access-Control-Allow-Origin', ORIGIN);
      return new Response(upstream.body, { status: upstream.status, headers: out });
    } catch { return new Response('Media unavailable', { status: 502 }); }
  });
  windowRef = new BrowserWindow({ width: 1280, height: 850, title: 'EdAll', icon: path.join(__dirname,'icon.ico'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname,'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, devTools: false } });
  windowRef.setContentProtection(true);

  // تفعيل قائمة التعديل (القص والنسخ واللصق) تلقائياً عند النقر الأيمن في الأسئلة المقالية
  windowRef.webContents.on('context-menu', (event, params) => {
    if (params.isEditable) {
      Menu.buildFromTemplate([
        { role: 'undo', label: 'تراجع' },
        { role: 'redo', label: 'إعادة' },
        { type: 'separator' },
        { role: 'cut', label: 'قص' },
        { role: 'copy', label: 'نسخ' },
        { role: 'paste', label: 'لصق' },
        { role: 'selectAll', label: 'تحديد الكل' }
      ]).popup({ window: windowRef });
    }
  });

  const openOutside = raw => { try { const u = new URL(raw); if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.href); } catch {} };
  windowRef.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  windowRef.webContents.on('will-navigate', (event, raw) => {
    if (raw.startsWith('edall-restart:')) { event.preventDefault(); app.relaunch(); app.exit(0); return; }
    if (isOfflineUiUrl(raw)) return;
    try { const u = new URL(raw); if (u.origin !== ORIGIN || /\.pdf$/i.test(u.pathname)) { event.preventDefault(); openOutside(raw); } } catch { event.preventDefault(); }
  });
  windowRef.webContents.on('will-frame-navigate', (event, details) => { if (!frameAllowed(details.url) && !isOfflineUiUrl(details.url)) event.preventDefault(); });
  windowRef.webContents.on('will-attach-webview', event => event.preventDefault());
  windowRef.webContents.on('before-input-event', (event, input) => { if (input.key === 'F12' || (input.control && input.shift && ['i','j','c'].includes((input.key || '').toLowerCase()))) event.preventDefault(); });
  windowRef.webContents.session.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen');
  windowRef.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'fullscreen'));
  const showOffline = async () => {
    if (!UUID_PATTERN.test(String(activeOfflineUserId || ''))) {
      activeOfflineUserId = await offlineLibrary.getRememberedAccount();
    }
    await offlineLibrary.purgeExpired().catch(() => {});
    return windowRef.loadFile(path.join(__dirname, 'offline-start.html'), {
      query: { userId: UUID_PATTERN.test(String(activeOfflineUserId || '')) ? activeOfflineUserId : '' }
    });
  };
  windowRef.webContents.on('did-fail-load', (_e, code, _d, url, isMain) => {
    if (isMain && code !== -3 && !String(url).startsWith('file:')) {
      showOffline().catch(error => console.warn('[ED-ALL Desktop] Offline page could not open:', error && error.message));
    }
  });
  // Loading the homepage invokes platformSnapshot(), which checks the live website first
  // and falls back to the last validated local copy if the network check fails.
  try {
    await windowRef.loadURL(HOME);
  } catch (_) {
    await showOffline();
  }
  // Reattach to any BITS update job saved by the previous app process. BITS itself
  // continues the transfer after the UI/app exits while the Windows user remains signed in.
  if (process.platform === 'win32' && app.isPackaged && !isMicrosoftStorePackage) {
    desktopUpdater = createDesktopUpdater({ app, net });
    desktopUpdater.checkForUpdates()
      .then(state => {
        if (['available', 'downloading', 'paused', 'ready', 'failed'].includes(state.status)) {
          return openUpdaterWindow();
        }
        return false;
      })
      .catch(async error => {
        console.warn('[ED-ALL Desktop] Update check:', error && error.message);
        try {
          const saved = await desktopUpdater.getState();
          if (['available', 'downloading', 'paused', 'ready', 'failed'].includes(saved.status)) await openUpdaterWindow();
        } catch (_) {}
      });
  }
}).catch(() => app.quit());
if (singleInstanceLock) {
  app.on('second-instance', () => { if (windowRef) { if (windowRef.isMinimized()) windowRef.restore(); windowRef.focus(); } });
  app.on('window-all-closed', () => app.quit());
}