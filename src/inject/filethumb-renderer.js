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
//
// 不改 QQ 的组件，只给 .file-element 打 data-qqfix-pic 属性、设缩略图和宽高两个 CSS 变量，
// 由下面的样式画（Vue 重绘时会整体改写 class 和绑定的样式，但不碰别的属性和自定义变量）。
// 原来的小图标框去掉通用图标和「未下载」的灰色方块、挪到右下角，QQ 的下载 / 进度圆圈仍显示在那里。
// 缩略图不一定在：内核只在某些情况下（自动下载设置、机器人框架替你下载等）预先下载它。
// 读不出来、而且卡片真的出现在屏幕上时，让主进程调内核的 downloadRichMedia（thumbSize 750）下载
// （对图片文件这其实就是原图，所以只下看得见的，滚动经过的不下）；下载期间保持普通卡片，
// 主进程确认下载完再通知这里读一次；下载失败/超时/文件损坏时主进程通知 __qqfixFileThumbFail，
// 这里按 5/10/15 秒退避重试，最多 3 次。
// 卡片对应哪条消息从 Vue 组件的 props.msgElement 读；节点被复用给别的消息时会重新核对。
(() => {
    if (window.__qqfixFileThumb) return;
    window.__qqfixFileThumb = true;

    const SELECTOR = '.file-element';
    const MAX = 324, MIN_W = 130, MIN_H = 140;   // 和 QQ 自己的图片预览一样
    const MAX_SIZE = 10 << 20;      // 超过这个大小的文件不自动下（和主进程一致）
    const RETRY_MAX = 3, RETRY_BASE = 5000;
    const owners = new WeakMap();   // .file-element -> {c: 文件组件, rec: 所在消息的 msgRecord}
    const dlQueue = [];             // 要下载缩略图的 {msgId, chatType, peerUid, elementId, thumb, size}
    const badQueue = [];            // 主进程说已就绪、但这里解码失败的缩略图路径
    const requested = new Set();    // 已请求下载的缩略图路径
    const ready = new Set();        // 主进程已通知就绪的缩略图路径
    const retry = new Map();        // 缩略图路径 -> {count, next}；失败后的退避重试
    const retryTimers = new Map();  // 缩略图路径 -> setTimeout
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

    function thumbOf(msgElement) {
        try {
            const fe = msgElement && msgElement.fileElement;
            const map = fe && fe.picThumbPath;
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

    function armRetry(thumb, delay) {
        if (retryTimers.has(thumb)) return;
        retryTimers.set(thumb, setTimeout(() => {
            retryTimers.delete(thumb);
            schedule();
        }, delay));
    }

    function requestDownload(o, thumb) {
        if (requested.has(thumb)) return;
        const me = o.c.props.msgElement, rec = o.rec;
        if (!rec || !me || !me.elementId) return;
        const fe = me.fileElement || {};
        const size = Number(fe.fileSize || 0);
        if (size > MAX_SIZE) return;             // 和主进程一致：大文件不自动下
        const st = retry.get(thumb) || { count: 0 };
        if (st.count >= RETRY_MAX) return;
        const wait = st.next ? st.next - Date.now() : 0;
        if (wait > 0) { armRetry(thumb, wait); return; }
        requested.add(thumb);
        retry.set(thumb, { count: st.count + 1 });
        dlQueue.push({ msgId: String(rec.msgId), chatType: Number(rec.chatType), peerUid: String(rec.peerUid),
            elementId: String(me.elementId), thumb, size, md5: String(fe.fileMd5 || '') });
    }

    // 读缩略图的尺寸；读不出来就是还没下载好
    function probe(path) {
        sizes.set(path, 'loading');
        const img = new Image();
        img.onload = () => {
            const r = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
            // 能读出来就是好了：清掉请求/重试状态（主进程可能还没发 ready，不影响显示）
            requested.delete(path);
            ready.delete(path);
            retry.delete(path);
            const t = retryTimers.get(path);
            if (t) { clearTimeout(t); retryTimers.delete(path); }
            sizes.set(path, r);
            schedule();
        };
        img.onerror = () => {
            // 主进程刚说就绪、这里却解码失败：多半是截断/损坏的缓存，让主进程删掉再重下
            if (ready.delete(path)) badQueue.push({ bad: true, thumb: path });
            sizes.set(path, 'error');
            schedule();
        };
        img.src = urlOf(path);
    }

    function off(el) {
        if (!('qqfixPic' in el.dataset)) return;
        delete el.dataset.qqfixPic;
        el.style.removeProperty('--qqfix-thumb');
        el.style.removeProperty('--qqfix-w');
        el.style.removeProperty('--qqfix-h');
    }

    // 长边 324，短边按比例，不小于 130×140（太细长的图裁一点）
    function box(r) {
        let w = r >= 1 ? MAX : MAX * r, h = r >= 1 ? MAX / r : MAX;
        return [Math.round(Math.max(MIN_W, w)), Math.round(Math.max(MIN_H, h))];
    }

    function update(el) {
        if (!el.classList.contains('normal-file')) return off(el);   // 已经是 QQ 自己的预览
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
/* 标题行不定位，里面的文件名、图标框和下面的大小行都相对卡片摆 */
${SELECTOR}[data-qqfix-pic] .file-header{position:static!important;height:0!important;margin:0!important;padding:0!important}
${SELECTOR}[data-qqfix-pic] .file-name,${SELECTOR}[data-qqfix-pic] .file-info{position:absolute!important;left:10px;right:48px;
  z-index:1;width:auto!important;height:20px!important;margin:0!important;padding:0!important;background:none!important}
${SELECTOR}[data-qqfix-pic] .file-name{bottom:26px}
${SELECTOR}[data-qqfix-pic] .file-info{bottom:6px}
${SELECTOR}[data-qqfix-pic] .file-name,${SELECTOR}[data-qqfix-pic] .file-name *,
${SELECTOR}[data-qqfix-pic] .file-info,${SELECTOR}[data-qqfix-pic] .file-info *{color:#fff!important;font-size:14px!important;
  line-height:20px!important}
/* 原来的小图标框：去掉通用图标和「未下载」的灰色方块，只留 QQ 的下载 / 进度圆圈，挪到右下角 */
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
    window.__qqfixFileThumbPoll = () => dlQueue.splice(0).concat(badQueue.splice(0));
    window.__qqfixFileThumbReady = thumb => {
        requested.delete(thumb);
        ready.add(thumb);
        sizes.delete(thumb);
        // 先别清 retry：万一文件头能过、实际解码失败，还要靠它限制重试次数
        const st = retry.get(thumb);
        if (st && st.count < RETRY_MAX) {
            st.next = Date.now() + RETRY_BASE * st.count;
            retry.set(thumb, st);
            armRetry(thumb, RETRY_BASE * st.count);
        }
        schedule();
    };
    window.__qqfixFileThumbFail = thumb => {
        requested.delete(thumb);
        sizes.delete(thumb);
        const st = retry.get(thumb) || { count: 1 };
        if (st.count < RETRY_MAX) {
            st.next = Date.now() + RETRY_BASE * st.count;
            retry.set(thumb, st);
            console.log('[qq-filethumb] 稍后重试', thumb, st.count);
            armRetry(thumb, RETRY_BASE * st.count);
        }
        schedule();
    };

    new MutationObserver(mutations => {
        let relevant = false;
        for (const m of mutations) {
            if (m.type === 'attributes') {
                // QQ 下载完会把 .normal-file 换成它自己的预览，class 变了要重新扫描去撤掉覆盖
                if (m.target instanceof Element && m.target.matches(SELECTOR)) { relevant = true; break; }
            } else if (document.querySelector(SELECTOR)) { relevant = true; break; }
        }
        if (relevant) schedule();
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    scan();
})();
