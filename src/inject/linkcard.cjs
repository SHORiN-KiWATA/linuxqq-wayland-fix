// 链接预览卡片（主进程部分）：聊天窗口加载时注入 linkcard-renderer.js，卡片怎么画见那里。
//
// 渲染层把屏幕上看得见的消息里的链接攒在队列里，这里每 0.5 秒拉一次，查到结果后回推
// __qqfixLinkCardData(url, data)（data 为 null 表示查不到，不出卡片）。点过的卡片也在这一次拉取里，
// 用 shell.openExternal 交给系统默认浏览器。
//
// 数据从哪来，按顺序试：
//   1. 站点专用接口：YouTube 的 oEmbed（网页太大，og 标签在 500KB 之后）；GitHub 发布页用 GitHub API
//      （网页的 og 标签只有仓库简介）。
//   2. 本机抓网页的 og / twitter 标签。只对允许的站点做，见下面 QQ_LINKCARD_FETCH。
//   3. 腾讯的链接解析服务（cgi.connect.qq.com/qqconnectopen/get_urlinfoForQQV2，wrapper.node 里有这个地址，
//      不需要登录）：腾讯服务器替你抓，对方网站看不到你的 IP，和 Discord 由服务器抓是一回事。
//      国内能访问的站点基本都行；墙外的（维基、YouTube、Steam）和反爬的（bilibili、知乎）大多失败。
//   QQ 内核自己也会给消息补 textElement.linkInfo（界面上的 .link-info），实测走的是同一类服务，
//   近期 75 条带链接的消息里只有 6 条有标题，不用它。
//
// 本机抓取会让网站看到你的出口 IP。发链接的人如果控制着那个网站，就能知道你在线、拿到你的 IP，
// 所以默认只抓内置名单里的大站（KNOWN_SITES，这些站不是发链接的人能控制的），其余只问腾讯：
//   QQ_LINKCARD_FETCH=known   默认
//   QQ_LINKCARD_FETCH=all     所有公网站点都本机抓（自己承担上面的风险）
//   QQ_LINKCARD_FETCH=tencent 只问腾讯，本机不访问任何链接
//   QQ_LINKCARD_DISABLE=1     关闭链接卡片
// known 模式下，名单里的站点重定向到名单外也不跟。
//
// 本机抓取：独立的 Electron session（不带 QQ 的 cookie，走系统代理），只认 http/https，
// 每一跳（包括重定向）都先解析域名，拒绝内网、回环、链路本地等地址；最多 5 次重定向、8 秒超时，
// 网页只读到 <body 为止、最多 1MB。图片由渲染层直接 <img> 加载，地址在这里按同样的规矩把关（imageAllowed）。
// 结果缓存在内存和 ~/.cache/linuxqq-wayland-fix/linkcards.json：成功 1 天，失败 1 小时。
'use strict';

const { app, net, session, shell, BrowserWindow } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Resolver } = require('node:dns').promises;
const nodeNet = require('node:net');

const TAG = '[qq-linkcard]';
const RENDERER_PAGE = 'app://./renderer/index.html';
const POLL_MS = 500;
const TIMEOUT = 8000;
const MAX_HTML = 1 << 20;
const MAX_REDIRECTS = 5;
const MAX_JOBS = 4;
const OK_TTL = 24 * 3600 * 1000;
const FAIL_TTL = 3600 * 1000;
const MAX_CACHE = 2000;
const MAX_QUEUE = 100;
const UA = 'Mozilla/5.0 (compatible; LinkPreviewBot/1.0)';
const TENCENT_API = 'https://cgi.connect.qq.com/qqconnectopen/get_urlinfoForQQV2?url=';
const CACHE_FILE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    'linuxqq-wayland-fix', 'linkcards.json');

