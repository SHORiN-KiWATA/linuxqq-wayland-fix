// 图片文件消息显示成大图预览（主进程部分）：聊天窗口加载时注入 filethumb-renderer.js，说明见那里。
//
// 缩略图不在本地时，渲染层把 {msgId, chatType, peerUid, elementId, thumb} 攒在队列里，这里每秒拉一次，
// 先看本地有没有同一张图：QQ 的图片和表情缓存按内容 MD5 命名（文件传输不是，按 UUID / 原文件名），
// 同一张图要是也以图片消息或表情出现过，就在下面这些目录里，硬链接（不行就复制）到缩略图位置，不走网络：
//   nt_data/Pic/<年-月>/Thumb/<md5>_<尺寸>.<扩展名>   聊天缩略图（优先 _720，大小正合适）
//   nt_data/Pic/<年-月>/Ori/<md5>.<扩展名>            聊天原图
//   nt_data/Emoji/emoji-recv/<年-月>/Ori/<md5>.<扩展名>  收到的表情
//   nt_data/Emoji/personal_emoji/Ori/<md5>.<扩展名>     收藏的表情（有的版本叫 personal-emoji）
// 扩展名不可靠（实测有 .suf、.0 之类，也可能和真实格式不符），只认文件名开头的 MD5。
// 这些目录有几万个文件，第一次用到时异步建索引，之后某个目录的修改时间变了才重读它。
// 没有才调内核 msgService.downloadRichMedia（thumbSize 750）把它下载到 fileElement.picThumbPath 指的位置。
// 实测这样下载回来的文件和内核自己预先下载的一模一样（长边超过 1280 的缩到 1280，否则就是原图大小
// 重新编码，所以设了大小上限，渲染层也只请求屏幕上看得见的卡片）。下载完成由这里每秒 stat 一次确认（大小两次不变；
// 内核先写到 File/ThumbTemp 再改名过来，不会读到半截），再通知请求过它的所有窗口 __qqfixFileThumbReady 读一次。
// 下载出错或 60 秒还没下完，通知 __qqfixFileThumbFail，渲染层过一会儿重试。
//
// 环境变量：QQ_FILE_THUMB_DISABLE=1 关闭。
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const ntkernel = require('./ntkernel.cjs');

const TAG = '[qq-filethumb]';
const RENDERER_PAGE = 'app://./renderer/index.html';
const POLL_MS = 1000;
const MAX_SIZE = 10 << 20;          // 「缩略图」对图片文件就是原图，太大的不自动下
const WAIT_MS = 60 * 1000;
const DOWNLOAD_TYPE_THUMB = 2;
const waiting = new Map();          // 缩略图路径 -> {wcs: 请求过它的窗口, since, size}

const log = (...a) => console.log(TAG, ...a);

function valid(r) {
    return r && /^\d+$/.test(r.msgId) && /^\d+$/.test(r.elementId) && typeof r.peerUid === 'string' && r.peerUid &&
        Number.isInteger(r.chatType) && typeof r.thumb === 'string' && path.isAbsolute(r.thumb) &&
        r.thumb.includes(`${path.sep}nt_data${path.sep}`) && !r.thumb.split(path.sep).includes('..');
}

// 结束等待，通知请求过它的所有窗口：ok 时 __qqfixFileThumbReady，否则 __qqfixFileThumbFail
function settle(thumb, ok) {
    const w = waiting.get(thumb);
    if (!w) return;
    waiting.delete(thumb);
    const fn = ok ? '__qqfixFileThumbReady' : '__qqfixFileThumbFail';
    for (const wc of w.wcs)
        if (!wc.isDestroyed()) wc.executeJavaScript(`window.${fn} && window.${fn}(${JSON.stringify(thumb)})`).catch(() => {});
}

// 等下载完成：文件出现且大小两次 stat 不变
function checkWaiting() {
    for (const [thumb, w] of waiting) {
        let size = -1;
        try { size = fs.statSync(thumb).size; } catch {}
        if (size > 0 && size === w.size) {
            settle(thumb, true);
        } else if (Date.now() - w.since > WAIT_MS) {
            log('缩略图下载超时', path.basename(thumb));
            settle(thumb, false);
        } else {
            w.size = size;
        }
    }
}

