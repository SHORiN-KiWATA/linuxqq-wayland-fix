// 消息键盘操作（主进程部分）：聊天窗口加载时注入 paging-renderer.js，说明见那里。
//
// 环境变量：QQ_PAGING_ENABLE=1 开启（默认关闭）。
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-paging]';
const RENDERER_PAGE = 'app://./renderer/index.html';

// 只有聊天渲染页是我们的注入目标。聊天页里的导航都不该发生：QQ 点消息里的
// 链接会自己交给系统浏览器，真跳走意味着键盘操作没了，页面还可能被换成任意
// 内容。带 query/hash 的同一个页面仍放行，其余一概不算。
function isRendererPage(url) {
    return typeof url === 'string' && url.split(/[?#]/)[0] === RENDERER_PAGE;
}

function install() {
    if (process.env.QQ_PAGING_ENABLE !== '1') {
        console.log(TAG, '默认关闭，QQ_PAGING_ENABLE=1 开启');
        return;
    }
    const renderer = fs.readFileSync(path.join(__dirname, 'paging-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        // 非渲染页的导航一律拦下。loadURL 这类主进程发起的加载不触发
        // will-navigate，所以不会影响 QQ 自己启动时的加载。
        // 只保护聊天页自己：公众号文章、小程序等内置浏览器的 webContents
        // 本来就要跳转，动它们会坏掉。
        wc.on('will-navigate', (event, url) => {
            if (!isRendererPage(wc.getURL())) return;
            if (isRendererPage(String(url))) return;
            event.preventDefault();
            console.log(TAG, '拦截导航:', url);
        });
        wc.on('dom-ready', () => {
            if (!wc.isDestroyed() && isRendererPage(wc.getURL()))
                wc.executeJavaScript(renderer).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
        });
    });
    console.log(TAG, '消息键盘操作已加载');
}

module.exports = { install };
