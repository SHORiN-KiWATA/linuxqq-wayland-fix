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
// 缩略图还没下载（加载失败）时保持普通卡片，过一会儿再试。
// 找不到 owner 或缩略图路径为空时同样不放弃，也不空转：记下 nextCheck 按退避定时重试（有上限），
// 卡片对应哪条消息从 Vue 组件的 props.msgElement 读；节点被复用给别的消息时会重新核对。
(() => {
    if (window.__qqfixFileThumb) return;
    // __qqfixFileThumb 不在这里设：等样式挂上、观察器建好后再设（见下面），中途失败还能重新注入重试

    const SELECTOR = '.file-element';
    const MAX = 324, MIN_W = 130, MIN_H = 140;   // 和 QQ 自己的图片预览一样
    const RETRY_MS = 1000, MAX_RETRY_MS = 30000, RETRIES = 6;   // 重试基数 / 退避封顶 / 重试上限
    const MISS_TTL = 1000;   // 找不到 owner 的结果只短暂缓存，避免每次 DOM 变化都全树重扫
    const PROBE_TIMEOUT_MS = 10000;   // 探测超时：这么久还没读出尺寸就当这次失败，迟到的回调直接作废
    const MAX_THUMBS = 200;   // 缩略图状态缓存上限，超出按 LRU 淘汰（还在 loading 的不淘汰）
    const owners = new WeakMap();   // .file-element -> 组件实例
    const miss = new WeakMap();     // .file-element -> {gen, at}，找不到 owner 的负缓存
    const state = new WeakMap();    // .file-element -> {thumb, checks, nextCheck, timer, gen}
    const thumbs = new Map();       // 缩略图路径 -> {status, ratio, tries, nextTry, timer, gen, probeTimer}，重试状态按路径集中放
    let treeGen = 0;                // Vue 树结构变化代数，变了就让上面的负缓存失效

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

    // 指数退避：1s、2s、4s……封顶 MAX_RETRY_MS；次数另有 RETRIES 上限，不会无限重试
    function backoff(tries) {
        return Math.min(RETRY_MS * 2 ** tries, MAX_RETRY_MS);
    }

    // 一次遍历整棵 Vue 树，找出这一批 .file-element 各自的 owner；
    // 以前逐个元素 findOwner 都要从根扫一遍树，找不到时每次 DOM 变化还要为每个未解析元素重扫。
    function buildOwners(els) {
        const found = new Map();
        const byHost = new Map();   // host -> {want:Set<元素>, rows:行元素列表}
        for (const el of els) {
            const host = el.closest('[data-v-app]') || document.querySelector('#app');
            if (!host) continue;
            let group = byHost.get(host);
            if (!group) byHost.set(host, group = { want: new Set(), rows: [] });
            group.want.add(el);
            group.rows.push(el.closest('.ml-item') || el);
        }
        for (const [host, group] of byHost) {
            const stack = [host._vnode];
            let guard = 0;
            while (stack.length && guard++ < 200000) {
                const n = stack.pop();
                if (!n || typeof n !== 'object') continue;
                // 只进入包含某个目标行的分支
                if (n.el instanceof Element && !group.rows.some(row => n.el.contains(row) || row.contains(n.el))) continue;
                const c = n.component;
                if (c) {
                    const target = c.subTree && c.subTree.el;
                    if (target && group.want.has(target) && c.props && 'msgElement' in c.props) {
                        found.set(target, c);
                        group.want.delete(target);
                    }
                    stack.push(c.subTree);
                }
                if (Array.isArray(n.children)) stack.push(...n.children);
                if (n.suspense) stack.push(n.suspense.activeBranch);
            }
        }
        return found;
    }

    // thumbs 是简单 LRU：Map 天然按插入顺序排，读到 / 写入时把这条挪到末尾（最新），
    // 超出 MAX_THUMBS 就从头淘汰最久没用到的；还在 loading 的条目不能淘汰（探测进行中），跳过它继续找。
    function thumbGet(path) {
        const info = thumbs.get(path);
        if (info === undefined) return undefined;
        thumbs.delete(path);
        thumbs.set(path, info);
        return info;
    }

    function thumbPut(path, info) {
        thumbs.delete(path);
        thumbs.set(path, info);
        if (thumbs.size <= MAX_THUMBS) return;
        for (const [p, v] of thumbs) {   // 从最久没用到的开始淘汰
            if (thumbs.size <= MAX_THUMBS) break;
            if (v.status === 'loading') continue;
            if (v.timer) clearTimeout(v.timer);
            if (v.probeTimer) clearTimeout(v.probeTimer);
            v.gen = (v.gen || 0) + 1;   // 条目被淘汰后作废这次探测的迟到回调
            thumbs.delete(p);
        }
    }

    // 读缩略图的尺寸；读不出来就是还没下载好。成败和重试次数都记在路径那份 info 上，
    // 同一张图被多个元素引用时只探测、只重试一次，不再各元素各一份状态对着同一张图空转。
    // 每次探测领一个代数令牌并挂 PROBE_TIMEOUT_MS 超时：超时后这次探测算失败（按 error 退避重试），
    // 迟到的 onload/onerror 因为令牌对不上直接忽略，不会把条目状态翻过来。
    function probe(path, info) {
        info.status = 'loading';
        const gen = (info.gen = (info.gen || 0) + 1);
        const img = new Image();
        if (info.probeTimer) { clearTimeout(info.probeTimer); info.probeTimer = null; }
        const stale = () => info.gen !== gen || info.status !== 'loading';
        const fail = () => {
            info.status = 'error';
            info.tries++;
            info.nextTry = Date.now() + backoff(info.tries - 1);
            armThumbRetry(info);
            schedule();
        };
        info.probeTimer = setTimeout(() => {
            info.probeTimer = null;
            if (stale()) return;
            img.onload = img.onerror = null;   // 迟到的回调别再触发，直接摘掉
            fail();
        }, PROBE_TIMEOUT_MS);
        img.onload = () => {
            if (stale()) return;
            if (info.probeTimer) { clearTimeout(info.probeTimer); info.probeTimer = null; }
            info.status = 'ok';
            info.ratio = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
            info.tries = 0;
            info.nextTry = 0;
            schedule();
        };
        img.onerror = () => {
            if (stale()) return;
            if (info.probeTimer) { clearTimeout(info.probeTimer); info.probeTimer = null; }
            fail();
        };
        img.src = urlOf(path);
    }

    // 按路径那份 info 的 nextTry 安排一次有界重试（同一路径只有一个定时器）
    function armThumbRetry(info) {
        if (info.timer || info.tries >= RETRIES) return;
        info.timer = setTimeout(() => { info.timer = null; schedule(); }, Math.max(0, info.nextTry - Date.now()));
    }

    function clearCheck(st) {
        if (st && st.timer) { clearTimeout(st.timer); st.timer = null; }
    }

    // 找不到 owner、或缩略图路径还没写入时：记下 nextCheck 并按退避定时重查（有上限），
    // 超过上限就等 Vue 树结构变化（treeGen 变了，次数重新计算）或下一次扫描再看，不会就此没下文。
    function scheduleCheck(el, st) {
        if (st.gen !== treeGen) {
            clearCheck(st);
            st.gen = treeGen;
            st.checks = 0;
            st.nextCheck = 0;
        }
        if (st.timer || st.checks >= RETRIES) return;
        const delay = backoff(st.checks);
        st.checks++;
        st.nextCheck = Date.now() + delay;
        st.timer = setTimeout(() => {
            st.timer = null;
            st.nextCheck = 0;
            miss.delete(el);   // 定时重试要绕过负缓存，否则 scan 会在 TTL 内直接跳过这次重查
            schedule();
        }, delay);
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

    function update(el, found) {
        if (!el.classList.contains('normal-file')) return off(el);   // 已经是 QQ 自己的预览
        let c = owners.get(el);
        if (!c || c.isUnmounted) {
            c = found && found.get(el);
            if (!c) {
                const at = miss.get(el);
                if (at && at.gen === treeGen && Date.now() - at.at < MISS_TTL) return;   // 刚找过没找到，别每次 DOM 变化都重扫整棵树
                miss.set(el, { gen: treeGen, at: Date.now() });
            } else {
                owners.set(el, c);
                miss.delete(el);
            }
        }
        if (!c) return;
        const thumb = thumbOf(c.props.msgElement);
        let st = state.get(el);
        if (!st || st.thumb !== thumb) {   // 新卡片，或节点被复用给了别的消息
            if (st) clearCheck(st);
            st = { thumb, tries: 0, next: 0, checks: 0, nextCheck: 0, timer: null, gen: treeGen };
            state.set(el, st);
            off(el);
        }
        if (!thumb) return scheduleCheck(el, st);
        const info = thumbGet(thumb);
        if (info === undefined) {
            const fresh = { status: 'loading', ratio: 0, tries: 0, nextTry: 0, timer: null, gen: 0, probeTimer: null };
            thumbPut(thumb, fresh);
            return probe(thumb, fresh);
        }
        if (info.status === 'loading') return;
        if (info.status === 'error') {
            off(el);
            if (Date.now() >= info.nextTry) {   // 也许还在下载，过一会儿再读（退避和次数都记在 info 上）
                if (info.timer) { clearTimeout(info.timer); info.timer = null; }
                return probe(thumb, info);
            }
            // 还没到重试时间：定时到点重新扫描（armThumbRetry 已按 nextTry 挂过定时，这里不重复挂）
            return;
        }
        if (el.dataset.qqfixPic === thumb) return;
        const [w, h] = box(info.ratio || 1);
        el.dataset.qqfixPic = thumb;
        el.style.setProperty('--qqfix-thumb', cssUrl(thumb));
        el.style.setProperty('--qqfix-w', w + 'px');
        el.style.setProperty('--qqfix-h', h + 'px');
    }

    let pending = false;
    function scan() {
        pending = false;
        const els = [...document.querySelectorAll(SELECTOR)];
        // 只为还没找到 owner、且负缓存还没过期的元素建表；已经解析好的直接用缓存，不用每次重扫整棵树
        const need = els.filter(el => {
            const c = owners.get(el);
            if (c && !c.isUnmounted) return false;
            const at = miss.get(el);
            return !(at && at.gen === treeGen && Date.now() - at.at < MISS_TTL);
        });
        let found;
        try {
            found = buildOwners(need);
        } catch (error) {
            console.warn('[qq-filethumb]', error);
            found = new Map();
        }
        els.forEach(el => {
            try { update(el, found); } catch (error) { console.warn('[qq-filethumb]', error); }
        });
    }
    function schedule() {
        if (pending) return;
        pending = true;
        requestAnimationFrame(scan);
    }

    // 样式挂上、观察器建好、旗标设好之后才算初始化成功；中途抛错就把旗标清掉，
    // 免得下一次注入（比如窗口重建后 dom-ready 又触发）被旗标挡住直接 return，功能永远起不来。
    // scan/schedule 放在 try 外面定义：块里声明的函数在严格模式下不外泄，probe 等外层代码要靠它们。
    try {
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

    // 子树结构变化才算树变了（treeGen 递增），单纯属性 / 文本变化不让负缓存失效
    new MutationObserver(records => {
        if (records.some(r => r.type === 'childList')) treeGen++;
        if (document.querySelector(SELECTOR)) schedule();
    })
        .observe(document.documentElement, { childList: true, subtree: true });
    window.__qqfixFileThumb = true;
    scan();
    } catch (error) {
        delete window.__qqfixFileThumb;
        console.warn('[qq-filethumb]', error);
    }
})();
