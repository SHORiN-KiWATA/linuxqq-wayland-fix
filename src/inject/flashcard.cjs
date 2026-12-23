// 闪传卡片（主进程部分）。
//
// Linux QQ 没有闪传消息的专门组件，收到的闪传被降级成一段纯文本链接
// （https://qfile.qq.com/q/<code>）。本模块配合 flashcard-renderer.js，在聊天窗口里把
// 这种链接改写成文件卡片：点击弹出文件列表（图片显示缩略图），可一键下载，显示进度。
//
// 工作方式（全部由主进程驱动，渲染层不主动回连：QQ 各窗口的 session 不确定，拉取最稳）：
//   1. 聊天窗口 dom-ready 时注入 flashcard-renderer.js；渲染层找到链接、渲染卡片，
//      并把「待补全元数据」「待打开详情」「待下载」「待打开目录」的 code 攒在队列里。
//   2. 主进程每秒 executeJavaScript 调 __qqFlashcardPoll() 取走队列，异步处理后回推：
//        元数据 -> __qqFlashcardEnrich   详情 -> __qqFlashcardShowDetail
//        下载进度（约 250ms 一次）-> __qqFlashcardProgress
//
// qfile 免登录网关：HMAC-SHA1 签名（密钥为公开值）。
// 缩略图：GetFileList 带的 thumbnail 下载 URL 有签名限制（直接访问 400），
//         所以图片缩略图用文件本身的下载 URL，交给渲染层 <img> 懒加载。
//
// 环境变量：
//   QQ_FLASHCARD_DISABLE=1    关闭闪传卡片
//   QQ_FLASHCARD_DOM_DEBUG=1  打印聊天窗口里闪传链接附近的 DOM 结构（排查插入位置用）
'use strict';

const { app, shell, dialog, clipboard, nativeImage, BrowserWindow } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const flashsend = require('./flashsend.cjs');

const TAG = '[qq-flashcard]';
const KEY = '9EB18BB9ED457684';   // qfile 免登录网关的公开 HMAC-SHA1 密钥
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const RENDERER_PAGE = 'app://./renderer/index.html';
const RENDERER_JS = path.join(__dirname, 'flashcard-renderer.js');
const POLL_MS = 1000;
const PUSH_MS = 250;
const META_RETRY_MS = 10 * 1000;  // 元数据查询失败后多久允许重试
const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RET_GONE = 100001;          // 闪传已删除或已过期（GetFileset 仍能查到标题，列文件时才报）
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif']);

function log(...args) { console.log(TAG, ...args); }
function errMsg(error) { return error && error.message || String(error); }
function extOf(name) { const m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }

function downloadRoot() {
    try { return app.getPath('downloads'); } catch { return path.join(os.homedir(), 'Downloads'); }
}
function downloadDir(code) { return path.join(downloadRoot(), `QQ闪传_${code}`); }

// 文件名来自发送方，不能信：去掉路径分隔符和控制字符，挡住 ../ 之类的穿越。
function safeName(name, used) {
    let base = String(name || '').replace(/[\/\\\0-\x1f\x7f]/g, '_').trim();
    if (!base || base === '.' || base === '..') base = 'file';
    if (Buffer.byteLength(base) > 200) {
        const ext = path.extname(base).slice(0, 16);
        base = Buffer.from(base).subarray(0, 180).toString('utf8').replace(/�+$/, '') + ext;
    }
    let out = base;
    for (let i = 2; used.has(out.toLowerCase()); i++) {
        const ext = path.extname(base);
        out = `${base.slice(0, base.length - ext.length)} (${i})${ext}`;
    }
    used.add(out.toLowerCase());
    return out;
}

// ---------- qfile 网关 ----------
async function qfileCall(api, oidb, body) {
    const payload = JSON.stringify(body);
    const nonce = String(Math.floor(Math.random() * 1000000));
    const ts = String(Math.floor(Date.now() / 1000));
    const [cmd, svc] = oidb.split('_');
    const res = await fetch('https://qfile.qq.com/http2rpc/gotrpc/noauth/' + api, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-oidb': `{"uint32_command":"${cmd}", "uint32_service_type":"${svc}"}`,
            'cookie': 'uin=9000002;p_uin=9000002;',
            'x-device-id': 'linuxqqflashcard000001',
            'x-qq-ar-nonce': nonce,
            'x-qq-ar-timestamp': ts,
            'x-qq-ar-signature': crypto.createHmac('sha1', KEY).update(payload + nonce + ts).digest('hex'),
            'User-Agent': UA,
        },
        body: payload,
        signal: AbortSignal.timeout(15000),
    });
    const j = await res.json();
    if (j.retcode !== 0) {
        // 服务端带中文说明，如 100001「[backend] 该闪传任务已删除或已过期」
        const msg = String((j.error && j.error.message) || j.message || '').replace(/^\[\w+\]\s*/, '');
        const error = new Error(msg || `${api} retcode=${j.retcode}`);
        error.retcode = j.retcode;
        throw error;
    }
    return j.data || {};
}

