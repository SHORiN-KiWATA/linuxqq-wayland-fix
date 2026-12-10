// 图片文件消息显示成大图预览（主进程部分）：聊天窗口加载时注入 filethumb-renderer.js，说明见那里。
//
// 缩略图不在本地时，渲染层把 {msgId, chatType, peerUid, elementId, thumb} 攒在队列里，这里每秒拉一次，
// 先看本地有没有同一张图：QQ 的缓存按内容 MD5 命名，同一张图要是也以图片消息出现过，
// nt_data/Pic/<年-月>/Ori/<fileMd5>.<扩展名> 就是它的原图，硬链接（不行就复制）到缩略图位置，不走网络。
// 没有才调内核 msgService.downloadRichMedia（thumbSize 750）把它下载到 fileElement.picThumbPath 指的位置。
// 实测这样下载回来的文件和内核自己预先下载的一模一样（长边超过 1280 的缩到 1280，否则就是原图大小
// 重新编码，所以设了大小上限，渲染层也只请求屏幕上看得见的卡片）。下载完成由这里每秒 stat 一次确认（大小两次不变），
// 再通知渲染层 __qqfixFileThumbReady 读一次；60 秒还没下完就放弃。
//
// 环境变量：QQ_FILE_THUMB_DISABLE=1 关闭。
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ntkernel = require('./ntkernel.cjs');

const TAG = '[qq-filethumb]';
const RENDERER_PAGE = 'app://./renderer/index.html';
const POLL_MS = 1000;
const MAX_SIZE = 10 << 20;          // 「缩略图」对图片文件就是原图，太大的不自动下
const WAIT_MS = 60 * 1000;
const PIC_EXTS = ['jpg', 'png', 'gif', 'webp', 'jpeg', 'bmp'];
const DOWNLOAD_TYPE_THUMB = 2;
const requested = new Set();        // 本次运行里已经请求过的缩略图路径
const waiting = new Map();          // 缩略图路径 -> {wc, since, size}

const log = (...a) => console.log(TAG, ...a);

function valid(r) {
    return r && /^\d+$/.test(r.msgId) && /^\d+$/.test(r.elementId) && typeof r.peerUid === 'string' && r.peerUid &&
        Number.isInteger(r.chatType) && typeof r.thumb === 'string' && path.isAbsolute(r.thumb) &&
        r.thumb.includes(`${path.sep}nt_data${path.sep}`) && !r.thumb.split(path.sep).includes('..');
}

// 等下载完成：文件出现且大小两次 stat 不变，通知请求它的窗口
function checkWaiting() {
    for (const [thumb, w] of waiting) {
        let size = -1;
        try { size = fs.statSync(thumb).size; } catch {}
        if (size > 0 && size === w.size) {
            waiting.delete(thumb);
            if (!w.wc.isDestroyed())
                w.wc.executeJavaScript(`window.__qqfixFileThumbReady && window.__qqfixFileThumbReady(${JSON.stringify(thumb)})`).catch(() => {});
        } else if (Date.now() - w.since > WAIT_MS) {
            waiting.delete(thumb);
            log('缩略图下载超时', path.basename(thumb));
        } else {
            w.size = size;
        }
    }
}

// 本地已有的同一张图（图片消息的原图缓存，文件名是内容 MD5）
function localCopy(r) {
    if (!/^[0-9a-f]{32}$/i.test(r.md5 || '')) return '';
    const marker = `${path.sep}nt_data${path.sep}`;
    const root = r.thumb.slice(0, r.thumb.indexOf(marker) + marker.length);
    const md5 = r.md5.toLowerCase();
    try {
        for (const month of fs.readdirSync(path.join(root, 'Pic')).sort().reverse())
            for (const ext of PIC_EXTS) {
                const p = path.join(root, 'Pic', month, 'Ori', `${md5}.${ext}`);
                if (fs.existsSync(p)) return p;
            }
    } catch {}
    return '';
}

function reuse(r) {
    const src = localCopy(r);
    if (!src) return false;
    try {
        fs.mkdirSync(path.dirname(r.thumb), { recursive: true });
        try { fs.linkSync(src, r.thumb); } catch { fs.copyFileSync(src, r.thumb); }
        log('复用本地缓存', path.basename(src));
        return true;
    } catch (error) {
        log('复用本地缓存失败', error && error.message || error);
        return false;
    }
}

function download(wc, r) {
    if (!valid(r) || requested.has(r.thumb) || (r.size && r.size > MAX_SIZE)) return;
    requested.add(r.thumb);
    waiting.set(r.thumb, { wc, since: Date.now(), size: -1 });
    if (fs.existsSync(r.thumb)) return;   // 已经有了（比如刚读的时候正写到一半），等它写完通知
    if (reuse(r)) return;                 // 本地有同一张图，不用下载
    try {
        const p = ntkernel.session().getMsgService().downloadRichMedia({
            fileModelId: '0', downSourceType: 0, downloadSourceType: 0, triggerType: 1,
            msgId: r.msgId, chatType: r.chatType, peerUid: r.peerUid, elementId: r.elementId,
            thumbSize: 750, downloadType: DOWNLOAD_TYPE_THUMB, filePath: r.thumb,
        });
        if (p && typeof p.catch === 'function') p.catch(error => log('下载缩略图失败', error && error.message || error));
    } catch (error) {
        requested.delete(r.thumb);   // 内核还没准备好之类，下次再试
        waiting.delete(r.thumb);
        log('下载缩略图失败', error && error.message || error);
    }
}

function install() {
    if (process.env.QQ_FILE_THUMB_DISABLE && process.env.QQ_FILE_THUMB_DISABLE !== '0') {
        log('已由 QQ_FILE_THUMB_DISABLE 关闭');
        return;
    }
    ntkernel.install();   // 要赶在 QQ 加载 wrapper.node 之前
    const renderer = fs.readFileSync(path.join(__dirname, 'filethumb-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        let timer = null;
        wc.on('dom-ready', () => {
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer)
                .then(() => {
                    if (timer) return;
                    let busy = false;
                    timer = setInterval(() => {
                        if (busy || wc.isDestroyed()) return;
                        busy = true;
                        wc.executeJavaScript('window.__qqfixFileThumbPoll ? window.__qqfixFileThumbPoll() : []')
                            .then(list => { for (const r of Array.isArray(list) ? list.slice(0, 20) : []) download(wc, r); })
                            .catch(() => {})
                            .finally(() => { busy = false; });
                    }, POLL_MS);
                })
                .catch(error => log('注入失败:', error && error.message || error));
        });
        wc.once('destroyed', () => { if (timer) clearInterval(timer); timer = null; });
    });
    setInterval(() => { if (waiting.size) checkWaiting(); }, POLL_MS);
    log('图片文件预览已加载');
}

module.exports = { install };
