// 闪传卡片修复（主进程部分）。
//
// Linux QQ 没有闪传消息的专门组件，收到的闪传被降级成一段纯文本链接
// （https://qfile.qq.com/q/<code>）。本模块配合 flashcard-renderer.js，在聊天窗口里把
// 这种链接改写成手机 QQ 风格的卡片：点击弹出文件列表（图片显示缩略图），可一键流式下载，
// 实时显示进度 / 速度 / 保存位置。
//
// 工作方式（与 ptt.cjs 一致，全部由主进程驱动，渲染层不主动回连）：
//   1. 聊天窗口 dom-ready 时注入 flashcard-renderer.js；渲染层用 MutationObserver 找到链接、
//      渲染卡片，并把「待打开详情」「待下载」「待补全元数据」的 code 攒在 window 队列里。
//   2. 主进程定时 executeJavaScript 轮询 __qqFlashcardPoll() 取走这三个队列：
//        - 待打开  -> 查文件集详情（文件列表 + 图片下载URL）-> 回推 __qqFlashcardShowDetail
//        - 待下载  -> 流式下载所有文件，每 ~250ms 回推一次 __qqFlashcardProgress（进度/速度/位置）
//        - 待补全  -> 查卡片元数据（标题/发送者/文件数/大小/剩余时间）-> 回推 __qqFlashcardEnrich
//
// qfile 免登录网关：HMAC-SHA1 签名（密钥为公开值），接口与 tools/shanchuan/qq-shanchuan-get 一致。
// 缩略图：GetFileList 每个文件带 thumbnail，但缩略图下载 URL 有签名限制（直接访问 400），
//         故图片缩略图改用文件本身的下载 URL（公开可访问）交给渲染层 <img> 懒加载。
//
// 环境变量：
//   QQ_FLASHCARD_DOM_DEBUG=1  打印每个聊天窗口的 dom-ready URL 与闪传链接附近的真实 DOM，排查用。
'use strict';

const { app } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TAG = '[qq-flashcard]';
const KEY = '9EB18BB9ED457684';   // qfile 免登录网关的公开 HMAC-SHA1 密钥
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const RENDERER_PAGE = 'app://./renderer/index.html';
const RENDERER_JS = path.join(__dirname, 'flashcard-renderer.js');
const DL_DIR = path.join(os.homedir(), 'Downloads');
const POLL_MS = 1000;
const PUSH_MS = 250;              // 下载进度回推节流
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico']);

function log(...args) { console.log(TAG, ...args); }
function extOf(name) { const m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }

// ---------- qfile 网关 ----------
function hmac(body, nonce, ts) {
    return crypto.createHmac('sha1', KEY).update(body + nonce + ts).digest('hex');
}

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
            'x-qq-ar-signature': hmac(payload, nonce, ts),
            'User-Agent': UA,
        },
        body: payload,
    });
    const j = await res.json();
    if (j.retcode !== 0) throw new Error(api + ' retcode=' + j.retcode);
    return j;
}

// 闪传码 -> fileset_id：抓 qfile.qq.com/q/<code> 页面里的 __NUXT_DATA__。
async function codeToFileset(code) {
    const res = await fetch(`https://qfile.qq.com/q/${code}`, { headers: { 'User-Agent': UA } });
    const html = await res.text();
    const m = html.match(/fileset_id\\?":\\?"([0-9a-f-]{36})/);
    return m ? m[1] : null;
}

function pickSender(f) {
    return ((f.uploaders || []).map(u => (u.nickname || '').replace(/[\u3000\u3164\u200b\s]/g, '')).find(Boolean)) || '好友';
}

// 卡片元数据（轻量：只查 GetFileset，不列文件）
const cardMetaCache = new Map();   // code -> meta | null
async function getCardMeta(code) {
    if (cardMetaCache.has(code)) return cardMetaCache.get(code);
    try {
        const fsid = await codeToFileset(code);
        if (!fsid) { cardMetaCache.set(code, null); return null; }
        const gs = await qfileCall('trpc.file.FileFlashTrans/GetFileset', '0x93d3_1', { fileset_id: fsid, scene_type: 103 });
        const f = (gs.data && gs.data.fileset) || {};
        const meta = {
            code,
            title: f.name || code,
            sender: pickSender(f),
            count: Number(f.total_file_count || 0),
            total: Number(f.total_file_size || 0),
            left_time: Number(f.left_time || 0),
        };
        // 封面：取首个图片的下载 URL（渲染层用 <img referrerpolicy=no-referrer> 显示）
        try {
            const lr = await qfileCall('trpc.file.FileFlashTrans/GetFileList', '0x93d4_1', {
                fileset_id: fsid,
                req_infos: [{ parent_id: '', req_depth: 1, count: 20,
                    filter_condition: { file_category: 0, exclude_deleted: true },
                    sort_conditions: [{ sort_field: 4, sort_order: 2 }, { sort_field: 0, sort_order: 1 }] }],
                support_folder_status: true, scene_type: 103,
            });
            const list = ((lr.data && lr.data.file_lists) || []).flatMap(g => g.file_list || []);
            const firstImg = list.find(x => !x.is_dir && IMG_EXT.has(extOf(x.name)) && (x.physical || {}).id);
            if (firstImg) {
                const um = await getUrls([firstImg.physical.id]);
                if (um[firstImg.physical.id]) meta.cover = um[firstImg.physical.id];
            }
        } catch {}   // 封面失败不影响卡片
        cardMetaCache.set(code, meta);
        return meta;
    } catch (error) {
        log('卡片元数据查询失败', code, error && error.message || error);
        cardMetaCache.set(code, null);
        return null;
    }
}

