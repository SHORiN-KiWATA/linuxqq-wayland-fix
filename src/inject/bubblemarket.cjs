// 气泡商城（主进程）：发现本地皮肤、编译成 CSS、下发到聊天窗口；给设置页提供面板数据与切换接口。
//
// 皮肤来源（后者优先）：
//   <libexec>/skins/<id>/skin.json            随包自带
//   ~/.config/linuxqq-wayland-fix/bubbles/<id>/skin.json   用户自己放/商城安装的
//
// 环境变量：
//   QQ_BUBBLE_SKIN_ENABLE=1    开启整套（含面板），默认关闭
//   QQ_BUBBLE_SKIN=<id>        临时指定皮肤（优先于状态文件）
//
// 页面与主进程之间的接口：自定义协议 qqbubble://（只允许 app:// 页面调用，见 isTrustedRequest）
// 页面请求必须带主进程随 payload 下发的 ?t=<token>，否则 403。
//   qqbubble://list?t=<token>          -> { current, skins:[...] }（返回前剔除 _dir 等内部字段）
//   qqbubble://apply/<id>?t=<token>    -> { ok:true, current }
'use strict';

const { app, protocol } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TAG = '[qq-bubblemkt]';
const PAGE = 'app://./renderer/index.html';
// 协议令牌：只随 payload 注入 app:// 页面，页面发请求时带在 URL 的 ?t= 里。
// Electron 的 protocol.handle 实测拿不到 Referer/Origin（request.referrer 也是空串），
// 光看 Referer 会把正常请求全挡掉；令牌就是“这个请求来自我们注入过的页面”的凭证。
const PROTOCOL_TOKEN = crypto.randomBytes(16).toString('hex');
const enabled = name => !!process.env[name] && process.env[name] !== '0';

const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const stateDir = path.join(configHome, 'linuxqq-wayland-fix');
const userSkinDir = path.join(stateDir, 'bubbles');
const builtinDir = path.join(__dirname, '..', 'skins');
const statePath = path.join(stateDir, 'bubble.state.json');

// skin.json 只认这些字段，别的一律忽略：避免别人塞奇怪的 CSS 进来。
const SIDE_KEYS = ['background', 'color', 'radius', 'border', 'shadow', 'padding'];
const SIDE_EXTRA = ['emoji', 'emojiAt', 'anim', 'emojiAnim', 'image', 'imageFit', 'slice', 'borderWidth', 'repeat'];
const ANIMS = ['wobble', 'float', 'pulse', 'sweep', 'bounce'];
const IMAGE_EXT = /^[a-z0-9][a-z0-9._-]*\.(png|jpe?g|webp|gif)$/i;
const IMAGE_FIT = ['cover', 'contain', 'stretch'];
const IMAGE_REPEAT = ['stretch', 'repeat', 'round', 'space'];
// 括号只允许跟在下面这些函数名后面；其余括号、以及 image-set()/url() 都是注入入口。
const SAFE_FUNCS = ['rgb', 'rgba', 'hsl', 'hsla', 'linear-gradient', 'radial-gradient', 'conic-gradient',
    'repeating-linear-gradient', 'repeating-radial-gradient', 'repeating-conic-gradient',
    'inset', 'calc', 'min', 'max', 'clamp'];
const BAD_WORDS = /url|image-set|expression|javascript|@import|behavior|-moz-binding/i;

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { return null; }
}

// 括号必须成对，且每个左括号前面只能是白名单里的函数名：纯括号拼出来的东西一律不认。
function parensSafe(value) {
    const open = [];
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '(') {
            let j = i;
            while (j > 0 && /[a-z-]/i.test(value[j - 1])) j--;
            if (SAFE_FUNCS.indexOf(value.slice(j, i).toLowerCase()) < 0) return false;
            open.push(ch);
        } else if (ch === ')') {
            if (!open.pop()) return false;
        }
    }
    return open.length === 0;
}

