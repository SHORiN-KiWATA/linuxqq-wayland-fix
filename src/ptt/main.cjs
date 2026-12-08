const { app, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const dir = process.env.QQ_WL_PTT_DIR;
const page = 'app://./renderer/index.html';
const isChatWindow = url => url.split(/[?#]/)[0] === page;

function install() {
    const renderer = fs.readFileSync(path.join(dir, 'renderer.js'), 'utf8');
    app.on('session-created', session => {
        const preload = path.join(dir, 'preload.cjs');
        if (session.registerPreloadScript)
            session.registerPreloadScript({ type: 'frame', filePath: preload });
        else
            session.setPreloads([...session.getPreloads(), preload]);
    });
    const busy = new Set();
    ipcMain.handle('qq-wayland-fix:ptt', async (event, filename) => {
        if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
            !isChatWindow(event.senderFrame.url) || typeof filename !== 'string' ||
            !path.isAbsolute(filename) || filename.length > 4096)
            return { error: '无效的语音请求' };
        const id = event.sender.id;
        if (busy.has(id)) return { error: '正在解码，请稍后重试' };
        busy.add(id);
        try {
            const worker = new Worker(path.join(dir, 'worker.cjs'), {
                workerData: { root: path.join(app.getPath('appData'), 'QQ'), filename },
            });
            return await new Promise(resolve => {
                const timer = setTimeout(() => worker.terminate(), 15000);
                worker.once('message', resolve);
                worker.once('error', () => resolve({ error: '解码器启动失败' }));
                worker.once('exit', () => {
                    clearTimeout(timer);
                    resolve({ error: '解码器已停止' });
                });
            });
        } finally {
            busy.delete(id);
        }
    });
    app.on('web-contents-created', (_event, contents) => {
        contents.on('dom-ready', () => {
            if (isChatWindow(contents.getURL()))
                contents.executeJavaScript(renderer).catch(() => console.error('[qq-ptt] 聊天窗口加载播放器失败'));
        });
    });
}

try {
    install();
    console.log('[qq-ptt] 语音模块已加载');
} catch (error) {
    console.error('[qq-ptt] 语音模块启动失败', error.message);
}
require(path.join(process.resourcesPath, 'app/application.asar/app_launcher/index.js'));
