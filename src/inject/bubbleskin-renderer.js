// 本地自绘聊天气泡皮肤（聊天窗口部分，由 bubbleskin.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//
// 只处理纯文本气泡：给 .msg-content-container 打 data-qq-skin="self" / "other"，
// 皮肤样式全部写在下面这张 <style> 里用属性选择器匹配，不改类名列表、不覆盖 QQ 自己的气泡 CSS 变量，
// 颜色改动只发生在带我们属性的气泡内部。Vue 会复用消息节点并整体改写类名，所以标记记在 data 属性上，
// MutationObserver 监听到消息列表变化后节流重扫，节点被复用给别的消息时重新核对。
// 第一版纯 CSS（渐变、圆角沿用 QQ、阴影、内描边），不加载任何外部图片或资源。
// 皮肤名和调试开关由主进程通过 window.__qqBubbleSkinConfig 传入，排查时用 window.__qqBubbleSkin。
(() => {
    'use strict';

    const TAG = '[qq-bubble-skin]';
    const SELECTOR = '.msg-content-container';
    const STYLE_ID = 'qq-bubble-skin-style';
    const THROTTLE_MS = 200;
    const SKIN_NAMES = ['aurora', 'paper', 'neon'];

    // 拿不准就不套：观察到的媒体/卡片类名子串，节点或其后代里只要出现任意一个就跳过。
    const SKIP_SUBSTRINGS = [
        '--pic', '--file', '--ptt', '--video', '--audio', '--voice',
        '--merge', '--forward', '--chat-record', '--record',
        'ark-element', 'markdown-element', 'personalization-bubble', 'qq-fc-card',
    ];

    const CSS = `
/* 本地气泡皮肤：只匹配我们标记的 data-qq-skin，文字颜色只在气泡内部跟随皮肤 */
html[data-qq-bubble-skin="aurora"] ${SELECTOR}[data-qq-skin="self"]{background:linear-gradient(135deg,#7b5cff 0%,#4059ff 55%,#2f9bff 100%)!important;color:#fff!important;box-shadow:0 2px 10px rgba(88,101,242,.35),inset 0 0 0 1px rgba(255,255,255,.18)!important;text-shadow:0 1px 2px rgba(0,0,0,.18)}
html[data-qq-bubble-skin="aurora"] ${SELECTOR}[data-qq-skin="self"] *{color:inherit!important}
html[data-qq-bubble-skin="aurora"] ${SELECTOR}[data-qq-skin="other"]{background:rgba(56,60,68,.92)!important;color:#f4f6fa!important;box-shadow:inset 0 0 0 1px rgba(255,255,255,.16)!important}
html[data-qq-bubble-skin="aurora"] ${SELECTOR}[data-qq-skin="other"] *{color:inherit!important}
html[data-qq-bubble-skin="paper"] ${SELECTOR}[data-qq-skin="self"]{background:linear-gradient(180deg,#fffaf0,#f6ead0)!important;color:#3d3425!important;box-shadow:inset 0 0 0 1px rgba(146,110,55,.22),0 1px 4px rgba(120,90,40,.16)!important}
html[data-qq-bubble-skin="paper"] ${SELECTOR}[data-qq-skin="self"] *{color:inherit!important}
html[data-qq-bubble-skin="paper"] ${SELECTOR}[data-qq-skin="other"]{background:rgba(238,241,243,.96)!important;color:#263238!important;box-shadow:inset 0 0 0 1px rgba(38,50,56,.10)!important}
html[data-qq-bubble-skin="paper"] ${SELECTOR}[data-qq-skin="other"] *{color:inherit!important}
html[data-qq-bubble-skin="neon"] ${SELECTOR}[data-qq-skin="self"]{background:linear-gradient(160deg,#073642,#04202b)!important;color:#a8f6ff!important;box-shadow:inset 0 0 0 1px #25e8ff,0 0 10px rgba(37,232,255,.55),0 0 24px rgba(37,232,255,.28)!important;text-shadow:0 0 6px rgba(37,232,255,.65)}
html[data-qq-bubble-skin="neon"] ${SELECTOR}[data-qq-skin="self"] *{color:inherit!important}
html[data-qq-bubble-skin="neon"] ${SELECTOR}[data-qq-skin="other"]{background:linear-gradient(160deg,#2b173f,#1d0f2e)!important;color:#eadcff!important;box-shadow:inset 0 0 0 1px rgba(196,141,255,.38)!important}
html[data-qq-bubble-skin="neon"] ${SELECTOR}[data-qq-skin="other"] *{color:inherit!important}
`;

    let errorLogged = false;
    function logOnce(error) {
        if (errorLogged) return;
        errorLogged = true;
        try { console.warn(TAG, '出现异常，已忽略（只打这一次）:', error && error.message || error); } catch { /* ignore */ }
    }

    function readConfig() {
        try {
            const raw = (typeof window !== 'undefined' && window.__qqBubbleSkinConfig) || {};
            const name = String(raw.skin || '').trim().toLowerCase();
            return { skin: SKIN_NAMES.includes(name) ? name : 'aurora', verbose: !!raw.verbose };
        } catch {
            return { skin: 'aurora', verbose: false };
        }
    }
    const config = readConfig();
    function verboseLog() {
        if (!config.verbose) return;
        try { console.log.apply(console, [TAG].concat(Array.prototype.slice.call(arguments))); } catch { /* ignore */ }
    }

    let currentSkin = config.skin;
    let enabled = true;
    let observer = null;
    let observing = false;
    let rafPending = false;
    let rafId = null;
    let timer = null;
    let lastScan = 0;

    // ---------- 节点特征读取（只读，不写类名） ----------
    function classText(el) {
        const parts = [];
        try {
            if (el && typeof el.className === 'string' && el.className) parts.push(el.className);
        } catch (error) { logOnce(error); }
        try {
            const list = el && el.classList;
            if (list && typeof list.forEach === 'function') list.forEach(token => parts.push(String(token)));
            else if (list && typeof list.length === 'number')
                for (let i = 0; i < list.length; i++) parts.push(String(list[i]));
        } catch (error) { logOnce(error); }
        return parts.join(' ');
    }

    function hasClass(el, name) {
        try {
            const list = el && el.classList;
            if (list && typeof list.contains === 'function') return !!list.contains(name);
        } catch (error) { logOnce(error); }
        try {
            return classText(el).split(/\s+/).indexOf(name) >= 0;
        } catch (error) { logOnce(error); return false; }
    }

    function descendants(el) {
        try {
            if (el && typeof el.querySelectorAll === 'function') {
                const list = el.querySelectorAll('*');
                return list ? Array.from(list) : [];
            }
        } catch (error) { logOnce(error); }
        try {
            const out = [];
            const stack = [];
            const kids = (el && (el.children || el.childNodes)) || [];
            for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
            while (stack.length) {
                const node = stack.pop();
                if (!node || (typeof node.nodeType === 'number' && node.nodeType !== 1)) continue;
                out.push(node);
                const children = node.children || node.childNodes || [];
                for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
            }
            return out;
        } catch (error) { logOnce(error); return []; }
    }

    function isSkipped(el, desc) {
        try {
            const nodes = [el].concat(desc);
            for (const node of nodes) {
                const text = classText(node).toLowerCase();
                if (!text) continue;
                for (const mark of SKIP_SUBSTRINGS)
                    if (text.indexOf(mark) >= 0) return true;
            }
        } catch (error) { logOnce(error); }
        return false;
    }

    function hasTextElement(desc) {
        try {
            return desc.some(node => classText(node).toLowerCase().split(/\s+/).indexOf('text-element') >= 0);
        } catch (error) { logOnce(error); return false; }
    }

    function classify(el) {
        try {
            if (!el) return null;
            const desc = descendants(el);
            if (isSkipped(el, desc)) return null;
            // 有子节点却找不到纯文本节点，拿不准就不套；极简节点（无后代）没有媒体证据时才放行。
            if (desc.length && !hasTextElement(desc)) return null;
            if (hasClass(el, 'container--self') || classText(el).indexOf('container--self') >= 0) return 'self';
            if (hasClass(el, 'container--others') || classText(el).indexOf('container--others') >= 0) return 'other';
            return null;
        } catch (error) { logOnce(error); return null; }
    }

    // ---------- 标记 data 属性（节点被 Vue 复用时靠它重新核对） ----------
    function setSkinMark(el, kind) {
        try {
            if (el && el.dataset) el.dataset.qqSkin = kind;
            else if (el && typeof el.setAttribute === 'function') el.setAttribute('data-qq-skin', kind);
        } catch (error) { logOnce(error); }
    }

    function clearSkinMark(el) {
        try {
            let cleared = false;
            if (el && el.dataset && 'qqSkin' in el.dataset) { delete el.dataset.qqSkin; cleared = true; }
            if (!cleared && el && typeof el.removeAttribute === 'function') el.removeAttribute('data-qq-skin');
        } catch (error) { logOnce(error); }
    }

    function applyTheme() {
        try {
            const root = document.documentElement;
            if (!root) return;
            if (enabled && currentSkin) {
                if (root.dataset) root.dataset.qqBubbleSkin = currentSkin;
                else if (typeof root.setAttribute === 'function') root.setAttribute('data-qq-bubble-skin', currentSkin);
            } else {
                if (root.dataset) delete root.dataset.qqBubbleSkin;
                if (typeof root.removeAttribute === 'function') root.removeAttribute('data-qq-bubble-skin');
            }
        } catch (error) { logOnce(error); }
    }

    function ensureStyle() {
        try {
            if (typeof document.getElementById === 'function' && document.getElementById(STYLE_ID)) return;
            const style = document.createElement('style');
            style.id = STYLE_ID;
            style.textContent = CSS;
            const host = document.head || document.documentElement;
            if (host && typeof host.appendChild === 'function') host.appendChild(style);
        } catch (error) { logOnce(error); }
    }

    function clearAllMarks() {
        try {
            const list = document.querySelectorAll('[data-qq-skin]');
            if (list) Array.from(list).forEach(el => { try { clearSkinMark(el); } catch (error) { logOnce(error); } });
        } catch (error) { logOnce(error); }
    }

    // ---------- 扫描与节流 ----------
    function update(el) {
        const kind = enabled ? classify(el) : null;
        if (kind) setSkinMark(el, kind);
        else clearSkinMark(el);
    }

    function scan() {
        if (!enabled) return;
        lastScan = Date.now();
        let list = null;
        try { list = document.querySelectorAll(SELECTOR); } catch (error) { logOnce(error); return; }
        if (!list) return;
        Array.from(list).forEach(el => {
            try { update(el); } catch (error) { logOnce(error); }
        });
    }

    function cancelPending() {
        try {
            if (timer !== null) { clearTimeout(timer); timer = null; }
            if (rafPending && rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        } catch (error) { logOnce(error); }
        rafPending = false;
        rafId = null;
    }

    function queueScan() {
        if (rafPending) return;
        rafPending = true;
        const run = () => {
            rafPending = false;
            rafId = null;
            try { scan(); } catch (error) { logOnce(error); }
        };
        try {
            if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(run);
            else run();
        } catch (error) { rafPending = false; logOnce(error); }
    }

    function schedule() {
        try {
            if (!enabled || timer !== null || rafPending) return;
            const wait = THROTTLE_MS - (Date.now() - lastScan);
            if (wait > 0) {
                timer = setTimeout(() => { timer = null; queueScan(); }, wait);
                return;
            }
            queueScan();
        } catch (error) { logOnce(error); }
    }

    function startObserver() {
        try {
            if (observer && observing) return;
            if (!observer) {
                if (typeof MutationObserver !== 'function') { verboseLog('当前环境没有 MutationObserver，跳过监听'); return; }
                observer = new MutationObserver(() => { try { schedule(); } catch (error) { logOnce(error); } });
            }
            const root = document.documentElement;
            if (root && typeof observer.observe === 'function') {
                observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
                observing = true;
            }
        } catch (error) { logOnce(error); }
    }

    function stopObserver() {
        try { if (observer && observing && typeof observer.disconnect === 'function') observer.disconnect(); }
        catch (error) { logOnce(error); }
        observing = false;
        cancelPending();
    }

    // ---------- 对外接口 ----------
    function status() {
        let marked = 0;
        try {
            const list = document.querySelectorAll('[data-qq-skin]');
            marked = list ? list.length : 0;
        } catch { /* ignore */ }
        return {
            enabled,
            skin: enabled ? currentSkin : null,
            name: enabled ? currentSkin : null,
            current: currentSkin,
            selected: currentSkin,
            skins: SKIN_NAMES.slice(),
            marked,
            verbose: config.verbose,
        };
    }

    function setSkin(name) {
        try {
            const normalized = String(name == null ? '' : name).trim().toLowerCase();
            if (SKIN_NAMES.indexOf(normalized) < 0) {
                verboseLog('未知皮肤，已忽略:', name);
                return status();
            }
            currentSkin = normalized;
            enabled = true;
            ensureStyle();
            applyTheme();
            startObserver();
            scan();
            verboseLog('已切换皮肤:', normalized);
        } catch (error) { logOnce(error); }
        return status();
    }

    function offSkin() {
        try {
            enabled = false;
            stopObserver();
            applyTheme();
            clearAllMarks();
            verboseLog('聊天气泡皮肤已关闭');
        } catch (error) { logOnce(error); }
        return status();
    }

    const api = { set: setSkin, off: offSkin, status };

    try {
        if (typeof window !== 'undefined' && window.__qqBubbleSkin) return;
        ensureStyle();
        applyTheme();
        if (typeof window !== 'undefined') window.__qqBubbleSkin = api;
        startObserver();
        scan();
        verboseLog('已加载，皮肤=', currentSkin);
    } catch (error) {
        logOnce(error);
        try { if (typeof window !== 'undefined' && !window.__qqBubbleSkin) window.__qqBubbleSkin = api; } catch { /* ignore */ }
    }
})();
