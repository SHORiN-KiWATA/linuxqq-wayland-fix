// 语音消息播放（聊天窗口部分，由 ptt.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//   1. window.__qqfixPtt：一个 <audio> 播放器，主进程经 executeJavaScript 调用；
//   2. 把语音气泡的组件改成「支持」：Linux 上它的 isSupported 计算属性写死为 false。
//      计算属性不读任何实例状态，只能改组件定义：Vue 在创建实例时读 computed 选项，
//      所以改一次组件类型，之后新渲染的气泡都直接可播放；改之前已经渲染出来的，
//      单独把实例上的 isSupported 改掉并强制重绘。
//   3. 语音消息的右键菜单补上「转文字」（#73）：QQ 的菜单是命令式渲染的，拿不到菜单项数据，
//      所以在菜单弹出时克隆一个现有菜单项插到最前面，点击时调气泡组件自己的
//      handleTranslateClick（和气泡外的「转文字」按钮一样），再按 Escape 关掉菜单。
// 找不到组件（QQ 改版）时什么都不做，气泡仍显示「暂不支持」。
(() => {
    if (window.__qqfixPtt) return;

    // ---------------- 播放器 ----------------
    const audio = new Audio();
    audio.preload = 'auto';
    let ended = false;
    audio.addEventListener('ended', () => { ended = true; });

    // load 代次：每次 load 递增。被新 load 取代的旧 load 立刻 reject 并清掉它的超时，
    // 迟到的 onloadedmetadata/onerror/超时回调也一律忽略，不会动到当前这次加载的 <audio>
    let loadGen = 0;
    let loadTimer = null;
    let loadReject = null;

    function load(url) {
        const gen = ++loadGen;
        if (loadTimer !== null) {
            clearTimeout(loadTimer);
            loadTimer = null;
        }
        if (loadReject) {
            const rejectPrev = loadReject;
            loadReject = null;
            audio.onloadedmetadata = audio.onerror = null;
            rejectPrev(new Error('加载已被新的语音替代'));
        }
        return new Promise((resolve, reject) => {
            ended = false;
            loadReject = reject;
            const done = () => {
                if (gen !== loadGen) return;
                clearTimeout(loadTimer);
                loadTimer = null;
                if (loadReject === reject) loadReject = null;
                audio.onloadedmetadata = audio.onerror = null;
            };
            loadTimer = setTimeout(() => {
                if (gen !== loadGen) return;
                done();
                // 超时后停掉加载，别让 <audio> 在后台继续缓冲这条语音
                audio.pause();
                audio.removeAttribute('src');
                audio.load();
                reject(new Error('加载语音超时'));
            }, 15000);
            audio.onloadedmetadata = () => {
                if (gen !== loadGen) return;
                done();
                resolve(Math.round(audio.duration * 1000));
            };
            audio.onerror = () => {
                if (gen !== loadGen) return;
                done();
                reject(new Error(`无法加载语音: ${audio.error && audio.error.message}`));
            };
            audio.src = url;
            audio.load();
        });
    }

    const commands = {
        load,
        play: () => { ended = false; return audio.play().then(() => 0); },
        // 主进程播放失败时置位：之后轮询的 state 会报 ended，气泡据此复位
        setEnded: () => { ended = true; return 0; },
        pause: () => { audio.pause(); return 0; },
        stop: () => { audio.pause(); audio.currentTime = 0; ended = false; return 0; },
        seek: ms => { audio.currentTime = Math.max(0, ms) / 1000; ended = false; return 0; },
        state: () => ({ pos: Math.round(audio.currentTime * 1000), ended: ended || audio.ended }),
    };
    Object.defineProperty(window, '__qqfixPtt', {
        value: { cmd: (name, arg) => commands[name] ? commands[name](arg) : 0 },
    });

    // ---------------- 让气泡显示成可播放 ----------------
    const SELECTOR = '.ptt-message_unsupported';
    const patchedTypes = new WeakSet();

    const isPttOwner = c => !!(c.type && c.type.components && c.type.components.PttElement &&
        c.type.computed && c.type.computed.isSupported);

    // 从 Vue 根节点往下找包住 el 的语音组件实例（只进入包含这条消息的分支）
    function findOwner(el) {
        const row = el.closest('.ml-item') || el;
        const host = el.closest('[data-v-app]') || document.querySelector('#app');
        const stack = [host && host._vnode];
        let guard = 0;
        while (stack.length && guard++ < 200000) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.el instanceof Element && !n.el.contains(row) && !row.contains(n.el)) continue;
            const c = n.component;
            if (c) {
                const cel = c.subTree && c.subTree.el;
                if (cel instanceof Element && cel.contains(el) && isPttOwner(c)) return c;
                stack.push(c.subTree);
            }
            if (Array.isArray(n.children)) stack.push(...n.children);
            if (n.suspense) stack.push(n.suspense.activeBranch);
        }
        return null;
    }

    function alwaysSupported(computed) {
        const orig = computed.isSupported;
        computed.isSupported = { get: () => true, set: orig && orig.set };
    }

    function patchType(c) {
        const T = c.type;
        if (patchedTypes.has(T)) return;
        patchedTypes.add(T);
        alwaysSupported(T.computed);
        // 组件带 extends 时，Vue 把合并后的选项缓存在 appContext.optionsCache 里
        const merged = c.appContext && c.appContext.optionsCache && c.appContext.optionsCache.get(T);
        if (merged && merged.computed && merged.computed !== T.computed) alwaysSupported(merged.computed);
    }

    function forceUpdate(c) {
        const stack = [c.subTree];
        const all = [c];
        while (stack.length) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.component) { all.push(n.component); stack.push(n.component.subTree); }
            if (Array.isArray(n.children)) stack.push(...n.children);
        }
        for (const x of all) if (x.proxy && !x.isUnmounted) x.proxy.$forceUpdate();
    }

    function enable(el) {
        try {
            const c = findOwner(el);
            if (!c) return;
            patchType(c);
            Object.defineProperty(c.ctx, 'isSupported', { configurable: true, get: () => true });
            forceUpdate(c);
        } catch (error) {
            console.warn('[qq-ptt] 无法启用语音气泡', error);
        }
    }

    // ---------------- 右键菜单补「转文字」 ----------------
    const MENU = 'aio-right-click-menu';
    const XLINK = 'http://www.w3.org/1999/xlink';
    let ctxTarget = null;
    let ctxTime = 0;
    document.addEventListener('contextmenu', event => {
        ctxTarget = event.target;
        ctxTime = Date.now();
    }, true);

    function addTranslateItem(menu) {
        try {
            if (!(ctxTarget instanceof Element) || Date.now() - ctxTime > 2000) return;
            const container = ctxTarget.closest('.ptt-message__container');
            const el = container && container.querySelector('.ptt-element');
            if (!el) return;
            const items = [...menu.querySelectorAll('.q-context-menu-item')];
            if (!items.length || items.some(i => (i.textContent || '').trim() === '转文字')) return;
            // 文字已经展开就不补（再点一次是收起，菜单名不对）。文字区和 .ptt-element 是兄弟节点
            const area = container.querySelector('.ptt-element__bottom-area');
            if (area && area.style.display !== 'none') return;
            const owner = findOwner(el);
            if (!owner || !owner.proxy || typeof owner.proxy.handleTranslateClick !== 'function') return;

            const item = items[0].cloneNode(true); // 不带 Vue 的事件监听
            item.removeAttribute('id');
            item.setAttribute('tabindex', '-1');
            const text = item.querySelector('.q-context-menu-item__text');
            if (text) text.textContent = '转文字';
            const use = item.querySelector('use');
            if (use) use.setAttributeNS(XLINK, 'xlink:href', '/_upper_/resource/icons/textextract_24.svg#textextract_24');
            item.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                try {
                    owner.proxy.handleTranslateClick();
                } catch (error) {
                    console.warn('[qq-ptt] 转文字失败', error);
                }
                menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            }, true);
            items[0].before(item);
        } catch (error) {
            console.warn('[qq-ptt] 无法补上「转文字」菜单项', error);
        }
    }

    let pending = false;
    function scan() {
        pending = false;
        document.querySelectorAll(SELECTOR).forEach(enable);
    }
    new MutationObserver(records => {
        for (const record of records)
            for (const node of record.addedNodes)
                if (node instanceof Element && node.classList.contains(MENU)) addTranslateItem(node);
        if (!pending && document.querySelector(SELECTOR)) {
            pending = true;
            requestAnimationFrame(scan);
        }
    }).observe(document.documentElement, { childList: true, subtree: true });
    scan();
})();
