// 闪传卡片修复（主进程部分）。
//
// Linux QQ 没有闪传消息的专门组件，收到的闪传被降级成一段纯文本链接
// （https://qfile.qq.com/q/<code>）。本模块配合 flashcard-renderer.js，在聊天窗口里把
// 这种链接就地改写成一张可点击的卡片：点击后下载整个文件集（或兜底用浏览器打开页面）。
//
// 工作方式（与 ptt.cjs 一致，全部由主进程驱动，不依赖渲染层主动回连）：
//   1. 聊天窗口 dom-ready 时注入 flashcard-renderer.js；渲染层用 MutationObserver 找到
//      链接、渲染卡片，并把「待补全的 code」和「点击的 code」挂在 window 上。
//   2. 主进程定时 executeJavaScript 轮询这两个队列：
//        - 点击 -> 调下载器把文件集存到 ~/Downloads/qq闪传_<code>
//        - 待补全 -> 查 qfile 元数据（标题/发送者/文件数/大小/剩余时间）后回渲染层回填
//
// 下载器（按顺序取第一个存在者，都没有则兜底 shell.openExternal 打开网页）：
//   $QQ_FLASHCARD_DOWNLOADER 环境变量 > ~/.local/bin/qq-shanchuan-get
//   > /usr/local/bin/qq-shanchuan-get > /usr/bin/qq-shanchuan-get
//   qq-shanchuan-get 用法：qq-shanchuan-get <code> <输出目录>（见 tools/shanchuan/）。
//
// 环境变量：
//   QQ_FLASHCARD_DOM_DEBUG=1  打印每个聊天窗口的 dom-ready URL 与闪传链接附近的真实 DOM，
//                             排查/调样式时用。
'use strict';

const { app, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TAG = '[qq-flashcard]';
// qfile 免登录网关的 HMAC-SHA1 签名密钥（公开值，qq-shanchuan-get 用的是同一个）。
const KEY = '9EB18BB9ED457684';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const RENDERER_PAGE = 'app://./renderer/index.html';
const RENDERER_JS = path.join(__dirname, 'flashcard-renderer.js');
const DL_DIR = path.join(os.homedir(), 'Downloads');
const POLL_MS = 1200;

function log(...args) { console.log(TAG, ...args); }

function findDownloader() {
    if (process.env.QQ_FLASHCARD_DOWNLOADER) return process.env.QQ_FLASHCARD_DOWNLOADER;
    const home = os.homedir();
    for (const p of [path.join(home, '.local', 'bin', 'qq-shanchuan-get'),
                     '/usr/local/bin/qq-shanchuan-get', '/usr/bin/qq-shanchuan-get']) {
        try { if (fs.existsSync(p)) return p; } catch {}
    }
    return '';
}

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
            'x-qq-ar-nonce': nonce,
            'x-qq-ar-timestamp': ts,
            'x-qq-ar-signature': hmac(payload, nonce, ts),
            'User-Agent': UA,
        },
        body: payload,
    });
    return res.json();
}

// 闪传码 -> fileset_id：抓 qfile.qq.com/q/<code> 页面里的 __NUXT_DATA__。
async function codeToFileset(code) {
    const res = await fetch(`https://qfile.qq.com/q/${code}`, { headers: { 'User-Agent': UA } });
    const html = await res.text();
    const m = html.match(/fileset_id\\?":\\?"([0-9a-f-]{36})/);
    return m ? m[1] : null;
}

const metaCache = new Map();   // code -> meta | null（查询失败记 null，避免重复查）
async function getMeta(code) {
    if (metaCache.has(code)) return metaCache.get(code);
    try {
        const fsid = await codeToFileset(code);
        if (!fsid) { metaCache.set(code, null); return null; }
        const gs = await qfileCall('trpc.file.FileFlashTrans/GetFileset', '0x93d3_1', { fileset_id: fsid, scene_type: 103 });
        const f = (gs.data && gs.data.fileset) || {};
        const gl = await qfileCall('trpc.file.FileFlashTrans/GetFileList', '0x93d4_1', {
            fileset_id: fsid,
            req_infos: [{ parent_id: '', req_depth: 1, count: 50,
                filter_condition: { file_category: 0, exclude_deleted: true },
                sort_conditions: [{ sort_field: 4, sort_order: 2 }, { sort_field: 0, sort_order: 1 }] }],
            support_folder_status: true, scene_type: 103,
        });
        const files = [];
        for (const grp of (gl.data && gl.data.file_lists) || [])
            for (const x of grp.file_list || [])
                if (!x.is_dir) files.push({ name: x.name, size: Number(x.file_size || 0) });
        const sender = ((f.uploaders || []).map(u => (u.nickname || '').replace(/[\u3000\u3164\u200b\s]/g, '')).find(Boolean)) || '好友';
        const meta = {
            code,
            title: f.name || code,
            sender,
            count: Number(f.total_file_count || files.length),
            total: Number(f.total_file_size || files.reduce((s, x) => s + x.size, 0)),
            left_time: Number(f.left_time || 0),
        };
        metaCache.set(code, meta);
        return meta;
    } catch (error) {
        log('查询元数据失败', code, error && error.message || error);
        metaCache.set(code, null);
        return null;
    }
}

function startDownload(code) {
    const url = `https://qfile.qq.com/q/${code}`;
    const downloader = findDownloader();
    if (downloader && fs.existsSync(downloader)) {
        const outdir = path.join(DL_DIR, `qq闪传_${code}`);
        log('触发下载', code, '->', outdir);
        const child = spawn(downloader, [code, outdir], { detached: true, stdio: 'ignore' });
        child.unref();
        return;
    }
    log('未找到下载器，改用浏览器打开', url);
    shell.openExternal(url).catch(() => {});
}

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
            for (const code of r.clicks || []) startDownload(code);
            const pending = (r.pending || []).filter(c => !metaCache.has(c));
            if (pending.length) {
                const metas = [];
                for (const code of pending) {
                    const meta = await getMeta(code);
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