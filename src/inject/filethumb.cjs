// 图片文件消息显示成大图预览（主进程部分）：聊天窗口加载时注入 filethumb-renderer.js，说明见那里。
//
// 环境变量：QQ_FILE_THUMB_DISABLE=1 关闭。
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-filethumb]';
const RENDERER_PAGE = 'app://./renderer/index.html';

function install() {
    if (process.env.QQ_FILE_THUMB_DISABLE && process.env.QQ_FILE_THUMB_DISABLE !== '0') {
        console.log(TAG, '已由 QQ_FILE_THUMB_DISABLE 关闭');
        return;
    }
    const renderer = fs.readFileSync(path.join(__dirname, 'filethumb-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => {
            if (!wc.isDestroyed() && wc.getURL().startsWith(RENDERER_PAGE))
                wc.executeJavaScript(renderer).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
        });
    });
    console.log(TAG, '图片文件预览已加载');
}

module.exports = { install };
