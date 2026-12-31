// 群通知里的加群申请显示处理人（主进程部分）：QQ 窗口加载时注入 noticeactor-renderer.js。
//
// 环境变量：QQ_NOTICE_ACTOR_DISABLE=1 关闭。
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-noticeactor]';
const RENDERER_PAGE = 'app://./renderer/index.html';

const log = (...a) => console.log(TAG, ...a);

function install() {
    if (process.env.QQ_NOTICE_ACTOR_DISABLE && process.env.QQ_NOTICE_ACTOR_DISABLE !== '0') {
        log('已由 QQ_NOTICE_ACTOR_DISABLE 关闭');
        return;
    }
    const renderer = fs.readFileSync(path.join(__dirname, 'noticeactor-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => {
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer)
                .catch(error => { if (!wc.isDestroyed()) log('注入失败:', error && error.message || error); });
        });
    });
    log('群通知显示处理人已加载');
}

module.exports = { install };
