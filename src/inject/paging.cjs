// 消息键盘操作（主进程部分）：聊天窗口加载时注入 paging-renderer.js，说明见那里。
//
// 环境变量：QQ_PAGING_DISABLE=1 关闭。
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-paging]';
const RENDERER_PAGE = 'app://./renderer/index.html';

function install() {
    if (process.env.QQ_PAGING_DISABLE && process.env.QQ_PAGING_DISABLE !== '0') {
        console.log(TAG, '已由 QQ_PAGING_DISABLE 关闭');
        return;
    }
    const renderer = fs.readFileSync(path.join(__dirname, 'paging-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => {
            if (!wc.isDestroyed() && wc.getURL().startsWith(RENDERER_PAGE))
                wc.executeJavaScript(renderer).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
        });
    });
    console.log(TAG, '消息键盘操作已加载');
}

module.exports = { install };
