// 语音消息播放（主进程部分）。
//
// Linux QQ 保留了语音气泡和播放逻辑（渲染进程里的 PttService），播放本身经 IPC
// 交给主进程的「AudioSDKApi」，后者由 AudioFoundation.node 实现。随包的这个模块
// 是 macOS 的 Mach-O，Linux 上加载不了，于是：
//   - 气泡的 isSupported 写死为 false，显示「暂不支持该功能，请用手机 QQ 查看」；
//   - 即使显示出来，AudioSDKApi 的请求在主进程里也没人应答。
// 这里在主进程接管 AudioSDKApi，声音交给聊天窗口里的 <audio> 播放（ptt-renderer.js，
// 它同时把气泡改成可播放）。SILK 语音先用 qq-ptt-decode（调 QQ 自带的解码器）转成 WAV。
//
// PttService 的调用顺序（实测 3.2.34 / 3.2.35）：
//   init(文件路径, 1) → getDuration() → play() → 每 100ms getPosition() …
//   pause() / setPosition(毫秒) / stop()
// 应答：getDuration 返回 {duration: 毫秒}，getPosition 返回 {currentPosition: 毫秒}（PttService 把它
// 合并进进度事件，气泡据此画进度），其它返回 0；
// 播放结束由主进程推一条 AudioSDKApi-emit / onPlayEnd，PttService 收到后 stop 并复位气泡。
'use strict';

const { app, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const TAG = '[qq-ptt]';
const DECODER = path.join(__dirname, '..', 'qq-ptt-decode');
const RENDERER_PAGE = 'app://./renderer/index.html';
const CACHE_DIR = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'linuxqq-wayland-fix', 'ptt');
const CACHE_KEEP = 40;
const MAX_FILE = 8 << 20;

const players = new Map(); // webContents id → { duration, failed, endSent }

function log(...args) {
    console.log(TAG, ...args);
}

// QQ 自己的 AudioFoundation.node 能在 Linux 上用（ELF）就不接管。
function nativeAudioWorks() {
    try {
        const fd = fs.openSync(path.join(process.resourcesPath, 'app', 'AudioFoundation.node'), 'r');
        const magic = Buffer.alloc(4);
        fs.readSync(fd, magic, 0, 4, 0);
        fs.closeSync(fd);
        return magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    } catch {
        return false;
    }
}

function isPttFile(file) {
    return typeof file === 'string' && path.isAbsolute(file) && !file.includes('\0') &&
        file.includes(`${path.sep}nt_data${path.sep}Ptt${path.sep}`);
}

function cleanCache() {
    try {
        const files = fs.readdirSync(CACHE_DIR)
            .map(name => path.join(CACHE_DIR, name))
            .map(file => ({ file, mtime: fs.statSync(file).mtimeMs }))
            .sort((a, b) => b.mtime - a.mtime);
        for (const { file } of files.slice(CACHE_KEEP)) fs.rmSync(file, { force: true });
    } catch {}
}

function decodeSilk(file, out) {
    const env = { ...process.env };
    delete env.LD_PRELOAD;
    const lib = path.join(process.resourcesPath, 'app', 'avsdk', 'libAVSDKPlugin.so');
    return new Promise((resolve, reject) => {
        execFile(DECODER, [lib, file, out], { env, timeout: 20000 }, (error, _stdout, stderr) => {
            if (error) reject(new Error(String(stderr || error.message).trim()));
            else resolve();
        });
    });
}

// 返回 <audio> 能直接加载的地址。QQ 的 appimg:// 协议能读任意本地文件。
async function prepare(file) {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size === 0 || st.size > MAX_FILE) throw new Error('语音文件大小异常');
    const head = Buffer.alloc(10);
    const fh = await fs.promises.open(file, 'r');
    try {
        await fh.read(head, 0, 10, 0);
    } finally {
        await fh.close();
    }
    let src = file;
    if (head.includes('#!SILK_V3')) {
        await fs.promises.mkdir(CACHE_DIR, { recursive: true, mode: 0o700 });
        const key = crypto.createHash('sha1').update(`${file}\0${st.size}\0${st.mtimeMs}`).digest('hex');
        src = path.join(CACHE_DIR, `${key}.wav`);
        if (!fs.existsSync(src)) {
            await decodeSilk(file, src);
            cleanCache();
        }
    }
    return 'appimg://' + encodeURI(src);
}

