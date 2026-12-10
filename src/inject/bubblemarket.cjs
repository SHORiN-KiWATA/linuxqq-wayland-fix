// 气泡商城（主进程）：发现本地皮肤、编译成 CSS、下发到聊天窗口；给设置页提供面板数据与切换接口。
//
// 皮肤来源（后者优先）：
//   <libexec>/skins/<id>/skin.json            随包自带
//   ~/.config/linuxqq-wayland-fix/bubbles/<id>/skin.json   用户自己放/商城安装的
//
// 环境变量：
//   QQ_BUBBLE_SKIN_DISABLE=1   关掉整套（含面板）
//   QQ_BUBBLE_SKIN=<id>        临时指定皮肤（优先于状态文件）
//
// 页面与主进程之间的接口：自定义协议 qqbubble://
//   qqbubble://list             -> { current, skins:[...] }
//   qqbubble://apply/<id>       -> { ok:true, current }
'use strict';

const { app, protocol } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TAG = '[qq-bubblemkt]';
const PAGE = 'app://./renderer/index.html';
const enabled = name => !!process.env[name] && process.env[name] !== '0';

const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const stateDir = path.join(configHome, 'linuxqq-wayland-fix');
const userSkinDir = path.join(stateDir, 'bubbles');
const builtinDir = path.join(__dirname, '..', 'skins');
const statePath = path.join(stateDir, 'bubble.state.json');

// skin.json 只认这些字段，别的一律忽略：避免别人塞奇怪的 CSS 进来。
const SIDE_KEYS = ['background', 'color', 'radius', 'border', 'shadow', 'padding'];

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { return null; }
}

function cleanSide(side) {
    const out = {};
    if (!side || typeof side !== 'object') return out;
    for (const key of SIDE_KEYS) {
        const v = side[key];
        if (typeof v === 'string' && v.length <= 400 && !/url\s*\(|@import|expression|javascript:/i.test(v))
            out[key] = v;
    }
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
        if (skin) out.push(skin);
    }
    return out;
}

function loadSkins() {
    const map = new Map();
    for (const skin of scanDir(builtinDir)) map.set(skin.id, skin);
    for (const skin of scanDir(userSkinDir)) map.set(skin.id, skin);   // 用户目录覆盖自带
    return [...map.values()];
}

function readState() {
    const s = readJson(statePath);
    return { current: s && typeof s.current === 'string' ? s.current : '' };
}

function writeState(current) {
    try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(statePath, JSON.stringify({ current }, null, 2));
    } catch (error) { console.log(TAG, '写状态失败:', error && error.message || error); }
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
function compileCss(skin) {
    const scope = 'html[data-qq-bubble-skin="' + skin.id + '"] ';
    const out = [];
    for (const kind of ['self', 'other']) {
        const d = decls(skin[kind] || {});
        if (!d.length) continue;
        out.push(scope + SEL + '[data-qq-skin="' + kind + '"]{' + d.join(';') + '}');
        if (skin[kind].color) out.push(scope + SEL + '[data-qq-skin="' + kind + '"] *{color:inherit!important}');
    }
    return out.join('\n');
}

function registerProtocol(getState) {
    try {
        protocol.handle('qqbubble', async request => {
            const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
            try {
                const url = new URL(request.url);
                const tail = (url.hostname + url.pathname).replace(/^\/+|\/+$/g, '');
                const [head, arg] = tail.split('/');
                if (head === 'list') {
                    const skins = loadSkins();
                    getState().current = pickCurrent(skins);
                    return json({ current: getState().current, skins });
                }
                if (head === 'apply' && arg) {
                    const id = decodeURIComponent(arg).toLowerCase();
                    const skins = loadSkins();
                    if (!skins.some(s => s.id === id)) return json({ ok: false, error: 'no such skin' });
                    writeState(id);
                    getState().current = id;
                    broadcast(skins);
                    return json({ ok: true, current: id });
                }
                return json({ ok: false, error: 'bad request' });
            } catch (error) { return json({ ok: false, error: String(error && error.message || error) }); }
        });
    } catch (error) { console.log(TAG, '注册协议失败:', error && error.message || error); }
}

let renderer = '';
function payloadFor(skins, current) {
    const skin = skins.find(s => s.id === current) || skins[0] || null;
    const cssMap = {};
    for (const s of skins) cssMap[s.id] = compileCss(s);
    const config = {
        skin: skin ? skin.id : '',
        css: skin ? compileCss(skin) : '',
        cssMap,
        list: skins.map(s => ({ id: s.id, name: s.name, nameEn: s.nameEn, author: s.author, category: s.category, description: s.description, self: s.self, other: s.other })),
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
    if (enabled('QQ_BUBBLE_SKIN_DISABLE')) { console.log(TAG, '已由 QQ_BUBBLE_SKIN_DISABLE 关闭'); return; }

    try { renderer = fs.readFileSync(path.join(__dirname, 'bubblemarket-renderer.js'), 'utf8'); }
    catch (error) { console.log(TAG, '读取渲染脚本失败:', error && error.message || error); return; }

    try {
        protocol.registerSchemesAsPrivileged([{ scheme: 'qqbubble', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
    } catch (error) { console.log(TAG, '注册 scheme 失败:', error && error.message || error); }

    app.whenReady().then(() => registerProtocol(state)).catch(() => {});

    const skins = loadSkins();
    state.current = pickCurrent(skins);

    app.on('web-contents-created', (_event, wc) => {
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
