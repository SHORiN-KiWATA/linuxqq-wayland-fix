// 图片文件消息显示成大图预览（主进程部分）：聊天窗口加载时注入 filethumb-renderer.js，说明见那里。
//
// 环境变量：QQ_FILE_THUMB_DISABLE=1 关闭。
'use strict';

const { app, webContents } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-filethumb]';
const RENDERER_PAGE = 'app://./renderer/index.html';

let started = false;

function install() {
    if (started) return;
    started = true;
    if (process.env.QQ_FILE_THUMB_DISABLE && process.env.QQ_FILE_THUMB_DISABLE !== '0') {
        console.log(TAG, '已由 QQ_FILE_THUMB_DISABLE 关闭');
        return;
    }
    let renderer;
    try {
        renderer = fs.readFileSync(path.join(__dirname, 'filethumb-renderer.js'), 'utf8');
    } catch (error) {
        // 渲染脚本缺失/不可读时只跳过这个功能，不能让 install 抛错挡住 QQ 启动。
        console.log(TAG, '读不到 filethumb-renderer.js:', error && error.message || error);
        return;
    }
    const attach = wc => {
        if (!wc || wc.isDestroyed()) return;
        wc.on('dom-ready', () => {
            if (!wc.isDestroyed() && wc.getURL().startsWith(RENDERER_PAGE))
                wc.executeJavaScript(renderer).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
        });
    };
    app.on('web-contents-created', (_event, wc) => attach(wc));
    // install 晚于聊天窗口创建时，补挂已有 webContents，否则那个窗口永远收不到注入。
    for (const wc of webContents.getAllWebContents()) attach(wc);
    console.log(TAG, '图片文件预览已加载');
}

module.exports = { install };
