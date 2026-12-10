// 链接卡片（主进程）：把聊天里的 http(s) 链接抓成标题/描述/图标，渲染成卡片。
//
// 页面通过自定义协议拿数据，避免在渲染层直接联网（也会被 CSP 拦）：
//   qqlink://meta?u=<encodeURIComponent(url)>   -> { ok, url, title, desc, site, icon }
//   qqlink://icon?u=<...>                        -> 图标（限制大小与类型）
//   qqlink://open?u=<...>                        -> 用系统默认浏览器打开
//
// 安全：只放行 http/https，解析 DNS 后拒绝内网/回环/链路本地地址，跟随重定向时逐跳校验，
// 超时 8 秒、响应体上限 512KB，结果落盘缓存 7 天。
'use strict';

const { app, protocol, shell, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const https = require('node:https');
const http = require('node:http');

const TAG = '[qq-linkcard]';
const MAX_BYTES = 512 * 1024;
const MAX_ICON = 256 * 1024;
const TIMEOUT = 8000;
const TTL = 7 * 24 * 3600 * 1000;
const cacheDir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'linuxqq-wayland-fix');
const cacheFile = path.join(cacheDir, 'linkcards.json');

let cache = {};
try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {}; } catch (error) { cache = {}; }

// 站点图标单独一份缓存：按 host 存 dataURL，预热的站点离线/秒开也能有 logo。
const iconFile = path.join(cacheDir, 'linkcards-icons.json');
const ICON_TTL = 30 * 24 * 3600 * 1000;
let icons = {};
try { icons = JSON.parse(fs.readFileSync(iconFile, 'utf8')) || {}; } catch (error) { icons = {}; }
function saveIcons() {
    try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(iconFile, JSON.stringify(icons)); } catch (error) {}
}

// 常见站点：直接给 favicon 地址，省一次页面请求。
// 想加自己的站点：写 ~/.config/linuxqq-wayland-fix/linklogos.json，形如 {"example.com":"https://example.com/favicon.ico"}
const COMMON_SITES = {
    'github.com': 'https://github.com/favicon.ico',
    'gist.github.com': 'https://github.com/favicon.ico',
    'raw.githubusercontent.com': 'https://github.com/favicon.ico',
    'bilibili.com': 'https://www.bilibili.com/favicon.ico',
    'www.bilibili.com': 'https://www.bilibili.com/favicon.ico',
    'zhihu.com': 'https://static.zhihu.com/heifetz/favicon.ico',
    'www.zhihu.com': 'https://static.zhihu.com/heifetz/favicon.ico',
    'youtube.com': 'https://www.youtube.com/favicon.ico',
    'www.youtube.com': 'https://www.youtube.com/favicon.ico',
    'x.com': 'https://abs.twimg.com/favicons/twitter.3.ico',
    'twitter.com': 'https://abs.twimg.com/favicons/twitter.3.ico',
    'weibo.com': 'https://weibo.com/favicon.ico',
    'qq.com': 'https://qq.com/favicon.ico',
    'baidu.com': 'https://www.baidu.com/favicon.ico',
    'juejin.cn': 'https://juejin.cn/favicon.ico',
    'csdn.net': 'https://www.csdn.net/favicon.ico',
    'npmjs.com': 'https://static-production.npmjs.com/1996fcfdf7ca81ea795f4e4af4f75e7a.png',
    'stackoverflow.com': 'https://cdn.sstatic.net/Sites/stackoverflow/Img/favicon.ico',
    'archlinux.org': 'https://archlinux.org/static/favicon.ico',
    'openai.com': 'https://openai.com/favicon.ico',
    'deepseek.com': 'https://www.deepseek.com/favicon.ico',
    'chat.deepseek.com': 'https://chat.deepseek.com/favicon.ico',
};

