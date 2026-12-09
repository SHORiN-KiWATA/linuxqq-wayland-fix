// 语音消息播放（聊天窗口部分，由 ptt.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//   1. window.__qqfixPtt：一个 <audio> 播放器，主进程经 executeJavaScript 调用；
//   2. 把语音气泡的组件改成「支持」：Linux 上它的 isSupported 计算属性写死为 false。
//      计算属性不读任何实例状态，只能改组件定义：Vue 在创建实例时读 computed 选项，
//      所以改一次组件类型，之后新渲染的气泡都直接可播放；改之前已经渲染出来的，
//      单独把实例上的 isSupported 改掉并强制重绘。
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

    let pending = false;
    function scan() {
        pending = false;
        document.querySelectorAll(SELECTOR).forEach(enable);
    }
    new MutationObserver(() => {
        if (!pending && document.querySelector(SELECTOR)) {
            pending = true;
            requestAnimationFrame(scan);
        }
    }).observe(document.documentElement, { childList: true, subtree: true });
    scan();
})();
