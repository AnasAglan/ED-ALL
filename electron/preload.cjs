'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const isPlatform = location.origin === 'https://edall.lovable.app';
const isOfflinePage = location.protocol === 'file:' && /\/offline\.html$/i.test(location.pathname);
const isOfflineStartPage = location.protocol === 'file:' && /\/offline-start\.html$/i.test(location.pathname);

if (process.isMainFrame && isPlatform) {
  contextBridge.exposeInMainWorld('edallDesktop', Object.freeze({
    isDesktop: true,
    version: '2.6.3',
    getYoutubeFormats: (id, force = false) =>
      ipcRenderer.invoke('edall:formats', id, force === true),
    setVideoFullscreen: (enabled) =>
      ipcRenderer.invoke('edall:video-fullscreen', enabled === true),
    downloadOffline: (id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey) =>
      ipcRenderer.invoke('edall:download-offline', id, Number(height), courseId, lessonId, accessToken, supabaseUrl, publishableKey),
    downloadOfflineVideo: (id, height, courseId, lessonId, accessToken, supabaseUrl, publishableKey) =>
      ipcRenderer.invoke('edall:download-offline', id, Number(height), courseId, lessonId, accessToken, supabaseUrl, publishableKey),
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
    version: '2.6.3',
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
    version: '2.6.3',
    openSavedDownloads: () => ipcRenderer.invoke('edall:show-saved-downloads'),
    restartApp: () => ipcRenderer.invoke('edall:restart-app')
  }));
}