// 默认允许本机抓取的站点（含子域名）
const KNOWN_SITES = [
    'github.com', 'gitlab.com', 'codeberg.org', 'gitee.com',
    'bilibili.com', 'b23.tv', 'acfun.cn', 'youtube.com', 'youtu.be', 'twitch.tv', 'nicovideo.jp',
    'wikipedia.org', 'wikimedia.org', 'moegirl.org.cn', 'baike.baidu.com', 'tieba.baidu.com',
    'zhihu.com', 'douban.com', 'weibo.com', 'weibo.cn', 'xiaohongshu.com', 'xhslink.com', 'douyin.com',
    'sspai.com', 'v2ex.com', 'linux.do', 'nga.cn', 'ngabbs.com', 'juejin.cn', 'csdn.net', 'cnblogs.com',
    'music.163.com', 'y.qq.com', 'spotify.com', 'store.steampowered.com', 'steamcommunity.com',
    'x.com', 'twitter.com', 'reddit.com', 'stackoverflow.com', 'stackexchange.com', 'medium.com',
    'npmjs.com', 'pypi.org', 'crates.io', 'docs.rs', 'pkg.go.dev', 'archlinux.org', 'aur.archlinux.org',
    'kernel.org', 'debian.org', 'ubuntu.com', 'fedoraproject.org', 'nixos.org', 'gnu.org', 'mozilla.org',
    'arxiv.org', 'huggingface.co', 'imgur.com', 'pixiv.net', 'apple.com', 'microsoft.com',
];

// 卡片上的图片、图标由聊天窗口直接加载，用的也是你的 IP，所以来源和本机抓取同样把关（imageAllowed）：
//   名单里的站点自己的图床（发帖人控制不了服务器、也看不到访问日志），以及腾讯的图片代理。
const KNOWN_IMAGE_HOSTS = [
    'hdslb.com', 'githubassets.com', 'githubusercontent.com', 'ytimg.com', 'steamstatic.com', 'akamaihd.net',
    '126.net', 'ldstatic.com', 'zhimg.com', 'doubanio.com', 'sinaimg.cn', 'xhscdn.com', 'twimg.com',
    'redd.it', 'redditmedia.com', 'redditstatic.com', 'sstatic.net', 'byteimg.com', 'csdnimg.cn', 'pximg.net',
    'nimg.jp', 'jtvnw.net', 'scdn.co', 'mzstatic.com', 's-microsoft.com', 'gitee.com', 'v2ex.co',
];
// 腾讯解析服务给的图片：qq.ugcimg.cn 代理，失败时的默认图在腾讯自己的 COS 桶里
// （*.myqcloud.com 整个不放：谁都能开 COS 桶、看访问日志）
const TENCENT_IMAGE_HOSTS = ['ugcimg.cn', 'gtimg.com', 'gtimg.cn', 'qpic.cn', 'tangram-1251316161.file.myqcloud.com'];

const policy = (() => {
    const v = String(process.env.QQ_LINKCARD_FETCH || 'known').toLowerCase();
    return ['all', 'tencent'].includes(v) ? v : 'known';
})();

const log = (...a) => console.log(TAG, ...a);
const errMsg = e => e && e.message || String(e);

// ---------- 缓存 ----------
const cache = new Map();      // url -> {t: 写入时间, d: data|null}
let saveTimer = null, saving = false;

function loadCache() {
    try {
        const o = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
        const now = Date.now();
        for (const [u, v] of Object.entries(o || {}))
            if (v && now - v.t < (v.d ? OK_TTL : FAIL_TTL)) cache.set(u, v);
    } catch {}
}

function saveCache() {
    if (saveTimer) return;
    // 异步写，不卡 QQ 主进程；临时文件带进程号，QQ 重启时新旧进程不会写同一个临时文件
    saveTimer = setTimeout(async () => {
        saveTimer = null;
        if (saving) return saveCache();   // 上一次还没写完，过 5 秒再写
        saving = true;
        while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
        const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
        try {
            await fsp.mkdir(path.dirname(CACHE_FILE), { recursive: true });
            await fsp.writeFile(tmp, JSON.stringify(Object.fromEntries(cache)), { mode: 0o600 });
            await fsp.rename(tmp, CACHE_FILE);
        } catch (e) {
            log('写缓存失败', errMsg(e));
            fsp.unlink(tmp).catch(() => {});
        } finally {
            saving = false;
        }
    }, 5000);
}