function userSites() {
    try {
        const file = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'linuxqq-wayland-fix', 'linklogos.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const out = {};
        for (const [host, url] of Object.entries(raw || {}))
            if (typeof url === 'string' && /^https?:\/\//i.test(url)) out[String(host).toLowerCase()] = url;
        return out;
    } catch (error) { return {}; }
}

function allSites() { return Object.assign({}, COMMON_SITES, userSites()); }

function iconOf(host) { return icons[host] || ''; }
function rememberIcon(host, dataUrl) {
    if (!host || !dataUrl) return;
    icons[host] = { at: Date.now(), dataUrl };
    saveIcons();
}

async function fetchIconAsDataUrl(url) {
    await assertPublic(url);
    const res = await fetchText(url);
    if (!res.body.length || res.body.length > MAX_ICON) throw new Error('图标过大或为空');
    const type = /^image\//i.test(res.type || '') ? res.type.split(';')[0] : 'image/png';
    return 'data:' + type + ';base64,' + res.body.toString('base64');
}

// 后台预热：串行慢慢跑，别和聊天抢带宽
async function warmup() {
    const sites = allSites();
    const hosts = Object.keys(sites);
    for (const host of hosts) {
        const hit = icons[host];
        if (hit && Date.now() - hit.at < ICON_TTL) continue;
        try {
            rememberIcon(host, await fetchIconAsDataUrl(sites[host]));
            console.log(TAG, '预热图标 ok ' + host);
        } catch (error) {
            console.log(TAG, '预热图标失败 ' + host + ' : ' + (error && error.message || error));
        }
        await new Promise(r => setTimeout(r, 500));
    }
}

function saveCache() {
    try {
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify(cache));
    } catch (error) { /* 缓存写不了不影响功能 */ }
}

function privateAddress(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || a === 127 || a === 0 ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
            (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    }
    if (net.isIPv6(ip)) {
        const s = ip.toLowerCase();
        return s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80') || s.startsWith('::ffff:127');
    }
    return true;
}

async function assertPublic(url) {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('协议不支持');
    const host = target.hostname;
    if (net.isIP(host)) { if (privateAddress(host)) throw new Error('内网地址'); return; }
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length) throw new Error('解析失败');
    for (const a of addrs) if (privateAddress(a.address)) throw new Error('内网地址');
}

function fetchText(url, depth = 0) {
    return new Promise((resolve, reject) => {
        if (depth > 3) return reject(new Error('重定向过多'));
        let target;
        try { target = new URL(url); } catch (error) { return reject(error); }
        const mod = target.protocol === 'https:' ? https : http;
        const req = mod.get(target, {
            timeout: TIMEOUT,
            headers: {
                'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
                'accept': 'text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.5',
                'accept-language': 'zh-CN,zh;q=0.9',
            },
        }, res => {
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                const next = new URL(res.headers.location, target).toString();
                assertPublic(next).then(() => fetchText(next, depth + 1)).then(resolve, reject);
                return;
            }
            if (status < 200 || status >= 300) { res.resume(); return reject(new Error('HTTP ' + status)); }
            const type = String(res.headers['content-type'] || '');
            const limit = /^image\//i.test(type) ? MAX_ICON : MAX_BYTES;
            const chunks = [];
            let size = 0;
            res.on('data', buf => {
                size += buf.length;
                if (size > limit) { req.destroy(); return; }
                chunks.push(buf);
            });
            res.on('end', () => resolve({ body: Buffer.concat(chunks), type, url: target.toString() }));
        });
        req.on('timeout', () => { req.destroy(new Error('超时')); });
        req.on('error', reject);
    });
}

const decode = s => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');

function pick(html, re) {
    const m = html.match(re);
    return m ? decode(m[1]).trim() : '';
}

function parseMeta(html) {
    return {
        title: pick(html, /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i) ||
            pick(html, /<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']*)["']/i) ||
            pick(html, /<title[^>]*>([\s\S]*?)<\/title>/i),
        desc: pick(html, /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i) ||
            pick(html, /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i),
        image: pick(html, /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']*)["']/i),
        icon: pick(html, /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']*)["']/i),
        site: pick(html, /<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']*)["']/i),
    };
}

