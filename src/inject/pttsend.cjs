// 语音消息发送（主进程部分）。
//
// 聊天窗口（pttsend-renderer.js）用 Web Audio API 录下 24kHz 单声道 16-bit PCM，
// 经轮询队列交到这里：
//   1. 调 qq-ptt-decode --encode（底层复用 QQ 自带 libAVSDKPlugin.so 的 SILK SDK 1.0.9）
//      编成 QQ 规范的 SILK v3（.amr）；
//   2. 调 NT 内核 MsgService.getRichMediaFilePathForMobileQQSend 取标准 Ptt 缓存路径并写入；
//   3. 调 MsgService.sendMsg 发送 elementType: 4 的语音消息。
//
// 环境变量：QQ_PTT_FIX_DISABLE=1 或 QQ_PTT_SEND_DISABLE=1 关闭。
'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const ntkernel = require('./ntkernel.cjs');
const { getSttConfig, transcribe } = require('./ptt-stt.cjs');

const TAG = '[qq-pttsend]';
const ENCODER = path.join(__dirname, '..', 'qq-ptt-decode');
const RENDERER_PAGE = 'app://./renderer/index.html';
const TMP_DIR = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'linuxqq-wayland-fix', 'ptt-send');
const POLL_MS = 200;
const MAX_PCM_BYTES = 16 << 20;
const CHAT_TYPES = new Set([1, 2, 100]); // 私聊、群聊、群临时会话

const log = (...a) => console.log(TAG, ...a);
const errMsg = e => e && e.message || String(e);

function notify(wc, payload) {
    if (!wc || wc.isDestroyed()) return;
    wc.executeJavaScript(
        `window.__qqfixPttSendResult && window.__qqfixPttSendResult(${JSON.stringify(payload)})`
    ).catch(e => log('通知渲染层失败:', errMsg(e)));
}

function encodeSilk(pcmPath, amrPath) {
    const env = { ...process.env };
    delete env.LD_PRELOAD;
    const lib = path.join(process.resourcesPath, 'app', 'avsdk', 'libAVSDKPlugin.so');
    return new Promise((resolve, reject) => {
        execFile(ENCODER, ['--encode', lib, pcmPath, amrPath], { env, timeout: 30000 }, (error, stdout, stderr) => {
            if (error) reject(new Error(String(stderr || error.message).trim()));
            else resolve(Number(String(stdout || '').trim()) || 0);
        });
    });
}

async function handleSend(wc, req) {
    const id = req && req.id;
    try {
        const peer = req && req.peer;
        if (!peer || !CHAT_TYPES.has(peer.chatType) || typeof peer.peerUid !== 'string' || !peer.peerUid) {
            throw new Error('不知道当前是哪个聊天');
        }
        if (typeof req.pcmBase64 !== 'string' || !req.pcmBase64.length) {
            throw new Error('录音数据为空');
        }
        const pcmBuf = Buffer.from(req.pcmBase64, 'base64');
        if (pcmBuf.length < 480 * 2 || pcmBuf.length > MAX_PCM_BYTES) {
            throw new Error('录音长度超出范围');
        }

        await fs.promises.mkdir(TMP_DIR, { recursive: true, mode: 0o700 });
        const token = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
        const tmpPcm = path.join(TMP_DIR, `${token}.pcm`);
        const tmpAmr = path.join(TMP_DIR, `${token}.amr`);

        let amrBuf;
        let encodedMs = 0;
        try {
            await fs.promises.writeFile(tmpPcm, pcmBuf);
            encodedMs = await encodeSilk(tmpPcm, tmpAmr);
            amrBuf = await fs.promises.readFile(tmpAmr);
        } finally {
            fs.promises.rm(tmpPcm, { force: true }).catch(() => {});
            fs.promises.rm(tmpAmr, { force: true }).catch(() => {});
        }

        if (!amrBuf || amrBuf.length < 12) {
            throw new Error('SILK 编码输出异常');
        }

        const md5HexStr = crypto.createHash('md5').update(amrBuf).digest('hex');
        const fileName = `${md5HexStr}.amr`;
        const fileSize = amrBuf.length;
        const duration = Math.max(1, Math.min(300, Math.round(
            (Number(req.durationSec) > 0 ? Number(req.durationSec) : encodedMs / 1000) || 1
        )));
        const waveAmplitudes = Array.isArray(req.waveAmplitudes) && req.waveAmplitudes.length
            ? req.waveAmplitudes.slice(0, 64).map(v => Math.max(0, Math.min(99, Math.round(Number(v) || 0))))
            : [12, 24, 38, 45, 32, 26, 40, 28, 18, 12];

        const msgService = ntkernel.session().getMsgService();
        if (!msgService || typeof msgService.sendMsg !== 'function') {
            throw new Error('MsgService.sendMsg 不可用');
        }

        let targetPath = '';
        if (typeof msgService.getRichMediaFilePathForMobileQQSend === 'function') {
            targetPath = msgService.getRichMediaFilePathForMobileQQSend({
                md5HexStr,
                fileName,
                elementType: 4,
                elementSubType: 0,
                thumbSize: 0,
                needCreate: true,
                downloadType: 1,
                file_uuid: '',
            }) || '';
        }
        if (!targetPath) {
            targetPath = path.join(TMP_DIR, fileName);
        }
        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.promises.writeFile(targetPath, amrBuf);

        const targetPeer = {
            chatType: peer.chatType,
            peerUid: String(peer.peerUid),
            guildId: '',
        };
        const pttElement = {
            elementType: 4,
            elementId: '',
            pttElement: {
                fileName,
                filePath: targetPath,
                md5HexStr,
                fileSize,
                duration,
                formatType: 1,
                voiceType: 2,
                autoConvertText: 0,
                voiceChangeType: 0,
                canConvert2Text: true,
                waveAmplitudes,
                fileSubId: '',
                playState: 1,
                autoPlay: false,
                otherBusinessInfo: {
                    aiVoiceType: 0,
                },
            },
        };

        const res = await msgService.sendMsg('0', targetPeer, [pttElement], new Map());
        if (res && typeof res.result === 'number' && res.result !== 0) {
            throw new Error(res.errMsg || `错误码 ${res.result}`);
        }
        log('语音已发送', { chatType: targetPeer.chatType, duration, fileSize, targetPath });
        notify(wc, { id, ok: true });
    } catch (error) {
        const message = errMsg(error);
        log('发送语音失败:', message);
        notify(wc, { id, ok: false, error: message });
    }
}

