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
    const LS_KEY = 'qqbubble.current';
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

    // ---------------- 外观页里的「气泡」分区（做成调色盘的一部分，不再用悬浮按钮） ----------------
    const isAppearancePage = () => {
        try {
            if (!/setting/.test(location.hash || '')) return false;
            if (!/appearance/.test(location.hash || '')) return false;
            return !!document.querySelector('.setting-main__content');
        } catch (e) { return false; }
    };

    const CSS = `
.qqb-page{padding:26px 30px 40px;box-sizing:border-box;max-width:100%;overflow:auto;height:100%}
.qqb-title{font-size:15px;font-weight:600;margin:0 0 4px;color:inherit}
.qqb-sub{font-size:12px;opacity:.6;margin:0 0 18px;color:inherit}
.qqb-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;max-width:760px}
.qqb-item{border:1px solid rgba(128,140,160,.22);border-radius:12px;padding:12px 12px 10px;cursor:pointer;color:inherit;
 background:rgba(128,140,160,.05);box-sizing:border-box;transition:border-color .12s,background .12s}
.qqb-item:hover{border-color:rgba(90,150,255,.5);background:rgba(128,140,160,.09)}
.qqb-item[data-on="1"]{border-color:#4a90ff;box-shadow:0 0 0 1px #4a90ff inset}
.qqb-name{font-size:13px;display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.qqb-tag{font-size:11px;opacity:.5;text-transform:lowercase}
.qqb-on{font-size:11px;color:#4a90ff;margin-left:6px}
.qqb-demo{display:flex;flex-direction:column;gap:8px;margin-bottom:10px;min-height:50px;justify-content:center}
.qqb-b{height:18px;border-radius:9px;width:78%;box-sizing:border-box}
.qqb-b.self{margin-left:auto}
.qqb-desc{font-size:11px;opacity:.55;line-height:1.45;min-height:30px}
#qqb-nav{position:relative}
#qqb-nav::before{content:"";display:inline-block;width:22px;height:1px}
`;

    function ensureStyle() {
        if (document.getElementById('qqb-style')) return;
        const st = document.createElement('style');
        st.id = 'qqb-style';
        st.textContent = CSS;
        (document.head || document.documentElement).appendChild(st);
    }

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
        const s2 = side || {};
        if (s2.background) el.style.background = s2.background;
        if (s2.border) el.style.border = s2.border;
        if (s2.radius) el.style.borderRadius = s2.radius;
        return el;
    }

    // 切换：先在本地把样式换掉（一定生效），再广播给其它窗口并尝试让主进程落盘。
    function applyLocal(id) {
        try {
            const map = cfg.cssMap || {};
            const css = map[id] || (cfg.skin === id ? cfg.css : '');
            if (!css) return false;
            cfg.skin = id;
            cfg.css = css;
            let style = document.getElementById(STYLE_ID);
            if (!style) { style = document.createElement('style'); style.id = STYLE_ID; (document.head || document.documentElement).appendChild(style); }
            style.textContent = css;
            const root = document.documentElement;
            if (root.dataset) root.dataset.qqBubbleSkin = id;
            else root.setAttribute('data-qq-bubble-skin', id);
            paint();
            return true;
        } catch (e) { warn(e); return false; }
    }

    async function persist(id) {
        try { await fetch('qqbubble://apply/' + encodeURIComponent(id), { cache: 'no-store' }); }
        catch (e) { warn(e); }
    }

    function apply(id) {
        const ok = applyLocal(id);
        if (!ok) return false;
        try { localStorage.setItem(LS_KEY, id); } catch (e) { warn(e); }
        persist(id);
        return true;
    }

    try {
        window.addEventListener('storage', ev => {
            if (ev && ev.key === LS_KEY && ev.newValue && ev.newValue !== cfg.skin) applyLocal(ev.newValue);
        });
    } catch (e) { warn(e); }

    function mountPage() {
        try {
            const nav = document.querySelector('.nav-bar');
            const main = document.querySelector('.setting-main');
            if (!nav || !main) {
                if (!window.__qqbNoNav) { window.__qqbNoNav = 1; console.log(TAG, 'mountPage: 还没有 nav-bar/main，url=' + location.href.slice(0, 90)); }
                return;
            }
            if (!window.__qqbMounted) { window.__qqbMounted = 1; console.log(TAG, 'mountPage: 找到 nav-bar，nav-item 数=' + nav.querySelectorAll('.nav-item').length); }
            if (nav.querySelector('#qqb-nav')) return;
            // 插入到「关于QQ」上面
            let anchor = null;
            for (const item of nav.querySelectorAll('.nav-item'))
                if (/关于\s*QQ/i.test(item.textContent || '')) { anchor = item; break; }
            let navItem;
            if (anchor) {
                navItem = anchor.cloneNode(true);
                navItem.classList.remove('nav-item-active');
                // 只换文字，保留原来的图标/内边距结构
                let replaced = false;
                for (const node of navItem.childNodes) {
                    if (node.nodeType === 3 && (node.nodeValue || '').trim()) { node.nodeValue = '气泡'; replaced = true; break; }
                }
                if (!replaced) {
                    for (const el of navItem.querySelectorAll('*')) {
                        if (el.children.length === 0 && (el.textContent || '').trim()) { el.textContent = '气泡'; replaced = true; break; }
                    }
                }
                if (!replaced) navItem.textContent = '气泡';
            } else {
                navItem = document.createElement('div');
                navItem.className = 'nav-item appearance';
                navItem.textContent = '气泡';
            }
            navItem.id = 'qqb-nav';
            if (anchor) nav.insertBefore(navItem, anchor); else nav.appendChild(navItem);
            console.log(TAG, 'mountPage: 已插入导航项，anchor=' + (anchor ? (anchor.textContent || '').trim() : 'none'));
            ensureStyle();

            const page = document.createElement('div');
            page.id = 'qqb-page';
            page.className = 'qqb-page';
            page.style.display = 'none';

            const t = document.createElement('div');
            t.className = 'qqb-title';
            t.textContent = '聊天气泡';
            const sub = document.createElement('div');
            sub.className = 'qqb-sub';
            sub.textContent = '本机生效，对方看到的仍是默认气泡';
            const grid = document.createElement('div');
            grid.className = 'qqb-grid';
            for (const skin of skins) {
                const item = document.createElement('div');
                item.className = 'qqb-item';
                if (skin.id === cfg.skin) item.dataset.on = '1';
                const name = document.createElement('div');
                name.className = 'qqb-name';
                name.innerHTML = '<span>' + (skin.name || skin.id) + '</span><span class="qqb-tag">' + (skin.category || '') +
                    '</span><span class="qqb-on">' + (skin.id === cfg.skin ? '使用中' : '') + '</span>';
                const box = document.createElement('div');
                box.className = 'qqb-demo';
                const a = document.createElement('div'); a.className = 'qqb-b self';
                const b = document.createElement('div'); b.className = 'qqb-b other';
                demo(a, skin.self); demo(b, skin.other);
                box.appendChild(a); box.appendChild(b);
                const desc = document.createElement('div');
                desc.className = 'qqb-desc';
                desc.textContent = skin.description || '';
                item.appendChild(name); item.appendChild(box); item.appendChild(desc);
                item.addEventListener('click', () => {
                    console.log(TAG, '点击皮肤 ' + skin.id + ' cssMap有=' + !!(cfg.cssMap && cfg.cssMap[skin.id]));
                    if (!apply(skin.id)) return;
                    for (const n of grid.children) {
                        delete n.dataset.on;
                        const mark = n.querySelector('.qqb-on');
                        if (mark) mark.textContent = '';
                    }
                    item.dataset.on = '1';
                    const mark = item.querySelector('.qqb-on');
                    if (mark) mark.textContent = '使用中';
                });
                grid.appendChild(item);
            }
            page.appendChild(t); page.appendChild(sub); page.appendChild(grid);
            main.appendChild(page);

            const restore = () => {
                page.style.display = 'none';
                for (const el of main.children) if (el !== page) el.style.display = '';
                navItem.classList.remove('nav-item-active');
            };
            navItem.addEventListener('click', ev => {
                ev.stopPropagation();
                for (const item of nav.querySelectorAll('.nav-item')) item.classList.remove('nav-item-active');
                navItem.classList.add('nav-item-active');
                for (const el of main.children) if (el !== page) el.style.display = 'none';
                page.style.display = 'block';
            });
            // 点别的分类时把我们藏起来
            for (const item of nav.querySelectorAll('.nav-item')) {
                if (item === navItem) continue;
                item.addEventListener('click', restore, true);
            }
        } catch (e) { warn(e); }
    }

    // 设置页可能是晚一步渲染出来的，隔一会儿再试几次。
    let boots = 0;
    function boot() {
        watchChat();
        mountPage();
        // 设置窗是 SPA：同一页面先落在 #/blank，用户点开设置才换路由，所以要多盯一会儿
        if (++boots < 400) setTimeout(boot, 1500);
    }
    try {
        window.addEventListener('hashchange', () => { boots = 0; mountPage(); });
        window.addEventListener('popstate', () => { boots = 0; mountPage(); });
    } catch (e) { warn(e); }
    try {
        const saved = localStorage.getItem(LS_KEY);
        if (saved && cfg.cssMap && cfg.cssMap[saved]) applyLocal(saved);
    } catch (e) { warn(e); }
    try { boot(); } catch (e) { warn(e); }
})();
