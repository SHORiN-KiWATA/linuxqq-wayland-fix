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

// webContents id → { gen, duration, failed, endSent, lastKnownPos }
// 每个窗口一份状态；init 用新对象替换而非原地改，这样已发出那次 init 的迟到结果
// 用引用对比就能看出过期，也不会污染正在播的新语音
const players = new Map();
const queues = new Map(); // webContents id → 串行队列的尾巴（与状态代次分开存，替换状态不丢队列）
const decoding = new Map(); // 缓存 wav 路径 → 解码中的 Promise，同一语音只解码一次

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

// 缓存文件是否可用：WAV 至少要有 44 字节的文件头，半截文件按未缓存处理
function cacheReady(src) {
    try {
        const st = fs.statSync(src);
        return st.isFile() && st.size > 44;
    } catch {
        return false;
    }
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

// 解码并原子落位：先写临时文件，成功后再 rename，中途失败不会留下半截 .wav 被当成缓存；
// 同一 src 已有解码在跑时直接复用它的 Promise（两个窗口/连续点击不会并行写同一个文件）。
function decodePtt(file, src) {
    const running = decoding.get(src);
    if (running) return running;
    const job = (async () => {
        const tmp = `${src}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
            await decodeSilk(file, tmp);
            fs.renameSync(tmp, src);
        } catch (error) {
            fs.rmSync(tmp, { force: true });
            throw error;
        } finally {
            decoding.delete(src);
        }
        cleanCache();
    })();
    decoding.set(src, job);
    return job;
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
        // key 里带上 size：mtime 精度不够时（同一时间戳的不同语音）也不会撞到同一份缓存
        const key = crypto.createHash('sha1').update(`${file}\0${st.size}\0${st.mtimeMs}`).digest('hex');
        src = path.join(CACHE_DIR, `${key}.wav`);
        if (!cacheReady(src)) await decodePtt(file, src);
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

// 把一个窗口的命令串起来执行：init 还在解码/加载时，后面跟进的 play 不会抢先发到渲染进程
function enqueuePlayer(wc, job) {
    const tail = queues.get(wc.id) || Promise.resolve();
    const run = tail.then(job, job);
    queues.set(wc.id, run.then(() => {}, () => {}));
    return run;
}

// 只有当前窗口状态、当前代次时才能改状态/发结束事件；过期 init 与被中断的命令全部跳过
function currentPlayer(wc, st) {
    return players.get(wc.id) === st;
}

// 播放失败统一走这里：标记失败并只发一次 onPlayEnd，让气泡复位；同时把渲染层的
// <audio> 也标成已结束，后面轮询的 getPosition 不会又报出一个正在播的位置
function markFailed(wc, st, peerId) {
    if (!currentPlayer(wc, st) || st.failed) return;
    st.failed = true;
    if (!st.endSent) {
        st.endSent = true;
        emit(wc, peerId, 'onPlayEnd');
    }
    player(wc, 'setEnded').catch(() => {});
}

async function handle(wc, peerId, cmd, args) {
    if (cmd === 'init') {
        // 新代次整体替换状态，再做解码/加载；迟到的旧 init 发现自己已不是当前状态就直接放弃
        const st = {
            gen: (players.get(wc.id) ? players.get(wc.id).gen : 0) + 1,
            duration: 0, failed: false, endSent: false, lastKnownPos: 0,
        };
        players.set(wc.id, st);
        try {
            const file = args[0];
            if (!isPttFile(file)) throw new Error(`不是 QQ 的语音缓存: ${file}`);
            const duration = Number(await player(wc, 'load', await prepare(file))) || 0;
            if (!currentPlayer(wc, st)) return 0;
            st.duration = duration;
        } catch (error) {
            if (!currentPlayer(wc, st)) return 0;
            log('无法播放这条语音:', error && error.message || error);
            markFailed(wc, st, peerId);
        }
        return 0;
    }
    const st = players.get(wc.id);
    if (!st) return 0;
    switch (cmd) {
        case 'getDuration':
            return { duration: st.duration };
        case 'play':
            // 先等渲染层真正播起来再清 endSent：清早了、播放又失败的话，结束事件会被吞掉
            try {
                if (!st.failed) await player(wc, 'play');
            } catch (error) {
                if (!currentPlayer(wc, st)) return 0;
                log('播放语音失败:', error && error.message || error);
                markFailed(wc, st, peerId);
                return 0;
            }
            if (!currentPlayer(wc, st)) return 0;
            st.endSent = false;
            return 0;
        case 'pause':
            await player(wc, 'pause');
            return 0;
        case 'stop':
            await player(wc, 'stop');
            return 0;
        case 'setPosition':
            try {
                await player(wc, 'seek', Number(args[0]) || 0);
            } catch (error) {
                if (!currentPlayer(wc, st)) return 0;
                log('拖动语音进度失败:', error && error.message || error);
                markFailed(wc, st, peerId);
                return 0;
            }
            if (!currentPlayer(wc, st)) return 0;
            st.endSent = false;
            return 0;
        case 'getPosition': {
            if (st.failed) {
                // 失败已在 markFailed 里发过结束事件，这里只回最后一个已知位置，别再重复发
                if (!st.endSent) {
                    st.endSent = true;
                    emit(wc, peerId, 'onPlayEnd');
                }
                return { currentPosition: st.lastKnownPos };
            }
            let s;
            try {
                s = await player(wc, 'state');
            } catch (error) {
                // 渲染层暂时不可用时回上次已知位置，别把错误直接抛回去让气泡跳回起点
                if (!currentPlayer(wc, st)) return { currentPosition: st.lastKnownPos };
                log('读取播放进度失败:', error && error.message || error);
                return { currentPosition: st.lastKnownPos };
            }
            if (!currentPlayer(wc, st)) return { currentPosition: st.lastKnownPos };
            st.lastKnownPos = s.pos;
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
        if (meta.callbackId != null && !wc.isDestroyed())
            wc.send(`RM_IPCFROM_MAIN${peerId}`, {
                callbackId: meta.callbackId, promiseStatue: 'full', type: 'response', eventName: 'AudioSDKApi', peerId,
            }, value);
    };
    dispatch(wc, peerId, req && req.cmdName, Array.isArray(req && req.payload) ? req.payload : [])
        .then(reply, error => {
            log(`AudioSDKApi.${req && req.cmdName} 出错:`, error && error.message || error);
            reply(0);
        });
}

// 每窗口串行化：会改播放状态的命令排队等前一条跑完，getPosition/getDuration 只读不用排队
function dispatch(wc, peerId, cmd, args) {
    if (cmd === 'getPosition' || cmd === 'getDuration')
        return handle(wc, peerId, cmd, args);
    return enqueuePlayer(wc, () => handle(wc, peerId, cmd, args));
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
        wc.once('destroyed', () => { players.delete(id); queues.delete(id); });
    });
    log('语音播放修复已加载');
}

module.exports = { install };
