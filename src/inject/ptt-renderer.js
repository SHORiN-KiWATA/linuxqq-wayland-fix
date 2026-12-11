// 语音消息播放（聊天窗口部分，由 ptt.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//   1. window.__qqfixPtt：一个 <audio> 播放器，主进程经 executeJavaScript 调用；
//   2. 让语音气泡显示成可播放：Linux 上气泡组件的 isSupported 计算属性写死为 false。
//      计算属性不读任何实例状态，只能改组件定义：Vue 在创建实例时读 computed 选项，
//      所以改一次组件类型，之后新渲染的气泡都直接可播放；改之前已经渲染出来的，
//      单独改实例上的 isSupported 再重绘。气泡本身、播放按钮、波形、进度条、时长
//      都是 QQ 自己的 Vue 组件画的，这里只把「支持」这个开关打开。
//   3. 语音消息的右键菜单补上「转文字」（#73）：QQ 的菜单是命令式渲染的，拿不到菜单项数据，
//      所以在菜单弹出时克隆一个现有菜单项插到最前面，点击时调气泡组件自己的
//      handleTranslateClick（和气泡上的「转文字」按钮一样），再按 Escape 关掉菜单。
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
    // 3.2.36 起语音消息外层是 .ptt-message（不再是 .ptt-message_unsupported），
    // 老版本的选择器留着，少一处兼容代码。
    const SELECTOR = '.ptt-message, .ptt-message_unsupported';
    const patchedTypes = new WeakSet();

    // 语音气泡由两个组件叠成：外层（containerClassName / pttStatusAnchorId）
    // 和内层气泡（translateStatus / showTag / text…）。两个都把 isSupported 写死成 false，
    // 靠「computed 里有 isSupported」+ 这些专属字段认出来，不误伤别的组件。
    const PTT_MARKS = ['translateStatus', 'containerClassName', 'pttStatusAnchorId', 'pttTipsAnchorId'];
    function isPttType(type) {
        const computed = type && type.computed;
        if (!computed || !Object.prototype.hasOwnProperty.call(computed, 'isSupported')) return false;
        return PTT_MARKS.some(key => Object.prototype.hasOwnProperty.call(computed, key));
    }

    function alwaysSupported(computed) {
        const orig = computed.isSupported;
        computed.isSupported = { get: () => true, set: orig && orig.set };
    }

    function patchType(c) {
        const T = c.type;
        if (patchedTypes.has(T)) return;
        patchedTypes.add(T);
        if (T.computed) alwaysSupported(T.computed);
        // 组件带 extends 时，Vue 把合并后的选项缓存在 appContext.optionsCache 里
        const merged = c.appContext && c.appContext.optionsCache && c.appContext.optionsCache.get(T);
        if (merged && merged.computed && merged.computed !== T.computed) alwaysSupported(merged.computed);
    }

    function forceTrue(target) {
        if (!target) return;
        try {
            Object.defineProperty(target, 'isSupported', { configurable: true, get: () => true });
        } catch {}
    }

    // 气泡组件可能是 Fragment（subTree.el 只是开头的注释节点），所以不能只看 subTree.el，
    // 得在这个组件自己的 vnode 子树里找目标元素。
    function subTreeHas(node, el, seen, depth) {
        if (!node || typeof node !== 'object' || depth > 60) return false;
        if (node.el instanceof Element && (node.el === el || node.el.contains(el))) return true;
        if (node.component) {
            if (seen.has(node.component)) return false;
            seen.add(node.component);
            if (subTreeHas(node.component.subTree, el, seen, depth + 1)) return true;
            return false;
        }
        if (Array.isArray(node.children)) {
            for (const child of node.children)
                if (subTreeHas(child, el, seen, depth + 1)) return true;
        }
        if (Array.isArray(node.dynamicChildren)) {
            for (const child of node.dynamicChildren)
                if (subTreeHas(child, el, seen, depth + 1)) return true;
        }
        return !!(node.suspense && subTreeHas(node.suspense.activeBranch, el, seen, depth + 1));
    }

    function findBubble(el) {
        const host = el.closest('[data-v-app]') || document.querySelector('#app');
        const stack = [host && host._vnode];
        let guard = 0;
        while (stack.length && guard++ < 300000) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            const c = n.component;
            if (c) {
                // 外层容器也有 isSupported，但它没有 handleTranslateClick：
                // 认「能转文字」的那个，才是气泡本身
                if (isPttType(c.type) && c.proxy &&
                    typeof c.proxy.handleTranslateClick === 'function' &&
                    subTreeHas(c.subTree, el, new Set([c]), 0)) return c;
                if (c.subTree) stack.push(c.subTree);
            }
            if (Array.isArray(n.children)) stack.push(...n.children);
            if (Array.isArray(n.dynamicChildren)) stack.push(...n.dynamicChildren);
            if (n.suspense) stack.push(n.suspense.activeBranch);
        }
        return null;
    }

    // 一次性遍历整棵组件树，把所有语音气泡组件改成「支持」并重绘。
    // 不按 DOM 找实例：没打开支持之前气泡组件只渲染一个 <span>，DOM 上看不出组件边界。
    function enableAll() {
        const host = document.querySelector('#app');
        const stack = [host && host._vnode];
        const seen = new Set();
        const touched = [];
        let guard = 0;
        while (stack.length && guard++ < 400000) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            const c = n.component;
            if (c && !seen.has(c)) {
                seen.add(c);
                if (isPttType(c.type)) {
                    patchType(c);
                    forceTrue(c.ctx);
                    touched.push(c);
                }
                if (c.subTree) stack.push(c.subTree);
            }
            if (Array.isArray(n.children)) stack.push(...n.children);
            if (Array.isArray(n.dynamicChildren)) stack.push(...n.dynamicChildren);
            if (n.suspense) stack.push(n.suspense.activeBranch);
        }
        for (const c of touched) {
            try {
                if (c.proxy && !c.isUnmounted) c.proxy.$forceUpdate();
            } catch (error) {
                console.warn('[qq-ptt] 重绘语音气泡失败', error);
            }
        }
        // 补丁晚于消息首次渲染：外层容器可能残留「不支持」时的类名（多一圈 padding），
        // 而它的宿主组件没被重绘，切会话才会重算。这里直接清掉，气泡一出来就是正常大小。
        for (const el of document.querySelectorAll('.ptt-message__container.ptt-message_unsupported'))
            el.classList.remove('ptt-message_unsupported');
    }

    // ---------------- 右键菜单补「转文字」 ----------------
    const MENU = 'aio-right-click-menu';
    const XLINK = 'http://www.w3.org/1999/xlink';
    let ctxTarget = null;
    let ctxTime = 0;
    document.addEventListener('contextmenu', event => {
        ctxTarget = event.target;
        ctxTime = Date.now();
        // QQ 的菜单是复用同一个 DOM 的，上次插的项要先清掉，免得出现在别的消息上
        dropTranslateItems();
        // 菜单可能异步插入，试几次（每次都会去重）
        for (const delay of [0, 60, 200]) setTimeout(addTranslateItem, delay);
    }, true);

    function dropTranslateItems() {
        for (const item of document.querySelectorAll('.qqfix-translate')) item.remove();
    }

    function currentMenu() {
        for (const menu of document.querySelectorAll('.' + MENU))
            if (menu.querySelector('.q-context-menu-item')) return menu;
        return null;
    }

    function addTranslateItem() {
        try {
            const menu = currentMenu();
            if (!menu) return;
            if (!(ctxTarget instanceof Element) || Date.now() - ctxTime > 2000) return;
            const container = ctxTarget.closest('.ptt-message__container');
            const el = container && container.querySelector('.ptt-element');
            if (!el) return;
            const items = [...menu.querySelectorAll('.q-context-menu-item')];
            if (!items.length || menu.querySelector('.qqfix-translate')) return;
            // 文字已经展开就不补（再点一次是收起，菜单名不对）。
            // 收起时 QQ 用 v-show 藏它，getClientRects 为空；不要只看内联 style，
            // 有些状态下根本没有 style 属性。
            const area = container.querySelector('.ptt-element__bottom-area');
            if (area && area.getClientRects().length) return;
            const owner = findBubble(el);
            if (!owner || !owner.proxy || typeof owner.proxy.handleTranslateClick !== 'function') return;

            const item = items[0].cloneNode(true); // 不带 Vue 的事件监听
            item.classList.add('qqfix-translate');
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
    function schedule() {
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => {
            pending = false;
            enableAll();
        });
    }

    // 新气泡出现（或 QQ 把「不支持」的占位改回来）才重扫
    const WATCH = SELECTOR + ', .ptt-element__unsupported';
    new MutationObserver(records => {
        for (const record of records) {
            for (const node of record.addedNodes) {
                if (node instanceof Element && (node.matches(WATCH) || node.querySelector(WATCH))) schedule();
            }
        }
    }).observe(document.documentElement, { childList: true, subtree: true });

    enableAll();
})();
