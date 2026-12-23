// 内置浏览器（腾讯频道详情、聊天里的链接等）窗口的子视图尺寸修复（主进程部分）。
//
// QQ 内置浏览器窗口里挂了两个 WebContentsView：标签栏/工具栏（qqBrowser.html）和
// 页面内容（pd.qq.com 等）。QQ 在 BrowserWindow 的 'resize' 事件里按窗口内容区尺寸
// 重算这两个视图的大小。
//
// Wayland 平铺合成器（niri 等）下，新窗口映射后马上会被贴进布局格子：
// Electron 先发一次 'resize'，此时 getBounds() 已经是格子大小（实测 1256x1408），
// 但 getContentBounds() 还是建窗时的旧值（800x600 或 1194x906），要过几毫秒才更新。
// QQ 在这次 'resize' 里按旧的内容区把两个 WebContentsView 设小；等内容区真正变成
// 1256x1408 时 Electron 不再补发 'resize'，页面就永远只画在左上角约 1200x860 的
// 区域，右边和下边是一片黑，手动改一次窗口大小才恢复。
//
// 这里在每次 'resize' 后稍等一下，发现内容区尺寸和事件当时看到的不一样，就补发一次
// 'resize'，让 QQ 用自己的逻辑把子视图重新摆好。
//
// 环境变量：QQ_WINRESIZE_DISABLE=1 关闭。
'use strict';

const TAG = '[qq-winresize]';
const CHECK_DELAYS_MS = [100, 500];

function install() {
    if (process.env.QQ_WINRESIZE_DISABLE && process.env.QQ_WINRESIZE_DISABLE !== '0') {
        console.log(TAG, '已由 QQ_WINRESIZE_DISABLE 关闭');
        return;
    }
    const { app } = require('electron');
    app.on('browser-window-created', (_event, win) => {
        if (!win) return;
        let seen = null; // 上一次 'resize' 事件发生时看到的内容区尺寸
        const check = () => {
            if (win.isDestroyed() || !seen) return;
            const now = win.getContentBounds();
            if (now.width === seen.width && now.height === seen.height) return;
            // 内容区尺寸后来才追上：补发一次 'resize'，QQ 的处理器会按新尺寸重排子视图
            seen = now;
            win.emit('resize');
        };
        win.on('resize', () => {
            if (win.isDestroyed()) return;
            seen = win.getContentBounds();
            for (const ms of CHECK_DELAYS_MS) setTimeout(check, ms);
        });
        win.on('closed', () => { seen = null; });
    });
    console.log(TAG, '内置浏览器窗口尺寸修复已加载');
}

module.exports = { install };
