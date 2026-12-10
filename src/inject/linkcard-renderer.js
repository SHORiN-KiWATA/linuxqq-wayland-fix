// 链接卡片（渲染层）：聊天里出现的 http(s) 链接，抓元数据后在气泡下面补一张卡片。
// 不改原文、不动 class 名，只在带 .text-element 的消息里追加一个自己的节点；同一条消息只做一次。
(() => {
    'use strict';

    const TAG = '[qq-linkcard]';
    const SEL = '.msg-content-container';
    const CARD_ATTR = 'data-qq-linkcard';
    const URL_RE = /https?:\/\/[^\s<>"'）】]+/g;
    const SKIP = ['--pic', '--file', '--ptt', '--video', '--audio', '--voice', 'ark-element', 'markdown-element',
        'personalization-bubble', 'qq-fc-card'];
    const done = new WeakSet();
    let seq = 0;
    const cfg = (typeof window !== 'undefined' && window.__qqLinkCardConfig) || {};
    let warned = false;
    const warn = e => { if (!warned) { warned = true; try { console.log(TAG, '异常:', e && e.message || e); } catch (x) {} } };

    const cls = el => { try { return typeof el.className === 'string' ? el.className : ''; } catch (e) { return ''; } };

    function css() {
        if (document.getElementById('qq-linkcard-style')) return;
        const st = document.createElement('style');
        st.id = 'qq-linkcard-style';
        st.textContent = `
.qq-lc{display:flex;gap:10px;align-items:flex-start;margin-top:8px;padding:10px 12px;border-radius:10px;
 border:1px solid rgba(128,140,160,.28);background:rgba(128,140,160,.10);cursor:pointer;max-width:420px;text-decoration:none}
.qq-lc:hover{background:rgba(128,140,160,.18)}
.qq-lc__icon{width:32px;height:32px;border-radius:7px;flex:0 0 32px;object-fit:cover;background:rgba(128,140,160,.2)}
.qq-lc__icon--text{display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:600;opacity:.85}
.qq-lc__body{min-width:0;flex:1}
.qq-lc__title{font-size:13px;font-weight:600;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-lc__desc{font-size:12px;opacity:.66;line-height:1.4;margin-top:3px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.qq-lc__site{font-size:11px;opacity:.5;margin-top:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 默认保留 QQ 自带的链接预览；设置 QQ_LINKCARD_HIDE_NATIVE=1 才隐藏原生卡片本体（只隐藏 .link-info，不动正文链接） */
html[data-qq-linkcard-native="off"] .msg-content-container [class*="link-card"]:not([data-qq-linkcard]),
html[data-qq-linkcard-native="off"] .msg-content-container [class*="linkCard"]:not([data-qq-linkcard]),
html[data-qq-linkcard-native="off"] .msg-content-container [class*="link-preview"]:not([data-qq-linkcard]),
html[data-qq-linkcard-native="off"] .msg-content-container [class*="linkPreview"]:not([data-qq-linkcard]),
html[data-qq-linkcard-native="off"] .msg-content-container [class*="webcard"]:not([data-qq-linkcard]),
html[data-qq-linkcard-native="off"] .msg-content-container [class*="web-card"]:not([data-qq-linkcard]),
html[data-qq-linkcard-native="off"] .msg-content-container [class*="url-card"]:not([data-qq-linkcard]),
html[data-qq-linkcard-native="off"] .msg-content-container [class*="urlCard"]:not([data-qq-linkcard]){display:none!important}
/* 真正的原生链接预览：text-element 里的 .link-info（.link-info__area 是内层框） */
html[data-qq-linkcard-native="off"] .msg-content-container .link-info,
html[data-qq-linkcard-native="off"] .msg-content-container .link-info__area{display:none!important}
`;
        (document.head || document.documentElement).appendChild(st);
    }

    function textOf(el) {
        try { return (el.innerText || el.textContent || '').trim(); } catch (e) { return ''; }
    }

    function skipped(el) {
        for (const n of el.querySelectorAll('*')) {
            const t = cls(n).toLowerCase();
            if (!t) continue;
            for (const m of SKIP) if (t.indexOf(m) >= 0) return true;
        }
        return false;
    }

    async function buildCard(url) {
        const card = document.createElement('a');
        card.className = 'qq-lc';
        card.setAttribute(CARD_ATTR, url);
        card.href = '#';
        const icon = document.createElement('img');
        icon.className = 'qq-lc__icon';
        icon.alt = '';
        const body = document.createElement('div');
        body.className = 'qq-lc__body';
        const title = document.createElement('div');
        title.className = 'qq-lc__title';
        const desc = document.createElement('div');
        desc.className = 'qq-lc__desc';
        const site = document.createElement('div');
        site.className = 'qq-lc__site';
        body.appendChild(title); body.appendChild(desc); body.appendChild(site);
        card.appendChild(icon); card.appendChild(body);

        let host = '';
        try { host = new URL(url).hostname; } catch (e) { host = url; }
        title.textContent = host;
        site.textContent = host;

        card.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            try {
                if (window.__qqLinkCard && typeof window.__qqLinkCard.open === 'function') window.__qqLinkCard.open(url);
                else console.log('[qq-linkcard-open] ' + url);
            } catch (e) { warn(e); }
        });

        function fallbackIcon() {
            // 抓不到图标就用域名首字母画一个方块，别留白框
            try {
                const ch = (host.replace(/^www\./, '')[0] || '?').toUpperCase();
                const span = document.createElement('div');
                span.className = 'qq-lc__icon qq-lc__icon--text';
                span.textContent = ch;
                if (icon.parentNode) icon.parentNode.replaceChild(span, icon);
            } catch (e) { warn(e); }
        }

        // 主进程抓好元数据后会回调这个函数（走 console 桥，绕开 app:// 页面的 CSP）
        const deliver = data => {
            try {
                if (!data) return;
                title.textContent = data.title || host;
                desc.textContent = data.desc || '';
                site.textContent = data.site || host;
                if (data.iconData) icon.src = data.iconData;
                else fallbackIcon();
                card.title = data.title || url;
                if (!data.desc) desc.style.display = 'none';
            } catch (e) { warn(e); }
        };
        window.__qqLinkCardDeliver = window.__qqLinkCardDeliver || ((token, d) => {
            const hit = (window.__qqLinkCardWait || {})[token];
            if (hit) { hit(d); delete window.__qqLinkCardWait[token]; }
        });
        const token = 'lc' + (++seq) + '-' + Math.random().toString(36).slice(2, 8);
        (window.__qqLinkCardWait = window.__qqLinkCardWait || {})[token] = deliver;
        // 优先走 preload 暴露的 ipc 桥；没有桥（旧版没挂上）才退回 console 信令
        if (window.__qqLinkCard && typeof window.__qqLinkCard.request === 'function') {
            window.__qqLinkCard.request(token, url);
            if (!window.__qqLinkCardBound && typeof window.__qqLinkCard.onData === 'function') {
                window.__qqLinkCardBound = true;
                window.__qqLinkCard.onData((tok, data) => {
                    const hit = (window.__qqLinkCardWait || {})[tok];
                    if (hit) { hit(data); delete window.__qqLinkCardWait[tok]; }
                });
            }
        } else {
            try { console.log('[qq-linkcard-req] ' + token + ' ' + url); } catch (e) { warn(e); }
        }
        // 十秒还没回来就先用兜底图标，别一直空着
        setTimeout(() => { try { if (icon.isConnected && !icon.src) fallbackIcon(); } catch (e) {} }, 10000);
        if (!desc.textContent) desc.style.display = 'none';
        return card;
    }

    function scan() {
        try {
            css();
            for (const el of document.querySelectorAll(SEL)) {
                if (el.querySelector('[' + CARD_ATTR + ']')) continue;
                // QQ 自己偶尔会渲染链接预览，已经有的话就别重复堆一张
                if (el.querySelector('[class*="link-card"], [class*="linkCard"], [class*="link-preview"], .ark-element')) continue;
                if (skipped(el)) continue;
                if (cfg.verbose && !window.__qqLcLast) {
                    window.__qqLcLast = 1;
                    setTimeout(() => {
                        try {
                            const all = [...document.querySelectorAll('.msg-content-container')];
                            const tail = all.slice(-2);
                            tail.forEach((el, i) => {
                                const lines = [];
                                const walk = (n, d) => {
                                    if (!n || d > 4 || lines.length > 60) return;
                                    const c = cls(n);
                                    lines.push('  '.repeat(d) + n.tagName.toLowerCase() + (c ? '.' + c.slice(0, 80) : ''));
                                    for (const k of n.children) walk(k, d + 1);
                                };
                                walk(el, 0);
                                console.log(TAG, '末尾消息' + i + '\n' + lines.join('\n'));
                            });
                        } catch (e) { warn(e); }
                    }, 3000);
                }
                if (cfg.verbose && !window.__qqLcArks) {
                    window.__qqLcArks = 1;
                    setTimeout(() => {
                        try {
                            const attr = document.documentElement.getAttribute('data-qq-linkcard-native');
                            const list = [...document.querySelectorAll('.ark-msg-content-container, .ark-item-container')];
                            console.log(TAG, '诊断 attr=' + attr + ' ark数=' + list.length);
                            for (const n of list.slice(0, 3)) {
                                const cs = getComputedStyle(n);
                                console.log(TAG, 'ark ' + String(n.className).slice(0, 60) + ' display=' + cs.display + ' parent=' + String(n.parentElement && n.parentElement.className).slice(0, 40));
                            }
                        } catch (e) { warn(e); }
                    }, 3000);
                }
                if (cfg.verbose && window.__qqLcDumped !== el) {
                    window.__qqLcDumped = el;
                    try {
                        const lines = [];
                        const walk = (n, d) => {
                            if (!n || d > 3 || lines.length > 40) return;
                            const c = cls(n);
                            lines.push('  '.repeat(d) + n.tagName.toLowerCase() + (c ? '.' + c.slice(0, 70) : ''));
                            for (const k of n.children) walk(k, d + 1);
                        };
                        walk(el, 0);
                        console.log(TAG, '气泡结构\n' + lines.join('\n'));
                    } catch (e) { warn(e); }
                }
                const textEl = el.querySelector('.text-element');
                if (!textEl) continue;
                const text = textOf(textEl);
                if (!text) continue;
                const m = text.match(URL_RE);
                if (!m) continue;
                let url = m[0].replace(/[),.;]+$/, '');
                if (url.length < 8 || url.length > 800) continue;
                if (done.has(el)) continue;
                done.add(el);
                buildCard(url).then(card => {
                    try {
                        if (!document.contains(el)) return;
                        if (el.querySelector('[' + CARD_ATTR + ']')) return;
                        const host = el.querySelector('.message-content, .mix-message__inner') || el;
                        host.appendChild(card);
                    } catch (e) { warn(e); }
                }).catch(e => warn(e));
            }
        } catch (e) { warn(e); }
    }

    let timer = null;
    function schedule() {
        if (timer) return;
        timer = setTimeout(() => { timer = null; scan(); }, 250);
    }

    try {
        document.documentElement.setAttribute('data-qq-linkcard-native', cfg.keepNative ? 'on' : 'off');
        if (cfg.verbose) {
            const seen = new Set();
            for (const bubble of document.querySelectorAll(SEL)) {
                for (const el of bubble.querySelectorAll('[class]')) {
                    const c = cls(el);
                    if (!c || seen.has(c)) continue;
                    if (/link|card|preview|webcard/i.test(c)) { seen.add(c); console.log(TAG, '候选类名 ' + c.slice(0, 80)); }
                }
            }
        }
        if (!window.__qqLinkCardObserver) {
            const obs = new MutationObserver(schedule);
            obs.observe(document.body, { childList: true, subtree: true });
            window.__qqLinkCardObserver = obs;
        }
        scan();
    } catch (e) { warn(e); }
})();