let sttBusy = false;
async function handleStt(wc, req, config, isCurrent) {
    if (typeof req.id !== 'string' || !/^[0-9a-f-]{36}$/.test(req.id)) return;
    const reply = payload => {
        if (isCurrent()) notify(wc, { kind: 'stt', id: req.id, ...payload });
    };
    if (!config || sttBusy) {
        reply({ ok: false, error: config ? '已有录音正在转文字' : '本地语音识别未启用' });
        return;
    }
    sttBusy = true;
    try {
        reply({ ok: true, text: await transcribe(req.pcmBase64, config) });
    } catch (error) {
        reply({ ok: false, error: errMsg(error) });
    } finally {
        sttBusy = false;
    }
}

function poll(wc, config, getGeneration) {
    let busy = false;
    const timer = setInterval(() => {
        if (busy || wc.isDestroyed()) return;
        const win = BrowserWindow.fromWebContents(wc);
        if (win && (!win.isVisible() || win.isMinimized())) return;
        busy = true;
        const generation = getGeneration();
        const isCurrent = () => !wc.isDestroyed() && generation === getGeneration();
        wc.executeJavaScript('window.__qqfixPttSendPoll ? window.__qqfixPttSendPoll() : null')
            .then(list => {
                if (!Array.isArray(list) || !isCurrent()) return;
                for (const req of list.slice(0, 4)) {
                    if (req?.kind === 'stt') void handleStt(wc, req, config, isCurrent);
                    else if (req && !req.kind) handleSend(wc, req).catch(e => log('发送异常:', errMsg(e)));
                }
            })
            .catch(() => {})
            .finally(() => { busy = false; });
    }, POLL_MS);
    return () => clearInterval(timer);
}

function install() {
    if (process.env.QQ_PTT_SEND_DISABLE && process.env.QQ_PTT_SEND_DISABLE !== '0') {
        log('已由 QQ_PTT_SEND_DISABLE 关闭');
        return;
    }
    ntkernel.install(); // 赶在 QQ 加载 wrapper.node 之前
    const stt = getSttConfig();
    const renderer = `window.__qqfixPttSttEnabled = ${!!stt};\n`
        + fs.readFileSync(path.join(__dirname, 'pttsend-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        let stop = null, generation = 0;
        wc.on('dom-ready', () => {
            generation++;
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer).catch(error => log('注入录音界面失败:', errMsg(error)));
            if (!stop) stop = poll(wc, stt, () => generation);
        });
        wc.once('destroyed', () => { if (stop) stop(); });
    });
    log('语音发送功能已加载');
}

module.exports = { install };
