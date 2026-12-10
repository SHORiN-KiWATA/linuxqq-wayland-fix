// 链接卡片（主进程）：把聊天里的 http(s) 链接抓成标题/描述/图标，渲染成卡片。
//
// 页面通过自定义协议拿数据，避免在渲染层直接联网（也会被 CSP 拦）：
//   qqlink://meta?u=<encodeURIComponent(url)>   -> { ok, url, title, desc, site, iconData }
//   qqlink://icon?u=<...>                        -> 图标（必须真是图片，带 nosniff + CSP）
//   qqlink://open?u=<...>                        -> 用系统默认浏览器打开（只放行 http/https）
//
// 安全：只放行 http/https，解析 DNS 后拒绝内网/回环/链路本地地址，跟随重定向时逐跳校验，
// 超时 8 秒、响应体上限 512KB，结果落盘缓存 7 天。IPC 与 console 信令只认聊天主页面。
// 缓存里只存元数据（图标按 host 单独存），条目有上限并按 LRU 淘汰。
'use strict';

const { app, protocol, shell, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const https = require('node:https');
const http = require('node:http');
const zlib = require('node:zlib');

const TAG = '[qq-linkcard]';
const MAX_BYTES = 512 * 1024;
const MAX_ICON = 256 * 1024;
const TIMEOUT = 8000;
const TTL = 7 * 24 * 3600 * 1000;
const ICON_TTL = 30 * 24 * 3600 * 1000;
const MAX_CACHE = 400;    // 链接元数据最多留多少条，超出按最久没用淘汰（LRU）
const MAX_ICONS = 120;    // 图标是 dataURL，一个能有几十 KB，单独限量
const RENDERER_PAGE = 'app://./renderer/index.html';
// 图标只按这几种图片类型发回去：svg 能带脚本，不在白名单里
const ICON_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif', 'image/x-icon', 'image/vnd.microsoft.icon']);
const cacheDir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'linuxqq-wayland-fix');
const cacheFile = path.join(cacheDir, 'linkcards.json');
const iconFile = path.join(cacheDir, 'linkcards-icons.json');

// 写盘统一走「同目录临时文件 + rename」：原子替换，QQ 中途被杀也不会留下半截 JSON；
// mode 0o600 只给自己读，缓存里全是聊天里出现过的 URL
function writeJsonAtomic(file, value) {
    const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    try {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
        fs.renameSync(tmp, file);
    } catch (error) {
        // 缓存写不了不影响功能；临时的半截文件尽量清掉
        try { fs.rmSync(tmp, { force: true }); } catch (e) { /* 清不掉拉倒 */ }
    }
}

function hostOf(url) { try { return new URL(url).hostname; } catch (error) { return ''; } }

// 站点图标单独一份缓存：按 host 存 dataURL，预热的站点离线/秒开也能有 logo。
// icons[host] 存的是 { at, dataUrl }，对外只给 dataURL 字符串
let icons = {};
try { icons = JSON.parse(fs.readFileSync(iconFile, 'utf8')) || {}; } catch (error) { icons = {}; }
function iconOf(host) { return (icons[host] && icons[host].dataUrl) || ''; }
function rememberIcon(host, dataUrl) {
    if (!host || !dataUrl) return;
    icons[host] = { at: Date.now(), dataUrl };
    saveIcons();
}

// 链接缓存条目只留 { at, used, title, desc, site, iconHost }：图标按 host 共享，
// 不再把整段 dataURL 拷进每条记录（几百条链接能把缓存文件和内存撑爆）。
// at 是抓取时间（判过期），used 是最后一次命中时间（判 LRU）。
let cache = {};
try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {}; } catch (error) { cache = {}; }
let migrated = false;
{
    const out = {};
    const raw = cache && typeof cache === 'object' ? cache : {};
    for (const url of Object.keys(raw)) {
        const entry = raw[url];
        if (!entry || typeof entry !== 'object') { migrated = true; continue; }
        // 旧格式是 { at, data: { url, title, desc, site, iconData } }，新格式字段直接平铺
        const data = entry.data && typeof entry.data === 'object' ? entry.data : entry;
        if (data !== entry) migrated = true;
        const iconHost = typeof data.iconHost === 'string' ? data.iconHost : hostOf(data.url || url);
        // 旧版本把图标（dataURL 或 { at, dataUrl }）塞在 iconData 里，挪进图标缓存，别白预热一遍
        const oldIcon = typeof data.iconData === 'string' ? data.iconData : ((data.iconData && data.iconData.dataUrl) || '');
        if (iconHost && oldIcon.startsWith('data:image/') && !iconOf(iconHost))
            icons[iconHost] = { at: Number(entry.at) || Date.now(), dataUrl: oldIcon };
        const item = {
            at: Number(entry.at) || Date.now(),
            used: Number(entry.used) || Number(entry.at) || Date.now(),
            title: String(data.title || '').slice(0, 300),
            desc: String(data.desc || '').slice(0, 600),
            site: String(data.site || '').slice(0, 120),
            iconHost: iconHost || '',
        };
        if (!item.title && !item.desc && !item.site) { migrated = true; continue; }   // 空壳直接丢
        out[url] = item;
    }
    cache = out;
}
if (migrated) { saveCache(); saveIcons(); }   // 迁移完立刻落盘，省得每次启动重算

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

