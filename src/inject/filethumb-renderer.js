// 图片文件消息显示成大图预览（聊天窗口部分，由 filethumb.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//
// 别人用「文件」发来的图片，手机 QQ 把文件卡片画成一张大图，底部叠着文件名和大小；
// Linux QQ 只画普通文件卡片：文件名、通用的图片图标、大小。
// 缩略图其实内核已经下载好了：fileElement.picThumbPath（Map，750 → nt_data/File/Thumb/<md5>_750.jpg，
// 内容可能是 PNG，浏览器照样认），只是界面没用它。
//
// 文件下载到本地之后，QQ 自己会换成图片预览（.msg-preview.file-element：图片铺满，底部渐变上
// 写文件名和「大小 已下载」），用的也是这张缩略图；没下载的（.normal-file）才只有图标。
// 所以这里只处理 .normal-file，照着 QQ 自己的预览样式画（尺寸、边框、圆角、渐变、字号都抄它的），
// 下载完 QQ 换成它的预览时不跳样式。
// 只认文件名是图片扩展名的：视频、PDF 等也带缩略图（第一帧 / 首页），它们保持 QQ 原来的文件卡片。
//
// 不改 QQ 的组件，只给 .file-element 打 data-qqfix-pic 属性、设缩略图和宽高两个 CSS 变量，
// 由下面的样式画（Vue 重绘时会整体改写 class 和绑定的样式，但不碰别的属性和自定义变量）。
// 原来的小图标框去掉通用图标和「未下载」的灰色方块、挪到卡片里面的右下角，QQ 的下载 / 进度圆圈仍显示在那里。
// 缩略图不一定在：内核只在某些情况下（自动下载设置、机器人框架替你下载等）预先下载它。
// 读不出来、而且卡片真的出现在屏幕上时，让主进程调内核的 downloadRichMedia（thumbSize 750）下载
// （对图片文件这其实就是原图，所以只下看得见的，滚动经过的不下）；下载期间保持普通卡片，
// 主进程确认下载完再通知这里读一次；下载失败或超时会通知 __qqfixFileThumbFail，隔 5、10 秒再试，
// 一共最多请求 3 次。
// 卡片对应哪条消息从 Vue 组件的 props.msgElement 读；节点被复用给别的消息时会重新核对。
//
// 点击：QQ 里图片和下载后的图片文件都是双击打开图片查看器，没下载的文件卡片单击就开始下载。
// 画成大图之后单击还是下载就很别扭，所以这里把它改得和图片一样：双击用 QQ 自己的查看器看这张
// 缩略图，不下载文件；单击不再下载，要下载点卡片右下角的圆圈（.file-icon）。那个圆圈是 QQ 的，
// 下载中点它取消、暂停时点它继续，但没下载时它把点击吞掉却什么都不做，所以那种状态下由这里
// 把点击转给卡片，让 QQ 原来的单击下载去处理。
// 查看器是聊天窗口给主进程发一条 BusinessApi/openMediaViewer 打开的（实测 QQ 3.2.36，
// 双击下载后的图片文件时就是这条，subType 是 file），这里照着发，原图路径填缩略图。
// 前后翻页不用管：查看器会回头找聊天窗口要相邻的图片，那部分还是 QQ 自己处理。
//
// 下载过、后来本地文件被删掉或移走的图片：QQ 仍画成它自己的预览，双击时一边开查看器一边重新下载。
// 这里让它和没下载的一样：双击只用缩略图打开查看器，要下载点 QQ 放在卡片旁边的下载按钮
// （.file-status__btn）。文件在不在用 appimg:// 的 HEAD 请求看（只读本地磁盘，几毫秒），鼠标移到卡片上
// 和按下时各看一次；文件还在的不碰，照旧由 QQ 打开原图。标记是 data-qqfix-gone 属性，值是缩略图路径。
(() => {
    if (window.__qqfixFileThumb) return;
    window.__qqfixFileThumb = true;

    const SELECTOR = '.file-element';
    const MAX = 324, MIN_W = 130, MIN_H = 140;   // 和 QQ 自己的图片预览一样
    const MAX_SIZE = 10 << 20;      // 超过这个大小的文件不自动下（主进程也是这个上限）
    const TRIES = 3, RETRY_MS = 5000;
    const POLL_MAX = 20;            // 主进程每次最多处理这么多个请求
    const owners = new WeakMap();   // .file-element -> {c: 文件组件, rec: 所在消息的 msgRecord}
    const dlQueue = [];             // 要下载缩略图的 {msgId, chatType, peerUid, elementId, thumb, size}
    const requested = new Set();    // 已请求、主进程还没回话的缩略图路径
    const tries = new Map();        // 缩略图路径 -> {n: 请求过几次, next: 失败后多久才能再请求}
    const visible = new WeakSet();  // 出现在屏幕上的卡片
    const watched = new WeakSet();
    const io = new IntersectionObserver(entries => {
        let any = false;
        for (const e of entries) {
            if (e.isIntersecting) { visible.add(e.target); any = true; } else visible.delete(e.target);
        }
        if (any) schedule();
    });
    const state = new WeakMap();    // .file-element -> {thumb}（节点被复用时据此重置）
    const sizes = new Map();        // 缩略图路径 -> 宽高比（或 'loading' / 'error'）
    const dims = new Map();         // 缩略图路径 -> [宽, 高]（打开查看器时要）

    // 只有图片文件才画成大图。视频、PDF 等也会带 picThumbPath（发送端生成的第一帧 / 首页），
    // 画成大图后看着像图片，单击下载又被下面拦掉、双击只能看那一帧，视频就没法下载播放了。
    // 按消息里的原文件名判断（发送端的文件名，和本地缓存那些乱起的扩展名不是一回事）。
    const IMAGE_EXT = /\.(jpe?g|jpe|jfif|png|apng|gif|webp|bmp|heic|heif|avif|tiff?)$/i;

    function thumbOf(msgElement) {
        try {
            const fe = msgElement && msgElement.fileElement;
            if (!fe || !IMAGE_EXT.test(String(fe.fileName || ''))) return '';
            const map = fe.picThumbPath;
            if (!map) return '';
            const paths = map instanceof Map ? [...map.values()] : Object.values(map);
            return paths.find(p => typeof p === 'string' && p.startsWith('/')) || '';
        } catch {
            return '';
        }
    }

    const urlOf = p => 'appimg://' + p;
    const cssUrl = p => `url("${urlOf(p).replace(/["\\\n]/g, c => '\\' + c)}")`;

    // 从 Vue 根节点往下找渲染这个 .file-element 的组件（只进入包含它的分支），
    // 顺带记下路上最近的带 msgRecord 的组件（下载缩略图要消息 ID 和会话）
    function findOwner(el) {
        const row = el.closest('.ml-item') || el;
        const host = el.closest('[data-v-app]') || document.querySelector('#app');
        const stack = [[host && host._vnode, null]];
        let guard = 0;
        while (stack.length && guard++ < 200000) {
            const [n, rec0] = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.el instanceof Element && !n.el.contains(row) && !row.contains(n.el)) continue;
            const c = n.component;
            let rec = rec0;
            if (c) {
                try { if (c.props && c.props.msgRecord && c.props.msgRecord.msgId) rec = c.props.msgRecord; } catch {}
                if (c.subTree && c.subTree.el === el && c.props && 'msgElement' in c.props) return { c, rec };
                stack.push([c.subTree, rec]);
            }
            if (Array.isArray(n.children)) for (const x of n.children) stack.push([x, rec]);
            if (n.suspense) stack.push([n.suspense.activeBranch, rec]);
        }
        return null;
    }

    function requestDownload(o, thumb) {
        if (requested.has(thumb)) return;
        const me = o.c.props.msgElement, rec = o.rec;
        if (!rec || !me || !me.elementId) return;
        const fe = me.fileElement || {};
        const size = Number(fe.fileSize || 0);
        if (size > MAX_SIZE) return;
        const t = tries.get(thumb) || { n: 0, next: 0 };
        if (t.n >= TRIES || Date.now() < t.next) return;
        t.n++;
        tries.set(thumb, t);
        requested.add(thumb);
        dlQueue.push({ msgId: String(rec.msgId), chatType: rec.chatType, peerUid: String(rec.peerUid),
            elementId: String(me.elementId), thumb, size, md5: String(fe.fileMd5 || '') });
    }

    // 读缩略图的尺寸；读不出来就是还没下载好
    function probe(path) {
        sizes.set(path, 'loading');
        const img = new Image();
        img.onload = () => {
            const r = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
            sizes.set(path, r);
            dims.set(path, [img.naturalWidth, img.naturalHeight]);
            schedule();
        };
        img.onerror = () => { sizes.set(path, 'error'); schedule(); };
        img.src = urlOf(path);
    }

    function off(el) {
        if (!('qqfixPic' in el.dataset)) return;
        delete el.dataset.qqfixPic;
        el.style.removeProperty('--qqfix-thumb');
        el.style.removeProperty('--qqfix-w');
        el.style.removeProperty('--qqfix-h');
    }

    // QQ 自己的预览（.msg-preview）：看本地文件还在不在，不在就打上标记，双击时由这里打开查看器
    function checkGone(el) {
        let o = owners.get(el);
        if (!o || o.c.isUnmounted) {
            o = findOwner(el);
            if (!o) return;
            owners.set(el, o);
        }
        const me = o.c.props.msgElement, path = me && me.fileElement && me.fileElement.filePath, thumb = thumbOf(me);
        if (el.dataset.qqfixGone !== thumb) delete el.dataset.qqfixGone;   // 节点被复用给了别的消息
        if (!path || !thumb) return;
        if (!sizes.has(thumb)) probe(thumb);   // 打开查看器时要缩略图的尺寸；读不出来就不拦
        fetch('appimg://' + encodeURI(path), { method: 'HEAD' }).then(() => false, () => true).then(gone => {
            const now = !o.c.isUnmounted && o.c.props.msgElement;
            if (!now || now.elementId !== me.elementId || !el.classList.contains('msg-preview')) return;
            if (gone) el.dataset.qqfixGone = thumb; else delete el.dataset.qqfixGone;
        });
    }

    // 长边 324，短边按比例，不小于 130×140（太细长的图裁一点）
    function box(r) {
        let w = r >= 1 ? MAX : MAX * r, h = r >= 1 ? MAX / r : MAX;
        return [Math.round(Math.max(MIN_W, w)), Math.round(Math.max(MIN_H, h))];
    }

    function update(el) {
        if (!el.classList.contains('normal-file')) return off(el);   // 已经是 QQ 自己的预览
        delete el.dataset.qqfixGone;
        let o = owners.get(el);
        if (!o || o.c.isUnmounted) {
            o = findOwner(el);
            if (!o) return;
            owners.set(el, o);
        }
        const thumb = thumbOf(o.c.props.msgElement);
        let st = state.get(el);
        if (!st || st.thumb !== thumb) {   // 新卡片，或节点被复用给了别的消息
            st = { thumb };
            state.set(el, st);
            off(el);
        }
        if (!watched.has(el)) { watched.add(el); io.observe(el); }
        if (!thumb) return;
        const s = sizes.get(thumb);
        if (s === undefined) return probe(thumb);
        if (s === 'loading') return;
        if (s === 'error') {   // 还没下载：看得见才请求下载，下载完主进程会通知（__qqfixFileThumbReady）
            off(el);
            if (visible.has(el)) requestDownload(o, thumb);
            return;
        }
        if (el.dataset.qqfixPic === thumb) return;
        const [w, h] = box(s);
        el.dataset.qqfixPic = thumb;
        el.style.setProperty('--qqfix-thumb', cssUrl(thumb));
        el.style.setProperty('--qqfix-w', w + 'px');
        el.style.setProperty('--qqfix-h', h + 'px');
    }

    // ---------- 双击打开 QQ 的图片查看器 ----------
    // 和 QQ 自己打开时带的一样
    const VIEWER_OPS = ['download', 'save', 'savevideo', 'openDirOfFile', 'nativeOpen', 'copy', 'copytext',
        'forwardToChat', 'forwardOCRToChat', 'edit', 'appendData', 'insertBeforeData'];

    // 这张卡片的 openMediaViewer 参数；凑不齐（消息对不上、缩略图尺寸还没读到、没有发消息的通道）就是 null
    function viewerPayload(el) {
        const ipc = window.ipcImpl, thumb = el.dataset.qqfixPic || el.dataset.qqfixGone, o = owners.get(el);
        if (!ipc || typeof ipc.send !== 'function' || !window.webContentId || !thumb || !o || o.c.isUnmounted || !o.rec) return null;
        const me = o.c.props.msgElement, fe = me && me.fileElement, rec = o.rec, d = dims.get(thumb);
        if (!fe || !me.elementId || !rec.msgId || !d || !d[0] || !d[1] || thumbOf(me) !== thumb) return null;
        const url = urlOf(thumb);
        return {
            businessScene: 2, index: 0,
            mediaList: [{
                context: { msgId: String(rec.msgId), peerUid: String(rec.peerUid), chatType: rec.chatType,
                    msgSeq: String(rec.msgSeq), msgTime: String(rec.msgTime), elementId: String(me.elementId),
                    sourcePath: thumb, fileSize: Number(fe.fileSize || 0), fileName: String(fe.fileName || '') },
                originPath: url, size: { width: d[0], height: d[1] }, thumbs: [{ path: url, level: 750 }],
                type: 'image', subType: 'file', id: `${rec.msgId}_${me.elementId}`,
            }],
            poster: { src: url, width: d[0], height: d[1] },
            supportedOperation: VIEWER_OPS, mediaViewerOpenId: crypto.randomUUID(),
        };
    }

    function openViewer(el) {
        const payload = viewerPayload(el);
        if (!payload) return false;
        const id = window.webContentId;
        window.ipcImpl.send('RM_IPCFROM_RENDERER' + id,
            { type: 'request', callbackId: crypto.randomUUID(), eventName: 'BusinessApi', peerId: id },
            { cmdName: 'openMediaViewer', cmdType: 'invoke', payload: [payload] });
        return true;
    }

    // 圆圈现在是不是「下载」箭头（下载中是叉、暂停是三角，那两种点了由 QQ 的圆圈自己处理）
    function showsDownloadArrow(el) {
        const use = el.querySelector('.file-icon use');
        const href = use && (use.getAttribute('xlink:href') || use.getAttribute('href')) || '';
        return href.includes('media_download');
    }

    let forwarding = false;   // 正在把「点圆圈」转成「点卡片」，这一下不拦
    let forwardedAt = 0;
    document.addEventListener('click', e => {
        if (forwarding || e.button !== 0 || !(e.target instanceof Element)) return;
        const el = e.target.closest(SELECTOR + '[data-qqfix-pic]');
        if (!el || !viewerPayload(el)) return;      // 查看器打不开就什么都不改，照旧单击下载
        if (!e.target.closest('.file-icon')) return e.stopPropagation();   // 卡片本身：不让 QQ 的单击下载收到
        if (Date.now() - forwardedAt < 500) return e.stopPropagation();    // 连点两下：别刚开始下载就又点成取消
        if (!showsDownloadArrow(el)) return;
        // 没下载时 QQ 的圆圈自己把点击吞掉、什么也不做（下载是点卡片触发的），把这一下转给卡片
        e.stopPropagation();
        forwardedAt = Date.now();
        forwarding = true;
        try {
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window,
                clientX: e.clientX, clientY: e.clientY, button: 0 }));
        } finally {
            forwarding = false;
        }
    }, true);
    document.addEventListener('dblclick', e => {
        if (e.button !== 0 || !(e.target instanceof Element) || e.target.closest('.file-icon')) return;
        const el = e.target.closest(`${SELECTOR}[data-qqfix-pic],${SELECTOR}[data-qqfix-gone]`);
        if (!el || !viewerPayload(el)) return;
        e.stopPropagation();
        e.preventDefault();
        try { openViewer(el); } catch (error) { console.warn('[qq-filethumb]', error); }
    }, true);

    // 双击之前鼠标总要先移上来、按下去，趁这时看本地文件还在不在（可能是卡片画出来之后才删的）
    for (const type of ['pointerover', 'pointerdown'])
        document.addEventListener(type, e => {
            const el = e.target instanceof Element && e.target.closest(SELECTOR + '.msg-preview');
            if (!el || (type === 'pointerover' && e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) return;
            try { checkGone(el); } catch (error) { console.warn('[qq-filethumb]', error); }
        }, true);

    const style = document.createElement('style');
    style.textContent = `
${SELECTOR}[data-qqfix-pic]{box-sizing:border-box;width:var(--qqfix-w)!important;height:var(--qqfix-h)!important;
  max-width:min(${MAX}px,100%);padding:0!important;position:relative;overflow:hidden;display:block;
  border:1px solid rgba(128,128,128,.12);border-radius:8px;
  background:var(--qqfix-thumb) center/cover no-repeat,rgba(128,128,128,.15)!important;
  background-clip:padding-box!important}   /* 图不铺到半透明边框底下，否则底部渐变外圈露出一圈亮边 */
/* 底部渐变，和 QQ 的 .file-info-mask 一样：56px，透明到 0.65 黑 */
${SELECTOR}[data-qqfix-pic]::before{content:"";position:absolute;left:0;right:0;bottom:0;height:56px;pointer-events:none;
  background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.65))}
/* 按下时暗一下，和 QQ 的图片一样（.image:active::after 盖一层 --overlay_pressed）；按的是下载按钮时不算 */
${SELECTOR}[data-qqfix-pic]:active:not(:has(.file-icon:active))::after{content:"";position:absolute;inset:0;z-index:3;
  pointer-events:none;background:var(--overlay_pressed,rgba(0,0,0,.12))}
/* 标题行不定位，里面的文件名、图标框和下面的大小行都相对卡片摆 */
${SELECTOR}[data-qqfix-pic] .file-header{position:static!important;height:0!important;margin:0!important;padding:0!important}
${SELECTOR}[data-qqfix-pic] .file-name,${SELECTOR}[data-qqfix-pic] .file-info{position:absolute!important;left:10px;right:48px;
  z-index:1;width:auto!important;height:20px!important;margin:0!important;padding:0!important;background:none!important}
${SELECTOR}[data-qqfix-pic] .file-name{bottom:26px}
${SELECTOR}[data-qqfix-pic] .file-info{bottom:6px}
${SELECTOR}[data-qqfix-pic] .file-name,${SELECTOR}[data-qqfix-pic] .file-name *,
${SELECTOR}[data-qqfix-pic] .file-info,${SELECTOR}[data-qqfix-pic] .file-info *{color:#fff!important;font-size:14px!important;
  line-height:20px!important}
/* 原来的小图标框：去掉通用图标和「未下载」的灰色方块，只留 QQ 的下载 / 进度 / 取消圆圈，挪到卡片里面的右下角。
   放过卡片外面（下载后 QQ 放「打开文件夹」按钮的位置），那里只容得下 20px 的小按钮，和 QQ 的样子也不搭，又挪回来了 */
${SELECTOR}[data-qqfix-pic] .file-icon{position:absolute!important;bottom:4px!important;right:4px!important;top:auto!important;
  left:auto!important;z-index:2;margin:0!important;background-image:none!important;background-color:transparent!important}
${SELECTOR}[data-qqfix-pic] .file-status-mask{background:transparent!important}
`;
    (document.head || document.documentElement).appendChild(style);

    let pending = false;
    function scan() {
        pending = false;
        document.querySelectorAll(SELECTOR).forEach(el => {
            try { update(el); } catch (error) { console.warn('[qq-filethumb]', error); }
        });
    }
    function schedule() {
        if (pending) return;
        pending = true;
        requestAnimationFrame(scan);
    }
    window.__qqfixFileThumbPoll = () => dlQueue.splice(0, POLL_MAX);
    window.__qqfixFileThumbReady = thumb => { requested.delete(thumb); sizes.delete(thumb); schedule(); };
    window.__qqfixFileThumbFail = thumb => {
        requested.delete(thumb);
        sizes.delete(thumb);   // 重新读一次：QQ 自己可能已经下好了
        const t = tries.get(thumb);
        if (t && t.n < TRIES) {
            t.next = Date.now() + RETRY_MS * t.n;
            setTimeout(schedule, RETRY_MS * t.n + 50);
        }
        schedule();
    };

    // QQ 下载完把 .normal-file 换成它自己的预览时，可能只改 class 不换节点，也要重新扫描去掉属性
    new MutationObserver(list => {
        let tree = false;
        for (const m of list) {
            if (m.type !== 'attributes') tree = true;
            else if (m.target.matches(SELECTOR)) return schedule();
        }
        if (tree && document.querySelector(SELECTOR)) schedule();
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    scan();
})();
