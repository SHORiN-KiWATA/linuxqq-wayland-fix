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
            try { console.log('[qq-linkcard-open] ' + url); } catch (e) { warn(e); }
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
        window.__qqLinkCardDeliver = window.__qqLinkCardDeliver || ((u, d) => {
            const hit = (window.__qqLinkCardWait || {})[u];
            if (hit) hit(d);
        });
        (window.__qqLinkCardWait = window.__qqLinkCardWait || {})[url] = deliver;
        try { console.log('[qq-linkcard-req] ' + url); } catch (e) { warn(e); }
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
        if (!window.__qqLinkCardObserver) {
            const obs = new MutationObserver(schedule);
            obs.observe(document.body, { childList: true, subtree: true });
            window.__qqLinkCardObserver = obs;
        }
        scan();
    } catch (e) { warn(e); }
})();