async function meta(target) {
    const url = String(target || '');
    const hit = cache[url];
    if (hit && Date.now() - hit.at < TTL) return hit.data;
    await assertPublic(url);
    const res = await fetchText(url);
    const html = res.body.toString('utf8').slice(0, 400 * 1024);
    const m = parseMeta(html);
    const base = new URL(res.url);
    const icon = m.icon ? new URL(m.icon, base).toString() : (base.origin + '/favicon.ico');
    const hostKey = base.hostname;
    let iconData = iconOf(hostKey);
    if (!iconData) {
        const guess = allSites()[hostKey];
        try {
            iconData = await fetchIconAsDataUrl(guess || icon);
            rememberIcon(hostKey, iconData);
        } catch (error) { /* 图标拿不到就算了，前端有兜底 */ }
    }
    const data = {
        url,
        title: m.title || base.hostname,
        desc: m.desc || '',
        site: m.site || base.hostname,
        iconData,
    };
    cache[url] = { at: Date.now(), data };
    saveCache();
    return data;
}

function register() {
    try {
        protocol.handle('qqlink', async request => {
            const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
            try {
                const u = new URL(request.url);
                const what = u.hostname;
                const target = u.searchParams.get('u') || '';
                if (what === 'meta') {
                    try { return json({ ok: true, ...(await meta(target)) }); }
                    catch (error) { return json({ ok: false, error: String(error && error.message || error) }); }
                }
                if (what === 'icon') {
                    try {
                        await assertPublic(target);
                        const res = await fetchText(target);
                        const body = new Uint8Array(res.body.buffer, res.body.byteOffset, res.body.length);
                        console.log(TAG, '图标 ok ' + target.slice(0, 80) + ' type=' + (res.type || '?') + ' ' + body.length + 'B');
                        return new Response(body, { headers: { 'content-type': (res.type || 'image/png').split(';')[0], 'cache-control': 'max-age=604800' } });
                    } catch (error) {
                        console.log(TAG, '图标失败 ' + target.slice(0, 80) + ' : ' + (error && error.message || error));
                        return new Response('', { status: 404 });
                    }
                }
                if (what === 'open') {
                    try { await shell.openExternal(target); return json({ ok: true }); }
                    catch (error) { return json({ ok: false }); }
                }
                return json({ ok: false, error: 'bad request' });
            } catch (error) { return json({ ok: false, error: String(error && error.message || error) }); }
        });
    } catch (error) { console.log(TAG, '注册协议失败:', error && error.message || error); }
}

