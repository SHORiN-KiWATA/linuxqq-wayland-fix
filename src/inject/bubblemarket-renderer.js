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

    // 脚本会被反复注入，window 上的配置每次都是新对象：用的时候现取，别把旧引用捂在闭包里。
    function currentCfg() {
        try { return (typeof window !== 'undefined' && window.__qqBubbleMarketConfig) || {}; } catch (e) { return {}; }
    }
    const cfg = currentCfg();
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
            // 每次现取：重复注入后闭包里那份 cfg 已经过期了
            const conf = currentCfg();
            const root = document.documentElement;
            if (conf.skin) {
                if (root.dataset) root.dataset.qqBubbleSkin = conf.skin;
                else root.setAttribute('data-qq-bubble-skin', conf.skin);
            }
            let style = document.getElementById(STYLE_ID);
            if (!style) { style = document.createElement('style'); style.id = STYLE_ID; (document.head || root).appendChild(style); }
            if (style.textContent !== (conf.css || '')) style.textContent = conf.css || '';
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
    let myObserver = null;
    function watchChat() {
        try {
            if (myObserver) return;   // 本份脚本已经在盯了，别自己重开
            // 重复注入时旧脚本的 observer 还挂在 body 上，先断开：否则两份闭包会各拿各的旧 cfg 打架
            const old = window.__qqBubbleMarketObserver;
            if (old) { try { old.disconnect(); } catch (e) {} }
            const obs = new MutationObserver(schedule);
            // class 变化也得盯：QQ 复用节点时只换 class 不增删子节点，只看 childList 会漏掉
            obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
            myObserver = obs;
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
            const conf = currentCfg();
            const map = conf.cssMap || {};
            // 空 CSS（皮肤本身没填任何样式）也是合法皮肤：只要 id 在下发名单里就允许切换，
            // 只更新 data 属性并应用空样式，不能因为 css 为空就拒绝（以前这里直接 return false）。
            // 名单以 cssMap 的键为准，再兜底查 list：万一某次 payload 只带了当前皮肤（见主进程 payloadFor），
            // 面板点别的皮肤也不该被误判成“不存在的皮肤”。
            const known = Object.prototype.hasOwnProperty.call(map, id) || conf.skin === id ||
                (Array.isArray(conf.list) && conf.list.some(s => s && s.id === id));
            if (!known) return false;
            const css = map[id] || (conf.skin === id ? conf.css : '');
            conf.skin = id;      // 写回 window 上那份，paint() 每次现取才能看到
            conf.css = css;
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

    // 协议请求要带主进程下发的令牌：自定义协议的 fetch 没有 Referer/Origin，主进程只能靠 ?t= 认来源。
    function protocolUrl(path) {
        const token = currentCfg().token || '';
        return 'qqbubble://' + path + (token ? '?t=' + encodeURIComponent(token) : '');
    }

    // 落盘失败不能静默：主进程现在带 CORS 头回状态码，这里检查响应并把失败原样打出来，
    // 日志里能直接看出是哪个皮肤、什么 HTTP 状态、主进程报了什么错，而不是只剩一句网络异常。
    async function persist(id) {
        try {
            const res = await fetch(protocolUrl('apply/' + encodeURIComponent(id)), { cache: 'no-store' });
            let body = null;
            try { body = await res.json(); } catch (e) { /* 响应体不是 JSON 也按失败处理，看下面的状态码 */ }
            if (!res.ok || !body || body.ok !== true) {
                console.log(TAG, '落盘失败: 皮肤=' + id + ' HTTP=' + res.status + ' ' +
                    ((body && body.error) || res.statusText || '无响应体'));
                return false;
            }
            return true;
        } catch (e) {
            console.log(TAG, '落盘请求失败: 皮肤=' + id + ' ' + (e && e.message || e));
            warn(e);
            return false;
        }
    }

    function apply(id) {
        const ok = applyLocal(id);
        if (!ok) return false;
        // localStorage 只作回显记录：状态单一真相源是主进程下发的 cfg.skin，不拿它反向驱动本地状态。
        // 落盘成功才写回显：失败时保留主进程上次确认过的皮肤，避免本地缓存又变成一个“当前状态”。
        persist(id).then(done => {
            if (!done) return;
            try { localStorage.setItem(LS_KEY, id); } catch (e) { warn(e); }
        });
        return true;
    }

    // 跨窗口同步走主进程 broadcast（重新下发 cfg 并注入），不再听 storage 事件：
    // 否则别的窗口写一次 localStorage 就能把本窗口的本地状态带走，又多出一个真相源。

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
                // 名字/分类都来自 skin.json（用户自己能写），只走 textContent，绝不拼 innerHTML
                const nameText = document.createElement('span');
                nameText.textContent = skin.name || skin.id;
                const tag = document.createElement('span');
                tag.className = 'qqb-tag';
                tag.textContent = skin.category || '';
                const onMark = document.createElement('span');
                onMark.className = 'qqb-on';
                onMark.textContent = skin.id === cfg.skin ? '使用中' : '';
                name.appendChild(nameText); name.appendChild(tag); name.appendChild(onMark);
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
                    console.log(TAG, '点击皮肤 ' + skin.id + ' cssMap有=' + !!(currentCfg().cssMap && currentCfg().cssMap[skin.id]));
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

            // 进入面板前先快照每个子节点原来的 display，退出时逐个还原：以前统一写 '' 会把
            // 原本该是 none 的节点错误地露出来。已有快照时别覆盖（重复点导航项会把原值冲成 none）。
            const savedDisplays = new Map();
            function snapshotDisplays() {
                for (const el of main.children) {
                    if (el === page) continue;
                    if (!savedDisplays.has(el)) savedDisplays.set(el, el.style.display || '');
                }
            }
            function restoreDisplays() {
                // 只还原快照里有的节点：面板开着的时候 QQ 可能又插了新节点，那些节点的 display
                // 归 QQ 自己管，统一写 '' 反而会把本该隐藏的新节点露出来（快照本身就是唯一依据）。
                for (const [el, display] of savedDisplays) {
                    try { el.style.display = display; } catch (e) { warn(e); }
                }
                savedDisplays.clear();
            }
            const restore = () => {
                page.style.display = 'none';
                restoreDisplays();
                navItem.classList.remove('nav-item-active');
            };
            navItem.addEventListener('click', ev => {
                ev.stopPropagation();
                for (const item of nav.querySelectorAll('.nav-item')) item.classList.remove('nav-item-active');
                navItem.classList.add('nav-item-active');
                snapshotDisplays();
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
    // 注入末尾不再读 localStorage 覆盖主进程下发的 cfg.skin：状态单一真相源是主进程的 cfg。
    // localStorage 只做回显——把当前 cfg.skin 写回去留痕，绝不反向拿它当切换依据。
    try { if (currentCfg().skin) localStorage.setItem(LS_KEY, currentCfg().skin); } catch (e) { /* 回显失败不影响主流程 */ }
    // boot 全局单例：脚本会被反复注入，没守卫时每次注入都多起一条重试链、还多注册一对 hashchange/popstate。
    // 已经启动过就只补一次 watchChat/mountPage，不再新起循环，也不再重复注册监听。
    try {
        if (window.__qqBootStarted) {
            watchChat();
            mountPage();
        } else {
            window.__qqBootStarted = true;
            window.addEventListener('hashchange', () => { boots = 0; mountPage(); });
            window.addEventListener('popstate', () => { boots = 0; mountPage(); });
            boot();
        }
    } catch (e) { warn(e); }
})();
