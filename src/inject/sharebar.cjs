// 屏幕共享工具栏的开窗尺寸修复（主进程部分）。
//
// 共享中的工具栏是一个标题为「屏幕共享」的小窗口。QQ 3.2.36 建它的顺序是（实测）：
//   建窗 180x40 → setSize(607,86) → setSize(87,40) → show() → setSize(607,86)
// 也就是先按收起态的尺寸（87x40）显示出来，紧接着才改成展开态（按钮数量不同宽度会变，
// 见过 607 和 743）。QQ 还会 setPosition 想把它放到屏幕顶部居中，但 Wayland 下窗口不能
// 自己定位，位置由合成器在开窗那一刻按当时的尺寸算一次：niri 把 87x40 的窗口居中，
// 之后窗口向右下长大，工具栏就偏右 (展开宽度-87)/2，约 260~330 像素；用窗口规则定位
// （default-floating-position）也一样算偏（#62）。
//
// 这里把这个窗口的第一次 show() 稍微往后压：等 QQ 把它改成展开态的尺寸再真正显示，
// 合成器看到的第一帧就是最终尺寸。等不到（超时）就照常显示，不会比原来更差。
//
// 环境变量：QQ_SHAREBAR_DISABLE=1 关闭；QQ_SHAREBAR_DEBUG=1 打印各窗口的显示/尺寸调用。
'use strict';

const TAG = '[qq-sharebar]';
const TITLE = '屏幕共享';
// 建窗 180x40、收起态 87x40；展开态高 86。宽高都不超过这个值才算「还没展开」。
// 同标题的全屏边框窗口远大于此，不会被当成工具栏。
const SMALL_W = 200;
const SMALL_H = 60;
const WAIT_MS = 500;

const on = name => !!process.env[name] && process.env[name] !== '0';

function describe(win) {
    try {
        const b = win.getBounds();
        return `#${win.id} "${win.getTitle()}" ${b.width}x${b.height} visible=${win.isVisible()}`;
    } catch (_error) {
        return `#${win && win.id}`;
    }
}

function isCollapsedToolbar(win) {
    if (win.getTitle() !== TITLE) return false;
    const { width, height } = win.getBounds();
    return width <= SMALL_W && height <= SMALL_H;
}

function debugCalls(win) {
    for (const name of ['hide', 'setBounds', 'setSize', 'setContentSize', 'setContentBounds',
        'setMinimumSize', 'setMaximumSize', 'setPosition', 'center']) {
        const orig = win[name];
        if (typeof orig !== 'function') continue;
        win[name] = function (...args) {
            console.log(TAG, 'DEBUG', name, JSON.stringify(args), describe(win));
            return orig.apply(win, args);
        };
    }
    for (const ev of ['show', 'hide', 'resize', 'ready-to-show'])
        win.on(ev, () => console.log(TAG, 'DEBUG 事件', ev, describe(win)));
}

function guard(win, debug) {
    let pending = null;  // 被压住的那次调用：'show' 或 'showInactive'
    let timer = null;
    let done = false;    // 已经真正显示过，之后的 show 不再拦

    const orig = { show: win.show, showInactive: win.showInactive };
    const release = why => {
        if (!pending) return;
        const kind = pending;
        pending = null;
        done = true;
        clearTimeout(timer);
        if (win.isDestroyed()) return;
        console.log(TAG, `显示工具栏（${why}）`, describe(win));
        orig[kind].call(win);
    };
    for (const kind of ['show', 'showInactive']) {
        win[kind] = function (...args) {
            if (debug) console.log(TAG, 'DEBUG', kind, describe(win));
            let hold = false;
            try {
                hold = !done && !win.isDestroyed() && !win.isVisible() && isCollapsedToolbar(win);
            } catch (_error) {
                hold = false;
            }
            if (!hold) {
                // 只管第一次显示：之后再 show（包括压着的时候窗口已经变大）都直接放行
                pending = null;
                clearTimeout(timer);
                done = true;
                return orig[kind].apply(win, args);
            }
            if (!pending) {
                timer = setTimeout(() => release('超时，尺寸没有变化'), WAIT_MS);
                console.log(TAG, '工具栏还是收起态的尺寸，等它展开再显示', describe(win));
            }
            if (pending !== 'show') pending = kind; // 两种都调过时按 show 处理
        };
    }
    win.on('resize', () => {
        if (!pending || win.isDestroyed()) return;
        const { width, height } = win.getBounds();
        if (width > SMALL_W || height > SMALL_H) release('尺寸已展开');
    });
    win.on('closed', () => { pending = null; clearTimeout(timer); });
}

function install() {
    if (on('QQ_SHAREBAR_DISABLE')) {
        console.log(TAG, '已由 QQ_SHAREBAR_DISABLE 关闭');
        return;
    }
    const debug = on('QQ_SHAREBAR_DEBUG');
    const { app } = require('electron');
    app.on('browser-window-created', (_event, win) => {
        if (!win) return;
        if (debug) {
            console.log(TAG, 'DEBUG 建窗', describe(win));
            debugCalls(win);
        }
        guard(win, debug);
    });
    console.log(TAG, '屏幕共享工具栏开窗尺寸修复已加载');
}

module.exports = { install };