// ---------- 本地缓存索引：目录 -> {mtimeMs, md5 -> [文件名]} ----------
const dirIndex = new Map();
const NAME_RE = /^([0-9a-fA-F]{32})(?:_(\d+))?\./;

async function indexOf(dir) {
    let st;
    try { st = await fsp.stat(dir); } catch { return null; }
    const hit = dirIndex.get(dir);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.map;
    const map = new Map();
    for (const n of await fsp.readdir(dir).catch(() => [])) {
        const m = NAME_RE.exec(n);
        if (!m) continue;
        const k = m[1].toLowerCase();
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(n);
    }
    dirIndex.set(dir, { mtimeMs: st.mtimeMs, map });
    return map;
}

async function months(dir) {
    return (await fsp.readdir(dir).catch(() => [])).sort().reverse();   // 新的月份在前
}

// 按优先级排好的候选目录：聊天缩略图、聊天原图、收到的表情、收藏的表情
async function cacheDirs(root) {
    const pic = path.join(root, 'Pic'), recv = path.join(root, 'Emoji', 'emoji-recv');
    const pm = await months(pic);
    return [
        ...pm.map(m => path.join(pic, m, 'Thumb')),
        ...pm.map(m => path.join(pic, m, 'Ori')),
        ...(await months(recv)).map(m => path.join(recv, m, 'Ori')),
        path.join(root, 'Emoji', 'personal_emoji', 'Ori'),
        path.join(root, 'Emoji', 'personal-emoji', 'Ori'),
    ];
}

// 本地已有的同一张图（按内容 MD5 找）
async function localCopy(r) {
    if (!/^[0-9a-f]{32}$/i.test(r.md5 || '')) return '';
    const marker = `${path.sep}nt_data${path.sep}`;
    const root = r.thumb.slice(0, r.thumb.indexOf(marker) + marker.length);
    const md5 = r.md5.toLowerCase();
    for (const dir of await cacheDirs(root)) {
        const names = (await indexOf(dir) || new Map()).get(md5);
        if (!names) continue;
        const best = names.find(n => /_720\./.test(n)) || names[0];   // 缩略图优先 720 的
        const p = path.join(dir, best);
        if (fs.existsSync(p)) return p;
    }
    return '';
}

async function reuse(r) {
    const src = await localCopy(r);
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

async function download(wc, r) {
    if (!valid(r) || (r.size && r.size > MAX_SIZE)) return;
    const w = waiting.get(r.thumb);
    if (w) { w.wcs.add(wc); return; }     // 已经在等（别的窗口请求过），完成时一起通知
    waiting.set(r.thumb, { wcs: new Set([wc]), since: Date.now(), size: -1 });
    if (fs.existsSync(r.thumb)) return;   // 已经有了（比如刚读的时候正写到一半），等它写完通知
    if (await reuse(r)) return;           // 本地有同一张图，不用下载
    const fail = error => {               // 内核还没准备好、下载出错之类：通知渲染层稍后重试
        log('下载缩略图失败', error && error.message || error);
        settle(r.thumb, false);
    };
    try {
        const p = ntkernel.session().getMsgService().downloadRichMedia({
            fileModelId: '0', downSourceType: 0, downloadSourceType: 0, triggerType: 1,
            msgId: r.msgId, chatType: r.chatType, peerUid: r.peerUid, elementId: r.elementId,
            thumbSize: 750, downloadType: DOWNLOAD_TYPE_THUMB, filePath: r.thumb,
        });
        if (p && typeof p.catch === 'function') p.catch(fail);
    } catch (error) {
        fail(error);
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
                            .then(list => { for (const r of Array.isArray(list) ? list.slice(0, 20) : []) download(wc, r).catch(e => log("下载缩略图失败", e && e.message || e)); })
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
