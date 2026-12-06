'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = channel => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('edallUpdater', Object.freeze({
  getState: invoke('edall-updater:get-state'),
  startDownload: invoke('edall-updater:start'),
  pauseDownload: invoke('edall-updater:pause'),
  resumeDownload: invoke('edall-updater:resume'),
  cancelDownload: invoke('edall-updater:cancel'),
  installNow: invoke('edall-updater:install')
}));
