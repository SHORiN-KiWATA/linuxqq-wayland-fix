// 图片文件消息显示成大图预览（主进程部分）：聊天窗口加载时注入 filethumb-renderer.js，说明见那里。
//
// 缩略图不在本地时，渲染层把 {msgId, chatType, peerUid, elementId, thumb} 攒在队列里，这里每秒拉一次，
// 先看本地有没有同一张图：QQ 的图片和表情缓存按内容 MD5 命名（文件传输不是，按 UUID / 原文件名），
// 同一张图要是也以图片消息或表情出现过，就在下面这些目录里，复制到缩略图位置，不走网络：
//   nt_data/Pic/<年-月>/Thumb/<md5>_<尺寸>.<扩展名>   聊天缩略图（优先 _720，大小正合适）
//   nt_data/Pic/<年-月>/Ori/<md5>.<扩展名>            聊天原图
//   nt_data/Emoji/emoji-recv/<年-月>/Ori/<md5>.<扩展名>  收到的表情
//   nt_data/Emoji/personal_emoji/Ori/<md5>.<扩展名>     收藏的表情（有的版本叫 personal-emoji）
// 扩展名不可靠（实测有 .suf、.0 之类，也可能和真实格式不符），只认文件名开头的 MD5。
// 这些目录有几万个文件，第一次用到时异步建索引，之后某个目录的修改时间变了才重读它。
// 没有才调内核 msgService.downloadRichMedia（thumbSize 750）把它下载到 fileElement.picThumbPath 指的位置。
// 实测这样下载回来的文件和内核自己预先下载的一模一样（长边超过 1280 的缩到 1280，否则就是原图大小
// 重新编码，所以设了大小上限，渲染层也只请求屏幕上看得见的卡片）。
//
// 下载完成由这里每秒 stat 一次确认：大小连续 3 次不变、而且文件头确实是图片，才算完成；
// 下载报错、超时或文件不是图片都会通知渲染层 __qqfixFileThumbFail，渲染层按退避重试。
// 同一个缩略图被多个窗口请求时，每个窗口都会收到完成/失败通知。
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
const STABLE_TICKS = 3;             // 大小连续 3 次不变才算下载完（防止慢网下把半截文件当完成）
const DOWNLOAD_TYPE_THUMB = 2;
const waiting = new Map();          // 缩略图路径 -> {since, size, stable, wcs:Set<webContents>}

const log = (...a) => console.log(TAG, ...a);

function valid(r) {
    if (!r || !/^\d+$/.test(r.msgId) || typeof r.elementId !== 'string' || !r.elementId ||
        typeof r.peerUid !== 'string' || !r.peerUid || typeof r.thumb !== 'string' ||
        !path.isAbsolute(r.thumb) || r.thumb.split(path.sep).includes('..')) return false;
    if (!Number.isInteger(Number(r.chatType))) return false;
    const marker = `${path.sep}nt_data${path.sep}`;
    const at = r.thumb.indexOf(marker);
    if (at < 0) return false;
    // 只接受 QQ 放文件缩略图的位置：nt_data/File/Thumb/<文件> 或 FileRecv/Thumb/<文件>
    return /^(File|FileRecv)[\\/]Thumb[\\/][^\\/]+$/.test(r.thumb.slice(at + marker.length));
}