// 在发起请求的聊天窗口里调用 ptt-renderer.js 提供的播放器
function player(wc, cmd, arg) {
    return wc.executeJavaScript(
        `window.__qqfixPtt ? window.__qqfixPtt.cmd(${JSON.stringify(cmd)}, ${JSON.stringify(arg ?? null)}) : Promise.reject(new Error('player not ready'))`,
        true);
}

function emit(wc, peerId, cmdName) {
    if (!wc.isDestroyed())
        wc.send(`RM_IPCFROM_MAIN${peerId}`, { type: 'request', eventName: 'AudioSDKApi-emit', peerId }, { cmdName, cmdType: 'emit', payload: [] });
}

async function handle(wc, peerId, cmd, args) {
    const st = players.get(wc.id) || { duration: 0 };
    players.set(wc.id, st);
    switch (cmd) {
        case 'init': {
            Object.assign(st, { duration: 0, failed: false, endSent: false });
            try {
                const file = args[0];
                if (!isPttFile(file)) throw new Error(`不是 QQ 的语音缓存: ${file}`);
                st.duration = Number(await player(wc, 'load', await prepare(file))) || 0;
            } catch (error) {
                st.failed = true; // 播放时直接报结束，气泡复位
                log('无法播放这条语音:', error && error.message || error);
            }
            return 0;
        }
        case 'getDuration':
            return { duration: st.duration };
        case 'play':
            st.endSent = false;
            if (!st.failed) await player(wc, 'play');
            return 0;
        case 'pause':
        case 'stop':
            await player(wc, cmd);
            return 0;
        case 'setPosition':
            st.endSent = false;
            await player(wc, 'seek', Number(args[0]) || 0);
            return 0;
        case 'getPosition': {
            const s = st.failed ? { pos: 0, ended: true } : await player(wc, 'state');
            if (s.ended && !st.endSent) {
                st.endSent = true;
                emit(wc, peerId, 'onPlayEnd');
            }
            return { currentPosition: s.pos };
        }
        default:
            return 0;
    }
}

function onAudioRequest(event, meta, req) {
    const wc = event.sender;
    const peerId = meta.peerId;
    const reply = value => {
        if (meta.callbackId && !wc.isDestroyed())
            wc.send(`RM_IPCFROM_MAIN${peerId}`, {
                callbackId: meta.callbackId, promiseStatue: 'full', type: 'response', eventName: 'AudioSDKApi', peerId,
            }, value);
    };
    handle(wc, peerId, req && req.cmdName, Array.isArray(req && req.payload) ? req.payload : [])
        .then(reply, error => {
            log(`AudioSDKApi.${req && req.cmdName} 出错:`, error && error.message || error);
            reply(0);
        });
}

function install() {
    if (nativeAudioWorks()) {
        log('QQ 自带的 AudioFoundation.node 可用，不接管语音播放');
        return;
    }
    const renderer = fs.readFileSync(path.join(__dirname, 'ptt-renderer.js'), 'utf8');

    // QQ 的渲染进程经 RM_IPCFROM_RENDERER<id> 发请求，eventName 区分接口
    const origEmit = ipcMain.emit;
    ipcMain.emit = function (channel, event, meta, req, ...rest) {
        if (typeof channel === 'string' && channel.startsWith('RM_IPCFROM_RENDERER') &&
            meta && meta.eventName === 'AudioSDKApi' && event && event.sender) {
            try {
                onAudioRequest(event, meta, req);
            } catch (error) {
                log('处理语音请求失败:', error && error.message || error);
            }
            return true;
        }
        return origEmit.call(this, channel, event, meta, req, ...rest);
    };

    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => {
            if (wc.getURL().startsWith(RENDERER_PAGE))
                wc.executeJavaScript(renderer).catch(error => log('聊天窗口加载播放器失败:', error && error.message || error));
        });
        const id = wc.id;
        wc.once('destroyed', () => players.delete(id));
    });
    log('语音播放修复已加载');
}

module.exports = { install };
