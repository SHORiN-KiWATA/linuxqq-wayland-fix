// 闪传卡片（聊天窗口部分，由 flashcard.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//
//   1. 找到聊天消息里的 qfile.qq.com/q/<code> 链接，在消息气泡处换成一张文件卡片
//      （气泡里只有链接和几句说明时隐藏原气泡，否则卡片放在气泡后面）；
//   2. 点卡片 -> 主进程拉文件列表 -> 弹窗（图片带缩略图）；弹窗里下载、看进度、打开目录。
//
// 注意：
//   - 缩略图 URL 带 Referer: app://... 会被服务端 400，<img> 必须 referrerpolicy=no-referrer。
//   - 会话列表的消息预览、输入框里也会出现同样的文本，要跳过。
//   - 消息列表的节点会被 Vue 复用给别的消息，每次扫描都要核对卡片还对不对得上。
//   - 配色不依赖 QQ 的 CSS 变量名（会随版本变），按聊天区实际背景亮度切换浅色/深色。
(() => {
    if (window.__qqFlashcard) return;
    window.__qqFlashcard = true;

    const RE = /qfile\.qq\.com\/q\/([A-Za-z0-9_-]{1,64})/;
    // 引用框：引用闪传消息时，新消息气泡里会带着被引用的链接，不能把整条新消息当成闪传
    const REPLY_SEL = '.reply-element';
    const SKIP_SEL = '.recent-contact-item,.recent-contact,.viewport-list,.list-toggler,.two-col-layout__aside,' +
        '.item__summary,[contenteditable],input,textarea,.qq-fc-card,.qq-fc-mask,' + REPLY_SEL;
    const BUBBLE_SEL = '.msg-content-container';
    const HIDE_IF_REST_UNDER = 40;   // 气泡去掉链接后剩下的字数少于这个就隐藏原气泡

    const q = { meta: new Set(), open: [], download: [], reveal: [], actions: [], send: [], sendConfirm: [], sendCancel: [], annEdit: [] };
    const metas = new Map();       // code -> meta
    const progress = new Map();    // code -> 最近一次进度
    const entries = new Map();     // 气泡/锚点元素 -> {code, card, hidden}
    let modal = null;              // {code, mask}
    let debugOn = false;
    const debugQ = [];
    const debugSeen = new Set();

    // ---------- 格式化 ----------
    function fmtSize(n) {
        n = Number(n) || 0;
        if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
        if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
        return n + ' B';
    }
    const fmtSpeed = bps => fmtSize(bps) + '/s';
    function fmtLeft(expire) {
        if (!expire) return '';
        const sec = (expire - Date.now()) / 1000;
        if (sec <= 0) return '已过期';
        if (sec >= 86400) return `${Math.floor(sec / 86400)} 天后过期`;
        if (sec >= 3600) return `${Math.floor(sec / 3600)} 小时后过期`;
        return `${Math.max(1, Math.floor(sec / 60))} 分钟后过期`;
    }
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    const extOf = name => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; };

    // ---------- 图标（QQ 文件消息那种带扩展名的折角文件图标） ----------
    const KINDS = [
        ['image', '#21b36b', 'png jpg jpeg gif webp bmp svg ico avif heic'],
        ['video', '#7a5cf0', 'mp4 mov avi mkv flv webm wmv m4v'],
        ['audio', '#f5832a', 'mp3 wav flac aac ogg m4a ape opus'],
        ['archive', '#e8a300', 'zip rar 7z tar gz bz2 xz zst tgz iso'],
        ['pdf', '#f04b4b', 'pdf'],
        ['word', '#2b7cf6', 'doc docx odt rtf wps'],
        ['excel', '#14a05a', 'xls xlsx csv ods et'],
        ['ppt', '#f06a35', 'ppt pptx odp dps'],
        ['apk', '#3fbf6f', 'apk ipa exe msi deb rpm appimage dmg'],
        ['code', '#5a6b85', 'txt md json js ts py c cpp h java go rs sh html css xml yml yaml log ini conf'],
    ];
    function kindOf(name) {
        const e = extOf(name);
        for (const [kind, color, exts] of KINDS) if (exts.split(' ').includes(e)) return { kind, color, ext: e };
        return { kind: 'file', color: '#8a96a8', ext: e };
    }
    function fileIcon(name) {
        const k = kindOf(name);
        const label = esc((k.ext || 'file').slice(0, 4).toUpperCase());
        return `<svg viewBox="0 0 40 48" class="qq-fc-svg"><path d="M4 0h22l14 14v30a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4V4a4 4 0 0 1 4-4z" fill="${k.color}"/>` +
            `<path d="M26 0l14 14H30a4 4 0 0 1-4-4z" fill="#fff" fill-opacity=".45"/>` +
            `<text x="20" y="38" text-anchor="middle" font-size="${label.length > 3 ? 8.5 : 10}" font-weight="700" fill="#fff" font-family="system-ui,sans-serif">${label}</text></svg>`;
    }
    const FOLDER_ICON = '<svg viewBox="0 0 48 40" class="qq-fc-svg"><path d="M0 5a5 5 0 0 1 5-5h12l5 5h21a5 5 0 0 1 5 5v25a5 5 0 0 1-5 5H5a5 5 0 0 1-5-5z" fill="#f7b928"/>' +
        '<path d="M0 12a4 4 0 0 1 4-4h40a4 4 0 0 1 4 4v23a5 5 0 0 1-5 5H5a5 5 0 0 1-5-5z" fill="#ffcf4a"/></svg>';
    const BOLT = '<svg viewBox="0 0 16 16" class="qq-fc-bolt"><path d="M9.2 1 3 9h4.3L6.6 15 13 7H8.7z" fill="currentColor"/></svg>';

    // ---------- 主题 ----------
    function parseRgb(s) { const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(s || ''); return m && (m[4] === undefined || +m[4] > 0.5) ? [+m[1], +m[2], +m[3]] : null; }
    function syncTheme(el) {
        let rgb = null;
        for (let n = el; n && !rgb; n = n.parentElement) rgb = parseRgb(getComputedStyle(n).backgroundColor);
        const dark = rgb ? (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) < 128 : matchMedia('(prefers-color-scheme: dark)').matches;
        document.documentElement.classList.toggle('qq-fc-dark', dark);
    }

    // ---------- 样式 ----------
    function ensureStyle() {
        if (document.getElementById('qq-fc-style')) return;
        const st = document.createElement('style');
        st.id = 'qq-fc-style';
        st.textContent = `
:root{--qfc-bg:#fff;--qfc-bg2:#f5f6f8;--qfc-hover:#f2f3f5;--qfc-line:rgba(0,0,0,.07);--qfc-text:#1f2329;
  --qfc-text2:#8a8f99;--qfc-brand:#0099ff;--qfc-brand-hover:#0088e6;--qfc-brand-soft:rgba(0,153,255,.1);
  --qfc-danger:#f04b4b;--qfc-shadow:0 1px 2px rgba(0,0,0,.06);--qfc-mask:rgba(0,0,0,.36)}
:root.qq-fc-dark{--qfc-bg:#2b2b2d;--qfc-bg2:#1f1f21;--qfc-hover:#353538;--qfc-line:rgba(255,255,255,.08);
  --qfc-text:#e8e9eb;--qfc-text2:#8d9099;--qfc-brand:#2ea6ff;--qfc-brand-hover:#4cb3ff;--qfc-brand-soft:rgba(46,166,255,.14);
  --qfc-shadow:none;--qfc-mask:rgba(0,0,0,.55)}
[data-qq-fc-hidden]{display:none!important}
.qq-fc-card,.qq-fc-mask{--qfc-text2:color-mix(in srgb,var(--qfc-text) 55%,transparent);
  --qfc-line:color-mix(in srgb,var(--qfc-text) 10%,transparent);
  --qfc-hover:color-mix(in srgb,var(--qfc-bg) 93%,var(--qfc-text));
  --qfc-bg2:color-mix(in srgb,var(--qfc-bg) 94%,var(--qfc-text))}
.qq-fc-card.skinned{--qfc-shadow:none}
.qq-fc-svg{display:block;width:100%;height:100%}
.qq-fc-bolt{width:12px;height:12px;flex:0 0 auto}

.qq-fc-card{box-sizing:border-box;width:280px;max-width:100%;flex:0 0 auto;border-radius:10px;background:var(--qfc-bg);
  box-shadow:var(--qfc-shadow);cursor:pointer;user-select:none;overflow:hidden;position:relative;
  font-size:14px;color:var(--qfc-text);transition:background-color .12s;text-align:left}
.qq-fc-card:hover{background:var(--qfc-hover)}
.qq-fc-card.qq-fc-standalone{margin:4px 0}
.qq-fc-main{display:flex;gap:12px;align-items:center;padding:12px 12px 11px 14px}
.qq-fc-info{flex:1;min-width:0}
.qq-fc-title{line-height:20px;max-height:40px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;
  -webkit-box-orient:vertical;word-break:break-all}
.qq-fc-sub{font-size:12px;line-height:16px;color:var(--qfc-text2);margin-top:4px;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis}
.qq-fc-icon{width:42px;height:46px;flex:0 0 42px;display:flex;align-items:center;justify-content:center}
.qq-fc-cover{width:46px;height:46px;flex:0 0 46px;border-radius:6px;overflow:hidden;background:var(--qfc-bg2)}
.qq-fc-cover img{width:100%;height:100%;object-fit:cover;display:block}
.qq-fc-foot{display:flex;align-items:center;gap:4px;border-top:1px solid var(--qfc-line);margin:0 12px 0 14px;
  padding:6px 0 7px;font-size:12px;line-height:16px;color:var(--qfc-text2)}
.qq-fc-foot .qq-fc-bolt{color:var(--qfc-brand)}
.qq-fc-foot .qq-fc-state{margin-left:auto;white-space:nowrap}
.qq-fc-foot .qq-fc-state.ok{color:var(--qfc-brand)}
.qq-fc-foot .qq-fc-state.bad{color:var(--qfc-danger)}
.qq-fc-card.expired .qq-fc-main{opacity:.55}
.qq-fc-cbar{position:absolute;left:0;bottom:0;height:2px;background:var(--qfc-brand);width:0;transition:width .25s}

.qq-fc-mask{position:fixed;inset:0;background:var(--qfc-mask);z-index:2147483646;display:flex;
  align-items:center;justify-content:center;animation:qq-fc-fade .12s ease-out}
.qq-fc-modal{width:min(500px,calc(100vw - 48px));max-height:min(620px,calc(100vh - 48px));background:var(--qfc-bg);
  color:var(--qfc-text);border-radius:12px;display:flex;flex-direction:column;overflow:hidden;font-size:14px;
  box-shadow:0 12px 40px rgba(0,0,0,.25);animation:qq-fc-pop .15s ease-out}
.qq-fc-mask[data-shown]{animation:none}
.qq-fc-mask[data-shown] .qq-fc-modal{animation:none}
.qq-fc-head{display:flex;align-items:center;gap:12px;padding:18px 16px 14px 20px}
.qq-fc-head .qq-fc-icon{width:38px;height:42px;flex-basis:38px}
.qq-fc-htext{flex:1;min-width:0}
.qq-fc-htitle{font-size:15px;font-weight:600;line-height:21px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qq-fc-hsub{font-size:12px;color:var(--qfc-text2);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qq-fc-x{width:28px;height:28px;flex:0 0 28px;border-radius:6px;display:flex;align-items:center;justify-content:center;
  cursor:pointer;color:var(--qfc-text2);align-self:flex-start}
.qq-fc-x:hover{background:var(--qfc-hover);color:var(--qfc-text)}
.qq-fc-list{flex:1;overflow-y:auto;padding:0 8px;border-top:1px solid var(--qfc-line);border-bottom:1px solid var(--qfc-line)}
.qq-fc-row{display:flex;align-items:center;gap:12px;padding:8px 12px;border-radius:8px}
.qq-fc-row:hover{background:var(--qfc-hover)}
.qq-fc-row .qq-fc-icon,.qq-fc-row .qq-fc-cover{width:36px;height:36px;flex:0 0 36px}
.qq-fc-row .qq-fc-icon{height:40px}
.qq-fc-rname{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13px}
.qq-fc-rsize{font-size:12px;color:var(--qfc-text2);white-space:nowrap}
.qq-fc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:10px;padding:12px}
.qq-fc-tile{min-width:0;border-radius:8px;overflow:hidden;background:var(--qfc-bg2)}
.qq-fc-thumb{aspect-ratio:4/3;display:flex;align-items:center;justify-content:center;overflow:hidden}
.qq-fc-thumb .qq-fc-cover{width:100%;height:100%;flex:none;border-radius:0;background:var(--qfc-hover)}
.qq-fc-thumb .qq-fc-icon{width:36px;height:42px;flex:none}
.qq-fc-tname{font-size:12px;padding:6px 8px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qq-fc-tsize{font-size:11px;color:var(--qfc-text2);padding:1px 8px 7px}
.qq-fc-grid-mode .qq-fc-list{padding:0}
.qq-fc-empty{padding:48px 20px;text-align:center;color:var(--qfc-text2);font-size:13px}
.qq-fc-foot2{padding:12px 16px 16px 20px}
.qq-fc-status{display:flex;gap:12px;font-size:12px;color:var(--qfc-text2);line-height:16px;margin-bottom:10px}
.qq-fc-status span:first-child{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qq-fc-status span:last-child{font-variant-numeric:tabular-nums;white-space:nowrap}
.qq-fc-status .bad{color:var(--qfc-danger)}
.qq-fc-bar{height:4px;border-radius:2px;background:var(--qfc-bg2);overflow:hidden;margin:-4px 0 10px}
.qq-fc-bar i{display:block;height:100%;width:0;background:var(--qfc-brand);border-radius:2px;transition:width .25s}
.qq-fc-btns{display:flex;justify-content:flex-end;gap:10px}
.qq-fc-btn{height:32px;padding:0 16px;border-radius:6px;border:1px solid var(--qfc-line);background:var(--qfc-bg);
  color:var(--qfc-text);font:inherit;font-size:13px;cursor:pointer}
.qq-fc-btn:hover{background:var(--qfc-hover)}
.qq-fc-btn.primary{background:var(--qfc-brand);border-color:transparent;color:#fff}
.qq-fc-btn.primary:hover{background:var(--qfc-brand-hover)}
.qq-fc-grid-mode .qq-fc-modal{width:min(640px,calc(100vw - 48px))}
.qq-fc-btn:disabled{opacity:.5;cursor:default}
.qq-fc-ann{margin:0 20px 12px;padding:10px 12px;border-radius:8px;background:var(--qfc-bg2);font-size:13px}
.qq-fc-ann-h{display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--qfc-text2);margin-bottom:4px}
.qq-fc-ann-text{white-space:pre-wrap;word-break:break-word;line-height:1.55;max-height:120px;overflow:auto}
.qq-fc-ann-text.muted{color:var(--qfc-text2)}
.qq-fc-ann .qq-fc-btns{margin-top:8px}
.qq-fc-link{color:var(--qfc-brand);cursor:pointer;user-select:none}
.qq-fc-link:hover{text-decoration:underline}
.qq-fc-input,.qq-fc-textarea{width:100%;box-sizing:border-box;border:1px solid var(--qfc-line);background:var(--qfc-bg);
  color:var(--qfc-text);border-radius:6px;padding:7px 10px;font:inherit;font-size:13px;outline:none}
.qq-fc-input:focus,.qq-fc-textarea:focus{border-color:var(--qfc-brand)}
.qq-fc-textarea{resize:vertical;min-height:64px;line-height:1.5}
.qq-fc-form{flex:1;overflow-y:auto;padding:2px 20px 8px;display:flex;flex-direction:column;gap:14px}
.qq-fc-label{display:block;font-size:12px;color:var(--qfc-text2);margin-bottom:6px}
.qq-fc-seg{display:flex;gap:8px}
.qq-fc-seg button{flex:1;height:30px;border-radius:6px;border:1px solid var(--qfc-line);background:var(--qfc-bg);
  color:var(--qfc-text);cursor:pointer;font:inherit;font-size:13px}
.qq-fc-seg button:hover{background:var(--qfc-hover)}
.qq-fc-seg button.on{border-color:var(--qfc-brand);color:var(--qfc-brand);background:var(--qfc-brand-soft)}
.qq-fc-hint{font-size:12px;color:var(--qfc-text2);margin-top:6px;line-height:1.5}
.qq-fc-hint.bad{color:var(--qfc-danger)}
.qq-fc-flist{max-height:128px;overflow-y:auto;border:1px solid var(--qfc-line);border-radius:6px;padding:3px}
.qq-fc-flist .qq-fc-row{padding:4px 8px;gap:10px}
.qq-fc-flist .qq-fc-row .qq-fc-icon{width:22px;height:26px;flex:0 0 22px}
.qq-fc-err{color:var(--qfc-danger);font-size:12px;margin-right:auto;align-self:center;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qq-fc-spin{width:22px;height:22px;margin:0 auto 12px;border-radius:50%;border:2px solid var(--qfc-brand-soft);
  border-top-color:var(--qfc-brand);animation:qq-fc-rot .8s linear infinite}
@keyframes qq-fc-rot{to{transform:rotate(360deg)}}
.qq-fc-card img,.qq-fc-mask img,.qq-fc-viewer img{-webkit-user-drag:none;user-select:none}
[data-view]{cursor:zoom-in}
.qq-fc-tile[data-view]:hover .qq-fc-cover img,.qq-fc-row[data-view]:hover .qq-fc-cover img{filter:brightness(1.08)}
.qq-fc-viewer{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.88);display:flex;
  align-items:center;justify-content:center;animation:qq-fc-fade .12s ease-out;color:#fff}
.qq-fc-viewer img{max-width:calc(100vw - 140px);max-height:calc(100vh - 110px);object-fit:contain;
  border-radius:4px;box-shadow:0 8px 32px rgba(0,0,0,.5)}
.qq-fc-viewer .qq-fc-vbar{position:absolute;left:0;right:0;bottom:0;padding:14px 20px;text-align:center;
  font-size:13px;color:rgba(255,255,255,.8);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qq-fc-vbtn{position:absolute;top:50%;width:44px;height:44px;margin-top:-22px;border-radius:50%;cursor:pointer;
  background:rgba(255,255,255,.12);display:flex;align-items:center;justify-content:center;color:#fff}
.qq-fc-vbtn:hover{background:rgba(255,255,255,.24)}
.qq-fc-vbtn.prev{left:24px}.qq-fc-vbtn.next{right:24px}
.qq-fc-vbtn.close{top:20px;right:20px;margin:0;width:36px;height:36px}
.qq-fc-vbtn[hidden]{display:none}
.qq-fc-vload{position:absolute;width:28px;height:28px;border-radius:50%;border:2px solid rgba(255,255,255,.2);
  border-top-color:#fff;animation:qq-fc-rot .8s linear infinite}
.qq-fc-menu{position:fixed;z-index:2147483647;min-width:148px;padding:4px;border-radius:8px;background:var(--qfc-bg);
  color:var(--qfc-text);font-size:13px;box-shadow:0 6px 24px rgba(0,0,0,.28),0 0 0 1px var(--qfc-line);
  animation:qq-fc-fade .08s ease-out;user-select:none;
  --qfc-line:color-mix(in srgb,var(--qfc-text) 10%,transparent);--qfc-hover:color-mix(in srgb,var(--qfc-bg) 90%,var(--qfc-text))}
.qq-fc-mi{display:flex;align-items:center;gap:10px;height:32px;padding:0 12px 0 10px;border-radius:5px;cursor:pointer;white-space:nowrap}
.qq-fc-mi:hover{background:var(--qfc-hover)}
.qq-fc-mi svg{width:16px;height:16px;flex:0 0 16px;opacity:.85}
.qq-fc-msep{height:1px;margin:4px 6px;background:var(--qfc-line)}
.qq-fc-toast{position:fixed;left:50%;bottom:48px;transform:translateX(-50%);z-index:2147483647;max-width:70vw;
  padding:9px 16px;border-radius:8px;background:rgba(0,0,0,.78);color:#fff;font-size:13px;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;pointer-events:none;animation:qq-fc-fade .12s ease-out}
@keyframes qq-fc-fade{from{opacity:0}}
@keyframes qq-fc-pop{from{opacity:0;transform:scale(.97)}}
`;
        document.head.appendChild(st);
    }

    // 图片加载失败就换回文件图标
    function wireImgs(root) {
        root.querySelectorAll('img[data-fallback]').forEach(img => {
            img.addEventListener('error', () => {
                const box = img.parentElement;
                box.className = 'qq-fc-icon';
                box.innerHTML = fileIcon(img.dataset.fallback);
            }, { once: true });
        });
    }
    const coverHtml = (url, name) =>
        `<div class="qq-fc-cover"><img loading="lazy" decoding="async" referrerpolicy="no-referrer" draggable="false" alt="" src="${esc(url)}" data-fallback="${esc(name || 'x.jpg')}"></div>`;

    // ---------- 跟随 QQ 主题：直接抄消息气泡的计算样式 ----------
    // 气泡被隐藏（display:none）后 getComputedStyle 照样能取到颜色；主题切换时下次扫描会重新抄。
    function skin(el, src, radius) {
        if (!src) return;
        const cs = getComputedStyle(src);
        if (!parseRgb(cs.backgroundColor)) return;
        const style = el.style;
        if (style.getPropertyValue('--qfc-bg') !== cs.backgroundColor) style.setProperty('--qfc-bg', cs.backgroundColor);
        if (style.getPropertyValue('--qfc-text') !== cs.color) style.setProperty('--qfc-text', cs.color);
        if (radius) style.borderRadius = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].join(' ');
        el.classList.add('skinned');
    }
    // 弹窗用「别人发的消息」气泡的颜色（自己发的气泡在浅色主题是蓝底白字，不适合当弹窗底色）
    const othersBubble = () => document.querySelector(BUBBLE_SEL + '.container--others');

    // ---------- 卡片 ----------
    function cardState(code) {
        const p = progress.get(code);
        const m = metas.get(code);
        if (p && p.phase === 'downloading') return [`下载中 ${p.total ? Math.floor(p.received / p.total * 100) : 0}%`, ''];
        if (p && p.phase === 'done') return ['已下载', 'ok'];
        if (p && p.phase === 'error') return ['下载失败', 'bad'];
        if (m && m.invalid) return ['已失效', 'bad'];
        return [m ? fmtLeft(m.expire) : '', ''];
    }

    function renderCard(card) {
        const code = card.dataset.code;
        const m = metas.get(code);
        let icon, title, sub;
        if (!m) {
            icon = `<div class="qq-fc-icon">${FOLDER_ICON}</div>`;
            title = 'QQ闪传文件';
            sub = '正在获取文件信息…';
        } else if (m.invalid || m.failed) {
            icon = `<div class="qq-fc-icon">${FOLDER_ICON}</div>`;
            title = m.title || 'QQ闪传文件';
            sub = m.invalid ? (m.reason || '闪传已失效或链接无效') : '获取文件信息失败，点击重试';
        } else {
            const single = m.count === 1 && m.single;
            title = m.title || single || 'QQ闪传文件';
            icon = m.cover ? coverHtml(m.cover, single) :
                `<div class="qq-fc-icon">${single ? fileIcon(single) : FOLDER_ICON}</div>`;
            sub = [m.count > 1 ? `${m.count} 个文件` : '', m.total ? fmtSize(m.total) : '', m.sender ? `来自 ${m.sender}` : '']
                .filter(Boolean).join(' · ');
        }
        const [state, cls] = cardState(code);
        const p = progress.get(code);
        const pct = p && p.phase === 'downloading' && p.total ? p.received / p.total * 100 : 0;
        card.classList.toggle('expired', !!(m && (m.invalid || (m.expire && m.expire < Date.now()))));
        card.innerHTML =
            `<div class="qq-fc-main"><div class="qq-fc-info"><div class="qq-fc-title">${esc(title)}</div>` +
            `<div class="qq-fc-sub">${esc(sub)}</div></div>${icon}</div>` +
            `<div class="qq-fc-foot">${BOLT}<span>QQ闪传</span><span class="qq-fc-state ${cls}">${esc(state)}</span></div>` +
            (pct ? `<div class="qq-fc-cbar" style="width:${pct.toFixed(1)}%"></div>` : '');
        card.title = `https://qfile.qq.com/q/${code}`;
        wireImgs(card);
    }

    function makeCard(code, standalone) {
        const card = document.createElement('div');
        card.className = 'qq-fc-card' + (standalone ? ' qq-fc-standalone' : '');
        card.dataset.code = code;
        card.addEventListener('click', e => {
            e.stopPropagation();
            const m = metas.get(code);
            if (m && m.failed) { metas.delete(code); q.meta.add(code); renderCards(code); return; }
            openModal(code);
        });
        renderCard(card);
        if (!metas.has(code)) q.meta.add(code);
        return card;
    }

    function renderCards(code) {
        for (const e of entries.values()) if (e.code === code) renderCard(e.card);
    }

    // 气泡的文字，不算引用框里的
    function ownText(el) {
        if (!el.querySelector(REPLY_SEL)) return el.textContent || '';
        const c = el.cloneNode(true);
        c.querySelectorAll(REPLY_SEL).forEach(r => r.remove());
        return c.textContent || '';
    }

    // 文本节点 -> 卡片挂在哪：优先 QQ 的消息气泡，找不到退回按类名猜
    function locate(textNode) {
        const host = textNode.parentElement;
        const bubble = host.closest(BUBBLE_SEL);
        if (bubble) {
            // QQ 下发的闪传消息是固定话术：「[ 对方通过QQ闪传发送文件给你，请打开链接查看：<链接>
            // 更新QQ立享免费极速下载，升级链接：<链接>（Linux、鸿蒙暂不支持）]」，整条换成卡片
            const rest = ownText(bubble).replace(/https?:\/\/\S+/g, '').trim();
            return { anchor: bubble, hide: /QQ闪传/.test(rest) || rest.length < HIDE_IF_REST_UNDER };
        }
        let anchor = host;
        for (let i = 0; i < 6 && anchor.parentElement; i++) {
            const p = anchor.parentElement;
            anchor = p;
            if (/message|msg|bubble|content|text/i.test(String(p.className || ''))) break;
        }
        return { anchor, hide: false };
    }

    function dropEntry(anchor, e) {
        e.card.remove();
        if (e.hidden) delete anchor.dataset.qqFcHidden;
        entries.delete(anchor);
    }

    function scan() {
        if (!document.body) return;
        addSendItems();
        // 先核对已有卡片：节点被移除或被 Vue 复用成别的消息时撤掉
        for (const [anchor, e] of entries) {
            const m = anchor.isConnected && e.card.isConnected && RE.exec(ownText(anchor));
            if (!m || m[1] !== e.code) dropEntry(anchor, e);
            else if (e.hidden) skin(e.card, anchor, true);
        }
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
            acceptNode: n => n.nodeValue && n.nodeValue.includes('qfile.qq.com/q/') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
        });
        let node, themed = false;
        while ((node = walker.nextNode())) {
            const m = RE.exec(node.nodeValue);
            const host = node.parentElement;
            if (!m || !host || host.closest(SKIP_SEL)) continue;
            const { anchor, hide } = locate(node);
            if (!anchor.parentElement || anchor === document.body || entries.has(anchor)) continue;
            if (debugOn && !debugSeen.has(m[1])) { debugSeen.add(m[1]); debugQ.push(describe(node, anchor, hide)); }
            ensureStyle();
            if (!themed) { syncTheme(anchor.parentElement); themed = true; }
            const card = makeCard(m[1], !hide);
            if (hide) anchor.dataset.qqFcHidden = '';
            anchor.after(card);
            if (hide) skin(card, anchor, true);
            entries.set(anchor, { code: m[1], card, hidden: hide });
        }
    }

    let scheduled = false;
    function schedule() {
        if (scheduled) return;
        scheduled = true;
        // 后台窗口里 requestAnimationFrame 不触发，只等 rAF 会让 scheduled 永远卡在 true，
        // 之后所有 schedule() 都被挡掉；120ms 后再等 300ms 的 setTimeout 兜底，谁先到谁扫（重复执行被 ran 挡住）
        let ran = false;
        const run = () => {
            if (ran) return;
            ran = true;
            scheduled = false;
            try { scan(); } catch (e) { console.warn('[qq-flashcard]', e); }
        };
        setTimeout(() => requestAnimationFrame(run), 120);
        setTimeout(run, 420);
    }
    // 从后台切回前台时补扫一次：后台期间的 DOM 变动扫不到，卡片要等下一次变动才出来
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });

    // ---------- 弹窗 ----------
    function closeModal() {
        closeViewer();
        if (!modal) return;
        modal.mask.remove();
        modal = null;
    }
    document.addEventListener('keydown', e => {
        if (menu && e.key === 'Escape') closeMenu();
        else if (viewer) {
            if (e.key === 'Escape') closeViewer();
            else if (e.key === 'ArrowLeft') stepViewer(-1);
            else if (e.key === 'ArrowRight') stepViewer(1);
            else return;
        } else if (sendDlg && e.key === 'Escape') { if (!sendDlg.busy) closeSendDlg(); }   // 发送中别关：X 和遮罩点击一样被 busy 挡住，Escape 同理，不然发送确认已发出去、界面却没了
        else if (modal && e.key === 'Escape') closeModal();
        else return;
        e.stopPropagation();
        e.preventDefault();
    }, true);
    // 卡片和弹窗里的图片/元素不让拖：拖出去 QQ 会当成要发送的图片，弹出「以图片形式发送」
    document.addEventListener('dragstart', e => {
        if (e.target instanceof Element && e.target.closest('.qq-fc-card,.qq-fc-mask,.qq-fc-viewer')) e.preventDefault();
    }, true);

    // ---------- 右键菜单（弹窗里的文件、大图预览） ----------
    let menu = null;
    const MI = {
        copy: ['复制图片', '<rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/>'],
        saveas: ['另存为…', '<path d="M8 2v8m-3.5-3.5L8 10l3.5-3.5M2.5 11v1.5A1.5 1.5 0 0 0 4 14h8a1.5 1.5 0 0 0 1.5-1.5V11"/>'],
        copylink: ['复制闪传链接', '<path d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1"/>'],
    };
    function closeMenu() { if (menu) { menu.remove(); menu = null; } }
    function openMenu(x, y, code, file) {
        closeMenu();
        const ops = [];
        if (file) { if (file.url) ops.push('copy'); ops.push('saveas', '-'); }
        ops.push('copylink');
        menu = document.createElement('div');
        menu.className = 'qq-fc-menu';
        menu.innerHTML = ops.map(op => op === '-' ? '<div class="qq-fc-msep"></div>' :
            `<div class="qq-fc-mi" data-op="${op}"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${MI[op][1]}</svg>${MI[op][0]}</div>`).join('');
        skin(menu, othersBubble(), false);
        menu.querySelectorAll('[data-op]').forEach(el => el.addEventListener('click', e => {
            e.stopPropagation();
            q.actions.push({ op: el.dataset.op, code, idx: file ? file.idx : -1 });
            closeMenu();
        }));
        document.body.appendChild(menu);
        const r = menu.getBoundingClientRect();
        menu.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + 'px';
        menu.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + 'px';
    }
    document.addEventListener('mousedown', e => { if (!(menu && menu.contains(e.target))) closeMenu(); }, true);
    addEventListener('blur', closeMenu);
    addEventListener('wheel', closeMenu, { passive: true, capture: true });
    // 弹窗和预览里的右键都由这里接管，不让 QQ 弹它自己的菜单
    document.addEventListener('contextmenu', e => {
        if (!(e.target instanceof Element) || !modal || e.target.closest('input,textarea')) return;
        const inViewer = e.target.closest('.qq-fc-viewer');
        if (!inViewer && !e.target.closest('.qq-fc-mask')) return;
        e.preventDefault();
        e.stopPropagation();
        const files = (modal.detail && modal.detail.files) || [];
        let file = null;
        if (inViewer) {
            if (e.target.tagName === 'IMG') file = viewer.list[viewer.i];
        } else {
            const item = e.target.closest('[data-idx]');
            if (item) file = { ...files[+item.dataset.idx], idx: +item.dataset.idx };
        }
        openMenu(e.clientX, e.clientY, modal.code, file);
    }, true);

    let toastEl = null, toastTimer = 0;
    function toast(msg) {
        if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'qq-fc-toast'; }
        toastEl.textContent = msg;
        document.body.appendChild(toastEl);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.remove(), 2600);
    }

    // ---------- 大图预览 ----------
    let viewer = null;   // {el, list, i}
    const ARROW = d => `<svg viewBox="0 0 16 16" width="18" height="18"><path d="${d}" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    function openViewer(list, i) {
        closeViewer();
        const el = document.createElement('div');
        el.className = 'qq-fc-viewer';
        el.innerHTML = `<div class="qq-fc-vload"></div><img referrerpolicy="no-referrer" alt="" draggable="false">` +
            `<div class="qq-fc-vbtn prev">${ARROW('M10 3 5 8l5 5')}</div><div class="qq-fc-vbtn next">${ARROW('M6 3l5 5-5 5')}</div>` +
            `<div class="qq-fc-vbtn close">${X_ICON}</div><div class="qq-fc-vbar"></div>`;
        el.addEventListener('mousedown', e => { if (e.button === 0 && e.target === el) closeViewer(); });
        el.querySelector('.prev').addEventListener('click', () => stepViewer(-1));
        el.querySelector('.next').addEventListener('click', () => stepViewer(1));
        el.querySelector('.close').addEventListener('click', closeViewer);
        const img = el.querySelector('img');
        img.addEventListener('load', () => { el.querySelector('.qq-fc-vload').hidden = true; });
        img.addEventListener('error', () => { el.querySelector('.qq-fc-vload').hidden = true; });
        document.body.appendChild(el);
        viewer = { el, list, i };
        showViewer();
    }
    function showViewer() {
        const { el, list, i } = viewer;
        const f = list[i];
        const img = el.querySelector('img');
        el.querySelector('.qq-fc-vload').hidden = false;
        img.src = f.url;
        el.querySelector('.qq-fc-vbar').textContent = `${f.name}　${fmtSize(f.size)}　${i + 1} / ${list.length}`;
        el.querySelector('.prev').hidden = i === 0;
        el.querySelector('.next').hidden = i === list.length - 1;
    }
    function stepViewer(d) {
        const j = viewer.i + d;
        if (j < 0 || j >= viewer.list.length) return;
        viewer.i = j;
        showViewer();
    }
    function closeViewer() {
        closeMenu();
        if (!viewer) return;
        viewer.el.remove();
        viewer = null;
    }

    // 弹窗内容是整块重绘的（进度、发送中、编辑公告…），新元素会重播弹出动画、闪一下。
    // 动画只在刚打开时播，播完给遮罩打标记，之后的重绘都不带动画。
    function markShown(mask) { setTimeout(() => { mask.dataset.shown = ''; }, 200); }

    function openModal(code) {
        closeModal();
        ensureStyle();
        syncTheme(document.body);
        const mask = document.createElement('div');
        mask.className = 'qq-fc-mask';
        skin(mask, othersBubble(), false);
        mask.addEventListener('mousedown', e => { if (e.button === 0 && e.target === mask) closeModal(); });
        markShown(mask);
        document.body.appendChild(mask);
        modal = { code, mask, detail: null };
        renderModal();
        q.open.push(code);
    }

    const X_ICON = '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M3.5 3.5l9 9m0-9l-9 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

    function renderModal() {
        if (!modal) return;
        const { code, mask, detail: d } = modal;
        const m = metas.get(code) || {};
        const p = progress.get(code);
        const title = (d && d.title) || m.title || 'QQ闪传文件';
        let head, body, foot = '';
        const subOf = x => [x.count ? `${x.count} 个文件` : '', x.total ? fmtSize(x.total) : '', x.sender ? `来自 ${x.sender}` : '', fmtLeft(x.expire)]
            .filter(Boolean).join(' · ');
        head = `<div class="qq-fc-head"><div class="qq-fc-icon">${FOLDER_ICON}</div><div class="qq-fc-htext">` +
            `<div class="qq-fc-htitle">${esc(title)}</div><div class="qq-fc-hsub">${esc(subOf(d || m))}</div></div>` +
            `<div class="qq-fc-x" data-act="close">${X_ICON}</div></div>`;
        if (!d) {
            body = `<div class="qq-fc-empty"><div class="qq-fc-spin"></div>正在加载文件列表…</div>`;
        } else if (d.error) {
            body = `<div class="qq-fc-empty">${esc(d.error)}</div>`;
            foot = `<div class="qq-fc-btns"><button class="qq-fc-btn" data-act="browse">在浏览器中打开</button></div>`;
        } else {
            // 一半以上是图片就用网格（缩略图大），否则列表（文件名看得全）
            const files = d.files || [];
            const grid = files.length > 0 && files.filter(f => f.url).length * 2 >= files.length;
            const pic = f => f.url ? coverHtml(f.url, f.name) : `<div class="qq-fc-icon">${fileIcon(f.name)}</div>`;
            mask.classList.toggle('qq-fc-grid-mode', grid);
            const viewable = files.filter(f => f.url);
            const vattr = f => ` data-idx="${files.indexOf(f)}"` + (f.url ? ` data-view="${viewable.indexOf(f)}"` : '');
            body = !files.length ? '<div class="qq-fc-empty">没有文件</div>' : grid
                ? '<div class="qq-fc-grid">' + files.map(f =>
                    `<div class="qq-fc-tile" title="${esc(f.name)}"${vattr(f)}><div class="qq-fc-thumb">${pic(f)}</div>` +
                    `<div class="qq-fc-tname">${esc(f.name)}</div><div class="qq-fc-tsize">${fmtSize(f.size)}</div></div>`).join('') + '</div>'
                : files.map(f =>
                    `<div class="qq-fc-row" title="${esc(f.name)}"${vattr(f)}>${pic(f)}` +
                    `<div class="qq-fc-rname">${esc(f.name)}</div><div class="qq-fc-rsize">${fmtSize(f.size)}</div></div>`).join('');
            let status = `<span>保存到 ${esc(d.dir || '')}</span><span></span>`, bar = '', btns;
            const busy = p && p.phase === 'downloading';
            if (busy) {
                const pct = p.total ? p.received / p.total * 100 : 0;
                status = `<span>${esc(p.file || '准备下载…')}</span><span>${fmtSize(p.received)} / ${fmtSize(p.total)} · ${fmtSpeed(p.speed)}</span>`;
                bar = `<div class="qq-fc-bar"><i style="width:${pct.toFixed(1)}%"></i></div>`;
            } else if (p && p.phase === 'done') {
                status = `<span>已保存到 ${esc(p.dir)}</span><span></span>`;
            } else if (p && p.phase === 'error') {
                status = `<span class="bad">${esc(p.failed ? `${p.failed} 个文件下载失败` : (p.message || '下载失败'))}</span><span></span>`;
            }
            if (p && (p.phase === 'done' || p.phase === 'error')) {
                btns = `<button class="qq-fc-btn" data-act="reveal">打开文件夹</button>` +
                    `<button class="qq-fc-btn primary" data-act="download">${p.phase === 'error' ? '重试' : '重新下载'}</button>`;
            } else {
                btns = `<button class="qq-fc-btn" data-act="browse">在浏览器中打开</button>` +
                    `<button class="qq-fc-btn primary" data-act="download"${busy ? ' disabled' : ''}>${busy ? '下载中…' : `下载全部（${fmtSize(d.total)}）`}</button>`;
            }
            foot = `<div class="qq-fc-status">${status}</div>${bar}<div class="qq-fc-btns">${btns}</div>`;
        }
        mask.innerHTML = `<div class="qq-fc-modal">${head}${annHtml(d)}<div class="qq-fc-list">${body}</div>` +
            (foot ? `<div class="qq-fc-foot2">${foot}</div>` : '') + '</div>';
        wireImgs(mask);
        mask.querySelectorAll('[data-act]').forEach(el => el.addEventListener('click', () => act(el.dataset.act, code)));
        const ta = mask.querySelector('.qq-fc-ann .qq-fc-textarea');
        if (ta) {
            ta.addEventListener('input', () => { modal.annDraft = ta.value; });
            if (!modal.annSaving) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
        }
        const viewable = ((d && d.files) || []).map((f, idx) => ({ ...f, idx })).filter(f => f.url);
        mask.querySelectorAll('[data-view]').forEach(el => el.addEventListener('click', () => openViewer(viewable, +el.dataset.view)));
    }

    // 进度更新只改文字和进度条，不重建列表（缩略图不闪）
    function updateModalProgress() {
        const p = modal && progress.get(modal.code);
        const status = modal && modal.mask.querySelector('.qq-fc-status');
        const fill = modal && modal.mask.querySelector('.qq-fc-bar i');
        if (!p || p.phase !== 'downloading' || !status || !fill) return renderModal();
        status.children[0].textContent = p.file || '准备下载…';
        status.children[1].textContent = `${fmtSize(p.received)} / ${fmtSize(p.total)} · ${fmtSpeed(p.speed)}`;
        fill.style.width = (p.total ? p.received / p.total * 100 : 0).toFixed(1) + '%';
    }

    // 公告：有就显示；自己的闪传可以编辑（空着保存 = 删除公告）
    function annHtml(d) {
        if (!d || d.error || (!d.announcement && !d.canEdit)) return '';
        if (modal.annEditing) {
            return `<div class="qq-fc-ann"><div class="qq-fc-ann-h"><span>编辑公告</span></div>` +
                `<textarea class="qq-fc-textarea" maxlength="500" placeholder="留空保存即删除公告"${modal.annSaving ? ' disabled' : ''}>` +
                `${esc(modal.annDraft != null ? modal.annDraft : d.announcement || '')}</textarea>` +
                `<div class="qq-fc-btns"><button class="qq-fc-btn" data-act="ann-cancel"${modal.annSaving ? ' disabled' : ''}>取消</button>` +
                `<button class="qq-fc-btn primary" data-act="ann-save"${modal.annSaving ? ' disabled' : ''}>${modal.annSaving ? '保存中…' : '保存'}</button></div></div>`;
        }
        return `<div class="qq-fc-ann"><div class="qq-fc-ann-h"><span>公告</span>` +
            (d.canEdit ? `<span class="qq-fc-link" data-act="ann-edit">${d.announcement ? '编辑' : '添加公告'}</span>` : '') + `</div>` +
            `<div class="qq-fc-ann-text${d.announcement ? '' : ' muted'}">${esc(d.announcement || '还没有公告')}</div></div>`;
    }

    function act(what, code) {
        if (what === 'close') return closeModal();
        if (what === 'ann-edit') { modal.annEditing = true; modal.annDraft = null; return renderModal(); }
        if (what === 'ann-cancel') { modal.annEditing = false; return renderModal(); }
        if (what === 'ann-save') {
            const ta = modal.mask.querySelector('.qq-fc-ann .qq-fc-textarea');
            modal.annSaving = true;
            q.annEdit.push({ code, text: ta ? ta.value : '' });
            return renderModal();
        }
        if (what === 'reveal') return q.reveal.push(code);
        if (what === 'browse') return q.reveal.push('browse:' + code);
        if (what === 'download') {
            const cur = progress.get(code);
            // 已经在下载又点了一次（进度推送晚到时按钮还没置灰）：保留现有进度，
            // 主进程看到这个 code 还在 activeDl 里，会把最新进度补推回来
            if (!cur || cur.phase !== 'downloading') progress.set(code, { code, phase: 'downloading', received: 0, total: 0, speed: 0 });
            q.download.push(code);
            renderModal();
            renderCards(code);
        }
    }

    // ---------- 发送闪传：「文件」按钮下拉菜单里补一项 ----------
    // 菜单项照抄「发送离线文件」（克隆不带 Vue 的事件），图标用 QQ 自带的闪传图标。
    // 点了把当前聊天交给主进程（flashsend.cjs）：弹文件选择框、建闪传、发送。
    const SEND_MENU = '#id-func-bar-folder .bar-more-menu-inner';

    // 当前聊天：聊天区根组件的 props.peer（同时带 msgLogger）；找不到就看整个窗口是不是只有一个 peer
    function currentPeer() {
        const host = document.querySelector('[data-v-app]') || document.querySelector('#app');
        const stack = [host && host._vnode], seen = new Set(), all = new Map();
        let root = null, guard = 0;
        while (stack.length && guard++ < 300000) {
            const vn = stack.pop();
            if (!vn || typeof vn !== 'object') continue;
            const c = vn.component;
            if (c && !seen.has(c)) {
                seen.add(c);
                try {
                    const p = c.props && c.props.peer;
                    if (p && p.peerUid) {
                        const v = { chatType: p.chatType, peerUid: String(p.peerUid) };
                        all.set(v.chatType + ':' + v.peerUid, v);
                        if ('msgLogger' in c.props) root = v;
                    }
                } catch {}
                stack.push(c.subTree);
            }
            if (Array.isArray(vn.children)) stack.push(...vn.children);
            if (vn.suspense) stack.push(vn.suspense.activeBranch);
        }
        return root || (all.size === 1 ? [...all.values()][0] : null);
    }

    function addSendItems() {
        document.querySelectorAll(SEND_MENU).forEach(inner => {
            if (inner.querySelector('[data-qq-fc-send]')) return;
            const tpl = inner.querySelector('.q-context-menu-item');
            if (!tpl) return;
            const item = tpl.cloneNode(true);
            item.removeAttribute('id');
            item.dataset.qqFcSend = '';
            item.setAttribute('aria-label', '发送闪传');
            const text = item.querySelector('.q-context-menu-item__text');
            if (text) text.textContent = '发送闪传';
            const use = item.querySelector('use');
            if (use) use.setAttribute('href', '/_upper_/resource/icons/fast_folder_24.svg#fast_folder_24');
            item.addEventListener('click', e => {
                e.stopPropagation();
                const peer = currentPeer();
                if (peer) q.send.push(peer);
                else toast('发送闪传失败：不知道当前是哪个聊天');
                // 关菜单：QQ 的这个菜单在内部收到 Escape 时关闭（点遮罩不行，实测）
                inner.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            }, true);
            inner.appendChild(item);
        });
    }

    // ---------- 发送闪传对话框（选完文件后）：名称、有效期、公告 ----------
    let sendDlg = null;   // {id, mask, d, name, days, ann, busy, error}

    function closeSendDlg(sent) {
        if (!sendDlg) return;
        if (!sent) q.sendCancel.push({ id: sendDlg.id });
        sendDlg.mask.remove();
        sendDlg = null;
    }

    function renderSendDlg() {
        const s = sendDlg;
        const d = s.d;
        const total = d.files.reduce((n, f) => n + (f.size || 0), 0);
        const longOk = !d.quota || !d.quota.left || d.quota.left >= total;
        const rows = d.files.map(f => `<div class="qq-fc-row" title="${esc(f.name)}"><div class="qq-fc-icon">${fileIcon(f.name)}</div>` +
            `<div class="qq-fc-rname">${esc(f.name)}</div><div class="qq-fc-rsize">${fmtSize(f.size)}</div></div>`).join('');
        const hint = [];
        if (d.quota && d.quota.desc) hint.push(esc(d.quota.desc));
        if (s.days > 14 && !longOk) hint.push(`<span class="bad">长期分享额度剩余 ${fmtSize(d.quota.left)}，不够这次的 ${fmtSize(total)}</span>`);
        const dis = s.busy ? ' disabled' : '';
        s.mask.innerHTML = `<div class="qq-fc-modal">` +
            `<div class="qq-fc-head"><div class="qq-fc-icon">${FOLDER_ICON}</div><div class="qq-fc-htext">` +
            `<div class="qq-fc-htitle">发送闪传</div><div class="qq-fc-hsub">${d.files.length} 个文件 · ${fmtSize(total)} · 发送到当前聊天</div></div>` +
            `<div class="qq-fc-x" data-s="cancel">${X_ICON}</div></div>` +
            `<div class="qq-fc-form">` +
            `<div><span class="qq-fc-label">名称</span><input class="qq-fc-input" data-f="name" maxlength="100" value="${esc(s.name)}"${dis}></div>` +
            `<div><span class="qq-fc-label">文件</span><div class="qq-fc-flist">${rows}</div></div>` +
            `<div><span class="qq-fc-label">有效期</span><div class="qq-fc-seg">` +
            d.days.map(n => `<button data-days="${n}" class="${n === s.days ? 'on' : ''}"${dis}>${n} 天</button>`).join('') + `</div>` +
            (hint.length ? `<div class="qq-fc-hint">${hint.join('<br>')}</div>` : '') + `</div>` +
            `<div><span class="qq-fc-label">公告（可选）</span><textarea class="qq-fc-textarea" data-f="ann" maxlength="500" placeholder="接收方打开闪传时能看到"${dis}>${esc(s.ann)}</textarea></div>` +
            `</div>` +
            `<div class="qq-fc-foot2"><div class="qq-fc-btns">` +
            (s.error ? `<span class="qq-fc-err" title="${esc(s.error)}">${esc(s.error)}</span>` : '') +
            `<button class="qq-fc-btn" data-s="cancel"${dis}>取消</button>` +
            `<button class="qq-fc-btn primary" data-s="send"${dis}>${s.busy ? '发送中…' : '发送'}</button></div></div></div>`;
        s.mask.querySelector('[data-f="name"]').addEventListener('input', e => { s.name = e.target.value; });
        s.mask.querySelector('[data-f="ann"]').addEventListener('input', e => { s.ann = e.target.value; });
        s.mask.querySelectorAll('[data-days]').forEach(b => b.addEventListener('click', () => { s.days = +b.dataset.days; s.error = ''; renderSendDlg(); }));
        s.mask.querySelectorAll('[data-s="cancel"]').forEach(b => b.addEventListener('click', () => { if (!s.busy) closeSendDlg(); }));   // busy 时 X/取消都关不掉（遮罩点击已有同样的挡法）
        s.mask.querySelector('[data-s="send"]').addEventListener('click', () => {
            s.busy = true;
            s.error = '';
            q.sendConfirm.push({ id: s.id, name: s.name, days: s.days, announcement: s.ann });
            renderSendDlg();
        });
    }

    function openSendDlg(d) {
        closeModal();
        if (sendDlg) closeSendDlg();
        ensureStyle();
        syncTheme(document.body);
        const mask = document.createElement('div');
        mask.className = 'qq-fc-mask';
        skin(mask, othersBubble(), false);
        mask.addEventListener('mousedown', e => { if (e.button === 0 && e.target === mask && !sendDlg.busy) closeSendDlg(); });
        markShown(mask);
        document.body.appendChild(mask);
        sendDlg = { id: d.id, mask, d, name: d.name || '', days: d.days[0], ann: '', busy: false, error: '' };
        renderSendDlg();
        const input = mask.querySelector('[data-f="name"]');
        if (input) { input.focus(); input.select(); }
    }

    // ---------- 调试 ----------
    function describe(node, anchor, hide) {
        const chain = [];
        for (let el = node.parentElement, i = 0; el && i < 10; el = el.parentElement, i++)
            chain.push(el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '') + (el === anchor ? '  <= anchor' + (hide ? '(hidden)' : '') : ''));
        return { text: (anchor.textContent || '').trim().slice(0, 160), chain };
    }

    // ---------- 与主进程的接口 ----------
    // 只看快照、不动队列：主进程把这一批都派发完才调 __qqFlashcardPollAck 删这一批，
    // 派发中途失败就整批留到下一轮重试，不丢单；期间新进队列的不在快照里，Ack 也删不到它们
    let peeked = null;   // 上次 Poll 快照里各队列的原元素（同引用），Ack 时按引用只删这些
    window.__qqFlashcardPoll = () => {
        peeked = {
            meta: [...q.meta], open: [...q.open], download: [...q.download], reveal: [...q.reveal],
            actions: [...q.actions], send: [...q.send], sendConfirm: [...q.sendConfirm],
            sendCancel: [...q.sendCancel], annEdit: [...q.annEdit], debug: [...debugQ],
        };
        return {
            meta: peeked.meta, open: peeked.open, download: peeked.download,
            reveal: peeked.reveal.filter(x => !x.startsWith('browse:')),
            actions: peeked.actions, send: peeked.send,
            sendConfirm: peeked.sendConfirm, sendCancel: peeked.sendCancel, annEdit: peeked.annEdit,
            browse: peeked.reveal.filter(x => x.startsWith('browse:')).map(x => x.slice(7)),
            debug: peeked.debug,
        };
    };
    window.__qqFlashcardPollAck = () => {
        if (!peeked) return;
        const drop = (arr, items) => {
            for (const it of items) { const i = arr.indexOf(it); if (i >= 0) arr.splice(i, 1); }
        };
        for (const code of peeked.meta) q.meta.delete(code);
        drop(q.open, peeked.open); drop(q.download, peeked.download); drop(q.reveal, peeked.reveal);
        drop(q.actions, peeked.actions); drop(q.send, peeked.send);
        drop(q.sendConfirm, peeked.sendConfirm); drop(q.sendCancel, peeked.sendCancel);
        drop(q.annEdit, peeked.annEdit); drop(debugQ, peeked.debug);
        peeked = null;
    };
    window.__qqFlashcardEnrich = meta => {
        if (!meta || !meta.code) return;
        metas.set(meta.code, meta);
        renderCards(meta.code);
        if (modal && modal.code === meta.code && !modal.detail) renderModal();
    };
    window.__qqFlashcardSendDialog = d => { if (d && d.id && Array.isArray(d.files)) openSendDlg(d); };
    window.__qqFlashcardSendResult = (id, ok, msg) => {
        if (!sendDlg || sendDlg.id !== id) return;
        if (ok) return closeSendDlg(true);
        sendDlg.busy = false;
        sendDlg.error = '发送失败：' + (msg || '未知错误');
        renderSendDlg();
    };
    window.__qqFlashcardAnnEditFailed = code => {
        if (!modal || modal.code !== code) return;
        modal.annSaving = false;
        renderModal();
    };
    window.__qqFlashcardShowDetail = (code, detail) => {
        if (!modal || modal.code !== code) return;
        if (modal.annSaving) { modal.annSaving = false; modal.annEditing = false; modal.annDraft = null; }
        modal.detail = detail;
        if (!detail.error && !metas.has(code)) metas.set(code, { ...detail, files: undefined });
        renderModal();
    };
    window.__qqFlashcardProgress = p => {
        if (!p || !p.code) return;
        const prev = progress.get(p.code);
        progress.set(p.code, p);
        if (modal && modal.code === p.code) {
            if (prev && prev.phase === p.phase && p.phase === 'downloading') updateModalProgress();
            else renderModal();
        }
        renderCards(p.code);
    };
    // 打开时才发现已删除/过期（卡片元数据是早先查的）：卡片改成失效
    window.__qqFlashcardGone = (code, reason) => {
        metas.set(code, { ...(metas.get(code) || {}), code, invalid: true, reason });
        renderCards(code);
    };
    window.__qqFlashcardToast = msg => toast(String(msg || ''));
    window.__qqFlashcardDebugOn = () => { debugOn = true; schedule(); };

    // 新出现的闪传链接当场处理：MutationObserver 的回调在浏览器绘制之前执行，原始的闪传话术
    // 不会先闪一下再变成卡片。其余变动照旧节流扫描（会话列表、自己的卡片重绘等）。
    const hasLink = n => (n.nodeType === 1 || n.nodeType === 3) && (n.textContent || '').includes('qfile.qq.com/q/');
    new MutationObserver(records => {
        let any = false;
        for (const r of records) {
            if (r.type === 'characterData' ? hasLink(r.target) : [...r.addedNodes].some(hasLink)) {
                try { scan(); } catch (e) { console.warn('[qq-flashcard]', e); }
                return;
            }
            // removedNodes 也要排进去：Vue 复用/删掉消息节点时 removal 本身不带 addedNodes，
            // 只看 addedNodes 会漏掉这一轮清理，旧卡片还留在已复用的节点上（scan 里有核对逻辑）
            any = any || r.addedNodes.length > 0 || r.removedNodes.length > 0 || r.type === 'characterData';
        }
        if (any) schedule();
    }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    schedule();
})();