function cached(url) {
    const v = cache.get(url);
    if (!v) return undefined;
    if (Date.now() - v.t > (v.d ? OK_TTL : FAIL_TTL)) { cache.delete(url); return undefined; }
    return v.d;
}

// ---------- 地址检查 ----------
const inList = (host, list) => {
    host = host.toLowerCase().replace(/\.$/, '');
    return list.some(d => host === d || host.endsWith('.' + d));
};
const knownHost = host => inList(host, KNOWN_SITES);
const hostOf = u => u.hostname.replace(/^\[|\]$/g, '');
const webUrl = u => (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;

// IPv6 地址展开成 8 个 16 位整数（支持 :: 缩写和末尾的点分 IPv4）；不是合法地址返回 null
function v6groups(ip) {
    let s = ip.toLowerCase().replace(/%.*$/, '');
    const m4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (m4) {
        if (!nodeNet.isIPv4(m4[1])) return null;
        const [a, b, c, d] = m4[1].split('.').map(Number);
        s = s.slice(0, -m4[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
    if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
    const g = [...head, ...Array(fill).fill('0'), ...tail].map(x => /^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN);
    return g.length === 8 && g.every(n => n >= 0) ? g : null;
}

function privateIp(ip) {
    if (nodeNet.isIPv4(ip)) {
        const [a, b, c] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || a >= 224 ||
            (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
            (a === 192 && b === 0 && (c === 0 || c === 2));   // 192.0.0.0/24、192.0.2.0/24；192.0.x 其余是公网
        // 198.18.0.0/15 不拦：Clash 等代理的 fake-ip 就用这一段，拦了本机抓取就全废了
    }
    const g = v6groups(ip);
    if (!g) return true;   // 认不出来的一律当内网
    const v4 = () => privateIp([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.'));
    const zero = n => g.slice(0, n).every(x => x === 0);
    if (zero(7) && g[7] <= 1) return true;                                  // ::、::1
    if (zero(5) && g[5] === 0xffff) return v4();                            // ::ffff:a.b.c.d（映射）
    if (zero(4) && g[4] === 0xffff && g[5] === 0) return v4();              // ::ffff:0:a.b.c.d（SIIT）
    if (zero(6)) return v4();                                               // ::a.b.c.d（已废弃的兼容地址）
    if (g[0] === 0x64 && g[1] === 0xff9b) return g[2] === 1 || v4();        // 64:ff9b:1::/48 本地 NAT64；64:ff9b::/96
    return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}

// 主机名是公网地址吗（解析出的地址里有内网的就不算）
async function publicHost(host) {
    if (nodeNet.isIP(host)) return !privateIp(host);
    if (!host.includes('.') || /\.(local|lan|home|internal|localhost|arpa)$/i.test(host)) return false;
    // 本机解析不了（只能走代理的站点）：交给代理，代理不会连到本机内网
    return !(await resolveHost(host)).some(privateIp);
}

// 允许本机抓这个网页吗（协议、站点名单、地址）
async function allowed(u) {
    if (!webUrl(u)) return false;
    const host = hostOf(u);
    if (policy === 'tencent' || (policy === 'known' && !knownHost(host))) return false;
    return publicHost(host);
}

// 允许聊天窗口加载这张图片吗：腾讯的图片代理总可以；known 只认名单里的站点和它们的图床；all 公网都行
async function imageAllowed(src) {
    let u;
    try { u = new URL(src); } catch { return false; }
    if (!webUrl(u)) return false;
    const host = hostOf(u);
    const ok = inList(host, TENCENT_IMAGE_HOSTS) || policy === 'all' ||
        (policy === 'known' && (knownHost(host) || inList(host, KNOWN_IMAGE_HOSTS)));
    return ok && publicHost(host);
}

// 解析域名。不用 dns.lookup：它占 libuv 线程池（默认 4 个，QQ 主进程读写文件也用它），
// 断网时几个查询一卡就是几十秒，连带 QQ 的文件操作一起排队。c-ares 的 Resolver 不占线程池，还能设超时。
// c-ares 不读 /etc/hosts，这里自己读（用 hosts 屏蔽广告的人会把很多域名指到 0.0.0.0 / 127.0.0.1）。
const resolver = new Resolver({ timeout: 2000, tries: 1 });
async function resolveHost(host) {
    const fixed = hostsFile(host);
    if (fixed.length) return fixed;
    const r = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return r.flatMap(x => x.status === 'fulfilled' ? x.value : []);
}

let hosts = { mtimeMs: -1, map: new Map() };
function hostsFile(host) {
    try {
        const st = fs.statSync('/etc/hosts');
        if (st.mtimeMs !== hosts.mtimeMs) {
            const map = new Map();
            for (const line of fs.readFileSync('/etc/hosts', 'utf8').split('\n')) {
                const [ip, ...names] = line.replace(/#.*/, '').trim().split(/\s+/);
                if (!ip || !nodeNet.isIP(ip)) continue;
                for (const n of names) {
                    const k = n.toLowerCase();
                    if (!map.has(k)) map.set(k, []);
                    map.get(k).push(ip);
                }
            }
            hosts = { mtimeMs: st.mtimeMs, map };
        }
    } catch {
        return [];
    }
    return hosts.map.get(host.toLowerCase().replace(/\.$/, '')) || [];
}

// ---------- HTTP ----------
let ses = null;
function netSession() {
    if (!ses) {
        ses = session.fromPartition('qqfix-linkcard');
        ses.setUserAgent(UA);
    }
    return ses;
}

// GET，手动跟重定向（每跳都过 allowed），读到 stop(已读文本) 为真或上限为止。
// 返回 {url: 最终地址, status, type: content-type, body: Buffer}
function get(url, { limit = MAX_HTML, stop = null, check = true, checked = false, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        let hops = 0, done = false, req = null, base = undefined;   // base：上一跳地址，相对重定向按它解析
        const finish = (err, v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (req) try { req.abort(); } catch {}
            err ? reject(err) : resolve(v);
        };
        const timer = setTimeout(() => finish(new Error('超时')), TIMEOUT);
        const open = async target => {
            const u = new URL(target, base);
            base = u.href;
            // checked：调用方已经检查过第一跳；重定向之后的每一跳都要查
            if (check && !(checked && hops === 0) && !(await allowed(u))) return finish(new Error('不允许访问 ' + u.host));
            if (done) return;   // 解析域名期间超时了
            const r = req = net.request({ url: u.href, session: netSession(), redirect: 'manual', useSessionCookies: false });
            const mine = fn => (...a) => { if (r === req) fn(...a); };   // 重定向后旧请求的事件不再理会
            r.setHeader('Accept', 'text/html,application/xhtml+xml,application/json;q=0.9,image/*;q=0.8,*/*;q=0.5');
            r.setHeader('Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.8');
            for (const [k, v] of Object.entries(headers)) r.setHeader(k, v);
            r.on('redirect', mine((_status, _method, next) => {
                req = null;
                try { r.abort(); } catch {}
                if (++hops > MAX_REDIRECTS) return finish(new Error('重定向太多'));
                start(next);
            }));
            r.on('response', mine(res => {
                const type = String([].concat(res.headers['content-type'] || '')[0]).toLowerCase();
                const out = { url: u.href, status: res.statusCode, type, body: Buffer.alloc(0) };
                if (res.statusCode >= 400 || /^image\//.test(type)) return finish(null, out);
                const chunks = [];
                let size = 0, tail = '';
                res.on('data', c => {
                    chunks.push(c);
                    size += c.length;
                    const text = tail + c.toString('latin1');   // 带上上一块的末尾，标记被拆在两块之间也认得出
                    tail = text.slice(-16);
                    if (size >= limit || (stop && stop(text))) {
                        out.body = Buffer.concat(chunks).subarray(0, limit);
                        finish(null, out);
                    }
                });
                res.on('end', () => { out.body = Buffer.concat(chunks); finish(null, out); });
                res.on('error', e => finish(e));
            }));
            r.on('error', mine(e => finish(e)));
            r.end();
        };
        // open 里出的任何错（地址不对、net.request 同步抛错）都结束这次请求，不能变成主进程未处理的异常
        const start = target => { open(String(target)).catch(e => finish(e)); };
        start(url);
    });
}

// ---------- 网页解析 ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function unescape(s) {
    return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
            const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
        }
        return ENTITIES[e.toLowerCase()] ?? m;
    });
}

// 属性值里可以有裸的 >（content="A > B"），不能用 [^>]*
const tagRe = name => new RegExp(`<${name}\\b(?:"[^"]*"|'[^']*'|[^>"'])*>`, 'gi');
const META_RE = tagRe('meta'), LINK_RE = tagRe('link');

// <head> 部分：先去掉注释和 script / style（里面可能有 "</head>" 字样），再截到 </head> 或 <body
function headOf(html) {
    const s = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, '');
    const end = s.search(/<\/head\s*>|<body[\s>]/i);
    return end >= 0 ? s.slice(0, end) : s;
}

function attrs(tag) {
    const o = {};
    const re = /([a-zA-Z_:][-\w:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let m;
    while ((m = re.exec(tag))) o[m[1].toLowerCase()] = unescape(m[3] ?? m[4] ?? m[5] ?? '');
    return o;
}

function decode(buf, type) {
    let cs = (/charset=["']?([\w-]+)/i.exec(type) || [])[1];
    if (!cs) cs = (/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(buf.subarray(0, 16384).toString('latin1')) || [])[1];
    try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

const clean = (s, n) => {
    s = String(s || '');
    if (/&(lt|gt|amp|quot|#\d+|#x[0-9a-f]+);/i.test(s)) s = unescape(s);   // 有的站转义了两次（bilibili：&amp;lt;）
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const absUrl = (s, base) => {
    if (!s) return '';
    try {
        const u = new URL(s.trim(), base);
        return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
    } catch { return ''; }
};
const siteName = host => host.replace(/^www\./, '');
const JUNK_TITLE = /^(出错啦|404|403|Access Denied|Just a moment|Attention Required|安全验证|验证码|Page not found|Not Found|Forbidden)/i;

function parseHtml(html, base) {
    const head = headOf(html);
    const meta = {};
    for (const m of head.matchAll(META_RE)) {
        const a = attrs(m[0]);
        const k = (a.property || a.name || a.itemprop || '').toLowerCase();
        if (k && a.content != null && !(k in meta)) meta[k] = a.content;
    }
    const links = [...head.matchAll(LINK_RE)].map(m => attrs(m[0]));
    const titleTag = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head) || [])[1];
    const host = new URL(base).hostname;
    const title = clean(meta['og:title'] || meta['twitter:title'] || unescape(titleTag || ''), 200);
    const desc = clean(meta['og:description'] || meta['twitter:description'] || meta.description || '', 400);
    const image = absUrl(meta['og:image:secure_url'] || meta['og:image'] || meta['og:image:url'] ||
        meta['twitter:image'] || meta['twitter:image:src'] || meta.image, base);
    const iconLink = links.find(l => /(^|\s)icon(\s|$)/i.test(l.rel || '') && l.href) ||
        links.find(l => /apple-touch-icon/i.test(l.rel || '') && l.href);
    const type = (meta['og:type'] || '').toLowerCase();
    const w = parseInt(meta['og:image:width'], 10), h = parseInt(meta['og:image:height'], 10);
    const site = clean(meta['og:site_name'] || siteName(host), 60);
    return {
        url: base,
        site,
        title: stripSite(title, site), desc, image,
        icon: absUrl(iconLink && iconLink.href, base),
        author: type.startsWith('video') ? clean(meta.author || '', 60) : '',
        video: type.startsWith('video'),
        large: meta['twitter:card'] === 'summary_large_image' || type.startsWith('video') || (w >= 400 && w / (h || w) >= 1.3),
    };
}

// 标题末尾的站点名（「xxx_哔哩哔哩_bilibili」「xxx - 少数派」），卡片上面已经有站点名了
function stripSite(title, site) {
    const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let t = title.replace(/_哔哩哔哩_bilibili$/, '');
    for (const name of [site, site.split(/\s+[-|–—]\s+/)[0]].filter(Boolean)) {
        const r = new RegExp('\\s*[-|_–—｜·]\\s*' + esc(name) + '\\s*$', 'i');
        if (r.test(t) && t.replace(r, '').length >= 4) { t = t.replace(r, ''); break; }
    }
    return t;
}

// ---------- 数据来源 ----------
function youtubeId(u) {
    const h = u.hostname.replace(/^(www|m|music)\./, '');
    if (h === 'youtu.be') return u.pathname.slice(1).split('/')[0];
    if (h !== 'youtube.com') return '';
    if (u.pathname === '/watch') return u.searchParams.get('v') || '';
    const m = /^\/(shorts|live|embed)\/([\w-]+)/.exec(u.pathname);
    return m ? m[2] : '';
}

async function fromYoutube(u) {
    const id = youtubeId(u);
    if (!/^[\w-]{6,20}$/.test(id) || !(await allowed(u))) return null;
    const r = await get('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id), { check: false });
    if (r.status !== 200) return null;
    const j = JSON.parse(r.body.toString('utf8'));
    return {
        url: u.href, site: 'YouTube', title: clean(j.title, 200), desc: '', author: clean(j.author_name, 60),
        image: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`, fallbackImage: absUrl(j.thumbnail_url, u.href),
        icon: '', video: true, large: true,
    };
}

// Markdown 转成纯文本（保留换行，卡片里按行显示）
function plainMarkdown(md, n) {
    const s = String(md || '').replace(/\r/g, '')
        .replace(/```[\s\S]*?```/g, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<[^>]+>/g, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '• ')
        .replace(/\*\*|__|`/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/ *\n[\n ]*/g, '\n')
        .trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// GitHub 发布页（/releases、/releases/latest、/releases/tag/<tag>）：网页的 og 标签只有仓库简介，
// 改用 API 取发布的版本号、时间、附件数和更新说明。没登录的 API 每小时 60 次，结果有缓存，够用
async function fromGithubRelease(u) {
    if (u.hostname.replace(/^www\./, '') !== 'github.com') return null;
    const m = /^\/([\w.-]+)\/([\w.-]+)\/releases(?:\/(?:latest|tag\/([^/?#]+)))?\/?$/.exec(u.pathname);
    if (!m || !(await allowed(u))) return null;
    const [, owner, repo, tag] = m;
    const api = `https://api.github.com/repos/${owner}/${repo}/releases`;
    let notFound = false;
    const json = async url => {
        const r = await get(url, { limit: 1 << 20, headers: { Accept: 'application/vnd.github+json' } });
        if (r.status === 404) notFound = true;
        return r.status === 200 ? JSON.parse(r.body.toString('utf8')) : null;
    };
    let rel = tag ? await json(`${api}/tags/${encodeURIComponent(decodeURIComponent(tag))}`) : await json(`${api}/latest`);
    if (!rel && !tag) {   // 只有预发布版时 latest 是 404，取最新的一个
        notFound = false;
        const list = await json(`${api}?per_page=1`);
        rel = Array.isArray(list) ? list[0] : null;   // 一个发布都没有（只打了 tag）：退回去显示仓库卡片
    }
    // 仓库或发布不存在：确定没有卡片（false），不再试网页（只会拿到 GitHub 的通用页面）；
    // 限流（403）、网络错误之类返回 null，退回去抓网页
    if (!rel || !rel.tag_name) return notFound ? false : null;
    const name = clean(rel.name, 120);
    const date = rel.published_at ? new Date(rel.published_at).toISOString().slice(0, 10) : '';
    const n = Array.isArray(rel.assets) ? rel.assets.length : 0;
    const info = [date && `${date} 发布`, rel.prerelease && '预发布', n && `${n} 个附件`].filter(Boolean).join(' · ');
    const body = plainMarkdown(rel.body, 600);
    return {
        url: u.href, site: 'GitHub', author: `${owner}/${repo}`,
        // 名称里已经有版本号（「we-layerd 0.3.0」对 v0.3.0）就不再重复标签
        title: !name ? rel.tag_name : name.includes(rel.tag_name.replace(/^v(?=\d)/, '')) ? name : `${name}（${rel.tag_name}）`,
        desc: [info, body].filter(Boolean).join('\n'),
        // GitHub 给每个发布生成的预览图（「New Release v0.3.0」、名称、简介、头像），和仓库卡片同一种大图。
        // 地址里第一段本来是个哈希，只用来破缓存，随便填都行
        image: `https://opengraph.githubassets.com/1/${owner}/${repo}/releases/tag/${encodeURIComponent(rel.tag_name)}`,
        large: true,
        icon: 'https://github.githubassets.com/favicons/favicon.png',
    };
}

async function fromPage(u) {
    if (!(await allowed(u))) return null;
    // 读到 <body 为止（</head> 可能出现在 script 里，<body 不会早于 head 结束）
    const r = await get(u.href, { checked: true, stop: s => /<body[\s>]/i.test(s) });
    if (r.status >= 400) return null;
    if (/^image\//.test(r.type))
        return { url: u.href, site: siteName(new URL(r.url).hostname), title: '', desc: '', image: r.url, imageOnly: true };
    if (!/html|xml/.test(r.type) && r.type) return null;
    const d = parseHtml(decode(r.body, r.type), r.url);
    if (!d.title || JUNK_TITLE.test(d.title)) return null;
    d.url = u.href;   // 点开的还是原链接
    return d;
}

async function fromTencent(u) {
    const r = await get(TENCENT_API + encodeURIComponent(u.href), { check: false, limit: 64 << 10 });
    if (r.status !== 200) return null;
    const j = JSON.parse(r.body.toString('utf8'));
    const title = clean(j.title, 200);
    if (j.ret !== 0 || !title || JUNK_TITLE.test(title)) return null;
    return {
        url: u.href, site: siteName(u.hostname), title: stripSite(title, siteName(u.hostname)), desc: clean(j.abstract, 400),
        image: absUrl(j.thumbUrl, u.href), icon: '', large: false,
    };
}

async function resolve(url) {
    const u = new URL(url);
    for (const src of [fromYoutube, fromGithubRelease, fromPage, fromTencent]) {
        try {
            const d = await src(u);
            if (d === false) return null;   // 来源确定没有这个东西，不再试别的
            if (!d) continue;
            for (const k of ['image', 'fallbackImage', 'icon'])
                if (d[k] && !(await imageAllowed(d[k]))) d[k] = '';
            if (d.imageOnly && !d.image) continue;
            return d;
        } catch (e) {
            log(src.name, u.host, errMsg(e));
        }
    }
    return null;
}

// ---------- 调度 ----------
const waiting = new Map();   // url -> 请求过它的窗口
const queue = [];
let running = 0;

function reply(url, data) {
    const wcs = waiting.get(url) || [];
    waiting.delete(url);
    const js = `window.__qqfixLinkCardData && window.__qqfixLinkCardData(${JSON.stringify(url)}, ${JSON.stringify(data)})`;
    for (const wc of wcs) if (!wc.isDestroyed()) wc.executeJavaScript(js).catch(() => {});
}

// 排太久的撤掉，通知页面：它下次看到这条消息时再要
function giveUp(url) {
    const wcs = waiting.get(url) || [];
    waiting.delete(url);
    const js = `window.__qqfixLinkCardRetry && window.__qqfixLinkCardRetry(${JSON.stringify(url)})`;
    for (const wc of wcs) if (!wc.isDestroyed()) wc.executeJavaScript(js).catch(() => {});
}

function pump() {
    while (running < MAX_JOBS && queue.length) {
        const url = queue.pop();   // 后进先出：快速滚动时，刚出现在屏幕上的先查
        const w = waiting.get(url);
        if (!w || ![...w].some(wc => !wc.isDestroyed())) { waiting.delete(url); continue; }   // 请求它的窗口都关了
        running++;
        resolve(url)
            .catch(e => { log('查询失败', errMsg(e)); return null; })
            .then(d => {
                cache.delete(url);
                cache.set(url, { t: Date.now(), d });
                saveCache();
                reply(url, d);
            })
            .finally(() => { running--; pump(); });
    }
}

function request(wc, url) {
    if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\//i.test(url)) return;
    try { new URL(url); } catch { return; }
    const hit = cached(url);
    if (hit !== undefined) {
        const js = `window.__qqfixLinkCardData && window.__qqfixLinkCardData(${JSON.stringify(url)}, ${JSON.stringify(hit)})`;
        wc.executeJavaScript(js).catch(() => {});
        return;
    }
    const w = waiting.get(url);
    if (w) { w.add(wc); return; }   // 已经在查，查完一起通知
    waiting.set(url, new Set([wc]));
    queue.push(url);
    while (queue.length > MAX_QUEUE) giveUp(queue.shift());
    pump();
}

// 点卡片：用系统默认浏览器打开，只放行 http/https
function openInBrowser(url) {
    let u;
    try { u = new URL(String(url)); } catch { return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    shell.openExternal(u.href).catch(e => log('打开浏览器失败', errMsg(e)));
}

// 开始轮询一个聊天窗口的请求队列（页面里还没有渲染层脚本时 __qqfixLinkCardPoll 不存在，拿到 null）
function poll(wc) {
    let busy = false;
    const timer = setInterval(() => {
        if (busy || wc.isDestroyed()) return;
        const win = BrowserWindow.fromWebContents(wc);
        if (win && (!win.isVisible() || win.isMinimized())) return;   // 隐藏、最小化的窗口不用轮询
        busy = true;
        wc.executeJavaScript('window.__qqfixLinkCardPoll ? window.__qqfixLinkCardPoll() : null')
            .then(r => {
                if (!r) return;
                for (const u of Array.isArray(r.req) ? r.req.slice(0, 20) : []) request(wc, u);
                for (const u of Array.isArray(r.open) ? r.open.slice(0, 3) : []) openInBrowser(u);   // 页面每次最多给 3 个
            })
            .catch(() => {})
            .finally(() => { busy = false; });
    }, POLL_MS);
    return () => clearInterval(timer);
}

const inject = (wc, renderer) => wc.executeJavaScript(renderer).catch(error => log('注入失败:', errMsg(error)));

function install() {
    if (process.env.QQ_LINKCARD_DISABLE && process.env.QQ_LINKCARD_DISABLE !== '0') {
        log('已由 QQ_LINKCARD_DISABLE 关闭');
        return;
    }
    loadCache();
    const renderer = fs.readFileSync(path.join(__dirname, 'linkcard-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        let stop = null;
        // 每次页面加载完都注入（脚本自己防重复）；轮询每个窗口只开一个
        wc.on('dom-ready', () => {
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            inject(wc, renderer);
            if (!stop) stop = poll(wc);
        });
        wc.once('destroyed', () => { if (stop) stop(); });
    });
    log(`链接卡片已加载（本机抓取：${policy}）`);
}

module.exports = { install, _test: { plainMarkdown, parseHtml, resolve, allowed, imageAllowed, privateIp, knownHost, poll, inject, hostsFile } };