// 单个样式值：分号、花括号和反斜杠能提前结束声明或拼出转义串（\75 rl(），控制字符同理，一律拒绝。
function cleanValue(value, max) {
    if (typeof value !== 'string') return '';
    const s = value.trim();
    if (!s || s.length > (max || 400)) return '';
    if (/[;{}\\\u0000-\u001f\u007f]/.test(s)) return '';
    if (/\/\*|\*\//.test(s)) return '';                    // 注释开合会把后面的规则一起吞掉，也不认
    if (BAD_WORDS.test(s)) return '';
    return parensSafe(s) ? s : '';
}

// 数字字段统一转成 number，编译 CSS 时拼进去的就一定是数字。
function cleanNumber(value, min, max) {
    const n = typeof value === 'number' ? value
        : (typeof value === 'string' && /^\d{1,4}$/.test(value.trim()) ? Number(value.trim()) : NaN);
    return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

// 图片只认皮肤目录里的文件名：先取 basename 挡掉 ../ 和绝对路径，扩展名必须在白名单里。
function cleanImage(value) {
    if (typeof value !== 'string' || !value.trim()) return '';
    const base = path.basename(value.trim());
    return IMAGE_EXT.test(base) ? base : '';
}

// content:"..." 里只放表情本身：只留码位在 U+2000 以上的字符，字母引号分号括号全部剔除。
function cleanEmoji(value) {
    if (typeof value !== 'string') return '';
    return Array.from(value).filter(ch => ch.codePointAt(0) >= 0x2000).slice(0, 4).join('');
}

function cleanSide(side) {
    const out = {};
    if (!side || typeof side !== 'object') return out;
    for (const key of SIDE_KEYS) {
        const v = cleanValue(side[key], 400);
        if (v) out[key] = v;
    }
    // 扩展字段（SIDE_EXTRA）以前被整个丢掉，九宫格图片/表情/动画全部失效；这里逐个校验后再下发。
    const image = cleanImage(side.image);
    if (image) out.image = image;
    if (image && IMAGE_FIT.indexOf(side.imageFit) >= 0) out.imageFit = side.imageFit;
    const slice = cleanNumber(side.slice, 0, 999);
    if (slice !== undefined) out.slice = slice;
    const borderWidth = cleanNumber(side.borderWidth, 0, 64);
    if (borderWidth !== undefined) out.borderWidth = borderWidth;
    if (image && IMAGE_REPEAT.indexOf(side.repeat) >= 0) out.repeat = side.repeat;
    if (ANIMS.indexOf(side.anim) >= 0) out.anim = side.anim;
    if (ANIMS.indexOf(side.emojiAnim) >= 0) out.emojiAnim = side.emojiAnim;
    const emoji = cleanEmoji(side.emoji);
    if (emoji) out.emoji = emoji;
    if (emoji && Object.prototype.hasOwnProperty.call(AT_POS, side.emojiAt)) out.emojiAt = side.emojiAt;
    return out;
}

function normalizeSkin(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
    if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(id)) return null;
    return {
        id,
        name: String(raw.name || id).slice(0, 40),
        nameEn: String(raw.nameEn || raw.name || id).slice(0, 40),
        author: String(raw.author || '').slice(0, 60),
        version: String(raw.version || '').slice(0, 20),
        description: String(raw.description || '').slice(0, 200),
        descriptionEn: String(raw.descriptionEn || '').slice(0, 200),
        category: String(raw.category || 'dark').slice(0, 20),
        self: cleanSide(raw.self),
        other: cleanSide(raw.other),
    };
}

function scanDir(dir) {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(dir); } catch (error) { return out; }
    for (const name of names) {
        const file = path.join(dir, name, 'skin.json');
        const skin = normalizeSkin(readJson(file));
        if (skin) {
            skin._dir = path.join(dir, name);
            // 内部字段只给缓存签名用（_jsonSig），下发前会被 publicSkin 剔除。
            try { const st = fs.statSync(file); skin._jsonSig = st.mtimeMs + ':' + st.size; }
            catch (error) { skin._jsonSig = ''; }
            out.push(skin);
        }
    }
    return out;
}