// 靠文件头认图片：有些站点的 favicon 回 application/octet-stream，声明的类型不可信
function sniffImage(buf) {
    const b = buf || [];
    if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    if (b.length > 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    if (b.length > 4 && b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return 'image/x-icon';
    return '';
}

// 声明类型在白名单里就用声明，否则按文件头认；都不是图片就返回空，调用方据此拒绝
function imageTypeOf(type, body) {
    const declared = String(type || '').split(';')[0].trim().toLowerCase();
    return ICON_TYPES.has(declared) ? declared : sniffImage(body);
}

async function fetchIconAsDataUrl(url) {
    const res = await fetchText(url);
    if (!res.body.length || res.body.length > MAX_ICON) throw new Error('图标过大或为空');
    const type = imageTypeOf(res.type, res.body);
    if (!type) throw new Error('不是图片: ' + (res.type || '?'));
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

// 按时间戳淘汰最久没用的条目，别让缓存文件无限长
function pruneBy(bag, max, stamp) {
    const keys = Object.keys(bag);
    if (keys.length <= max) return;
    keys.sort((a, b) => stamp(bag[a]) - stamp(bag[b]));
    for (const key of keys.slice(0, keys.length - max)) delete bag[key];
}
function pruneCache() { pruneBy(cache, MAX_CACHE, e => Number((e && (e.used || e.at)) || 0)); }
function pruneIcons() { pruneBy(icons, MAX_ICONS, e => Number((e && e.at) || 0)); }

function saveCache() { pruneCache(); writeJsonAtomic(cacheFile, cache); }
function saveIcons() { pruneIcons(); writeJsonAtomic(iconFile, icons); }

// 把 IPv6 展开成 8 个 16 位整数；末尾是 IPv4 点分写法（::ffff:127.0.0.1）时先换成两个 hextet
function expandIPv6(ip) {
    let s = String(ip).toLowerCase().split('%')[0];
    const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (v4) {
        const p = v4[1].split('.').map(Number);
        s = s.slice(0, s.length - v4[1].length) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
    }
    const parts = s.split('::');
    const head = parts[0] ? parts[0].split(':') : [];
    const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    return head.concat(new Array(fill).fill('0'), tail).map(h => parseInt(h || '0', 16));
}

function privateAddress(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || a === 127 || a === 0 ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
            (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    }
    if (net.isIPv6(ip)) {
        const h = expandIPv6(ip);
        if (!h) return true;
        // ::/96（含 :: 和 ::1）和 IPv4 映射地址 ::ffff:0:0/96：还原成 IPv4 再判一次，别用前缀字符串糊弄
        if (h.slice(0, 5).every(x => x === 0) && (h[5] === 0 || h[5] === 0xffff))
            return privateAddress([(h[6] >> 8) & 255, h[6] & 255, (h[7] >> 8) & 255, h[7] & 255].join('.'));
        const first = h[0];
        return (first & 0xfe00) === 0xfc00 ||   // fc00::/7 唯一本地
            (first & 0xffc0) === 0xfe80 ||      // fe80::/10 链路本地
            (first & 0xffc0) === 0xfec0 ||      // fec0::/10 站点本地（已废弃）
            (first & 0xff00) === 0xff00;        // ff00::/8 组播
    }
    return true;
}

// 解析并校验：只放行 http/https，拒绝内网/回环/链路本地地址。
// 返回规则校验过的 { address, family }，fetchText 用自定义 lookup 把它固定给 http.get，全程只解析这一次。
async function assertPublic(url) {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('协议不支持');
    const host = target.hostname.replace(/^\[|\]$/g, '');  // URL 里的 IPv6 字面量带方括号
    if (net.isIP(host)) {
        if (privateAddress(host)) throw new Error('内网地址');
        return { address: host, family: net.isIPv6(host) ? 6 : 4 };
    }
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length) throw new Error('解析失败');
    for (const a of addrs) if (privateAddress(a.address)) throw new Error('内网地址');
    return { address: addrs[0].address, family: addrs[0].family };
}

// 有的服务器不认 accept-encoding: identity，照样回压缩体；这里按 content-encoding 解开。
// 解压后同样受 limit 限制（maxOutputLength），别让一个高压缩比的响应把内存撑爆。
function decodeBody(buf, encoding, limit) {
    const enc = String(encoding || '').trim().toLowerCase();
    if (!enc || enc === 'identity') return buf;
    const opts = { maxOutputLength: limit };
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf, opts);
    if (enc === 'deflate') {
        // 有的服务器把 zlib 头去掉也叫 deflate，两种都试
        try { return zlib.inflateSync(buf, opts); }
        catch (error) { return zlib.inflateRawSync(buf, opts); }
    }
    if (enc === 'br') return zlib.brotliDecompressSync(buf, opts);
    return buf;   // 认不出的编码原样返回，让上层按解析失败处理
}

// 抓取 URL：只解析一次 DNS，把校验过的地址用自定义 lookup 固定给 http.get，
// 防止解析后连接时再查一次 DNS 被重绑定到内网。重定向的每一跳都重新解析+校验。
function fetchText(url, depth = 0) {
    return new Promise((resolve, reject) => {
        if (depth > 3) return reject(new Error('重定向过多'));
        let target;
        try { target = new URL(url); } catch (error) { return reject(error); }
        // settled：超限、断连、超时、重定向都可能同时触发多个回调，只认第一个
        let settled = false;
        const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
        assertPublic(url).then(pinned => {
            if (settled) return;
            const mod = target.protocol === 'https:' ? https : http;
            const req = mod.get(target, {
                timeout: TIMEOUT,
                headers: {
                    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
                    'accept': 'text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.5',
                    'accept-language': 'zh-CN,zh;q=0.9',
                    // Node 的 http 不会自动解压：明确只要原始字节，否则拿到 gzip 体只会解析成乱码
                    'accept-encoding': 'identity',
                },
                // 直接连刚才解析并校验过的地址；SNI 和证书仍按 URL 里的主机名校验
                lookup: (_hostname, opts, callback) => {
                    if (opts && opts.all) return process.nextTick(callback, null, [{ address: pinned.address, family: pinned.family }]);
                    process.nextTick(callback, null, pinned.address, pinned.family);
                },
            }, res => {
                const status = res.statusCode || 0;
                if (status >= 300 && status < 400 && res.headers.location) {
                    res.resume();
                    const next = new URL(res.headers.location, target).toString();
                    // 下一跳的 assertPublic 在 fetchText 里做，这里不用再查一遍
                    fetchText(next, depth + 1).then(v => finish(resolve, v), e => finish(reject, e));
                    return;
                }
                if (status < 200 || status >= 300) { res.resume(); return finish(reject, new Error('HTTP ' + status)); }
                const type = String(res.headers['content-type'] || '');
                const limit = /^image\//i.test(type) ? MAX_ICON : MAX_BYTES;
                const chunks = [];
                let size = 0;
                res.on('data', buf => {
                    size += buf.length;
                    if (size > limit) {
                        // 超限要先把 Promise settle 掉再断开，否则 req.destroy 后没人 reject，卡到超时
                        finish(reject, new Error('响应体过大'));
                        req.destroy();
                        return;
                    }
                    chunks.push(buf);
                });
                res.on('end', () => {
                    try {
                        const body = decodeBody(Buffer.concat(chunks), res.headers['content-encoding'], limit);
                        finish(resolve, { body, type, url: target.toString() });
                    } catch (error) { finish(reject, error); }
                });
                res.on('error', error => finish(reject, error));
                res.on('aborted', () => finish(reject, new Error('连接中断')));
                res.on('close', () => { if (!res.complete) finish(reject, new Error('响应不完整')); });
            });
            req.on('timeout', () => { req.destroy(new Error('超时')); });
            req.on('error', error => finish(reject, error));
            req.on('close', () => { if (!req.res) finish(reject, new Error('连接未建立')); });
        }, error => finish(reject, error)).catch(error => finish(reject, error));  // 回调里同步抛错也要让 Promise 落地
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

// 缓存里只存元数据，发回渲染层时再拼上图标（图标按 host 共享，不跟着每条链接复制）
function cardOf(url, item) {
    const iconHost = item.iconHost || '';
    return {
        url,
        title: item.title || iconHost,
        desc: item.desc || '',
        site: item.site || iconHost,
        iconData: iconOf(iconHost),
    };
}

async function meta(target) {
    const url = String(target || '');
    const hit = cache[url];
    if (hit && Date.now() - hit.at < TTL) {
        hit.used = Date.now();   // 命中就刷新 LRU 顺序，只在内存里改，不为此写盘
        const data = cardOf(url, hit);
        // 图标缓存可能被 LRU 淘汰，旧条目的 iconHost 也可能为空：命中时按 host 再补一次
        data.iconData = data.iconData || iconOf(hostOf(url));
        return data;
    }
    const res = await fetchText(url);
    const html = res.body.toString('utf8').slice(0, 400 * 1024);
    const m = parseMeta(html);
    const base = new URL(res.url);
    // 页面里的 icon 地址可能带非法字符或奇怪协议，拼不出来就退回站点根目录的 favicon
    let icon = base.origin + '/favicon.ico';
    if (m.icon) {
        try { icon = new URL(m.icon, base).toString(); } catch (error) { /* 用上面的兜底 */ }
    }
    const iconHost = base.hostname;
    let iconData = iconOf(iconHost);
    if (!iconData) {
        const guess = allSites()[iconHost];
        try {
            iconData = await fetchIconAsDataUrl(guess || icon);
            rememberIcon(iconHost, iconData);
        } catch (error) { /* 图标拿不到就算了，前端有兜底 */ }
    }
    // 每个字段都截一下，页面写个几 MB 的 og:description 也不会把缓存撑大
    const item = {
        at: Date.now(),
        used: Date.now(),
        title: (m.title || base.hostname).slice(0, 300),
        desc: (m.desc || '').slice(0, 600),
        site: (m.site || base.hostname).slice(0, 120),
        iconHost,
    };
    cache[url] = item;
    saveCache();
    return cardOf(url, item);
}

// 页面来源校验：preload 挂在会话的所有 webContents 上，别的窗口 / webview / iframe
// 也能发同样的 IPC 和 console 信令。只认聊天主页面 app://./renderer/index.html。
function isRendererPage(url) { return typeof url === 'string' && url.startsWith(RENDERER_PAGE); }
function frameUrl(event) {
    try {
        const frame = event && event.senderFrame;   // frame 销毁后再访问会抛，包一层
        return (frame && frame.url) || '';
    } catch (error) { return ''; }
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
                        const res = await fetchText(target);
                        // 只当图片发：声明类型不在白名单就按文件头认，认不出来一律 404，
                        // 别把 HTML/JSON 当图标回给页面（配合下面的 nosniff + CSP，就算被直接打开也跑不了脚本）
                        const type = imageTypeOf(res.type, res.body);
                        if (!type) {
                            console.log(TAG, '图标类型不收 ' + target.slice(0, 80) + ' type=' + (res.type || '?'));
                            return new Response('', { status: 404 });
                        }
                        const body = new Uint8Array(res.body.buffer, res.body.byteOffset, res.body.length);
                        console.log(TAG, '图标 ok ' + target.slice(0, 80) + ' type=' + type + ' ' + body.length + 'B');
                        return new Response(body, {
                            headers: {
                                'content-type': type,
                                'x-content-type-options': 'nosniff',            // 不给浏览器猜成 HTML 的机会
                                'content-security-policy': "default-src 'none'",
                                'cache-control': 'max-age=604800',
                            },
                        });
                    } catch (error) {
                        console.log(TAG, '图标失败 ' + target.slice(0, 80) + ' : ' + (error && error.message || error));
                        return new Response('', { status: 404 });
                    }
                }
                if (what === 'open') {
                    // 只放行 http/https，别让页面借 qqlink://open 去拉 file:// 之类的本地处理器
                    if (!/^https?:\/\//i.test(target) || target.length > 800) return json({ ok: false, error: '协议不支持' });
                    try { await shell.openExternal(target); return json({ ok: true }); }
                    catch (error) { return json({ ok: false }); }
                }
                return json({ ok: false, error: 'bad request' });
            } catch (error) { return json({ ok: false, error: String(error && error.message || error) }); }
        });
    } catch (error) { console.log(TAG, '注册协议失败:', error && error.message || error); }
}

