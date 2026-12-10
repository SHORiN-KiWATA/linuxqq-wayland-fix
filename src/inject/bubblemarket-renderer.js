// 气泡商城（渲染层）：把主进程编译好的皮肤 CSS 贴上去、给气泡打标记，并在设置页挂一个「气泡商城」面板。
// 配置由 bubblemarket.cjs 通过 window.__qqBubbleMarketConfig 传入，这个脚本会被反复注入，所以全程可重入。
(() => {
    'use strict';

    const TAG = '[qq-bubblemkt]';
    const SEL = '.msg-content-container';
    const STYLE_ID = 'qq-bubble-market-style';
    const PANEL_ID = 'qqb-panel';
    const BTN_ID = 'qqb-open';
    const THROTTLE_MS = 200;
    const SKIP = ['--pic', '--file', '--ptt', '--video', '--audio', '--voice', '--merge', '--forward',
        '--record', 'ark-element', 'markdown-element', 'personalization-bubble', 'qq-fc-card'];

    const cfg = (typeof window !== 'undefined' && window.__qqBubbleMarketConfig) || {};
    const skins = Array.isArray(cfg.list) ? cfg.list : [];
    let warned = false;
    const warn = error => { if (!warned) { warned = true; try { console.log(TAG, '跳过一处异常:', error && error.message || error); } catch (e) {} } };

    const cls = el => { try { return typeof el.className === 'string' ? el.className : ''; } catch (e) { return ''; } };
    const has = (el, name) => cls(el).split(/\s+/).indexOf(name) >= 0;

    function descendants(el) {
        const out = [];
        try { for (const n of el.querySelectorAll('*')) out.push(n); } catch (e) { warn(e); }
        return out;
    }
    function skipped(el, desc) {
        for (const node of [el].concat(desc)) {
            const text = cls(node).toLowerCase();
            if (!text) continue;
            for (const mark of SKIP) if (text.indexOf(mark) >= 0) return true;
        }
        return false;
    }
    function classify(el) {
        try {
            if (!el) return null;
            const desc = descendants(el);
            if (skipped(el, desc)) return null;
            const hasText = desc.some(n => has(n, 'text-element'));
            if (desc.length && !hasText) return null;
            if (has(el, 'container--self')) return 'self';
            if (has(el, 'container--others')) return 'other';
            return null;
        } catch (e) { warn(e); return null; }
    }

    function paint() {
        try {
            const root = document.documentElement;
            if (cfg.skin) {
                if (root.dataset) root.dataset.qqBubbleSkin = cfg.skin;
                else root.setAttribute('data-qq-bubble-skin', cfg.skin);
            }
            let style = document.getElementById(STYLE_ID);
            if (!style) { style = document.createElement('style'); style.id = STYLE_ID; (document.head || root).appendChild(style); }
            if (style.textContent !== (cfg.css || '')) style.textContent = cfg.css || '';
            for (const el of document.querySelectorAll(SEL)) {
                const kind = classify(el);
                if (!kind) { try { el.removeAttribute('data-qq-skin'); } catch (e) {} continue; }
                if (el.getAttribute('data-qq-skin') !== kind) el.setAttribute('data-qq-skin', kind);
            }
        } catch (e) { warn(e); }
    }

    let timer = null;
    function schedule() {
        if (timer) return;
        timer = setTimeout(() => { timer = null; try { paint(); } catch (e) { warn(e); } }, THROTTLE_MS);
    }
    function watchChat() {
        try {
            if (window.__qqBubbleMarketObserver) return;
            const obs = new MutationObserver(schedule);
            obs.observe(document.body, { childList: true, subtree: true });
            window.__qqBubbleMarketObserver = obs;
            paint();
        } catch (e) { warn(e); }
    }

    // ---------------- 设置页里的「气泡商城」面板 ----------------
    const looksLikeSettings = () => {
        try {
            // 聊天窗口也带「设置」字样，先把它排除掉：聊天页一定有消息列表容器。
            if (document.querySelector('.msg-content-container, .ml-list, [class*="chat-msg"]')) return false;
            const text = (document.body && document.body.innerText || '').slice(0, 4000);
            if (!/设置/.test(text)) return false;
            return /调色盘|聊天背景|气泡|外观|个性化/.test(text);
        } catch (e) { return false; }
    };

    const CSS = `
#${BTN_ID}{position:fixed;right:18px;bottom:18px;z-index:2147483000;padding:8px 14px;border-radius:999px;
 background:rgba(30,32,38,.92);color:#e8f6ff;border:1px solid rgba(120,200,255,.45);font-size:13px;cursor:pointer;
 box-shadow:0 6px 20px rgba(0,0,0,.45);backdrop-filter:blur(6px)}
#${BTN_ID}:hover{background:rgba(40,44,54,.96)}
#${PANEL_ID}{position:fixed;inset:0;z-index:2147483001;background:rgba(8,10,14,.62);display:flex;align-items:center;justify-content:center}
#${PANEL_ID} .qqb-card{background:#1b1e26;border:1px solid #2c3240;border-radius:14px;width:min(760px,92vw);max-height:80vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.55)}
#${PANEL_ID} .qqb-head{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid #262c38;color:#e6ecf5;font-size:14px}
#${PANEL_ID} .qqb-head b{font-weight:600}
#${PANEL_ID} .qqb-close{margin-left:auto;cursor:pointer;color:#8fa0b8;font-size:18px;line-height:1}
#${PANEL_ID} .qqb-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;padding:14px 16px;overflow:auto}
#${PANEL_ID} .qqb-item{border:1px solid #2a3040;border-radius:10px;padding:10px;background:#171a21;cursor:pointer;color:#dfe7f2}
#${PANEL_ID} .qqb-item:hover{border-color:#4a90ff}
#${PANEL_ID} .qqb-item[data-on="1"]{border-color:#4a90ff;box-shadow:0 0 0 1px #4a90ff inset}
#${PANEL_ID} .qqb-name{font-size:13px;margin-bottom:8px;display:flex;justify-content:space-between;gap:6px}
#${PANEL_ID} .qqb-tag{font-size:11px;color:#8fa0b8}
#${PANEL_ID} .qqb-demo{display:flex;flex-direction:column;gap:6px;margin:6px 0}
#${PANEL_ID} .qqb-b{height:22px;border-radius:10px;width:70%}
#${PANEL_ID} .qqb-b.self{margin-left:auto}
#${PANEL_ID} .qqb-desc{font-size:11px;color:#8fa0b8;line-height:1.4;min-height:28px}
`;

    function ensureStyle() {
        if (document.getElementById('qqb-style')) return;
        const s = document.createElement('style');
        s.id = 'qqb-style';
        s.textContent = CSS;
        (document.head || document.documentElement).appendChild(s);
    }

    function bubbleCss(skin) {
        const line = kind => {
            const s = skins.find(x => x.id === kind);
            return s ? '' : '';
        };
        return '';
    }

    // 切换先把本地样式换掉（一定能生效），再把选择告诉主进程落盘（失败也不影响观感）。
    function applyLocal(id) {
        try {
            const map = cfg.cssMap || {};
            const css = map[id] || (cfg.skin === id ? cfg.css : '');
            if (!css) return false;
            cfg.skin = id;
            cfg.css = css;
            const style = document.getElementById(STYLE_ID);
            if (style) style.textContent = css;
            const root = document.documentElement;
            if (root.dataset) root.dataset.qqBubbleSkin = id;
            else root.setAttribute('data-qq-bubble-skin', id);
            paint();
            return true;
        } catch (e) { warn(e); return false; }
    }
    async function persist(id) {
        try { await fetch('qqbubble://apply/' + encodeURIComponent(id), { cache: 'no-store' }); }
        catch (e) { /* 协议不可用就算了，本地已经生效 */ }
    }
    let channel = null;
    try { channel = new BroadcastChannel('qqbubble'); } catch (e) { channel = null; }
    if (channel) {
        try {
            channel.onmessage = ev => {
                const msg = ev && ev.data;
                if (msg && msg.type === 'apply' && msg.id && msg.id !== cfg.skin) applyLocal(msg.id);
            };
        } catch (e) { warn(e); }
    }

    function apply(id) {
        const ok = applyLocal(id);
        if (!ok) return false;
        try { if (channel) channel.postMessage({ type: 'apply', id }); } catch (e) { warn(e); }
        persist(id);
        return true;
    }

    function updateCfg(data) {
        if (!data || !Array.isArray(data.skins)) return;
        cfg.list = data.skins;
        cfg.skin = data.current;
        const cur = data.skins.find(s => s.id === data.current);
        if (cur) cfg.css = buildCss(cur);
        const style = document.getElementById(STYLE_ID);
        if (style) style.textContent = cfg.css || '';
        try { document.documentElement.dataset.qqBubbleSkin = data.current; } catch (e) {}
    }

    // 面板里也要能画预览，所以前端自己也会把 skin 编译成同样的作用域 CSS。
    function buildCss(skin) {
        const scope = 'html[data-qq-bubble-skin="' + skin.id + '"] ';
        const out = [];
        for (const kind of ['self', 'other']) {
            const side = skin[kind] || {};
            const d = [];
            if (side.background) d.push('background:' + side.background + '!important');
            if (side.color) d.push('color:' + side.color + '!important');
            if (side.radius) d.push('border-radius:' + side.radius + '!important');
            if (side.border) d.push('border:' + side.border + '!important');
            if (side.shadow) d.push('box-shadow:' + side.shadow + '!important');
            if (side.padding) d.push('padding:' + side.padding + '!important');
            if (!d.length) continue;
            out.push(scope + SEL + '[data-qq-skin="' + kind + '"]{' + d.join(';') + '}');
            if (side.color) out.push(scope + SEL + '[data-qq-skin="' + kind + '"] *{color:inherit!important}');
        }
        return out.join('\n');
    }

    function demo(el, side) {
        const s = side || {};
        if (s.background) el.style.background = s.background;
        if (s.border) el.style.border = s.border;
        if (s.radius) el.style.borderRadius = s.radius;
        return el;
    }

    function openPanel() {
        if (document.getElementById(PANEL_ID)) return;
        ensureStyle();
        const wrap = document.createElement('div');
        wrap.id = PANEL_ID;
        wrap.innerHTML = '<div class="qqb-card"><div class="qqb-head">气泡商城 <span class="qqb-tag">当前：' +
            (cfg.skin || '默认') + '</span><span class="qqb-close">×</span></div><div class="qqb-grid"></div></div>';
        const grid = wrap.querySelector('.qqb-grid');
        for (const skin of skins) {
            const item = document.createElement('div');
            item.className = 'qqb-item';
            if (skin.id === cfg.skin) item.dataset.on = '1';
            const name = document.createElement('div');
            name.className = 'qqb-name';
            name.innerHTML = '<span>' + (skin.name || skin.id) + '</span><span class="qqb-tag">' + (skin.category || '') + '</span>';
            const demoBox = document.createElement('div');
            demoBox.className = 'qqb-demo';
            const a = document.createElement('div'); a.className = 'qqb-b self';
            const b = document.createElement('div'); b.className = 'qqb-b other';
            // 预览用内联样式，拿不到完整皮肤时退回当前 cfg.css 里的颜色
            demo(a, skin.self); demo(b, skin.other);
            demoBox.appendChild(a); demoBox.appendChild(b);
            const desc = document.createElement('div');
            desc.className = 'qqb-desc';
            desc.textContent = skin.description || '';
            item.appendChild(name); item.appendChild(demoBox); item.appendChild(desc);
            item.addEventListener('click', async () => {
                const ok = apply(skin.id);
                if (!ok) return;
                for (const n of grid.children) delete n.dataset.on;
                item.dataset.on = '1';
                const head = wrap.querySelector('.qqb-head .qqb-tag');
                if (head) head.textContent = '当前：' + (skin.name || skin.id);
            });
            grid.appendChild(item);
        }
        wrap.addEventListener('click', ev => { if (ev.target === wrap || ev.target.className === 'qqb-close') closePanel(); });
        document.body.appendChild(wrap);
        document.addEventListener('keydown', escClose, true);
    }
    function closePanel() {
        const el = document.getElementById(PANEL_ID);
        if (el) el.remove();
        document.removeEventListener('keydown', escClose, true);
    }
    function escClose(ev) { if (ev.key === 'Escape') closePanel(); }

    function mountButton() {
        try {
            if (document.getElementById(BTN_ID)) return;
            if (!looksLikeSettings()) return;
            ensureStyle();
            const btn = document.createElement('button');
            btn.id = BTN_ID;
            btn.textContent = '气泡商城';
            btn.addEventListener('click', openPanel);
            document.body.appendChild(btn);
        } catch (e) { warn(e); }
    }

    // 设置页可能是晚一步渲染出来的，隔一会儿再试几次。
    let boots = 0;
    function boot() {
        watchChat();
        mountButton();
        if (++boots < 20) setTimeout(boot, 1500);
    }
    try { boot(); } catch (e) { warn(e); }
})();