// 发现结果按 mtime 缓存：重复注入、每次 list/apply 都要扫盘，改成只 readdir+stat 算签名，
// 签名没变就直接用上次的解析结果，不再重读、重解析每个 skin.json。签名带目录和文件名，
// 新增/删除/覆盖皮肤都会让签名变化；图片内容变化由编译缓存的图片签名兜底（见 cachedCompileCss）。
let skinCache = { sig: '', skins: [] };

function skinSignature() {
    const parts = [];
    for (const dir of [builtinDir, userSkinDir]) {
        let names = [];
        try { names = fs.readdirSync(dir); } catch (error) { parts.push(dir + ':missing'); continue; }
        parts.push(dir);
        for (const name of names.slice().sort()) {
            try {
                const st = fs.statSync(path.join(dir, name, 'skin.json'));
                parts.push(name + ':' + st.mtimeMs + ':' + st.size);
            } catch (error) { parts.push(name + ':missing'); }
        }
    }
    return parts.join('|');
}

function loadSkins() {
    const sig = skinSignature();
    if (sig === skinCache.sig) return skinCache.skins.slice();
    const map = new Map();
    for (const skin of scanDir(builtinDir)) map.set(skin.id, skin);
    for (const skin of scanDir(userSkinDir)) map.set(skin.id, skin);   // 用户目录覆盖自带
    skinCache = { sig, skins: [...map.values()] };
    return skinCache.skins.slice();
}

// 下发给页面的公开字段：只挑这些，_dir（绝对路径）、_jsonSig 等内部字段绝不出去。
function publicSkin(skin) {
    return {
        id: skin.id, name: skin.name, nameEn: skin.nameEn, author: skin.author,
        category: skin.category, description: skin.description, self: skin.self, other: skin.other,
    };
}

function readState() {
    const s = readJson(statePath);
    return { current: s && typeof s.current === 'string' ? s.current : '' };
}

// 先写临时文件再 rename 原子替换：写一半崩了也不会把状态文件弄成半截坏 JSON。
// 返回是否成功，调用方必须检查：落盘失败就不能假装切换成功了。
function writeState(current) {
    const tmp = statePath + '.tmp.' + process.pid;
    try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify({ current }, null, 2));
        fs.renameSync(tmp, statePath);
        return true;
    } catch (error) {
        console.log(TAG, '写状态失败:', error && error.message || error);
        try { fs.unlinkSync(tmp); } catch (e) { /* 临时文件没建起来就不用清 */ }
        return false;
    }
}

function pickCurrent(skins) {
    const env = String(process.env.QQ_BUBBLE_SKIN || '').trim().toLowerCase();
    const ids = new Set(skins.map(s => s.id));
    if (env && ids.has(env)) return env;
    const state = readState().current;
    if (state && ids.has(state)) return state;
    return ids.has('aurora') ? 'aurora' : (skins[0] && skins[0].id) || '';
}

const SEL = '.msg-content-container';
function decls(side) {
    const out = [];
    if (side.background) out.push('background:' + side.background + '!important');
    if (side.color) out.push('color:' + side.color + '!important');
    if (side.radius) out.push('border-radius:' + side.radius + '!important');
    if (side.border) out.push('border:' + side.border + '!important');
    if (side.shadow) out.push('box-shadow:' + side.shadow + '!important');
    if (side.padding) out.push('padding:' + side.padding + '!important');
    return out;
}

