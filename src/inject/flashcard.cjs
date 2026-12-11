// 闪传卡片（主进程部分）。
//
// Linux QQ 没有闪传消息的专门组件，收到的闪传被降级成一段纯文本链接
// （https://qfile.qq.com/q/<code>）。本模块配合 flashcard-renderer.js，在聊天窗口里把
// 这种链接改写成文件卡片：点击弹出文件列表（图片显示缩略图），可一键下载，显示进度。
//
// 工作方式（全部由主进程驱动，渲染层不主动回连：QQ 各窗口的 session 不确定，拉取最稳）：
//   1. 聊天窗口 dom-ready 时注入 flashcard-renderer.js；渲染层找到链接、渲染卡片，
//      并把「待补全元数据」「待打开详情」「待下载」「待打开目录」的 code 攒在队列里。
//   2. 主进程每秒 executeJavaScript 调 __qqFlashcardPoll() 只看队列快照，处理完再调
//      __qqFlashcardPollAck() 让渲染层删掉这一批（处理或回传中途失败时队列原样保留，下一轮重试，不丢单）；
//      异步处理后回推：
//        元数据 -> __qqFlashcardEnrich   详情 -> __qqFlashcardShowDetail
//        下载进度（约 250ms 一次）-> __qqFlashcardProgress
//
// qfile 免登录网关：HMAC-SHA1 签名（密钥为公开值）。
// 封面/缩略图的签名 URL 不进缓存：缓存里只存稳定的 physId 描述，展示时每次现换新 URL
// （见下面的 presentMeta/presentDetail），否则进程活着期间 URL 早过期了，图就一直是坏的。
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

// 下载完成清单：文件名 -> { size, mtimeMs }。只比大小会把同名文件、上次截断的文件
// （旧版本直接写目标文件，中途被打断就会留下半截）当成已经下过，所以大小和 mtime
// 都对得上才跳过，其余一律重下（downloadOne 先写 .part 再 rename，目标文件总是完整的）。
const DONE_FILE = '.qqflashcard-done.json';
function readDone(dir) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, DONE_FILE), 'utf8')) || {}; }
    catch { return {}; }
}
function markDone(dir, done, name) {
    try {
        const st = fs.statSync(path.join(dir, name));
        done[name] = { size: st.size, mtimeMs: st.mtimeMs };
        fs.writeFileSync(path.join(dir, DONE_FILE), JSON.stringify(done));
    } catch (error) {
        log('记录下载清单失败', name, errMsg(error));
    }
}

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