// 粗略看文件头像不像图片；缓存里的「缩略图」可能是 JPEG 内容配 .jpg，也可能是 PNG 配 .jpg
function looksLikeImage(file) {
    let fd = -1;
    try {
        fd = fs.openSync(file, 'r');
        const b = Buffer.alloc(12);
        if (fs.readSync(fd, b, 0, 12, 0) < 12) return false;
        if (b[0] === 0xff && b[1] === 0xd8) return true;                       // JPEG
        if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return true; // PNG
        if (b[0] === 0x42 && b[1] === 0x4d) return true;                       // BMP
        const head = b.toString('latin1', 0, 12);
        if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return true;
        if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return true;
        if (head.slice(4, 8) === 'ftyp' &&
            /^(avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/.test(head.slice(8, 12))) return true;  // AVIF/HEIC
        return false;
    } catch {
        return false;
    } finally {
        if (fd >= 0) try { fs.closeSync(fd); } catch {}
    }
}

function notifyOne(wc, name, thumb) {
    if (!wc || wc.isDestroyed() || typeof thumb !== 'string' || !thumb) return;
    wc.executeJavaScript(`window.${name} && window.${name}(${JSON.stringify(thumb)})`).catch(() => {});
}

function notify(w, name, thumb) {
    for (const wc of w.wcs) notifyOne(wc, name, thumb);
}

function finish(thumb) {
    const w = waiting.get(thumb);
    if (!w) return;
    waiting.delete(thumb);
    log('缩略图就绪', path.basename(thumb));
    notify(w, '__qqfixFileThumbReady', thumb);
}

function fail(thumb, reason) {
    const w = waiting.get(thumb);
    if (!w) return;
    waiting.delete(thumb);
    log('缩略图失败', path.basename(thumb), reason || '');
    notify(w, '__qqfixFileThumbFail', thumb);
}

// 渲染层说“主进程刚通知就绪、但图片解码失败”：多半是截断/损坏的缓存，删掉让下一次重试重下
function removeBad(r) {
    const thumb = r && r.thumb;
    if (typeof thumb !== 'string' || !path.isAbsolute(thumb) || thumb.split(path.sep).includes('..')) return;
    const marker = `${path.sep}nt_data${path.sep}`;
    const at = thumb.indexOf(marker);
    if (at < 0 || !/^(File|FileRecv)[\\/]Thumb[\\/][^\\/]+$/.test(thumb.slice(at + marker.length))) return;
    if (waiting.has(thumb)) return;   // 新一轮下载已经在写了，别删
    try {
        fs.unlinkSync(thumb);
        log('删除损坏缩略图', path.basename(thumb));
    } catch {}
}

// 等下载完成：文件大小连续 STABLE_TICKS 次不变，并且文件头是图片
function checkWaiting() {
    for (const [thumb, w] of waiting) {
        let size = -1;
        try { size = fs.statSync(thumb).size; } catch {}
        if (size > 0 && size === w.size) w.stable += 1;
        else { w.size = size; w.stable = size > 0 ? 1 : 0; }

        if (w.stable >= STABLE_TICKS) {
            if (looksLikeImage(thumb)) {
                finish(thumb);
            } else {
                // 坏缓存（半截文件、错误页之类）删掉，下一次重试会重新下载
                try { fs.unlinkSync(thumb); } catch {}
                fail(thumb, '文件不是图片');
            }
        } else if (Date.now() - w.since > WAIT_MS) {
            fail(thumb, '下载超时');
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
    const tmp = `${r.thumb}.qqfix-${process.pid}.tmp`;
    try {
        fs.mkdirSync(path.dirname(r.thumb), { recursive: true });
        // 复制而不是硬链接：缩略图路径以后可能被 QQ 截断重写，硬链接会连累 Pic/Ori 里的原图
        fs.copyFileSync(src, tmp);
        fs.renameSync(tmp, r.thumb);
        log('复用本地缓存', path.basename(src));
        return true;
    } catch (error) {
        try { fs.unlinkSync(tmp); } catch {}
        log('复用本地缓存失败', error && error.message || error);
        return false;
    }
}

async function download(wc, r) {
    if (!valid(r)) {
        notifyOne(wc, '__qqfixFileThumbFail', r && r.thumb);
        log('忽略无效请求', r && r.thumb);
        return;
    }
    if (r.size && r.size > MAX_SIZE) {
        notifyOne(wc, '__qqfixFileThumbFail', r.thumb);
        log('缩略图过大，跳过', path.basename(r.thumb), r.size);
        return;
    }

    let w = waiting.get(r.thumb);
    if (w) { w.wcs.add(wc); return; }   // 已经在下载：把当前窗口也登记上，完成时一起通知

    w = { since: Date.now(), size: -1, stable: 0, wcs: new Set([wc]) };
    waiting.set(r.thumb, w);

    if (fs.existsSync(r.thumb)) return;  // 已经有了（比如刚读的时候正写到一半），等它稳定
    if (await reuse(r)) { finish(r.thumb); return; }   // 本地有同一张图，复制完就是完整的

    try {
        fs.mkdirSync(path.dirname(r.thumb), { recursive: true });
        const p = ntkernel.session().getMsgService().downloadRichMedia({
            fileModelId: '0', downSourceType: 0, downloadSourceType: 0, triggerType: 1,
            msgId: r.msgId, chatType: Number(r.chatType), peerUid: r.peerUid, elementId: r.elementId,
            thumbSize: 750, downloadType: DOWNLOAD_TYPE_THUMB, filePath: r.thumb,
        });
        if (p && typeof p.catch === 'function')
            p.catch(error => fail(r.thumb, `下载失败: ${error && error.message || error}`));
    } catch (error) {
        fail(r.thumb, `下载失败: ${error && error.message || error}`);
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
                            .then(list => {
                                for (const r of Array.isArray(list) ? list.slice(0, 20) : []) {
                                    if (r && r.bad) removeBad(r);
                                    else download(wc, r).catch(e => log('下载缩略图失败', e && e.message || e));
                                }
                            })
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