function install() {
    if (process.env.QQ_LINKCARD_ENABLE !== '1') {
        console.log(TAG, '默认关闭，QQ_LINKCARD_ENABLE=1 开启');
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
            if (!isRendererPage(frameUrl(event))) return;   // 不是聊天主页面发的一律不问
            const wc = event && event.sender;
            if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 800) return;
            meta(url).then(data => {
                if (wc && !wc.isDestroyed()) wc.send('qq-linkcard:data', String(token), data);
            }).catch(error => {
                console.log(TAG, '抓取失败 ' + url.slice(0, 80) + ' : ' + (error && error.message || error));
                // 失败也要回包：渲染层靠它回收 token，图标走首字母兜底
                if (wc && !wc.isDestroyed()) wc.send('qq-linkcard:data', String(token), { ok: false });
            });
        });
        ipcMain.on('qq-linkcard:open', (event, url) => {
            if (!isRendererPage(frameUrl(event))) return;
            if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
        });
    } catch (error) { console.log(TAG, '注册 ipc 失败:', error && error.message || error); }

    app.whenReady().then(register).catch(() => {});
    if (process.env.QQ_LINKCARD_PREFETCH && process.env.QQ_LINKCARD_PREFETCH !== '0') {
        app.whenReady().then(() => setTimeout(() => { warmup().catch(() => {}); }, 8000)).catch(() => {});
    }

    let renderer = '';
    try { renderer = fs.readFileSync(path.join(__dirname, 'linkcard-renderer.js'), 'utf8'); } catch (error) {
        console.log(TAG, '读取渲染脚本失败:', error && error.message || error);
        return;
    }
    const keepNative = process.env.QQ_LINKCARD_HIDE_NATIVE !== '1';
    const verbose = !!(process.env.QQ_LINKCARD_VERBOSE && process.env.QQ_LINKCARD_VERBOSE !== '0');
    const injectScript = 'window.__qqLinkCardConfig=' + JSON.stringify({ keepNative, verbose }).replace(/</g, '\\u003c') + ';\n' + renderer;

    app.on('web-contents-created', (_event, wc) => {
        wc.on('console-message', (...args) => {
            const ev = args[0];
            const msg = (typeof args[2] === 'string' ? args[2] : (ev && ev.message) || '');
            if (!msg) return;
            if (msg.indexOf('[qq-linkcard]') >= 0) console.log(msg.slice(0, 1200));
            // 下面的信令能触发联网抓取和打开外部程序，只认聊天主页面。
            // console-message 没 senderFrame：事件带了 frame 就用 frame 的 URL，老版本退回主框架
            let pageUrl = '';
            try { pageUrl = (ev && ev.frame && ev.frame.url) || (wc.mainFrame && wc.mainFrame.url) || ''; } catch (error) { pageUrl = ''; }
            if (!pageUrl) { try { pageUrl = wc.getURL(); } catch (error) { pageUrl = ''; } }
            if (!isRendererPage(pageUrl)) return;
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
                // 成功回数据、失败回 { ok:false }，都带回同一个 token：渲染层不用干等
                const reply = data => {
                    const script = 'window.__qqLinkCardDeliver&&window.__qqLinkCardDeliver(' +
                        JSON.stringify(token) + ',' + JSON.stringify(data).replace(/</g, '\\u003c') + ');';
                    if (!wc.isDestroyed()) wc.executeJavaScript(script).catch(() => {});
                };
                meta(target).then(reply, error => {
                    console.log(TAG, '抓取失败 ' + target.slice(0, 80) + ' : ' + (error && error.message || error));
                    reply({ ok: false });
                });
            }
        });
        wc.on('dom-ready', () => {
            try {
                if (!wc.isDestroyed() && isRendererPage(wc.getURL()))
                    wc.executeJavaScript(injectScript).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
            } catch (error) { console.log(TAG, '注入失败:', error && error.message || error); }
        });
    });
    console.log(TAG, '链接卡片已加载' + (keepNative ? '（保留 QQ 自带预览）' : '（已隐藏 QQ 自带预览）'));
}

module.exports = { install };