function listPage(fsid, count, page, parentId) {
    const req = {
        parent_id: parentId || '', req_depth: 1, count,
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

// 目录条目的 id 可能放在顶层也可能在 physical 里，挨个兜底（拿它当 parent_id 拉下一层）
function dirIdOf(f) {
    return f.id || f.file_id || f.fileId || f.folder_id || f.folderId || (f.physical || {}).id || '';
}

const MAX_LIST_PAGES = 40;   // 整个文件集最多拉多少页，拉满还没拉完就报错（不默默截断）

// 完整文件列表（分页 + 递归子目录）：
//   - 目录条目用它自己的 id 当 parent_id 继续往下拉，子目录里的文件在名字前面带上文件夹路径；
//   - 按 physical id 去重（分页重叠时会重复拿到同一个文件）；
//   - 同一目录下分页令牌重复出现说明服务端返回了坏数据，直接报错，不在这里空转到上限；
//   - 总页数拉满 MAX_LIST_PAGES 仍未拉完（还有下一页或还有目录没展开）时报错，
//     让详情/下载把错误显示出来，而不是悄悄少给用户几个文件。
async function getFileList(fsid) {
    const files = [];
    const seenPhys = new Set();        // 已收过的 physical id
    const seenDir = new Set(['']);     // 已展开过的目录 id（含根目录的空 id），防目录自引用成环
    const seenPage = new Set();        // 已见过的分页令牌（parentId 已拼进 key，不同目录互不干扰）
    let pages = 0;
    const queue = [{ parentId: '', prefix: '' }];   // 待展开的目录：parent_id + 名字前缀
    while (queue.length) {
        const { parentId, prefix } = queue.shift();
        let page = null;
        for (;;) {
            if (pages >= MAX_LIST_PAGES)
                throw new Error(`文件列表过大：已拉满 ${MAX_LIST_PAGES} 页仍未拉完`);
            const grp = await listPage(fsid, 50, page, parentId);
            pages++;
            for (const f of grp.file_list || []) {
                if (f.is_dir) {
                    const dirId = dirIdOf(f);
                    if (dirId && !seenDir.has(dirId)) {
                        seenDir.add(dirId);
                        queue.push({ parentId: dirId, prefix: prefix ? `${prefix}/${f.name}` : String(f.name || '') });
                    }
                    continue;
                }
                const file = toFile(f);
                if (file.physId) {
                    if (seenPhys.has(file.physId)) continue;
                    seenPhys.add(file.physId);
                }
                files.push(prefix ? { ...file, name: `${prefix}/${file.name}` } : file);
            }
            if (grp.is_end === false && grp.pagination_info) {
                const token = parentId + '\0' + JSON.stringify(grp.pagination_info);
                if (seenPage.has(token))
                    throw new Error('文件列表分页令牌重复，服务端可能返回了坏数据');
                seenPage.add(token);
                page = grp.pagination_info;
            } else break;
        }
    }
    return files;
}

// 批量换下载 URL：ids -> {id: url}。签名 URL 只在调用方手里短暂存活，不进任何缓存。
// 每一批（20 个）单独兜底：这批失败只让这批没 URL（缩略图降级为图标、下载时记为失败），其余批次照常，
// 不让一个批次的失败把整份详情/整次下载拖垮。
async function getUrls(ids) {
    const urlmap = {};
    ids = ids.filter(Boolean);
    for (let i = 0; i < ids.length; i += 20) {
        let d;
        try {
            d = await qfileCall('trpc.qqntv2.richmedia.InnerProxy/BatchDownload', '0x9248_4', {
                req_head: { agent: 8 },
                download_info: ids.slice(i, i + 20).map(x => ({
                    batch_id: x,
                    scene: { business_type: 4, app_type: 22, scene_type: 5 },
                    index_node: { file_uuid: x },
                    url_type: 2, download_scene: 0,
                })),
                scene_type: 103,
            });
        } catch (error) {
            log('批量取下载地址失败（这一批降级无 URL）', errMsg(error));
            continue;
        }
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

// 卡片元数据：GetFileset + 第一页里找首图当封面。缓存里只留稳定的描述
// （coverPhysId），不留签名 URL——推给界面之前用 presentMeta() 现换新 URL，
// 这样进程活多久图都不会过期（见上面的说明）。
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
        if (img) meta.coverPhysId = img.physId;
    } catch {}   // 封面失败不影响卡片
    return meta;
}, META_RETRY_MS);

// 把缓存里的稳定描述展开成这次要推给渲染层的形状：封面 URL 现换现用，不进缓存
async function presentMeta(meta) {
    const out = { ...meta };
    delete out.coverPhysId;
    out.cover = '';
    if (meta && meta.coverPhysId) {
        try { out.cover = (await getUrls([meta.coverPhysId]))[meta.coverPhysId] || ''; }
        catch { out.cover = ''; }   // 封面换不到 URL 就没封面，卡片照常显示
    }
    return out;
}

// 文件集详情：元数据 + 文件列表；files 里的 physId 供下载复用。
// 同样只缓存描述（physId + fsid），缩略图 URL 在 presentDetail() 里每次打开现换。
// 详情组装是「能降级就降级」：批量 URL 的某一批失败只缺那批缩略图；
// canEdit 查不到（内核没起来/超时等）就当不能改，别让整个详情跟着挂。
const getDetail = memo(async code => {
    const fsid = await codeToFileset(code);
    if (!fsid) throw new Error('闪传已失效或链接无效');
    const [f, files] = await Promise.all([getFileset(fsid), getFileList(fsid)]);
    const detail = baseMeta(code, f);
    detail.count = detail.count || files.length;
    detail.total = detail.total || files.reduce((s, x) => s + x.size, 0);
    detail.dir = downloadDir(code);
    detail.files = files.map(x => ({ name: x.name, size: x.size, physId: x.physId, isImage: x.isImage }));
    try {
        detail.canEdit = await flashsend.canEdit(fsid);   // 自己发的闪传可以改公告
    } catch (error) {
        log('查询能不能改公告失败，按不能改处理', errMsg(error));
        detail.canEdit = false;
    }
    return { detail, files, fsid };
}, 0);

// 缓存详情是没有 URL 的描述；这里把图片的签名 URL 现换出来再推给界面。
// 换 URL 失败（getUrls 内部已按批兜底，这里再兜一层）就只缺缩略图，详情照常打开。
async function presentDetail({ detail, files }) {
    let urlmap = {};
    try {
        urlmap = await getUrls(files.filter(x => x.isImage).map(x => x.physId));
    } catch (error) {
        log('取缩略图地址失败（详情降级为无缩略图）', errMsg(error));
    }
    return {
        ...detail,
        files: files.map(x => ({ name: x.name, size: x.size, url: x.isImage ? (urlmap[x.physId] || '') : '' })),
    };
}

// ---------- 下载 ----------
const activeDl = new Set();      // 正在下载的 code，避免同一闪传被重复下载
const dlLast = new Map();        // code -> 最近一次推给界面的进度，下载中重复点「重新下载」时补推

function pushProgress(wc, payload) {
    if (wc.isDestroyed()) return;
    wc.executeJavaScript(`window.__qqFlashcardProgress && window.__qqFlashcardProgress(${JSON.stringify(payload)})`).catch(() => {});
}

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
        dlLast.set(code, payload);
        pushProgress(wc, payload);
    };
    try {
        const { files } = await getDetail(code);
        total = files.reduce((s, x) => s + x.size, 0);
        fs.mkdirSync(dir, { recursive: true });
        push('downloading', { file: '' });
        const urlmap = await getUrls(files.map(x => x.physId));
        const used = new Set();
        let failed = 0, lastPush = 0;
        const done = readDone(dir);
        for (const f of files) {
            const name = safeName(f.name, used);
            const dest = path.join(dir, name);
            try {
                // 清单里有、大小一致、mtime 也一致，才算真的下过；同名/截断的文件不会只凭大小蒙混过关
                const st = fs.statSync(dest), rec = done[name];
                if (rec && st.size === f.size && Math.abs(st.mtimeMs - rec.mtimeMs) < 1) { received += f.size; continue; }
            } catch {}
            const before = received;
            try {
                if (!urlmap[f.physId]) throw new Error('取不到下载地址');
                push('downloading', { file: f.name });
                await downloadOne(urlmap[f.physId], dest, n => {
                    received += n;
                    if (Date.now() - lastPush > PUSH_MS) { lastPush = Date.now(); push('downloading', { file: f.name }); }
                });
                markDone(dir, done, name);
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

    // 取任务的队列都在渲染层，Poll 只返回快照（不删任何东西）；这批都派发完再 Ack，
    // 渲染层才删这一批。executeJavaScript 断了就抛错、Ack 不执行，下一轮原样重试，不丢单。
    async function ackPoll(wc) {
        await wc.executeJavaScript('window.__qqFlashcardPollAck && window.__qqFlashcardPollAck()');
    }

    async function pollWc(wc) {
        const r = await wc.executeJavaScript('window.__qqFlashcardPoll ? window.__qqFlashcardPoll() : null');
        if (!r) return;
        const codes = list => (Array.isArray(list) ? list : []).filter(c => typeof c === 'string' && CODE_RE.test(c));
        if (debugDom && r.debug && r.debug.length) log('DOM-DEBUG', JSON.stringify(r.debug));

        for (const code of codes(r.meta))
            getCardMeta(code)
                .then(meta => presentMeta(meta))   // 封面 URL 现换现用；换不到只缺封面，卡片照常
                .then(meta => call(wc, '__qqFlashcardEnrich', meta))
                .catch(error => { log('元数据查询失败', code, errMsg(error)); call(wc, '__qqFlashcardEnrich', { code, failed: true }); });
        for (const code of codes(r.open))
            getDetail(code)
                .then(sel => presentDetail(sel))   // 缩略图 URL 按批现换：某批失败只缺那批图，详情照常开（canEdit 查不到在 getDetail 里已按不能改兜底）
                .then(detail => call(wc, '__qqFlashcardShowDetail', code, detail))
                .catch(error => {
                    log('打开详情失败', code, errMsg(error));
                    call(wc, '__qqFlashcardShowDetail', code, { error: errMsg(error) });
                    if (error.retcode === RET_GONE) call(wc, '__qqFlashcardGone', code, errMsg(error));
                });
        for (const code of codes(r.download)) {
            if (activeDl.has(code)) {
                // 下载进行中又点了「重新下载」：去重本来直接跳过，界面看起来没反应；把最新进度补推一次
                const last = dlLast.get(code);
                if (last) pushProgress(wc, last);
                continue;
            }
            activeDl.add(code);
            log('开始下载', code);
            downloadFiles(code, wc).finally(() => { activeDl.delete(code); dlLast.delete(code); });
        }
        for (const code of codes(r.reveal)) {
            const dir = downloadDir(code);
            if (fs.existsSync(dir))
                shell.openPath(dir).then(e => e && log('打开目录失败', e)).catch(error => log('打开目录失败', errMsg(error)));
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
            // 保存和「保存后刷新详情弹窗」分开兜底：公告已经改成功、只是刷新失败时，
            // 要报「已保存但刷新失败」，不能把已经成功的保存说成失败、让用户误以为没改又改一遍
            let fsid;
            try {
                fsid = (await getDetail(e.code)).fsid;
                await flashsend.setAnnouncement(fsid, e.text);
            } catch (error) {
                log('修改公告失败', e.code, errMsg(error));
                ui.toast('修改公告失败：' + errMsg(error));
                call(wc, '__qqFlashcardAnnEditFailed', e.code);
                continue;
            }
            getDetail.forget(e.code);
            getCardMeta.forget(e.code);
            ui.toast(String(e.text || '').trim() ? '公告已更新' : '公告已删除');
            try {
                call(wc, '__qqFlashcardShowDetail', e.code, await presentDetail(await getDetail(e.code)));
            } catch (error) {
                log('公告已保存但刷新详情失败', e.code, errMsg(error));
                ui.toast('公告已更新，但详情刷新失败，重新打开即可');
                call(wc, '__qqFlashcardAnnEditFailed', e.code);
            }
        }
        for (const code of codes(r.browse))
            shell.openExternal(`https://qfile.qq.com/q/${code}`).catch(error => log('打开浏览器失败', errMsg(error)));
        await ackPoll(wc);   // 这批都派发完了才让渲染层删队列；Ack 失败就抛错，队列留到下一轮重试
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
