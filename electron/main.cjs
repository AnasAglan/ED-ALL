const { app, BrowserWindow, ipcMain, Menu, protocol, net, shell, safeStorage } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { fileURLToPath } = require('node:url');
const { OfflineLibrary } = require('./offline-library.cjs');
const { assertSafeStorageAvailable } = require('./safe-storage-adapter.cjs');
const ORIGIN = 'https://edall.lovable.app';
const HOME = ORIGIN + '/ed_master.html';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const streams = new Map(), jobs = new Map(), cache = new Map();
let windowRef, toolReady, offlineLibrary, activeOfflineUserId = null, offlineAccountSyncRevision = 0;
let cachedPlatformHtml = null, platformRefreshPromise = null, platformRefreshStartedThisRun = false;
// Versioned cache prevents a stale cache from an older installer from overriding this build.
const getPlatformCachePath = () => path.join(app.getPath('userData'), 'platform-v2.6.2.html');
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
    return url.protocol === 'file:' &&
      path.resolve(fileURLToPath(url)) === path.resolve(__dirname, 'offline.html');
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
function getRegisteredStream(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Offline source is invalid.'); }
  if (url.protocol !== 'edmedia:' || url.hostname !== 'stream') {
    throw new Error('Only the active desktop yt-dlp stream can be saved.');
  }
  const stream = streams.get(url.pathname.slice(1));
  if (!stream || stream.expire < Date.now()) throw new Error('The media source expired; reopen the lesson and try again.');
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
  const productionBackend = host === 'iuaddjoofgrirzslzqfy.supabase.co';
  if (!stagingBackend && !productionBackend) {
    throw new Error('The platform backend is not a recognized ED-ALL environment.');
  }
  // Both environments use separate JWT/RLS Workers and exact environment-specific
  // Supabase projects. The native client never falls back to a legacy service route.
  const endpoint = new URL(stagingBackend
    ? 'https://edall-offline-download-auth-staging.anasaglan2011.workers.dev'
    : 'https://edall-offline-download-auth.anasaglan2011.workers.dev');
  const requestHeaders = {
    Authorization: 'Bearer ' + accessToken,
    apikey: publishableKey,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
  // Production Worker has the public website origin allowlisted. Staging native
  // calls omit Origin; browser callers remain restricted by the Worker's exact CORS list.
  if (productionBackend) requestHeaders.Origin = ORIGIN;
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

async function downloadOfflineVideo(id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey) {
  if (process.platform !== 'win32') {
    throw new Error('Encrypted offline downloads are currently supported on Windows only.');
  }
  if (!offlineLibrary) throw new Error('Encrypted offline storage is unavailable.');
  await assertSafeStorageAvailable(safeStorage);
  if (!/^[a-zA-Z0-9_-]{11}$/.test(String(id))) throw new Error('Invalid video ID.');
  // Server entitlement is checked before any media extraction or download begins.
  const userId = await authorizeOfflineDownload({
    courseId, lessonId, videoId: String(id), accessToken, supabaseUrl, publishableKey
  });
  const bundle = await extract(String(id), false);
  const selected = bundle.videos.find(item => item.h === Number(height));
  if (!selected) throw new Error('The selected desktop video quality is unavailable.');
  const video = getRegisteredStream(selected.url);
  const audio = selected.hasAudio ? null : (bundle.audio ? getRegisteredStream(bundle.audio.url) : null);
  if (!selected.hasAudio && !audio) throw new Error('This quality has no compatible audio stream and cannot be saved.');
  const saved = await offlineLibrary.save({
    userId,
    title: bundle.title,
    videoId: String(id),
    height: selected.h,
    video: { ...video, mimeType: selected.mimeType || video.mimeType || 'video/mp4' },
    audio: audio ? { ...audio, mimeType: bundle.audio.mimeType || audio.mimeType || 'audio/mp4' } : null
  });
  await offlineLibrary.rememberAccount(userId);
  activeOfflineUserId = userId;
  return saved;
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
  streams.set(token, { url: url.href, headers, expire, mimeType });
  return { url: 'edmedia://stream/' + token, expire, mimeType };
}
async function extract(id, force) {
  const previous = cache.get(id);
  if (!force && previous && previous.expiresAt > Date.now() + 180000) return previous;
  if (jobs.has(id)) return jobs.get(id);
  const task = (async () => {
    const dir = await toolReady;
    const raw = await run(path.join(dir, 'yt-dlp.exe'), [
      '--dump-single-json', '--no-playlist', '--skip-download', '--no-warnings', '--socket-timeout', '15',
      '--js-runtimes', 'deno:' + path.join(dir, 'deno.exe'), 'https://www.youtube.com/watch?v=' + id
    ]);
    const info = JSON.parse(raw);
    const usable = (info.formats || []).filter(f => f.url && /^https:\/\//.test(f.url) && !String(f.protocol || '').includes('m3u8') && !String(f.protocol || '').includes('dash'));
    const audioFormat = usable.filter(f => f.vcodec === 'none' && f.acodec && f.acodec !== 'none' && ['m4a','webm','mp4'].includes(f.ext)).sort((a,b) => (b.abr || 0) - (a.abr || 0))[0];
    const heights = new Map();
    const rank = f => (String(f.vcodec).startsWith('avc1') ? 300000 : String(f.vcodec).startsWith('vp9') ? 200000 : 0) + (f.tbr || 0);
    for (const f of usable) {
      if (!f.height || !f.vcodec || f.vcodec === 'none' || !['mp4','webm'].includes(f.ext)) continue;
      if (f.acodec === 'none' && !audioFormat) continue;
      const old = heights.get(f.height);
      if (!old || rank(f) > rank(old)) heights.set(f.height, f);
    }
    if (!heights.size) throw new Error('No playable video qualities');
    const videos = [...heights.values()].sort((a,b) => b.height - a.height).map(f => ({ h: f.height, hasAudio: !!f.acodec && f.acodec !== 'none', ...registerStream(f, info.http_headers) }));
    const audio = audioFormat ? registerStream(audioFormat, info.http_headers) : null;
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
    fetchMedia: async reference => {
      const upstream = await net.fetch(reference.url, {
        headers: reference.headers,
        signal: AbortSignal.timeout(2 * 60 * 60 * 1000),
        redirect: 'error'
      });
      if (!upstream.ok || !upstream.body) {
        return { status: upstream.status, body: null, contentType: reference.mimeType };
      }
      return {
        status: upstream.status,
        contentType: upstream.headers.get('content-type') || reference.mimeType,
        body: Readable.fromWeb(upstream.body)
      };
    }
  });
  activeOfflineUserId = await offlineLibrary.getRememberedAccount();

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
    return downloadOfflineVideo(id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey);
  });
  ipcMain.handle('edall:list-offline', async event => {
    assertMainFrame(event, true);
    if (!UUID_PATTERN.test(String(activeOfflineUserId || ''))) {
      throw new Error('Open Saved Downloads from the signed-in ED-ALL account first.');
    }
    return offlineLibrary.list(activeOfflineUserId);
  });
  ipcMain.handle('edall:delete-offline', async (event, id) => {
    assertMainFrame(event, true);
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
    await windowRef.loadFile(path.join(__dirname, 'offline.html'), { query: { userId } });
    return true;
  });
  ipcMain.handle('edall:return-to-platform', async event => {
    assertMainFrame(event, true);
    await windowRef.loadURL(HOME);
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
      const upstream = await net.fetch(stream.url, { headers, signal: request.signal, redirect: 'error' });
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
    return windowRef.loadFile(path.join(__dirname, 'offline.html'), {
      query: { userId: UUID_PATTERN.test(String(activeOfflineUserId || '')) ? activeOfflineUserId : '' }
    });
  };
  windowRef.webContents.on('did-fail-load', (_e, code, _d, url, isMain) => { if (isMain && code !== -3 && !String(url).startsWith('file:')) showOffline().catch(error => console.warn('[ED-ALL Desktop] Offline library could not open:', error && error.message)); });
  // Loading the homepage invokes platformSnapshot(), which checks the live website first
  // and falls back to the last validated local copy if the network check fails.
  try {
    await windowRef.loadURL(HOME);
  } catch (_) {
    await showOffline();
  }
}).catch(() => app.quit());
if (singleInstanceLock) {
  app.on('second-instance', () => { if (windowRef) { if (windowRef.isMinimized()) windowRef.restore(); windowRef.focus(); } });
  app.on('window-all-closed', () => app.quit());
}