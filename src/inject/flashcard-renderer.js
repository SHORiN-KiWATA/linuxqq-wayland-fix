// 闪传卡片渲染层。
//
// Linux QQ 把闪传消息降级成纯文本链接（qfile.qq.com/q/<code>）。本脚本：
//   1. 用 MutationObserver 找到聊天消息区里的这种链接，就地改写成手机 QQ 风格的卡片
//      （有封面缩略图就显示封面，否则显示图标）；
//   2. 点击卡片 -> 请求主进程拉取文件集详情，弹出文件列表（图片显示缩略图）；
//   3. 弹窗里点「下载到本地」-> 主进程流式下载，回推进度/速度/保存位置，实时显示。
//
// 关键点（踩过的坑）：
//   - 缩略图/封面：文件下载 URL 带 Referer: app://... 会被服务端 400，
//     必须 <img referrerpolicy="no-referrer">。
//   - 只在聊天消息区渲染：会话列表（左侧最近联系人预览）里也会命中同样的文本，要排除，
//     否则侧边栏会挤进一张大卡片。
//   - 与主进程通信全部走「主进程定时 executeJavaScript 拉取/回推」，渲染层不主动回连
//     （QQ 各窗口 session 不确定，拉取最稳）。
(() => {
    if (window.__qqFlashcard) return;
    window.__qqFlashcard = true;

    const RE = /qfile\.qq\.com\/q\/([A-Za-z0-9_-]+)/;
    // 会话列表 / 侧边栏容器：命中其中的闪传文本不渲染卡片（那只是消息预览）
    const SKIP_SEL = '.recent-contact-item,.recent-contact,.viewport-list,.list-toggler,.two-col-layout__aside,.item__summary';
    const openQ = [];
    const dlQ = [];
    const done = new WeakSet();
    const cardByCode = new Map();
    const pending = new Set();
    const modalByCode = new Map();

    // ---------- 格式化 ----------
    function fmtSize(n) {
        n = Number(n) || 0;
        if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
        if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
        return n + ' B';
    }
    function fmtSpeed(bps) {
        bps = Number(bps) || 0;
        if (bps >= 1048576) return (bps / 1048576).toFixed(1) + ' MB/s';
        if (bps >= 1024) return (bps / 1024).toFixed(1) + ' KB/s';
        return bps.toFixed(0) + ' B/s';
    }
    function fmtLeft(sec) {
        sec = Number(sec) || 0;
        if (sec <= 0) return '已过期';
        const d = Math.floor(sec / 86400);
        if (d >= 1) return `剩 ${d} 天`;
        const h = Math.floor(sec / 3600);
        if (h >= 1) return `剩 ${h} 小时`;
        const m = Math.floor(sec / 60);
        return m >= 1 ? `剩 ${m} 分钟` : '即将过期';
    }
    const IMG_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'];
    const VID_EXT = ['mp4', 'mov', 'avi', 'mkv', 'flv', 'webm'];
    const AUD_EXT = ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a'];
    const ARC_EXT = ['zip', 'rar', '7z', 'tar', 'gz'];
    function extOf(name) { const m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }
    function kindOf(name) {
        const e = extOf(name);
        if (IMG_EXT.includes(e)) return 'image';
        if (VID_EXT.includes(e)) return 'video';
        if (AUD_EXT.includes(e)) return 'audio';
        if (ARC_EXT.includes(e)) return 'archive';
        return 'file';
    }
    const KIND_ICON = { image: '🖼️', video: '🎬', audio: '🎵', archive: '🗜️', file: '📄' };
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    }

    // ---------- 样式 ----------
    function ensureStyle() {
        if (document.getElementById('qq-fc-style')) return;
        const st = document.createElement('style');
        st.id = 'qq-fc-style';
        st.textContent = `
.qq-fc-card{display:flex;gap:12px;align-items:center;margin:8px 0;padding:12px 14px;width:306px;max-width:78vw;
  border-radius:12px;background:#fff;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.08);
  transition:background .15s,box-shadow .15s,transform .1s}
.qq-fc-card:hover{background:#f6f9fc;box-shadow:0 4px 14px rgba(0,0,0,.12)}
.qq-fc-card:active{transform:scale(.99)}
.qq-fc-cover{width:54px;height:54px;border-radius:10px;flex:0 0 54px;position:relative;overflow:hidden;
  background:linear-gradient(135deg,#37c0ff,#0a86e0);display:flex;align-items:center;justify-content:center;
  color:#fff;font-size:24px}
.qq-fc-cover img{width:100%;height:100%;object-fit:cover;display:block}
.qq-fc-bolt{position:absolute;right:-3px;bottom:-3px;width:19px;height:19px;border-radius:50%;
  background:#fff;display:flex;align-items:center;justify-content:center;font-size:11px;line-height:1;
  box-shadow:0 1px 3px rgba(0,0,0,.25)}
.qq-fc-body{flex:1;min-width:0}
.qq-fc-title{font-size:14px;font-weight:600;color:#1a1a1a;line-height:1.35;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.qq-fc-sub{font-size:12px;color:#9aa0a6;margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-fc-tag{display:inline-flex;align-items:center;gap:3px;font-size:10px;color:#0a86e0;
  background:#e8f4fe;border-radius:4px;padding:1px 6px;margin-top:6px}

.qq-fc-mask{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:2147483646;
  display:flex;align-items:center;justify-content:center;animation:qq-fc-fade .12s ease-out}
.qq-fc-modal{position:relative;width:min(620px,92vw);max-height:86vh;background:#fff;border-radius:16px;
  display:flex;flex-direction:column;overflow:hidden;box-shadow:0 12px 48px rgba(0,0,0,.35);
  font-family:inherit;color:#1a1a1a;animation:qq-fc-pop .16s ease-out}
.qq-fc-mhead{padding:18px 20px 13px;border-bottom:1px solid #f0f0f0}
.qq-fc-mtitle{font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px;padding-right:30px}
.qq-fc-mtitle .qq-fc-mtag{font-size:11px;color:#0a86e0;background:#e8f4fe;border-radius:4px;padding:1px 6px;
  font-weight:500;flex:0 0 auto}
.qq-fc-mtitle .qq-fc-mname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-fc-msub{font-size:12px;color:#9aa0a6;margin-top:7px}
.qq-fc-mclose{position:absolute;top:15px;right:18px;width:26px;height:26px;border-radius:50%;cursor:pointer;
  color:#9aa0a6;font-size:20px;line-height:26px;text-align:center;transition:background .15s}
.qq-fc-mclose:hover{background:#f0f0f0;color:#333}
.qq-fc-mbody{flex:1;overflow-y:auto;padding:16px 20px}
.qq-fc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(108px,1fr));gap:12px}
.qq-fc-item{border:1px solid #f0f0f0;border-radius:10px;overflow:hidden;background:#fafafa;
  transition:box-shadow .15s,border-color .15s}
.qq-fc-item:hover{border-color:#dcdfe6;box-shadow:0 2px 8px rgba(0,0,0,.08)}
.qq-fc-thumb{position:relative;width:100%;height:80px;background:#eef1f4;display:flex;align-items:center;
  justify-content:center;font-size:28px;overflow:hidden}
.qq-fc-thumb::before{content:'';position:absolute;inset:0;
  background:linear-gradient(90deg,#eef1f4 25%,#f7f9fb 50%,#eef1f4 75%);background-size:200% 100%;
  animation:qq-fc-shimmer 1.2s linear infinite}
.qq-fc-thumb.loaded::before{display:none}
.qq-fc-thumb img{position:relative;width:100%;height:100%;object-fit:cover;display:block}
.qq-fc-thumb .qq-fc-fallback{position:relative;font-size:28px}
.qq-fc-iname{font-size:11px;color:#333;padding:6px 8px 1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-fc-isize{font-size:10px;color:#aaa;padding:0 8px 7px}
.qq-fc-mfoot{padding:13px 20px 18px;border-top:1px solid #f0f0f0}
.qq-fc-dlbtn{width:100%;padding:11px;border:none;border-radius:10px;background:#0a86e0;color:#fff;
  font-size:14px;font-weight:600;cursor:pointer;transition:background .15s}
.qq-fc-dlbtn:hover:not(:disabled){background:#0a78c8}
.qq-fc-dlbtn:disabled{background:#bcd8ee;cursor:default}
.qq-fc-prog{margin-top:12px;display:none}
.qq-fc-prog.on{display:block}
.qq-fc-bar{height:6px;background:#eef1f4;border-radius:3px;overflow:hidden}
.qq-fc-barfill{height:100%;width:0;background:linear-gradient(90deg,#37c0ff,#0a86e0);border-radius:3px;
  transition:width .2s ease-out}
.qq-fc-pinfo{display:flex;justify-content:space-between;align-items:center;font-size:11px;color:#8a8f99;
  margin-top:7px;gap:12px}
.qq-fc-pfile{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.qq-fc-pstat{flex:0 0 auto;font-variant-numeric:tabular-nums}
.qq-fc-loc{font-size:11px;color:#9aa0a6;margin-top:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-fc-loading{padding:46px;text-align:center;color:#9aa0a6;font-size:13px}
@keyframes qq-fc-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
@keyframes qq-fc-fade{from{opacity:0}to{opacity:1}}
@keyframes qq-fc-pop{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}
`;
        document.head.appendChild(st);
    }

    // 缩略图 <img>：加载完成后去掉骨架屏，失败则回退成图标
    function thumbImg(url, kind) {
        const icon = KIND_ICON[kind] || '📄';
        return `<img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${esc(url)}" alt=""
            onload="this.parentElement.classList.add('loaded')"
            onerror="this.outerHTML='<span class=\\'qq-fc-fallback\\'>${icon}</span>';this.parentElement.classList.add('loaded')">`;
    }

    // ---------- 卡片 ----------
    function makeCard(code) {
        ensureStyle();
        const card = document.createElement('div');
        card.className = 'qq-fc-card';
        card.dataset.code = code;
        card.innerHTML =
            `<div class="qq-fc-cover">📁<span class="qq-fc-bolt">⚡</span></div>` +
            `<div class="qq-fc-body"><div class="qq-fc-title">QQ闪传文件</div>` +
            `<div class="qq-fc-sub">qfile.qq.com/q/${esc(code)}</div>` +
            `<div class="qq-fc-tag">⚡ QQ闪传 · 点击查看</div></div>`;
        card.addEventListener('click', () => { openQ.push(code); showLoading(code); });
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
        const cover = card.querySelector('.qq-fc-cover');
        if (title) title.textContent = meta.title || 'QQ闪传文件';
        if (sub) {
            const parts = [];
            if (meta.count) parts.push(meta.count + ' 个文件');
            if (meta.total) parts.push(fmtSize(meta.total));
            if (meta.left_time) parts.push(fmtLeft(meta.left_time));
            sub.textContent = parts.length ? parts.join(' · ') : 'qfile.qq.com/q/' + code;
        }
        // 有封面缩略图就换成图片（手机 QQ 会显示首图预览）
        if (cover && meta.cover) {
            cover.innerHTML = thumbImg(meta.cover, 'image') + '<span class="qq-fc-bolt">⚡</span>';
        }
    }

    function scan() {
        if (!document.body) return;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const targets = [];
        let node;
        while ((node = walker.nextNode())) {
            const m = node.nodeValue && node.nodeValue.match(RE);
            if (!m) continue;
            const host = node.parentElement;
            if (!host || done.has(host) || host.closest('.qq-fc-card') || host.closest(SKIP_SEL)) continue;
            done.add(host);
            targets.push({ code: m[1], host });
            if (targets.length >= 20) break;
        }
        for (const t of targets) {
            let anchor = t.host;
            for (let i = 0; i < 6 && anchor.parentElement; i++) {
                const p = anchor.parentElement;
                if (p.className && /message|msg|bubble|content|text/i.test(String(p.className))) { anchor = p; break; }
                anchor = p;
            }
            if (anchor.parentElement && anchor.parentElement !== document.body &&
                !anchor.nextElementSibling?.classList?.contains('qq-fc-card'))
                anchor.parentElement.insertBefore(makeCard(t.code), anchor.nextSibling);
        }
    }

    // ---------- 详情弹窗 ----------
    function showLoading(code) {
        if (modalByCode.has(code)) return;
        ensureStyle();
        const mask = document.createElement('div');
        mask.className = 'qq-fc-mask';
        mask.innerHTML = `<div class="qq-fc-modal"><div class="qq-fc-loading">正在加载文件列表…</div></div>`;
        mask.addEventListener('click', e => { if (e.target === mask) closeModal(code); });
        document.body.appendChild(mask);
        modalByCode.set(code, mask);
    }

    function closeModal(code) {
        const mask = modalByCode.get(code);
        if (mask) { mask.remove(); modalByCode.delete(code); }
    }

    function showDetail(code, detail) {
        ensureStyle();
        closeModal(code);
        const files = detail.files || [];
        const grid = files.map(f => {
            const kind = kindOf(f.name);
            const inner = kind === 'image' && f.url ? thumbImg(f.url, kind) : `<span class="qq-fc-fallback">${KIND_ICON[kind] || '📄'}</span>`;
            return `<div class="qq-fc-item" title="${esc(f.name)}（${fmtSize(f.size)}）">
                <div class="qq-fc-thumb loaded">${inner}</div>
                <div class="qq-fc-iname">${esc(f.name)}</div>
                <div class="qq-fc-isize">${fmtSize(f.size)}</div></div>`;
        }).join('');
        const meta = [`${detail.count || files.length} 个文件`, fmtSize(detail.total)];
        if (detail.sender) meta.push('来自 ' + detail.sender);
        if (detail.left_time) meta.push(fmtLeft(detail.left_time));
        const mask = document.createElement('div');
        mask.className = 'qq-fc-mask';
        mask.innerHTML = `<div class="qq-fc-modal">
            <div class="qq-fc-mhead">
                <div class="qq-fc-mtitle"><span class="qq-fc-mtag">⚡ QQ闪传</span><span class="qq-fc-mname">${esc(detail.title || '文件')}</span></div>
                <div class="qq-fc-msub">${esc(meta.join(' · '))}</div>
                <div class="qq-fc-mclose">×</div>
            </div>
            <div class="qq-fc-mbody"><div class="qq-fc-grid">${grid || '<div class="qq-fc-loading">（空）</div>'}</div></div>
            <div class="qq-fc-mfoot">
                <button class="qq-fc-dlbtn">下载到本地（${fmtSize(detail.total)}）</button>
                <div class="qq-fc-prog"><div class="qq-fc-bar"><div class="qq-fc-barfill"></div></div>
                    <div class="qq-fc-pinfo"><span class="qq-fc-pfile"></span><span class="qq-fc-pstat"></span></div>
                    <div class="qq-fc-loc"></div></div>
            </div></div>`;
        mask.querySelector('.qq-fc-mclose').addEventListener('click', () => closeModal(code));
        mask.addEventListener('click', e => { if (e.target === mask) closeModal(code); });
        mask.querySelector('.qq-fc-dlbtn').addEventListener('click', () => {
            dlQ.push(code);
            mask.querySelector('.qq-fc-prog').classList.add('on');
            const btn = mask.querySelector('.qq-fc-dlbtn');
            btn.disabled = true;
            btn.textContent = '下载中…';
        });
        document.body.appendChild(mask);
        modalByCode.set(code, mask);
    }

    function showProgress(p) {
        const mask = modalByCode.get(p.code);
        if (!mask) return;
        const fill = mask.querySelector('.qq-fc-barfill');
        const pfile = mask.querySelector('.qq-fc-pfile');
        const pstat = mask.querySelector('.qq-fc-pstat');
        const loc = mask.querySelector('.qq-fc-loc');
        const btn = mask.querySelector('.qq-fc-dlbtn');
        if (fill) fill.style.width = (p.percent || 0) + '%';
        if (pfile) pfile.textContent = p.file || '';
        if (pstat) pstat.textContent = p.phase === 'done' ? '完成' :
            p.phase === 'error' ? '失败' :
            `${(p.percent || 0).toFixed(1)}% · ${fmtSpeed(p.speed)}`;
        if (loc) loc.textContent = p.dir ? '保存到：' + p.dir : '';
        if (p.phase === 'done' && btn) { btn.disabled = false; btn.textContent = '再次下载'; }
        if (p.phase === 'error' && btn) { btn.disabled = false; btn.textContent = '重试下载'; }
    }

    // ---------- 与主进程的接口 ----------
    window.__qqFlashcardPoll = () => ({
        openReq: openQ.splice(0),
        downloadReq: dlQ.splice(0),
        pending: [...pending],
    });
    window.__qqFlashcardEnrich = (list) => { for (const m of list || []) if (m && m.code) enrich(m.code, m); };
    window.__qqFlashcardShowDetail = (code, detail) => showDetail(code, detail);
    window.__qqFlashcardProgress = (p) => { if (p && p.code) showProgress(p); };
    window.__qqFlashcardDebug = () => {
        const out = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            const m = node.nodeValue && node.nodeValue.match(RE);
            if (!m) continue;
            const chain = [];
            let el = node.parentElement;
            for (let i = 0; i < 10 && el; i++) {
                chain.push(el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).trim().split(/\s+/).slice(0, 3).join('.') : ''));
                el = el.parentElement;
            }
            out.push({ code: m[1], text: (node.nodeValue || '').trim().slice(0, 100), chain });
            if (out.length >= 3) break;
        }
        return out;
    };

    scan();
    new MutationObserver(() => scan()).observe(document.documentElement, { childList: true, subtree: true });
    window.__qqFlashcardScan = scan;
})();