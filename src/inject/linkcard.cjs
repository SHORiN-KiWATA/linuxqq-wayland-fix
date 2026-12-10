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

const { app, protocol, shell } = require('electron');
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
    let iconData = '';
    try {
        await assertPublic(icon);
        const ic = await fetchText(icon);
        if (ic.body.length && ic.body.length <= MAX_ICON && /^image\//i.test(ic.type || 'image/png'))
            iconData = 'data:' + (ic.type || 'image/png').split(';')[0] + ';base64,' + ic.body.toString('base64');
    } catch (error) { /* 图标拿不到就算了，前端有兜底 */ }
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
    app.whenReady().then(register).catch(() => {});

    let renderer = '';
    try { renderer = fs.readFileSync(path.join(__dirname, 'linkcard-renderer.js'), 'utf8'); } catch (error) {
        console.log(TAG, '读取渲染脚本失败:', error && error.message || error);
        return;
    }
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
                const target = msg.slice(req + '[qq-linkcard-req]'.length).trim();
                if (!/^https?:\/\//i.test(target) || target.length > 800) return;
                meta(target).then(data => {
                    const script = 'window.__qqLinkCardDeliver&&window.__qqLinkCardDeliver(' +
                        JSON.stringify(target) + ',' + JSON.stringify(data).replace(/</g, '\\u003c') + ');';
                    if (!wc.isDestroyed()) wc.executeJavaScript(script).catch(() => {});
                }).catch(error => console.log(TAG, '抓取失败 ' + target.slice(0, 80) + ' : ' + (error && error.message || error)));
            }
        });
        wc.on('dom-ready', () => {
            try {
                if (!wc.isDestroyed() && wc.getURL().startsWith('app://./renderer/index.html'))
                    wc.executeJavaScript(renderer).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
            } catch (error) { console.log(TAG, '注入失败:', error && error.message || error); }
        });
    });
    console.log(TAG, '链接卡片已加载');
}

module.exports = { install };
