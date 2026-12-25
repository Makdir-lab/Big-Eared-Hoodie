// 预加载脚本：只把桌宠需要的几个 IPC 通道暴露给页面。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petBridge', {
  dragStart: () => ipcRenderer.send('pet:drag-start'),
  dragMove: () => ipcRenderer.send('pet:drag-move'),
  dragEnd: () => ipcRenderer.send('pet:drag-end'),
  showMenu: () => ipcRenderer.send('pet:menu'),
  setIgnore: (ignore) => ipcRenderer.send('pet:set-ignore', ignore),
  onPlayClip: (callback) => ipcRenderer.on('pet:play-clip', (event, clipName) => callback(clipName)),
  ready: (info) => ipcRenderer.send('pet:ready', info),
});
