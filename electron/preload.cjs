'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const isPlatform = location.origin === 'https://edall.lovable.app';
const isOfflinePage = location.protocol === 'file:' && /\/offline\.html$/i.test(location.pathname);
const isOfflineStartPage = location.protocol === 'file:' && /\/offline-start\.html$/i.test(location.pathname);

function installNativeDownloadsShortcut() {
  if (!process.isMainFrame || !isPlatform) return;
  const install = () => {
    if (!document.body || document.getElementById('edNativeDownloadsShortcut')) return;
    const button = document.createElement('button');
    button.id = 'edNativeDownloadsShortcut';
    button.type = 'button';
    const isArabic = String(document.documentElement.lang || '').toLowerCase().startsWith('ar');
    button.setAttribute('aria-label', isArabic ? 'التنزيلات' : 'Downloads');
    button.title = isArabic ? 'التنزيلات' : 'Downloads';
    button.innerHTML = '<i class="fas fa-download" aria-hidden="true"></i>';
    button.style.cssText = [
      'position:fixed','top:calc(env(safe-area-inset-top, 0px) + 12px)','left:14px',
      'z-index:2147483646','width:46px','height:46px','display:flex',
      'align-items:center','justify-content:center','border:1px solid rgba(148,163,184,.35)',
      'border-radius:14px','background:rgba(20,33,55,.96)','color:#fff','font-size:18px',
      'box-shadow:0 8px 24px rgba(0,0,0,.28)','cursor:pointer','-webkit-tap-highlight-color:transparent'
    ].join(';');
    button.addEventListener('click', () => {
      button.disabled = true;
      ipcRenderer.invoke('edall:show-saved-downloads').catch(error => {
        button.title = error && error.message ? error.message : 'Could not open downloads.';
      }).finally(() => { button.disabled = false; });
    });
    document.body.appendChild(button);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
  else install();
  if (document.documentElement && typeof MutationObserver !== 'undefined') {
    new MutationObserver(install).observe(document.documentElement, { childList: true, subtree: true });
  }
}

if (process.isMainFrame && isPlatform) {
  installNativeDownloadsShortcut();
  contextBridge.exposeInMainWorld('edallDesktop', Object.freeze({
    isDesktop: true,
    version: '2.6.5',
    getYoutubeFormats: (id, force = false) =>
      ipcRenderer.invoke('edall:formats', id, force === true),
    setVideoFullscreen: (enabled) =>
      ipcRenderer.invoke('edall:video-fullscreen', enabled === true),
    downloadOffline: (id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey) =>
      ipcRenderer.invoke('edall:download-offline', id, Number(height), courseId, lessonId, accessToken, supabaseUrl, publishableKey),
    downloadOfflineVideo: (id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey) =>
      ipcRenderer.invoke('edall:download-offline', id, Number(height), courseId, lessonId, accessToken, supabaseUrl, publishableKey),
    getActiveDownloads: () => ipcRenderer.invoke('edall:get-active-downloads'),
    pauseDownload: id => ipcRenderer.invoke('edall:pause-download', id),
    resumeDownload: id => ipcRenderer.invoke('edall:resume-download', id),
    cancelDownload: id => ipcRenderer.invoke('edall:cancel-download', id),
    onDownloadProgress: callback => {
      if (typeof callback !== 'function') return () => {};
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on('edall:offline-download-update', handler);
      return () => ipcRenderer.removeListener('edall:offline-download-update', handler);
    },
    findOfflineDownload: (videoId) => ipcRenderer.invoke('edall:find-offline', videoId),
    openOfflineLibrary: (userId) =>
      ipcRenderer.invoke('edall:open-offline-library', userId),
    setOfflineAccount: (userId, accessToken, supabaseUrl, publishableKey, revision) =>
      ipcRenderer.invoke('edall:set-offline-account', userId, accessToken, supabaseUrl, publishableKey, Number(revision)),
    clearOfflineAccount: (revision) =>
      ipcRenderer.invoke('edall:clear-offline-account', Number(revision))
  }));
} else if (process.isMainFrame && isOfflinePage) {
  contextBridge.exposeInMainWorld('edallDesktop', Object.freeze({
    isDesktop: true,
    version: '2.6.5',
    listOfflineDownloads: () =>
      ipcRenderer.invoke('edall:list-offline'),
    deleteOfflineDownload: (id) =>
      ipcRenderer.invoke('edall:delete-offline', id),
    getActiveDownloads: () => ipcRenderer.invoke('edall:get-active-downloads'),
    pauseDownload: (id) => ipcRenderer.invoke('edall:pause-download', id),
    resumeDownload: (id) => ipcRenderer.invoke('edall:resume-download', id),
    cancelDownload: (id) => ipcRenderer.invoke('edall:cancel-download', id),
    onDownloadProgress: callback => {
      if (typeof callback !== 'function') return () => {};
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on('edall:offline-download-update', handler);
      return () => ipcRenderer.removeListener('edall:offline-download-update', handler);
    },
    onDownloadsRefresh: callback => {
      if (typeof callback !== 'function') return () => {};
      const handler = () => callback();
      ipcRenderer.on('edall:offline-downloads-refresh', handler);
      return () => ipcRenderer.removeListener('edall:offline-downloads-refresh', handler);
    },
    returnToPlatform: () =>
      ipcRenderer.invoke('edall:return-to-platform'),
    restartApp: () => ipcRenderer.invoke('edall:restart-app')
  }));
} else if (process.isMainFrame && isOfflineStartPage) {
  contextBridge.exposeInMainWorld('edallDesktop', Object.freeze({
    isDesktop: true,
    version: '2.6.5',
    openSavedDownloads: () => ipcRenderer.invoke('edall:show-saved-downloads'),
    restartApp: () => ipcRenderer.invoke('edall:restart-app')
  }));
}
