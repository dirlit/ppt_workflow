'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * Minimal hardened Electron preload bridge (contextIsolation=true, nodeIntegration=false).
 * Exposes only daemon connection metadata, native file picker, dropped-file path, and external opener.
 */
contextBridge.exposeInMainWorld('pptwfDesktop', Object.freeze({
  getDaemonConnection: () => ipcRenderer.invoke('pptwf:get-daemon-connection'),
  pickFile: (options) => ipcRenderer.invoke('pptwf:pick-file', options ?? {}),
  openExternalFile: (filePath) => ipcRenderer.invoke('pptwf:open-external-file', filePath),
  getPathForFile: (file) => (webUtils && typeof webUtils.getPathForFile === 'function' ? webUtils.getPathForFile(file) : ''),
}));
