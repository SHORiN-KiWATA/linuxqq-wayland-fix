// 链接卡片的 preload 桥：给页面暴露一组最小的 ipc 接口，比往 console 里塞字符串干净得多。
// 由主进程通过 session.setPreloads 挂到 QQ 的会话上；页面里 window.__qqLinkCard 存在就用它。
'use strict';

try {
    const { contextBridge, ipcRenderer } = require('electron');
    const api = {
        request(token, url) {
            try { ipcRenderer.send('qq-linkcard:req', String(token), String(url)); } catch (error) {}
        },
        open(url) {
            try { ipcRenderer.send('qq-linkcard:open', String(url)); } catch (error) {}
        },
        onData(cb) {
            try {
                ipcRenderer.on('qq-linkcard:data', (_event, token, data) => {
                    try { cb(String(token), data); } catch (error) {}
                });
            } catch (error) {}
        },
    };
    if (contextBridge && contextBridge.exposeInMainWorld) contextBridge.exposeInMainWorld('__qqLinkCard', api);
    else window.__qqLinkCard = api;
} catch (error) {
    // preload 跑不起来也不能影响 QQ 启动
}
