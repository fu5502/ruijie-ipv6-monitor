'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getStatus: () => ipcRenderer.invoke('status:get'),
  check: () => ipcRenderer.invoke('action:check'),
  off: () => ipcRenderer.invoke('action:off'),
  on: () => ipcRenderer.invoke('action:on'),
  toggle: () => ipcRenderer.invoke('action:toggle'),
  tailLog: n => ipcRenderer.invoke('log:tail', n),
  getAutostart: () => ipcRenderer.invoke('autostart:get'),
  setAutostart: enabled => ipcRenderer.invoke('autostart:set', enabled),
  minimize: () => ipcRenderer.send('win:minimize'),
  closeWindow: () => ipcRenderer.send('win:close'),
  onStatusUpdate: cb => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('status-update', listener);
    return () => ipcRenderer.removeListener('status-update', listener);
  },
});
