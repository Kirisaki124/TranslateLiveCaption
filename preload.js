const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  onEvent: (cb) => ipcRenderer.on('event', (_e, data) => cb(data)),
  setConfig: (patch) => ipcRenderer.send('set-config', patch),
  quit: () => ipcRenderer.send('quit'),
});