// 把一套皮肤编译成 CSS，全部挂在 html[data-qq-bubble-skin="<id>"] 下，绝不污染全局。
const KEYFRAMES = {
    wobble: '@keyframes qqb-wobble{0%,100%{transform:rotate(-2deg)}50%{transform:rotate(2deg)}}',
    float: '@keyframes qqb-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}',
    pulse: '@keyframes qqb-pulse{0%,100%{opacity:.85}50%{opacity:1}}',
    sweep: '@keyframes qqb-sweep{0%{background-position:0% 50%}100%{background-position:200% 50%}}',
    bounce: '@keyframes qqb-bounce{0%,100%{transform:translateY(0)}40%{transform:translateY(-6px)}70%{transform:translateY(-1px)}}',
};
const AT_POS = {
    'top-left': 'left:6px;top:-10px',
    'top-right': 'right:6px;top:-10px',
    'bottom-left': 'left:6px;bottom:-10px',
    'bottom-right': 'right:6px;bottom:-10px',
};

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const MAX_IMAGE_BYTES = 256 * 1024;

// 把皮肤目录里的图片读成 dataURL；读不到/超限就当没有，静默退回纯色。
function imageDataUrl(skin, side) {
    try {
        if (!side || !side.image || !skin._dir) return '';
        const ext = (side.image.split('.').pop() || '').toLowerCase();
        const mime = MIME[ext];
        if (!mime) return '';                                   // 扩展名不在白名单里，不读
        const file = path.join(skin._dir, path.basename(side.image));   // 只取文件名，挡住 ../ 越界
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) return '';
        return 'data:' + mime + ';base64,' + fs.readFileSync(file).toString('base64');
    } catch (error) { return ''; }
}

