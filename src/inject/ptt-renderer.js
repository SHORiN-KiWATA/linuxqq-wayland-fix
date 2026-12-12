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

    function load(url) {
        return new Promise((resolve, reject) => {
            ended = false;
            const done = () => { clearTimeout(timer); audio.onloadedmetadata = audio.onerror = null; };
            const timer = setTimeout(() => { done(); reject(new Error('加载语音超时')); }, 15000);
            audio.onloadedmetadata = () => { done(); resolve(Math.round(audio.duration * 1000)); };
            audio.onerror = () => { done(); reject(new Error(`无法加载语音: ${audio.error && audio.error.message}`)); };
            audio.src = url;
            audio.load();
        });
    }

    const commands = {
        load,
        play: () => { ended = false; return audio.play().then(() => 0); },
        pause: () => { audio.pause(); return 0; },
        stop: () => { audio.pause(); audio.currentTime = 0; ended = false; return 0; },
        seek: ms => { audio.currentTime = Math.max(0, ms) / 1000; ended = false; return 0; },
        state: () => ({ pos: Math.round(audio.currentTime * 1000), ended: ended || audio.ended }),
    };
    Object.defineProperty(window, '__qqfixPtt', {
        value: { cmd: (name, arg) => commands[name] ? commands[name](arg) : 0 },
    });

    // ---------------- 让气泡显示成可播放 ----------------
    const INNER_UNSUPPORTED = '.ptt-element__unsupported';
    const SELECTOR = `.ptt-message_unsupported, ${INNER_UNSUPPORTED}`;
    const patchedTypes = new WeakSet();
    const patchedInstances = new WeakSet();

    // 外层气泡和内层播放器各自检查 isSupported；外层未注册 PttElement 时按计算属性识别。
    const isPttOwner = ({ type }) => !!type?.computed?.isSupported &&
        (type.components?.PttElement ||
            ('pttStatusAnchorId' in type.computed && 'pttTipsAnchorId' in type.computed));
    const isPttPlayer = ({ type }) => !!type?.computed?.isSupported &&
        'pttData' in type.computed && 'isPlaying' in type.computed &&
        typeof type.methods?.initPttAudioData === 'function' && typeof type.methods?.play === 'function';

    // 内层播放器可能以 Fragment 为根，沿 VNode 路径记住候选组件，直到命中目标 DOM。
    function findOwner(el, match = isPttOwner) {
        const row = el.closest('.ml-item') || el;
        const host = el.closest('[data-v-app]') || document.querySelector('#app');
        const stack = [[host?._vnode, null]];
        let fallback = null, guard = 0;
        while (stack.length && guard++ < 200000) {
            const [n, parent] = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.el instanceof Element && !n.el.contains(row) && !row.contains(n.el)) continue;
            const c = n.component;
            const owner = c && match(c) ? c : parent;
            if (n.el === el && owner) return owner;
            if (c) {
                const root = c.subTree?.el;
                if (!fallback && owner === c && root instanceof Element && root.contains(el)) fallback = c;
                stack.push([c.subTree, owner]);
            }
            if (Array.isArray(n.children)) for (const child of n.children) stack.push([child, owner]);
            if (n.suspense) stack.push([n.suspense.activeBranch, owner]);
        }
        return fallback;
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
            const c = findOwner(el, el.matches(INNER_UNSUPPORTED) ? isPttPlayer : isPttOwner);
            if (!c || patchedInstances.has(c)) return;
            patchType(c);
            Object.defineProperty(c.ctx, 'isSupported', { configurable: true, get: () => true });
            forceUpdate(c);
            patchedInstances.add(c);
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
            const owner = findOwner(el, c => (isPttPlayer(c) || isPttOwner(c)) &&
                typeof c.proxy?.handleTranslateClick === 'function');
            if (!owner) return;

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
