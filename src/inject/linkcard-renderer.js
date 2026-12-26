// 链接预览卡片（聊天窗口部分，由 linkcard.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//
// 像 Discord 那样，在带链接的消息气泡下面画预览卡片：站点名（带图标）、作者（视频）、标题、简介；
// 横图大图放在下面（视频叠一个播放键），小图放在右边；直接是图片的链接只显示图片。一条消息最多 3 张，链接去重。
//
// QQ 把消息里识别出的链接画成 .text-element > span.text-link，这里只认这些（QQ 自己判断过是链接），
// 不去正则匹配全文。闪传链接（qfile.qq.com/q/）交给 flashcard，引用框（.reply-element）里的不管。
// 卡片放在消息（.message-container，网格布局）里单独的一行，排在表情回应下面：表情回应是贴着气泡的，
// 卡片不插在两者中间。QQ 自己的 .link-info（同一类数据，大多是空的）在出了卡片的消息里隐藏。
// 消息列表的节点会被复用给别的消息，每次扫描都核对气泡里的链接和卡片对不对得上，对不上就撤掉重画。
//
// 只请求出现在屏幕上的消息（IntersectionObserver）。结果由主进程回推 __qqfixLinkCardData(url, data)；
// 主进程排不过来时回推 __qqfixLinkCardRetry(url)，下次看到再要。
// 有图的卡片先在后台把图加载完、知道尺寸再画（大图还是小图一次定好，聊天记录不会跳），最多等 5 秒；
// 图加载失败就画没有图的卡片，图片链接则不出卡片。
// 点卡片任何地方都用系统默认浏览器打开（交给主进程 shell.openExternal）；双击（选词）不算。
// 图片直接 <img> 加载，不带 Referer（不少图床防盗链），地址由主进程把过关；颜色跟随 QQ 主题
// （文字用 currentColor 派生，标题用 Discord 的蓝色，按主题深浅取色）。
(() => {
    if (window.__qqfixLinkCard) return;
    window.__qqfixLinkCard = true;

    const BUBBLE = '.msg-content-container';
    const HOST = '.message-container';   // 一条消息（头像、昵称、气泡、表情回应）
    const MAX_CARDS = 3;
    const POLL_MAX = 20;
    const MAX_DATA = 1000;          // 记住的链接数（超过删最早的）
    const IMG_WAIT = 5000;          // 等图片加载最多这么久
    const DBLCLICK_MS = 250;        // 单击后等这么久没有第二下才打开（双击是在选词）
    const MENU = '.aio-right-click-menu, .q-context-menu';
    const MENU_ITEM = '.q-context-menu-item';
    const MENU_TEXT = '.q-context-menu-item__text';
    const data = new Map();         // url -> 'pending' | null（没有卡片）| {…}
    const sizes = new Map();        // 图片地址 -> 'loading' | 'error' | {w, h}
    const queue = [];               // 待请求的 url
    const opens = [];               // 要用浏览器打开的 url，主进程下次轮询时取走
    let contextLink = null;         // 最近一次右键的聊天链接
    const visible = new WeakSet();  // 出现在屏幕上的气泡
    const watched = new WeakSet();
    const boxes = new WeakMap();    // 气泡 -> {key, shown, box}
    const io = new IntersectionObserver(entries => {
        let any = false;
        for (const e of entries) {
            if (e.isIntersecting) { visible.add(e.target); any = true; } else visible.delete(e.target);
        }
        if (any) schedule();
    }, { rootMargin: '200px 0px' });

    function remember(map, k, v) {
        map.delete(k);
        map.set(k, v);
        if (map.size > MAX_DATA) map.delete(map.keys().next().value);
    }

    // 气泡里 QQ 识别出的链接（去重、去掉闪传、最多 MAX_CARDS 个）
    function linksOf(bubble) {
        const out = [];
        for (const a of bubble.querySelectorAll('.text-element .text-link')) {
            if (a.closest('.reply-element')) continue;
            let u = (a.textContent || '').trim();
            // QQ 也把不带协议的「github.com/xxx」「www.bilibili.com」识别成链接，补上 https://
            if (/^(?:[\p{L}\p{N}_-]+\.)+[\p{L}\p{N}_-]{2,}(?::\d+)?(?:[/?#]\S*)?$/iu.test(u)) u = 'https://' + u;
            if (!/^https?:\/\/[^\s]+$/i.test(u) || /^https?:\/\/qfile\.qq\.com\/q\//i.test(u)) continue;
            try { u = new URL(u).href; } catch { continue; }
            if (!out.includes(u)) out.push(u);
            if (out.length >= MAX_CARDS) break;
        }
        return out;
    }

    // ---------- 图片：先加载、量尺寸 ----------
    function probe(src) {
        sizes.set(src, 'loading');
        const im = new Image();
        im.referrerPolicy = 'no-referrer';
        const done = v => {
            if (sizes.get(src) !== 'loading') return;
            remember(sizes, src, v);
            schedule();
        };
        im.onload = () => done(im.naturalWidth && im.naturalHeight ? { w: im.naturalWidth, h: im.naturalHeight } : 'error');
        im.onerror = () => done('error');
        setTimeout(() => done('error'), IMG_WAIT);
        im.src = src;
    }

    // 卡片用哪张图：依次试 image、fallbackImage。返回 {src, w, h} | 'loading' | null（没有能用的图）
    function pickImage(d) {
        for (const src of [d.image, d.fallbackImage]) {
            if (!src) continue;
            const s = sizes.get(src);
            if (s === undefined) { probe(src); return 'loading'; }
            if (s === 'loading') return 'loading';
            if (s !== 'error') return { src, w: s.w, h: s.h };
        }
        return null;
    }

    // ---------- 画卡片 ----------
    const h = (tag, cls, text) => {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text) el.textContent = text;
        return el;
    };

    function img(src, cls) {
        const el = h('img', cls);
        el.referrerPolicy = 'no-referrer';
        el.decoding = 'async';
        el.draggable = false;
        el.alt = '';
        el.onerror = () => {
            if (sizes.has(src)) { remember(sizes, src, 'error'); schedule(); }   // 卡片图：按没有图重画
            else el.remove();                                                     // 站点图标：去掉就行
        };
        el.src = src;
        return el;
    }

    function linkFromTarget(target) {
        if (!(target instanceof Element)) return null;
        const link = target.closest('.text-element .text-link');
        const textElement = target.closest('.text-element');
        const source = link || textElement;
        if (!source || source.closest('.reply-element')) return null;
        const match = (source.textContent || '').match(
            /(?:https?:\/\/[^\s<>"']+|(?:[\p{L}\p{N}_-]+\.)+[\p{L}\p{N}_-]{2,}(?::\d+)?(?:[/?#][^\s<>"']*)?|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#][^\s<>"']*)?|\[[0-9a-f:]+\](?::\d+)?(?:[/?#][^\s<>"']*)?)/iu);
        if (!match) return null;
        let url = match[0].replace(/[.,，。!?！？)\]}]+$/, '');
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        try { return new URL(url).href; } catch { return null; }
    }

    function closeContextMenu() {
        try { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch {}
    }

    function addBrowserItem(menu) {
        if (!contextLink || Date.now() - contextLink.time > 2000 || menu.querySelector('[data-qqfix-open-browser]')) return;
        const items = [...menu.querySelectorAll(MENU_ITEM)];
        if (!items.length) return;
        const item = items[0].cloneNode(true);
        item.removeAttribute('id');
        item.dataset.qqfixOpenBrowser = '';
        const label = item.querySelector(MENU_TEXT);
        if (label) label.textContent = '用浏览器打开';
        const icon = item.querySelector('use');
        if (icon) {
            const href = '/_upper_/resource/icons/browser_24.svg#browser_24';
            icon.setAttribute('href', href);
            icon.setAttribute('xlink:href', href);
        }
        item.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const request = contextLink;
            contextLink = null;
            closeContextMenu();
            if (request && Date.now() - request.time <= 5000) opens.push(request.url);
        }, true);
        const copyItem = items.find(entry =>
            (entry.querySelector(MENU_TEXT)?.textContent || entry.textContent || '').trim() === '复制');
        (copyItem || items[0]).after(item);
    }

    function rememberContextLink(event) {
        if (event.target instanceof Element && event.target.closest(MENU)) return;
        const url = linkFromTarget(event.target);
        contextLink = url ? { url, time: Date.now() } : null;
    }
    document.addEventListener('contextmenu', rememberContextLink, true);

    const menuObserver = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
            if (node instanceof Element) {
                if (node.matches(MENU)) addBrowserItem(node);
                node.querySelectorAll(MENU).forEach(addBrowserItem);
                const menu = node.closest(MENU);
                if (menu) addBrowserItem(menu);
            }
        }
    });
    menuObserver.observe(document.documentElement, { childList: true, subtree: true });

    // 点卡片任何地方都用系统浏览器打开。按下后拖动过（在选文字）不算；双击（选词）不算，
    // 所以单击后等一下，没有第二下才打开
    function clickable(c, url) {
        let down = null, timer = null;
        c.addEventListener('mousedown', ev => { down = ev.button === 0 ? [ev.clientX, ev.clientY] : null; });
        c.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            const moved = !down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 4;
            down = null;
            clearTimeout(timer);
            timer = null;
            if (moved || ev.detail > 1) return;
            timer = setTimeout(() => { timer = null; opens.push(url); }, DBLCLICK_MS);
        });
        return c;
    }

    function card(d, pic) {
        if (d.imageOnly) {
            const c = h('div', 'qqfix-lc-card qqfix-lc-image');
            c.append(img(pic.src, 'qqfix-lc-media'));
            return clickable(c, d.url);
        }
        const c = clickable(h('div', 'qqfix-lc-card'), d.url);
        const body = h('div', 'qqfix-lc-body');
        const site = h('div', 'qqfix-lc-site');
        if (d.icon) site.append(img(d.icon, 'qqfix-lc-icon'));
        site.append(h('span', '', d.site));
        body.append(site);
        if (d.author) body.append(h('div', 'qqfix-lc-author', d.author));
        const title = h('div', 'qqfix-lc-title', d.title);   // 不用 <a href>：中键会让 QQ 开新窗口
        title.title = d.url;
        body.append(title);
        if (d.desc) body.append(h('div', 'qqfix-lc-desc', d.desc));
        c.append(body);
        if (pic) {
            // 大图：主进程给了提示（summary_large_image、视频、og:image 宽高），或者图本身够宽、是横图
            const large = d.large || (pic.w >= 300 && pic.w / pic.h >= 1.3);
            if (large) {
                c.classList.add('qqfix-lc-large');
                const m = h('div', 'qqfix-lc-mediabox' + (d.video ? ' qqfix-lc-video' : ''));
                m.append(img(pic.src, 'qqfix-lc-media'));
                c.append(m);
            } else {
                c.append(img(pic.src, 'qqfix-lc-thumb'));
            }
        }
        return c;
    }

    // 气泡所在的消息：卡片挂在它下面，位置由网格决定（见样式）
    const hostOf = bubble => bubble.closest(HOST);
    // 卡片还在这个气泡的消息里吗
    const placed = (bubble, box) => box.isConnected && box.parentElement === hostOf(bubble);

    function render(bubble, links) {
        const key = links.join('\n');
        const cur = boxes.get(bubble);
        // 能画的卡片：数据到了、图片有了结果（加载中的先不画）；图片链接的图加载失败就不画
        const ready = [];
        for (const u of links) {
            const d = data.get(u);
            if (!d || typeof d !== 'object') continue;
            const pic = d.image ? pickImage(d) : null;
            if (pic === 'loading' || (d.imageOnly && !pic)) continue;
            ready.push({ d, pic });
        }
        const shown = ready.map(x => x.d.url + ' ' + (x.pic ? x.pic.src : '')).join('\n');
        if (cur && cur.key === key && cur.shown === shown && placed(bubble, cur.box)) return;
        if (cur) drop(bubble);
        const host = hostOf(bubble);
        if (!ready.length || !host) return;
        const box = h('div', 'qqfix-lc');
        box.dataset.qqfixLcFor = key;
        box.addEventListener('dragstart', ev => ev.preventDefault());
        for (const { d, pic } of ready) box.append(card(d, pic));
        host.append(box);
        bubble.dataset.qqfixLc = '';   // 隐藏 QQ 自己的 .link-info
        boxes.set(bubble, { key, shown, box });
    }

    function drop(bubble) {
        const cur = boxes.get(bubble);
        if (cur) cur.box.remove();
        boxes.delete(bubble);
        delete bubble.dataset.qqfixLc;
    }

    // 标题用 Discord 那样的蓝色，深浅按 QQ 主题（别人消息的文字颜色是浅色 = 深色主题）
    let colorAt = 0;
    function syncLinkColor() {
        if (Date.now() - colorAt < 2000) return;   // 读计算样式会触发样式重算，不用每次扫描都读
        colorAt = Date.now();
        const b = document.querySelector('.container--others') || document.querySelector(BUBBLE);
        if (!b) return;
        const m = /(\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(b).color);
        if (!m) return;
        const dark = (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) > 140;
        const c = dark ? '#00a8fc' : '#006ce7';
        if (document.documentElement.style.getPropertyValue('--qqfix-lc-link') !== c)
            document.documentElement.style.setProperty('--qqfix-lc-link', c);
    }

    let pending = false;
    function scan() {
        pending = false;
        syncLinkColor();
        // 撤掉对不上的卡片（气泡节点被换掉、卡片被挪走）
        for (const box of document.querySelectorAll('.qqfix-lc')) {
            const p = box.parentElement;
            const b = p && p.querySelector(BUBBLE);   // 一条消息里只有一个气泡
            const cur = b && boxes.get(b);
            if (!(cur && cur.box === box && placed(b, box))) box.remove();
        }
        for (const bubble of document.querySelectorAll(BUBBLE)) {
            try {
                const links = linksOf(bubble);
                if (!links.length) {
                    if (boxes.has(bubble)) drop(bubble);
                    continue;
                }
                if (!watched.has(bubble)) { watched.add(bubble); io.observe(bubble); }
                if (visible.has(bubble)) {
                    for (const url of links) if (!data.has(url)) { remember(data, url, 'pending'); queue.push(url); }
                }
                render(bubble, links);
            } catch (error) {
                console.warn('[qq-linkcard]', error);
            }
        }
    }
    // DOM 一有变化就会调到这里（滚动时每帧都有），最多 100ms 扫一次
    function schedule() {
        if (pending) return;
        pending = true;
        setTimeout(scan, 100);
    }

    window.__qqfixLinkCardPoll = () => ({ req: queue.splice(0, POLL_MAX), open: opens.splice(0, 3) });
    window.__qqfixLinkCardData = (url, d) => { remember(data, url, d || null); schedule(); };
    window.__qqfixLinkCardRetry = url => { if (data.get(url) === 'pending') data.delete(url); schedule(); };

    const style = h('style');
    style.id = 'qqfix-lc-style';
    style.textContent = `
/* 消息是 6 列的网格，三行：昵称、content（气泡）、tips（表情回应，贴 content 列的左边）。
   卡片放在这三行后面新的一行，从 content 列起一直跨到那个 1fr 的空列：跨了弹性列的格子不参与算 content 列的宽度，
   卡片再宽也不会把 content 列撑开（撑开了，自己发的短消息下面的表情回应会离气泡老远）。
   自己的消息（--align-right）网格是反过来的，1fr 的空列是第 2 列，卡片靠右。 */
.qqfix-lc{display:flex;flex-direction:column;align-items:flex-start;gap:6px;margin-top:6px;
  grid-row:-1;grid-column:content-start / -1;justify-self:start;max-width:min(432px,100%);min-width:0}
${HOST}--align-right>.qqfix-lc{grid-column:2 / content-end;justify-self:end;align-items:flex-end}
${BUBBLE}[data-qqfix-lc] .link-info{display:none!important}
.qqfix-lc-card{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:12px;
  width:fit-content;max-width:100%;padding:10px 12px 12px;border-radius:8px;
  border:1px solid color-mix(in srgb,currentColor 10%,transparent);
  background:color-mix(in srgb,currentColor 6%,transparent);
  font-size:13px;line-height:1.4;text-align:left;cursor:pointer;user-select:text;overflow:hidden}
.qqfix-lc-card:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.qqfix-lc-card.qqfix-lc-large{width:432px}
.qqfix-lc-body{min-width:0;display:flex;flex-direction:column;gap:4px}
.qqfix-lc-site{display:flex;align-items:center;gap:6px;font-size:12px;opacity:.7;min-width:0}
.qqfix-lc-site span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qqfix-lc-icon{width:16px;height:16px;border-radius:3px;object-fit:contain;flex:none}
.qqfix-lc-author{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qqfix-lc-title{font-size:14px;font-weight:600;color:var(--qqfix-lc-link,#1e88e5)!important;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.qqfix-lc-card:hover .qqfix-lc-title{text-decoration:underline}
.qqfix-lc-desc{font-size:13px;opacity:.85;white-space:pre-line;word-break:break-word;
  display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.qqfix-lc-thumb{grid-column:2;grid-row:1;width:80px;height:80px;object-fit:cover;border-radius:4px;align-self:start}
.qqfix-lc-mediabox{grid-column:1 / -1;position:relative;margin-top:10px;line-height:0}
.qqfix-lc-media{display:block;max-width:100%;max-height:300px;border-radius:4px;object-fit:contain}
.qqfix-lc-large .qqfix-lc-media{width:100%;height:auto;object-fit:cover}
.qqfix-lc-video::after{content:"";position:absolute;left:50%;top:50%;width:48px;height:48px;margin:-24px 0 0 -24px;
  border-radius:50%;background:rgba(0,0,0,.6) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='white' d='M8 5v14l11-7z'/%3E%3C/svg%3E") center/26px no-repeat;
  pointer-events:none}
.qqfix-lc-image{padding:0;border:0;background:none;display:block}
.qqfix-lc-image .qqfix-lc-media{max-width:min(400px,100%)}
`;
    (document.head || document.documentElement).appendChild(style);

    // 要重新扫描的变化：节点增删（自己的卡片除外）、消息正文的文字（Vue 复用节点时可能只改文本节点）
    const ours = n => n.nodeType === 1 && (n.classList.contains('qqfix-lc') || !!n.closest('.qqfix-lc'));
    const mo = new MutationObserver(list => {
        for (const m of list) {
            if (m.type === 'characterData') {
                const p = m.target.parentElement;
                if (p && p.closest('.text-element')) return schedule();
            } else if (!ours(m.target) && ![...m.addedNodes, ...m.removedNodes].every(ours)) {
                return schedule();
            }
        }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    scan();

    // 撤掉本脚本的一切（开发时重新注入前调用；正常运行用不到）
    window.__qqfixLinkCardStop = () => {
        mo.disconnect();
        menuObserver.disconnect();
        document.removeEventListener('contextmenu', rememberContextLink, true);
        io.disconnect();
        style.remove();
        for (const b of document.querySelectorAll('[data-qqfix-lc]')) drop(b);
        document.querySelectorAll('.qqfix-lc').forEach(e => e.remove());
        window.__qqfixLinkCardPoll = window.__qqfixLinkCardData = window.__qqfixLinkCardRetry = undefined;
        window.__qqfixLinkCard = false;
    };
})();