// 完整文件列表（分页），返回 [{name, size, physId, isImage}]
async function getFileList(fsid) {
    const files = [];
    let page = null;
    for (let i = 0; i < 30; i++) {
        const req = {
            parent_id: '', req_depth: 1, count: 50,
            filter_condition: { file_category: 0, exclude_deleted: true },
            sort_conditions: [{ sort_field: 4, sort_order: 2 }, { sort_field: 0, sort_order: 1 }],
        };
        if (page) req.pagination_info = page;
        const r = await qfileCall('trpc.file.FileFlashTrans/GetFileList', '0x93d4_1', {
            fileset_id: fsid, req_infos: [req], support_folder_status: true, scene_type: 103,
        });
        const grp = (r.data && r.data.file_lists && r.data.file_lists[0]) || {};
        for (const f of grp.file_list || []) {
            if (f.is_dir) continue;
            files.push({
                name: f.name,
                size: Number(f.file_size || 0),
                physId: (f.physical || {}).id,
                isImage: IMG_EXT.has(extOf(f.name)),
            });
        }
        if (grp.is_end === false && grp.pagination_info) page = grp.pagination_info;
        else break;
    }
    return files;
}

// 批量换下载 URL：ids -> {id: url}
async function getUrls(ids) {
    const urlmap = {};
    for (let i = 0; i < ids.length; i += 20) {
        const chunk = ids.slice(i, i + 20).filter(Boolean);
        if (!chunk.length) continue;
        const r = await qfileCall('trpc.qqntv2.richmedia.InnerProxy/BatchDownload', '0x9248_4', {
            req_head: { agent: 8 },
            download_info: chunk.map(x => ({
                batch_id: x,
                scene: { business_type: 4, app_type: 22, scene_type: 5 },
                index_node: { file_uuid: x },
                url_type: 2, download_scene: 0,
            })),
            scene_type: 103,
        });
        for (const item of (r.data && r.data.download_rsp) || [])
            if (item.ret_code === '0' && item.url) urlmap[item.batch_id] = item.url.replace(/\\\//g, '/');
    }
    return urlmap;
}

// 文件集详情（点开弹窗时用）：标题/发送者/文件数/大小/剩余 + 文件列表 + 图片下载URL（缩略图）
const detailCache = new Map();   // code -> {detail, files}（files 含 physId 供下载复用）
async function getFileDetail(code) {
    if (detailCache.has(code)) return detailCache.get(code);
    const fsid = await codeToFileset(code);
    if (!fsid) throw new Error('无法解析 fileset_id');
    const gs = await qfileCall('trpc.file.FileFlashTrans/GetFileset', '0x93d3_1', { fileset_id: fsid, scene_type: 103 });
    const f = (gs.data && gs.data.fileset) || {};
    const files = await getFileList(fsid);
    // 只给图片换下载 URL 当缩略图（非图片用图标，下载时再统一换 URL）
    const imgIds = files.filter(x => x.isImage).map(x => x.physId);
    const urlmap = await getUrls(imgIds);
    const detail = {
        code,
        title: f.name || code,
        sender: pickSender(f),
        count: Number(f.total_file_count || files.length),
        total: Number(f.total_file_size || files.reduce((s, x) => s + x.size, 0)),
        left_time: Number(f.left_time || 0),
        files: files.map(x => ({ name: x.name, size: x.size, url: x.isImage ? (urlmap[x.physId] || '') : '' })),
    };
    const entry = { detail, files };
    detailCache.set(code, entry);
    return entry;
}

// ---------- 流式下载（带进度/速度） ----------
const activeDl = new Set();   // 正在下载的 code，避免重复触发

async function downloadFiles(code, wc) {
    const dir = path.join(DL_DIR, `qq闪传_${code}`);
    let lastT = Date.now(), lastR = 0, received = 0, total = 0;
    const push = (phase, file) => {
        const now = Date.now();
        const dt = (now - lastT) / 1000;
        const speed = dt > 0.05 ? (received - lastR) / dt : 0;
        lastT = now; lastR = received;
        const percent = total ? Math.min(100, received / total * 100) : 0;
        const payload = { code, phase, file: file || '', received, total, percent, speed, dir };
        wc.executeJavaScript(`window.__qqFlashcardProgress && window.__qqFlashcardProgress(${JSON.stringify(payload)})`).catch(() => {});
    };
    try {
        fs.mkdirSync(dir, { recursive: true });
        const { detail, files } = await getFileDetail(code);
        total = files.reduce((s, x) => s + x.size, 0);
        const urlmap = await getUrls(files.map(x => x.physId));
        push('downloading', files[0] && files[0].name);
        let lastPush = 0;
        for (const f of files) {
            const dest = path.join(dir, f.name);
            // 已下载且大小一致则跳过（计入进度）
            try {
                if (fs.existsSync(dest) && fs.statSync(dest).size === f.size) { received += f.size; continue; }
            } catch {}
            const url = urlmap[f.physId];
            if (!url) { log('无下载URL，跳过', f.name); continue; }
            const resp = await fetch(url, { headers: { 'User-Agent': UA } });
            if (!resp.ok || !resp.body) { log('下载失败', f.name, resp.status); continue; }
            const reader = resp.body.getReader();
            const ws = fs.createWriteStream(dest);
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                ws.write(Buffer.from(value));
                received += value.length;
                if (Date.now() - lastPush > PUSH_MS) {
                    lastPush = Date.now();
                    push('downloading', f.name);
                }
            }
            await new Promise(res => ws.end(res));
        }
        push('done', '');
        log('下载完成', code, '->', dir);
    } catch (error) {
        log('下载出错', code, error && error.message || error);
        if (!wc.isDestroyed()) push('error', '');
    }
}