function install() {
    if (process.env.QQ_LINKCARD_DISABLE && process.env.QQ_LINKCARD_DISABLE !== '0') {
        console.log(TAG, '已由 QQ_LINKCARD_DISABLE 关闭');
        return;
    }
    try {
        protocol.registerSchemesAsPrivileged([{ scheme: 'qqlink', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
    } catch (error) { console.log(TAG, '注册 scheme 失败:', error && error.message || error); }
    const PRELOAD = path.join(__dirname, 'linkcard-preload.js');
    function addPreload(ses) {
        try {
            const list = ses.getPreloads ? ses.getPreloads() : [];
            if (list.indexOf(PRELOAD) >= 0) return;
            ses.setPreloads(list.concat(PRELOAD));
            console.log(TAG, '已挂 preload 桥');
        } catch (error) { console.log(TAG, '挂 preload 失败:', error && error.message || error); }
    }
    app.on('session-created', ses => addPreload(ses));
    app.whenReady().then(() => { try { addPreload(session.defaultSession); } catch (error) {} }).catch(() => {});

    // 渲染层通过 preload 桥发来的请求
    try {
        ipcMain.on('qq-linkcard:req', (event, token, url) => {
            const wc = event && event.sender;
            if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 800) return;
            meta(url).then(data => {
                if (wc && !wc.isDestroyed()) wc.send('qq-linkcard:data', String(token), data);
            }).catch(error => console.log(TAG, '抓取失败 ' + url.slice(0, 80) + ' : ' + (error && error.message || error)));
        });
        ipcMain.on('qq-linkcard:open', (_event, url) => {
            if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
        });
    } catch (error) { console.log(TAG, '注册 ipc 失败:', error && error.message || error); }

    app.whenReady().then(register).catch(() => {});
    if (!(process.env.QQ_LINKCARD_NO_PREFETCH && process.env.QQ_LINKCARD_NO_PREFETCH !== '0')) {
        app.whenReady().then(() => setTimeout(() => { warmup().catch(() => {}); }, 8000)).catch(() => {});
    }

    let renderer = '';
    try { renderer = fs.readFileSync(path.join(__dirname, 'linkcard-renderer.js'), 'utf8'); } catch (error) {
        console.log(TAG, '读取渲染脚本失败:', error && error.message || error);
        return;
    }
    const keepNative = !!(process.env.QQ_LINKCARD_KEEP_NATIVE && process.env.QQ_LINKCARD_KEEP_NATIVE !== '0');
    const verbose = !!(process.env.QQ_LINKCARD_VERBOSE && process.env.QQ_LINKCARD_VERBOSE !== '0');
    const injectScript = 'window.__qqLinkCardConfig=' + JSON.stringify({ keepNative, verbose }).replace(/</g, '\\u003c') + ';\n' + renderer;

    app.on('web-contents-created', (_event, wc) => {
        wc.on('console-message', (...args) => {
            const ev = args[0];
            const msg = (typeof args[2] === 'string' ? args[2] : (ev && ev.message) || '');
            if (!msg) return;
            if (msg.indexOf('[qq-linkcard]') >= 0) console.log(msg.slice(0, 1200));
            // 渲染层要元数据时在 console 里喊一声，主进程抓好再塞回去（自定义协议在 app:// 页面上被 CSP 挡了）
            const openAt = msg.indexOf('[qq-linkcard-open]');
            if (openAt >= 0) {
                const target = msg.slice(openAt + '[qq-linkcard-open]'.length).trim();
                if (/^https?:\/\//i.test(target)) shell.openExternal(target).catch(() => {});
                return;
            }
            const req = msg.indexOf('[qq-linkcard-req]');
            if (req >= 0) {
                // 请求格式： [qq-linkcard-req] <token> <url>；token 用来精确回给对应的那张卡
                const rest = msg.slice(req + '[qq-linkcard-req]'.length).trim();
                const sp = rest.indexOf(' ');
                const token = sp > 0 ? rest.slice(0, sp) : '';
                const target = sp > 0 ? rest.slice(sp + 1).trim() : rest;
                if (!/^https?:\/\//i.test(target) || target.length > 800) return;
                meta(target).then(data => {
                    const script = 'window.__qqLinkCardDeliver&&window.__qqLinkCardDeliver(' +
                        JSON.stringify(token) + ',' + JSON.stringify(data).replace(/</g, '\\u003c') + ');';
                    if (!wc.isDestroyed()) wc.executeJavaScript(script).catch(() => {});
                }).catch(error => console.log(TAG, '抓取失败 ' + target.slice(0, 80) + ' : ' + (error && error.message || error)));
            }
        });
        wc.on('dom-ready', () => {
            try {
                if (!wc.isDestroyed() && wc.getURL().startsWith('app://./renderer/index.html'))
                    wc.executeJavaScript(injectScript).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
            } catch (error) { console.log(TAG, '注入失败:', error && error.message || error); }
        });
    });
    console.log(TAG, '链接卡片已加载' + (keepNative ? '（保留 QQ 自带预览）' : '（已隐藏 QQ 自带预览）'));
}

module.exports = { install };