function compileCss(skin) {
    const scope = 'html[data-qq-bubble-skin="' + skin.id + '"] ';
    const out = [];
    let needKeyframes = false;
    for (const kind of ['self', 'other']) {
        const side = skin[kind] || {};
        const d = decls(side);
        const img = imageDataUrl(skin, side);
        if (img && side.slice) {
            // 九宫格：border 区域画图片的四周，中间用 fill 铺平，气泡被文字撑长时边角不会被拉花。
            const bw = side.borderWidth || 12;
            const rep = side.repeat || 'stretch';
            d.push('border-style:solid!important');
            d.push('border-color:transparent!important');
            d.push('border-width:' + bw + 'px!important');
            d.push('border-image:url("' + img + '") ' + side.slice + ' fill / ' + bw + 'px ' + rep + '!important');
            d.push('background-clip:border-box!important');
            d.push('background-origin:border-box!important');
        } else if (img) {
            const fit = side.imageFit === 'stretch' ? '100% 100%' : (side.imageFit || 'cover');
            d.push('background-image:url("' + img + '")');
            d.push('background-size:' + fit);
            d.push('background-position:center');
            d.push('background-repeat:no-repeat');
        }
        if (!d.length && !side.emoji) continue;
        if (side.anim) { d.push('animation:qqb-' + side.anim + ' 3.2s ease-in-out infinite'); needKeyframes = true; }
        if (d.length) out.push(scope + SEL + '[data-qq-skin="' + kind + '"]{' + d.join(';') + '}');
        if (side.color) out.push(scope + SEL + '[data-qq-skin="' + kind + '"] *{color:inherit!important}');
        if (side.emoji) {
            const pos = AT_POS[side.emojiAt] || AT_POS['top-right'];
            const anim = side.emojiAnim ? 'animation:qqb-' + side.emojiAnim + ' 2.4s ease-in-out infinite;' : '';
            if (side.emojiAnim) needKeyframes = true;
            out.push(scope + SEL + '[data-qq-skin="' + kind + '"]::after{content:"' + side.emoji.replace(/"/g, '') +
                '";position:absolute;' + pos + ';font-size:14px;line-height:1;pointer-events:none;' + anim + '}');
            out.push(scope + SEL + '[data-qq-skin="' + kind + '"]{position:relative!important;overflow:visible!important}');
        }
    }
    if (needKeyframes) out.push(Object.keys(KEYFRAMES).map(k => KEYFRAMES[k]).join('\n'));
    return out.join('\n');
}

// 编译结果按皮肤 JSON 签名 + 图片文件签名缓存：皮肤和图片都没变就别重读图、重拼 CSS。
// 图片签名只 stat 不读内容，图片被偷换成同名同大小文件时不会立刻生效，等下次 mtime 变即可。
const compileCache = new Map();

function imageSignature(skin) {
    if (!skin._dir) return '';
    const parts = [];
    for (const kind of ['self', 'other']) {
        const image = skin[kind] && skin[kind].image;
        if (!image) continue;
        try {
            const st = fs.statSync(path.join(skin._dir, path.basename(image)));
            parts.push(kind + ':' + image + ':' + st.mtimeMs + ':' + st.size);
        } catch (error) { parts.push(kind + ':' + image + ':missing'); }
    }
    return parts.join('|');
}

function cachedCompileCss(skin) {
    const sig = (skin._jsonSig || '') + '|' + imageSignature(skin) + '|' + skin.id;
    const hit = compileCache.get(skin.id);
    if (hit && hit.sig === sig) return hit.css;
    const css = compileCss(skin);
    compileCache.set(skin.id, { sig, css });
    return css;
}

// 协议来源校验：令牌必须对得上（只发给了 app:// 页面），且请求若带了 Referer/Origin 也必须是 app://。
// 注意不能只看 Referer：Electron 里自定义协议的 fetch 根本不会带它，那样正常切换也会被 403。
function isTrustedRequest(request, url) {
    try {
        const token = url.searchParams.get('t') || '';
        if (!token || token !== PROTOCOL_TOKEN) return false;
        const origin = request.headers.get('origin') || '';
        const referer = request.headers.get('referer') || request.referrer || '';
        if (origin && !origin.startsWith('app://')) return false;
        if (referer && !referer.startsWith('app://')) return false;
        return true;
    } catch (error) { return false; }
}

function registerProtocol(getState) {
    try {
        protocol.handle('qqbubble', async request => {
            // 带齐 CORS 头：跨协议 fetch（app:// -> qqbubble://）没有这些头会被浏览器拦掉，
            // 渲染层就只剩 catch 里的 warn，看着像“静默失败”；有了头，失败也能拿到响应体查原因。
            // 204 不能带响应体（Response 构造会直接抛错），OPTIONS 单独返回空 body。
            const json = (body, status) => {
                const code = status || 200;
                return new Response(code === 204 ? null : JSON.stringify(body), {
                    status: code,
                    headers: {
                        'content-type': 'application/json',
                        'access-control-allow-origin': '*',
                        'access-control-allow-methods': 'GET,OPTIONS',
                        'access-control-allow-headers': 'content-type',
                        'access-control-expose-headers': 'content-type',
                    },
                });
            };
            try {
                const url = new URL(request.url);
                if (!isTrustedRequest(request, url)) {
                    console.log(TAG, '拒绝来源不可信的请求: ' + url.hostname + url.pathname);
                    return json({ ok: false, error: 'forbidden origin' }, 403);
                }
                if (request.method === 'OPTIONS') return json({ ok: true }, 204);
                // 日志里不带 query：?t= 是协议令牌，不能写进 stderr。
                console.log(TAG, '请求 ' + url.hostname + url.pathname);
                const tail = (url.hostname + url.pathname).replace(/^\/+|\/+$/g, '');
                const [head, arg] = tail.split('/');
                if (head === 'list') {
                    const skins = loadSkins();
                    getState().current = pickCurrent(skins);
                    // 返回前用 publicSkin 剔除 _dir 等内部字段，绝对路径别外泄给页面。
                    return json({ current: getState().current, skins: skins.map(publicSkin) });
                }
                if (head === 'apply' && arg) {
                    const id = decodeURIComponent(arg).toLowerCase();
                    const skins = loadSkins();
                    if (!skins.some(s => s.id === id)) return json({ ok: false, error: 'no such skin' }, 404);
                    // 落盘失败必须如实回 500 并记日志，别更新内存态、也别广播假成功。
                    if (!writeState(id)) return json({ ok: false, error: 'write state failed' }, 500);
                    getState().current = id;
                    console.log(TAG, '已切换 -> ' + id);
                    broadcast(skins);
                    return json({ ok: true, current: id });
                }
                return json({ ok: false, error: 'bad request' }, 400);
            } catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 500); }
        });
    } catch (error) { console.log(TAG, '注册协议失败:', error && error.message || error); }
}