// ---------- 注入 + 轮询 ----------
function install() {
    const debugDom = !!process.env.QQ_FLASHCARD_DOM_DEBUG;
    let renderer = '';
    try { renderer = fs.readFileSync(RENDERER_JS, 'utf8'); }
    catch (error) { log('读取渲染层脚本失败:', error && error.message || error); }

    const pollers = new WeakSet();
    const dumped = new WeakSet();

    async function pollWc(wc) {
        if (wc.isDestroyed()) return;
        try {
            if (debugDom && !dumped.has(wc)) {
                dumped.add(wc);
                const dbg = await wc.executeJavaScript('window.__qqFlashcardDebug ? window.__qqFlashcardDebug() : null');
                log('DOM-DEBUG', JSON.stringify(dbg));
            }
            const r = await wc.executeJavaScript('window.__qqFlashcardPoll ? window.__qqFlashcardPoll() : null');
            if (!r) return;

            // 打开详情（异步，不阻塞轮询）
            for (const code of r.openReq || []) {
                getFileDetail(code)
                    .then(({ detail }) => wc.executeJavaScript(
                        `window.__qqFlashcardShowDetail && window.__qqFlashcardShowDetail(${JSON.stringify(code)}, ${JSON.stringify(detail)})`))
                    .catch(error => log('打开详情失败', code, error && error.message || error));
            }
            // 下载（异步，每个 code 同时只跑一个）
            for (const code of r.downloadReq || []) {
                if (activeDl.has(code)) continue;
                activeDl.add(code);
                log('开始下载', code);
                downloadFiles(code, wc).finally(() => activeDl.delete(code));
            }
            // 卡片元数据回填（轻量，可等待）
            const pending = (r.pending || []).filter(c => !cardMetaCache.has(c));
            if (pending.length) {
                const metas = [];
                for (const code of pending) {
                    const meta = await getCardMeta(code);
                    if (meta) metas.push(meta);
                }
                if (metas.length && !wc.isDestroyed())
                    await wc.executeJavaScript(`window.__qqFlashcardEnrich && window.__qqFlashcardEnrich(${JSON.stringify(metas)})`);
            }
        } catch {}   // 窗口关闭/导航中，忽略
    }

    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => {
            const url = wc.getURL();
            if (debugDom) log('dom-ready url=', url);
            if (!renderer || wc.isDestroyed() || !url.startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer)
                .then(() => {
                    log('渲染层已注入', url.slice(0, 80));
                    if (!pollers.has(wc)) {
                        pollers.add(wc);
                        setInterval(() => { pollWc(wc); }, POLL_MS);
                    }
                })
                .catch(error => log('注入渲染层失败:', error && error.message || error));
        });
    });

    log('闪传卡片修复已加载');
}

module.exports = { install };