// 闪传卡片渲染层（主进程拉取版）。
//
// Linux QQ 把闪传消息降级成纯文本链接（qfile.qq.com/q/<code>）。这里用 MutationObserver
// 找到这种文本，在消息旁插入一张卡片；点击把 code 压进 __qqFlashcardClicks，主进程轮询
// 取走触发下载；主进程轮询 __qqFlashcardPoll 拿到待补全 code，查好元数据后调
// __qqFlashcardEnrich 回填标题/文件数。__qqFlashcardDebug 供主进程打印真实 DOM 结构。
(() => {
    if (window.__qqFlashcard) return;
    window.__qqFlashcard = true;

    const RE = /qfile\.qq\.com\/q\/([A-Za-z0-9_-]+)/;
    window.__qqFlashcardClicks = [];
    const done = new WeakSet();        // 已处理过的文本宿主，防重复/死循环
    const cardByCode = new Map();      // code -> 卡片元素
    const pending = new Set();         // 待主进程补元数据的 code

    function fmtSize(n) {
        n = Number(n) || 0;
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
        if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
        return n + ' B';
    }
    function fmtLeft(sec) {
        sec = Number(sec) || 0;
        if (sec <= 0) return '已过期';
        const d = Math.floor(sec / 86400);
        if (d >= 1) return `剩 ${d} 天`;
        const h = Math.floor(sec / 3600);
        if (h >= 1) return `剩 ${h} 小时`;
        return `剩 ${Math.max(1, Math.floor(sec / 60))} 分钟`;
    }

    function ensureStyle() {
        if (document.getElementById('qq-flashcard-style')) return;
        const st = document.createElement('style');
        st.id = 'qq-flashcard-style';
        st.textContent = `
.qq-fc-card{display:flex;gap:10px;align-items:center;margin:6px 0;padding:10px 12px;
  border:1px solid rgba(0,0,0,.08);border-radius:10px;background:#fff;max-width:430px;
  box-shadow:0 1px 3px rgba(0,0,0,.06);cursor:pointer}
.qq-fc-card:hover{background:#f7f9fc}
.qq-fc-ico{width:40px;height:40px;border-radius:8px;background:linear-gradient(135deg,#12b7f5,#0e8fe0);
  color:#fff;display:flex;align-items:center;justify-content:center;font-size:20px;flex:0 0 40px}
.qq-fc-body{flex:1;min-width:0}
.qq-fc-title{font-size:14px;font-weight:600;color:#181818;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-fc-sub{font-size:12px;color:#8a8f99;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-fc-btn{flex:0 0 auto;font-size:12px;color:#0e8fe0;border:1px solid #0e8fe0;border-radius:6px;padding:4px 10px}
`;
        document.head.appendChild(st);
    }

    function makeCard(code) {
        ensureStyle();
        const card = document.createElement('div');
        card.className = 'qq-fc-card';
        card.dataset.code = code;
        card.innerHTML =
            `<div class="qq-fc-ico">⚡</div>` +
            `<div class="qq-fc-body"><div class="qq-fc-title">QQ闪传</div>` +
            `<div class="qq-fc-sub">qfile.qq.com/q/${code} · 点击保存到本地</div></div>` +
            `<div class="qq-fc-btn">保存</div>`;
        card.addEventListener('click', () => {
            window.__qqFlashcardClicks.push(code);
            const btn = card.querySelector('.qq-fc-btn');
            if (btn) btn.textContent = '保存中…';
        });
        cardByCode.set(code, card);
        pending.add(code);
        return card;
    }

    function enrich(code, meta) {
        const card = cardByCode.get(code);
        if (!card || !meta) return;
        pending.delete(code);
        const title = card.querySelector('.qq-fc-title');
        const sub = card.querySelector('.qq-fc-sub');
        if (title) title.textContent = meta.title || 'QQ闪传';
        if (sub) {
            const parts = [];
            if (meta.sender) parts.push(meta.sender);
            if (meta.count) parts.push(meta.count + ' 个文件');
            if (meta.total) parts.push(fmtSize(meta.total));
            if (meta.left_time) parts.push(fmtLeft(meta.left_time));
            sub.textContent = parts.length ? parts.join(' · ') : 'qfile.qq.com/q/' + code;
        }
        const btn = card.querySelector('.qq-fc-btn');
        if (btn && btn.textContent === '保存中…') btn.textContent = '保存';
    }

    function collect() {
        if (!document.body) return [];
        const out = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            const m = node.nodeValue && node.nodeValue.match(RE);
            if (!m) continue;
            const host = node.parentElement;
            if (!host || done.has(host) || host.closest('.qq-fc-card')) continue;
            out.push({ code: m[1], host });
            if (out.length >= 20) break;
        }
        return out;
    }

    function scan() {
        for (const t of collect()) {
            done.add(t.host);
            // 上溯到消息气泡容器（最多 6 层），把卡片插在它后面
            let anchor = t.host;
            for (let i = 0; i < 6 && anchor.parentElement; i++) {
                const p = anchor.parentElement;
                if (p.className && /message|msg|bubble|content|text/i.test(String(p.className))) { anchor = p; break; }
                anchor = p;
            }
            if (anchor.parentElement && anchor.parentElement !== document.body)
                anchor.parentElement.insertBefore(makeCard(t.code), anchor.nextSibling);
        }
    }

    window.__qqFlashcardPoll = () => ({ clicks: window.__qqFlashcardClicks.splice(0), pending: [...pending] });
    window.__qqFlashcardEnrich = (list) => { for (const m of list || []) if (m && m.code) enrich(m.code, m); };

    // 供主进程打印真实 DOM 结构（校准插入位置用）
    window.__qqFlashcardDebug = () => {
        return collect().slice(0, 3).map(t => {
            const chain = [];
            let el = t.host;
            for (let i = 0; i < 10 && el; i++) {
                chain.push(el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).trim().split(/\s+/).slice(0, 3).join('.') : ''));
                el = el.parentElement;
            }
            return { code: t.code, text: (t.host.textContent || '').trim().slice(0, 100), chain };
        });
    };

    scan();
    new MutationObserver(() => scan()).observe(document.documentElement, { childList: true, subtree: true });
    window.__qqFlashcardScan = scan;
})();