// 闪传码 -> fileset_id：取 qfile.qq.com/q/<code> 页面里的 __NUXT_DATA__。
async function codeToFileset(code) {
    const res = await fetch(`https://qfile.qq.com/q/${code}`, {
        headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
    });
    const m = (await res.text()).match(/fileset_id\\?":\\?"([0-9a-f-]{36})/);
    return m ? m[1] : null;
}

const getFileset = fsid => qfileCall('trpc.file.FileFlashTrans/GetFileset', '0x93d3_1', { fileset_id: fsid, scene_type: 103 })
    .then(d => d.fileset || {});

function listPage(fsid, count, page) {
    const req = {
        parent_id: '', req_depth: 1, count,
        filter_condition: { file_category: 0, exclude_deleted: true },
        sort_conditions: [{ sort_field: 4, sort_order: 2 }, { sort_field: 0, sort_order: 1 }],
    };
    if (page) req.pagination_info = page;
    return qfileCall('trpc.file.FileFlashTrans/GetFileList', '0x93d4_1', {
        fileset_id: fsid, req_infos: [req], support_folder_status: true, scene_type: 103,
    }).then(d => (d.file_lists && d.file_lists[0]) || {});
}

function toFile(f) {
    return { name: f.name, size: Number(f.file_size || 0), physId: (f.physical || {}).id, isImage: IMG_EXT.has(extOf(f.name)) };
}

// 完整文件列表（分页）
async function getFileList(fsid) {
    const files = [];
    let page = null;
    for (let i = 0; i < 40; i++) {
        const grp = await listPage(fsid, 50, page);
        for (const f of grp.file_list || []) if (!f.is_dir) files.push(toFile(f));
        if (grp.is_end === false && grp.pagination_info) page = grp.pagination_info;
        else break;
    }
    return files;
}

