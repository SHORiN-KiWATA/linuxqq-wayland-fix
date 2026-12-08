if (process.isMainFrame && location.href.split(/[?#]/)[0] === 'app://./renderer/index.html') {
    const { contextBridge, ipcRenderer } = require('electron');
    contextBridge.exposeInMainWorld('qqWaylandPtt', {
        load: filename => ipcRenderer.invoke('qq-wayland-fix:ptt', filename),
    });
}
