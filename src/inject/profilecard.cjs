// 资料卡的弹出位置（主进程部分，#103）。
//
// 点头像或群名时，QQ 把标题为「资料卡」的独立窗口摆到点击位置旁边再显示。Wayland 下普通窗口
// 不能自己定位，资料卡就跑到屏幕中央，还可能被主窗口盖住。libqq-popup.so 会在 Wayland 协议层
// 把这个窗口换成贴着主窗口的弹出层（xdg_popup），原理见 src/qq-popup.c。
//
// 这里做两件事：
//   1. 资料卡每次显示前，算出它相对父窗口的位置，告诉 libqq-popup.so；
//   2. 主窗口隐藏、最小化、关闭，或者合成器收起了弹出层时，把资料卡隐藏。资料卡窗口是反复
//      使用的，合成器收起时 QQ 收到的「关闭」要拦下来，不能真的关掉。
// 平时点别处收起资料卡是 QQ 自己做的，这里不管。
//
// 环境变量：QQ_PROFILECARD_FIX_DISABLE=1 关闭；QQ_PROFILECARD_FIX_DEBUG=1 打印细节。
'use strict';

const fs = require('node:fs');

const TAG = '[qq-profilecard]';
const TITLE = '资料卡';
const NATIVE = '/qq-wayland-fix/popup/'; // 虚构路径，由 libqq-popup.so 拦截 access() 处理

const on = name => !!process.env[name] && process.env[name] !== '0';

// 向 libqq-popup.so 发一条请求，返回它是否答应；没有加载这个库时文件不存在，也是 false
function native(command) {
    try {
        fs.accessSync(NATIVE + command);
        return true;
    } catch (_error) {
        return false;
    }
}

let lastFocused = null; // 最近一次得到焦点的普通窗口

function guard(card, BrowserWindow, debug) {
    const log = (...args) => { if (debug) console.log(TAG, ...args); };
    let popup = null; // 作为弹出层显示时的父窗口
    let forgetParent = () => {};

    const dismiss = why => {
        if (!popup || card.isDestroyed()) return;
        log('收起：', why);
        card.hide();
    };

    const arm = () => {
        if (card.isDestroyed() || card.isVisible() || card.getTitle() !== TITLE) return;
        const focused = BrowserWindow.getFocusedWindow();
        const parent = focused && focused !== card ? focused : lastFocused;
        if (!parent || parent.isDestroyed() || !parent.isVisible()) return;
        const at = card.getBounds();
        const base = parent.getBounds();
        const x = Math.round(at.x - base.x), y = Math.round(at.y - base.y);
        if (!native(`arm/${x}/${y}/${at.width}/${at.height}/${TITLE}`)) {
            log('现在不能改成弹出层，按普通窗口显示');
            return;
        }
        log('弹出位置', x, y, `${at.width}x${at.height}`, `父窗口 #${parent.id}`);
        popup = parent;
        forgetParent();
        const onGone = () => dismiss('父窗口隐藏或关闭');
        for (const ev of ['hide', 'minimize', 'close']) parent.on(ev, onGone);
        forgetParent = () => {
            forgetParent = () => {};
            if (!parent.isDestroyed())
                for (const ev of ['hide', 'minimize', 'close']) parent.removeListener(ev, onGone);
        };
    };

    for (const kind of ['show', 'showInactive']) {
        const orig = card[kind];
        card[kind] = function (...args) {
            try {
                arm();
            } catch (error) {
                console.error(TAG, '计算弹出位置失败:', error && error.stack || error);
            }
            return orig.apply(card, args);
        };
    }
    card.on('focus', () => { if (card.getTitle() !== TITLE) lastFocused = card; });
    card.on('hide', () => { popup = null; forgetParent(); });
    // QQ 自己要关窗口时 dismissed 为假，照常放行
    card.prependListener('close', event => {
        if (!popup || !native('dismissed')) return;
        event.preventDefault();
        dismiss('合成器收起了弹出层');
    });
}

function install() {
    if (on('QQ_PROFILECARD_FIX_DISABLE')) {
        console.log(TAG, '已由 QQ_PROFILECARD_FIX_DISABLE 关闭');
        return;
    }
    const debug = on('QQ_PROFILECARD_FIX_DEBUG');
    const { app, BrowserWindow } = require('electron');
    app.on('browser-window-created', (_event, win) => {
        if (win) guard(win, BrowserWindow, debug);
    });
    console.log(TAG, '资料卡弹出位置修复已加载');
}

module.exports = { install };