// 批量换下载 URL：ids -> {id: url}
async function getUrls(ids) {
    const urlmap = {};
    ids = ids.filter(Boolean);
    for (let i = 0; i < ids.length; i += 20) {
        const d = await qfileCall('trpc.qqntv2.richmedia.InnerProxy/BatchDownload', '0x9248_4', {
            req_head: { agent: 8 },
            download_info: ids.slice(i, i + 20).map(x => ({
                batch_id: x,
                scene: { business_type: 4, app_type: 22, scene_type: 5 },
                index_node: { file_uuid: x },
                url_type: 2, download_scene: 0,
            })),
            scene_type: 103,
        });
        for (const item of d.download_rsp || [])
            if (item.ret_code === '0' && item.url) urlmap[item.batch_id] = item.url.replace(/\\\//g, '/');
    }
    return urlmap;
}

function pickSender(f) {
    return (f.uploaders || []).map(u => (u.nickname || '').replace(/[　ㅤ​\s]/g, '')).find(Boolean) || '';
}

function baseMeta(code, f) {
    const left = Number(f.left_time || 0);
    return {
        code,
        title: f.name || '',
        sender: pickSender(f),
        count: Number(f.total_file_count || 0),
        total: Number(f.total_file_size || 0),
        expire: left > 0 ? Date.now() + left * 1000 : 0,   // 绝对时间，渲染层自己算剩余
        announcement: announcementText(f.announcement),
    };
}

// 公告：免登录网关里每段文字是 base64
function announcementText(a) {
    const segs = (a && a.announcement_segments) || [];
    return segs.map(x => {
        try { return x && x.text && x.text.content ? Buffer.from(x.text.content, 'base64').toString('utf8') : ''; }
        catch { return ''; }
    }).join('').trim();
}

// 同一个 code 的查询合并成一个 Promise，失败的结果过一会儿允许重试
function memo(fn, retryMs) {
    const cache = new Map();
    const get = code => {
        const hit = cache.get(code);
        if (hit && !(hit.failedAt && Date.now() - hit.failedAt > retryMs)) return hit.p;
        const entry = {};
        entry.p = fn(code).catch(error => { entry.failedAt = Date.now(); throw error; });
        cache.set(code, entry);
        return entry.p;
    };
    get.forget = code => cache.delete(code);   // 内容变了（改了公告）时丢掉缓存
    return get;
}

// 卡片元数据：GetFileset + 首张图片当封面（第一页里找）
const getCardMeta = memo(async code => {
    const fsid = await codeToFileset(code);
    if (!fsid) return { code, invalid: true };
    const meta = baseMeta(code, await getFileset(fsid));
    let grp;
    try {
        grp = await listPage(fsid, 20, null);
    } catch (error) {
        if (error.retcode === RET_GONE) return { ...meta, invalid: true, reason: error.message };
        return meta;   // 列表失败不影响卡片
    }
    try {
        const files = (grp.file_list || []).filter(x => !x.is_dir).map(toFile);
        if (files.length === 1) meta.single = files[0].name;
        const img = files.find(x => x.isImage && x.physId);
        if (img) meta.cover = (await getUrls([img.physId]))[img.physId] || '';
    } catch {}   // 封面失败不影响卡片
    return meta;
}, META_RETRY_MS);

// 文件集详情：元数据 + 文件列表（图片带下载 URL 当缩略图）；files 里的 physId 供下载复用
const getDetail = memo(async code => {
    const fsid = await codeToFileset(code);
    if (!fsid) throw new Error('闪传已失效或链接无效');
    const [f, files] = await Promise.all([getFileset(fsid), getFileList(fsid)]);
    const urlmap = await getUrls(files.filter(x => x.isImage).map(x => x.physId));
    const detail = baseMeta(code, f);
    detail.count = detail.count || files.length;
    detail.total = detail.total || files.reduce((s, x) => s + x.size, 0);
    detail.dir = downloadDir(code);
    detail.files = files.map(x => ({ name: x.name, size: x.size, url: x.isImage ? (urlmap[x.physId] || '') : '' }));
    detail.canEdit = await flashsend.canEdit(fsid);   // 自己发的闪传可以改公告
    return { detail, files, fsid };
}, 0);

// ---------- 下载 ----------
const activeDl = new Set();

async function downloadOne(url, dest, onChunk) {
    const resp = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
    const tmp = dest + '.part';
    const ws = fs.createWriteStream(tmp);
    const failed = new Promise((_, reject) => ws.once('error', reject));
    failed.catch(() => {});
    try {
        const reader = resp.body.getReader();
        for (;;) {
            const { done, value } = await Promise.race([reader.read(), failed]);
            if (done) break;
            if (!ws.write(value)) await Promise.race([new Promise(r => ws.once('drain', r)), failed]);
            onChunk(value.length);
        }
        await Promise.race([new Promise(r => ws.end(r)), failed]);
        fs.renameSync(tmp, dest);
    } catch (error) {
        ws.destroy();
        fs.rmSync(tmp, { force: true });
        throw error;
    }
}

async function downloadFiles(code, wc) {
    const dir = downloadDir(code);
    let received = 0, total = 0, lastT = Date.now(), lastR = 0, speed = 0;
    const push = (phase, extra) => {
        if (wc.isDestroyed()) return;
        const now = Date.now();
        if (now - lastT > 50) { speed = (received - lastR) * 1000 / (now - lastT); lastT = now; lastR = received; }
        const payload = { code, phase, received, total, speed, dir, ...extra };
        wc.executeJavaScript(`window.__qqFlashcardProgress && window.__qqFlashcardProgress(${JSON.stringify(payload)})`).catch(() => {});
    };
    try {
        const { files } = await getDetail(code);
        total = files.reduce((s, x) => s + x.size, 0);
        fs.mkdirSync(dir, { recursive: true });
        push('downloading', { file: '' });
        const urlmap = await getUrls(files.map(x => x.physId));
        const used = new Set();
        let failed = 0, lastPush = 0;
        for (const f of files) {
            const dest = path.join(dir, safeName(f.name, used));
            try {
                if (fs.statSync(dest).size === f.size) { received += f.size; continue; }
            } catch {}
            const before = received;
            try {
                if (!urlmap[f.physId]) throw new Error('取不到下载地址');
                push('downloading', { file: f.name });
                await downloadOne(urlmap[f.physId], dest, n => {
                    received += n;
                    if (Date.now() - lastPush > PUSH_MS) { lastPush = Date.now(); push('downloading', { file: f.name }); }
                });
            } catch (error) {
                failed++;
                received = before + f.size;   // 进度条照样走完，最后报失败数
                log('下载失败', f.name, errMsg(error));
            }
        }
        push(failed ? 'error' : 'done', { failed, file: '' });
        log('下载结束', code, '->', dir, failed ? `（${failed} 个失败）` : '');
    } catch (error) {
        log('下载出错', code, errMsg(error));
        push('error', { message: errMsg(error) });
    }
}

// ---------- 单个文件的右键操作 ----------
const COPY_MAX = 50 << 20;

// 放到系统剪贴板。QQ 主进程里 Electron 的 clipboard 写进去的内容实测只有 QQ 自己粘贴得到，
// 别的程序看不到。所以依次尝试：
//   1. libqq-clipbridge.so（剪贴板修复）在本进程里开的 socket，用 data-control 放到 Wayland 剪贴板；
//   2. wl-copy（剪贴板修复没启用时，比如 KDE 上默认关闭）；
//   3. Electron 的 clipboard（至少 QQ 里能粘贴）。
function bridgeCopy(data, mime) {
    const rt = process.env.XDG_RUNTIME_DIR;
    const sock = rt && path.join(rt, 'linuxqq-wayland-fix', `clip-${process.pid}.sock`);
    if (!sock || !fs.existsSync(sock)) return Promise.resolve(false);
    return new Promise(resolve => {
        let reply = '';
        const c = net.connect(sock);
        const done = ok => { c.destroy(); resolve(ok); };
        c.setTimeout(5000, () => done(false));
        c.on('error', () => done(false));
        c.on('data', d => { reply += d; });
        c.on('end', () => done(reply.startsWith('ok')));
        c.on('connect', () => { c.write(mime + '\n'); c.end(data); });
    });
}

function wlCopy(data, mime) {
    if (!process.env.WAYLAND_DISPLAY) return Promise.resolve(false);
    return new Promise(resolve => {
        const env = { ...process.env };
        delete env.LD_PRELOAD;
        let child;
        try {
            child = spawn('wl-copy', ['--type', mime], { env, stdio: ['pipe', 'ignore', 'ignore'] });
        } catch { return resolve(false); }
        child.once('error', () => resolve(false));
        child.once('exit', code => resolve(code === 0));   // wl-copy 自己转到后台提供数据，前台进程很快退出
        child.stdin.on('error', () => {});
        child.stdin.end(data);
    });
}

async function systemCopy(data, mime) {
    if (await bridgeCopy(data, mime)) return true;
    if (await wlCopy(data, mime)) return true;
    log('剪贴板修复和 wl-copy 都用不了，只能用 Electron 的剪贴板（别的程序可能粘贴不到）');
    return false;
}

async function copyText(text) {
    if (!await systemCopy(Buffer.from(text), 'text/plain;charset=utf-8')) clipboard.writeText(text);
}

async function fileAction(wc, a) {
    const toast = msg => { if (!wc.isDestroyed()) wc.executeJavaScript(`window.__qqFlashcardToast && window.__qqFlashcardToast(${JSON.stringify(msg)})`).catch(() => {}); };
    try {
        if (a.op === 'copylink') {
            await copyText(`https://qfile.qq.com/q/${a.code}`);
            return toast('已复制闪传链接');
        }
        const { files } = await getDetail(a.code);
        const f = files[a.idx];
        if (!f) throw new Error('找不到这个文件');
        const url = (await getUrls([f.physId]))[f.physId];
        if (!url) throw new Error('取不到下载地址');
        if (a.op === 'copy') {
            if (f.size > COPY_MAX) throw new Error('图片太大，请用「另存为」');
            const res = await fetch(url, { headers: { 'User-Agent': UA } });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const img = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
            if (img.isEmpty()) throw new Error('这种图片格式不能复制，请用「另存为」');
            if (!await systemCopy(img.toPNG(), 'image/png')) {
                clipboard.writeImage(img);
                return toast('已复制图片（可能只能在 QQ 里粘贴）');
            }
            return toast('已复制图片');
        }
        if (a.op === 'saveas') {
            const win = BrowserWindow.fromWebContents(wc);
            const opts = { defaultPath: path.join(downloadRoot(), safeName(f.name, new Set())) };
            const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
            if (r.canceled || !r.filePath) return;
            toast('正在保存…');
            await downloadOne(url, r.filePath, () => {});
            return toast('已保存到 ' + r.filePath);
        }
    } catch (error) {
        log('文件操作失败', a.op, a.code, errMsg(error));
        toast('操作失败：' + errMsg(error));
    }
}

// ---------- 注入 + 轮询 ----------
function install() {
    if (process.env.QQ_FLASHCARD_DISABLE && process.env.QQ_FLASHCARD_DISABLE !== '0') {
        log('已由 QQ_FLASHCARD_DISABLE 关闭');
        return;
    }
    flashsend.install();   // 要赶在 QQ 加载 wrapper.node 之前
    const debugDom = !!process.env.QQ_FLASHCARD_DOM_DEBUG;
    const renderer = fs.readFileSync(RENDERER_JS, 'utf8');
    const call = (wc, fn, ...args) => wc.isDestroyed() ? Promise.resolve() :
        wc.executeJavaScript(`window.${fn} && window.${fn}(${args.map(a => JSON.stringify(a)).join(',')})`).catch(() => {});

    async function pollWc(wc) {
        const r = await wc.executeJavaScript('window.__qqFlashcardPoll ? window.__qqFlashcardPoll() : null');
        if (!r) return;
        const codes = list => (Array.isArray(list) ? list : []).filter(c => typeof c === 'string' && CODE_RE.test(c));
        if (debugDom && r.debug && r.debug.length) log('DOM-DEBUG', JSON.stringify(r.debug));

        for (const code of codes(r.meta))
            getCardMeta(code)
                .then(meta => call(wc, '__qqFlashcardEnrich', meta))
                .catch(error => { log('元数据查询失败', code, errMsg(error)); call(wc, '__qqFlashcardEnrich', { code, failed: true }); });
        for (const code of codes(r.open))
            getDetail(code)
                .then(({ detail }) => call(wc, '__qqFlashcardShowDetail', code, detail))
                .catch(error => {
                    log('打开详情失败', code, errMsg(error));
                    call(wc, '__qqFlashcardShowDetail', code, { error: errMsg(error) });
                    if (error.retcode === RET_GONE) call(wc, '__qqFlashcardGone', code, errMsg(error));
                });
        for (const code of codes(r.download)) {
            if (activeDl.has(code)) continue;
            activeDl.add(code);
            log('开始下载', code);
            downloadFiles(code, wc).finally(() => activeDl.delete(code));
        }
        for (const code of codes(r.reveal)) {
            const dir = downloadDir(code);
            if (fs.existsSync(dir)) shell.openPath(dir).then(e => e && log('打开目录失败', e));
        }
        for (const a of Array.isArray(r.actions) ? r.actions : [])
            if (a && ['copy', 'saveas', 'copylink'].includes(a.op) && typeof a.code === 'string' && CODE_RE.test(a.code) &&
                Number.isInteger(a.idx)) fileAction(wc, a);
        const ui = {
            toast: msg => call(wc, '__qqFlashcardToast', msg),
            dialog: d => call(wc, '__qqFlashcardSendDialog', d),
            result: (id, ok, msg) => call(wc, '__qqFlashcardSendResult', id, ok, msg),
        };
        const list = x => Array.isArray(x) ? x : [];
        for (const peer of list(r.send).slice(0, 1)) flashsend.pick(wc, peer, ui);
        for (const req of list(r.sendConfirm)) flashsend.confirm(wc, req, ui);
        for (const req of list(r.sendCancel)) flashsend.cancel(req);
        for (const e of list(r.annEdit)) {
            if (!e || typeof e.code !== 'string' || !CODE_RE.test(e.code)) continue;
            getDetail(e.code)
                .then(({ fsid }) => flashsend.setAnnouncement(fsid, e.text))
                .then(() => {
                    getDetail.forget(e.code);
                    getCardMeta.forget(e.code);
                    ui.toast(String(e.text || '').trim() ? '公告已更新' : '公告已删除');
                    return getDetail(e.code);
                })
                .then(({ detail }) => call(wc, '__qqFlashcardShowDetail', e.code, detail))
                .catch(error => { log('修改公告失败', e.code, errMsg(error)); ui.toast('修改公告失败：' + errMsg(error)); call(wc, '__qqFlashcardAnnEditFailed', e.code); });
        }
        for (const code of codes(r.browse))
            shell.openExternal(`https://qfile.qq.com/q/${code}`).catch(error => log('打开浏览器失败', errMsg(error)));
    }

    app.on('web-contents-created', (_event, wc) => {
        let timer = null;
        wc.on('dom-ready', () => {
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer + (debugDom ? '\n;window.__qqFlashcardDebugOn && window.__qqFlashcardDebugOn();' : ''))
                .then(() => {
                    if (timer) return;
                    let busy = false;
                    timer = setInterval(() => {
                        if (busy || wc.isDestroyed()) return;
                        busy = true;
                        pollWc(wc).catch(() => {}).finally(() => { busy = false; });
                    }, POLL_MS);
                })
                .catch(error => log('注入渲染层失败:', errMsg(error)));
        });
        wc.once('destroyed', () => { if (timer) clearInterval(timer); timer = null; });
    });

    log('闪传卡片已加载');
}

module.exports = { install };
