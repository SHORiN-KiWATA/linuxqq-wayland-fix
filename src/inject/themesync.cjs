// 深浅色跟随系统实时切换（主进程部分，#93）。
//
// QQ 界面的深浅色来自 Electron 的 nativeTheme。Chromium 144 在 Linux 上有两个来源：
//   1. xdg-desktop-portal 的 org.freedesktop.appearance color-scheme（正确的值）；
//   2. GTK：gtk-theme-name 等设置一变，就看 GTK 窗口背景色是深是浅，重算一遍。
// 后到的盖掉先到的。GTK 只在进程启动时读一次 ~/.config/gtk-3.0/gtk.css，而 Noctalia、
// matugen 这类工具会把配色（window_bg_color）写进去，所以 QQ 里算出来的 GTK 背景色一直是
// 启动时的颜色。切主题时如果 color-scheme 先变、gtk-theme 后变，portal 刚把 QQ 切成浅色，
// GTK 又用旧的深色背景把它改回去，QQ 就停在启动时的主题，重启才正常（实测必现）。
// X11 下 GTK 不从 gsettings 读 gtk-theme，所以原版 QQ 走 XWayland 时没有这个问题。
//
// Chromium 主线已改成 portal 有值时以它为准，QQ 自带的 144 还没有。这里做同样的事：
// 每次 nativeTheme 变化后问一次 portal，和当前深浅色不一致就用 themeSource 纠正。
// QQ 自己指定了 dark / light 时不插手。portal 读不到或没有偏好时保持 Chromium 原来的行为。
//
// 环境变量：QQ_THEMESYNC_DISABLE=1 关闭。
'use strict';

const { execFile } = require('node:child_process');

const TAG = '[qq-themesync]';
// 切主题时 color-scheme 和 gtk-theme 会先后变化，等它们都到齐再核对
const SETTLE_MS = 200;

const DEST = 'org.freedesktop.portal.Desktop';
const OBJ = '/org/freedesktop/portal/desktop';
const IFACE = 'org.freedesktop.portal.Settings';
const KEY = ['org.freedesktop.appearance', 'color-scheme'];
const READERS = [
    // 输出 (<<uint32 1>>,)
    ['gdbus', ['call', '--session', '--dest', DEST, '--object-path', OBJ, '--method', `${IFACE}.Read`, ...KEY], /uint32 (\d+)/],
    // 输出 v v u 1
    ['busctl', ['--user', 'call', DEST, OBJ, IFACE, 'Read', 'ss', ...KEY], /\bu (\d+)/],
];

function run([cmd, args, pattern]) {
    const env = { ...process.env };
    delete env.LD_PRELOAD;
    return new Promise(resolve => {
        execFile(cmd, args, { env, timeout: 3000 }, (error, stdout) => {
            const m = !error && pattern.exec(stdout);
            resolve(m ? Number(m[1]) : null);
        });
    });
}

// portal 要求的深浅色：'dark' / 'light'；读不到或没有偏好时返回 null
async function portalScheme() {
    for (const reader of READERS) {
        const value = await run(reader);
        if (value !== null) return value === 1 ? 'dark' : value === 2 ? 'light' : null;
    }
    return null;
}

function install() {
    if (process.env.QQ_THEMESYNC_DISABLE && process.env.QQ_THEMESYNC_DISABLE !== '0') {
        console.log(TAG, '已由 QQ_THEMESYNC_DISABLE 关闭');
        return;
    }
    const { nativeTheme } = require('electron');
    let owner = nativeTheme;
    let native;
    while (owner && !(native = Object.getOwnPropertyDescriptor(owner, 'themeSource')))
        owner = Object.getPrototypeOf(owner);
    if (!native || !native.get || !native.set) {
        console.error(TAG, 'nativeTheme.themeSource 不是预期的访问器，不启用');
        return;
    }

    // wanted 是 QQ 自己设的值。纠正时改的是底层的值，QQ 读到的仍是它自己设的那个。
    let wanted = native.get.call(nativeTheme);
    const apply = value => {
        if (native.get.call(nativeTheme) !== value) native.set.call(nativeTheme, value);
    };
    Object.defineProperty(nativeTheme, 'themeSource', {
        configurable: true,
        enumerable: true,
        get: () => wanted,
        set: value => {
            native.set.call(nativeTheme, value);
            wanted = native.get.call(nativeTheme);
        },
    });

    let timer = null;
    let checking = false;
    const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(check, SETTLE_MS);
    };
    const check = async () => {
        if (checking) return schedule();
        if (wanted !== 'system') return;
        checking = true;
        try {
            const scheme = await portalScheme();
            if (wanted !== 'system') return;
            if (scheme === null) {
                apply('system');
            } else if (nativeTheme.shouldUseDarkColors !== (scheme === 'dark')) {
                apply(scheme);
                console.log(TAG, `深浅色和 portal 不一致，已改成 ${scheme}`);
            }
        } finally {
            checking = false;
        }
    };
    nativeTheme.on('updated', schedule);
    console.log(TAG, '深浅色跟随系统已加载');
}

module.exports = { install };