let renderer = '';
function payloadFor(skins, current) {
    const skin = skins.find(s => s.id === current) || skins[0] || null;
    // 保留全量 cssMap：面板点任意皮肤要本地即时生效（不然每次切换都得等主进程往返），
    // 这里的代价只是多下发几套编译缓存后的 CSS 字符串；发现/编译都已按签名缓存（见 loadSkins/cachedCompileCss）。
    const cssMap = {};
    for (const s of skins) cssMap[s.id] = cachedCompileCss(s);
    const config = {
        skin: skin ? skin.id : '',
        css: skin ? cachedCompileCss(skin) : '',
        cssMap,
        list: skins.map(publicSkin),
        token: PROTOCOL_TOKEN,
        verbose: enabled('QQ_BUBBLE_SKIN_VERBOSE'),
    };
    return 'window.__qqBubbleMarketConfig=' + JSON.stringify(config).replace(/</g, '\\u003c') + ';\n' + renderer;
}

const state = { current: '' };
function broadcast(skins) {
    const list = skins || loadSkins();
    const current = pickCurrent(list);
    const script = payloadFor(list, current);
    for (const wc of require('electron').webContents.getAllWebContents()) {
        try {
            if (!wc.isDestroyed() && wc.getURL().startsWith(PAGE)) wc.executeJavaScript(script).catch(() => {});
        } catch (error) { /* 单个窗口失败不影响其它 */ }
    }
}

function install() {
    if (process.env.QQ_BUBBLE_SKIN_ENABLE !== '1') { console.log(TAG, '默认关闭，QQ_BUBBLE_SKIN_ENABLE=1 开启'); return; }

    try { renderer = fs.readFileSync(path.join(__dirname, 'bubblemarket-renderer.js'), 'utf8'); }
    catch (error) { console.log(TAG, '读取渲染脚本失败:', error && error.message || error); return; }

    try {
        protocol.registerSchemesAsPrivileged([{ scheme: 'qqbubble', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
    } catch (error) { console.log(TAG, '注册 scheme 失败:', error && error.message || error); }

    // 传的是取值函数：registerProtocol 里用的是 getState().current，直接把 state 对象传进去会 500。
    app.whenReady().then(() => registerProtocol(() => state)).catch(() => {});

    const skins = loadSkins();
    state.current = pickCurrent(skins);

    app.on('web-contents-created', (_event, wc) => {
        // 渲染层的 console.log 不会进主进程 stderr，这里只转发带自己前缀的行，方便排查面板为什么没出现。
        wc.on('console-message', (...args) => {
            const ev = args[0];
            const msg = (typeof args[2] === 'string' ? args[2] : (ev && ev.message) || '');
            if (msg && msg.indexOf('[qq-bubblemkt]') >= 0) console.log(msg.slice(0, 2000));
        });
        wc.on('dom-ready', () => {
            try {
                if (wc.isDestroyed() || !wc.getURL().startsWith(PAGE)) return;
                wc.executeJavaScript(payloadFor(loadSkins(), state.current))
                    .catch(error => console.log(TAG, '注入失败:', error && error.message || error));
            } catch (error) { console.log(TAG, '注入失败:', error && error.message || error); }
        });
    });

    console.log(TAG, '气泡商城已加载，皮肤=' + state.current + '，共 ' + skins.length + ' 套');
}

module.exports = { install, loadSkins, compileCss };
