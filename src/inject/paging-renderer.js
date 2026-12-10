// 键盘选中消息 + 右键菜单键盘操作（聊天窗口部分，由 paging.cjs 在
// app://./renderer/index.html 的 dom-ready 时注入）。
//
// Linux QQ 的消息列表只能用鼠标。这里补上键盘操作：
//   - PageUp / PageDown：在当前聊天里上/下移动选中的消息（高亮一条）；
//   - 回车：在选中的消息上弹出右键菜单（复制、转发、收藏…）；
//   - Shift+回车：对选中的消息模拟一次鼠标左键点击（打开图片、链接等）；
//   - Alt+↓：从消息列表跳到输入框；Alt+↑：从输入框回到消息列表；
//   - 菜单弹出后：←/↑、→/↓ 切换菜单项，回车执行，Esc 关闭。
//
// 输入框（contenteditable）里不拦截，PgUp/PgDn 仍用于编辑文字；消息没选中时回车
// 保持 QQ 原来的行为。菜单只在我们自己弹出的那一个上接管方向键，鼠标右键的菜单
// 不受影响。
(() => {
    if (window.__qqfixPaging) return;

    const SELECTED = 'qqfix-paging-selected';
    const FADE = 'qqfix-paging-fade';
    const ACTIVE = 'qqfix-menu-active';
    // 键盘执行菜单时只允许安全的项；删除/撤回这类会改服务器状态的操作一律跳过，
    // 避免一次误按把消息删掉或撤回。
    const DANGER_LABEL = /删除|撤回|清空|清屏|举报/;
    let warnedNoList = false;
    const FADE_DELAY = 10000;   // 选中后 10 秒没操作就开始淡出
    const FADE_TIME = 800;      // 淡出动画时长

    const style = document.createElement('style');
    style.textContent = `
        .${SELECTED} { outline: 2px solid #4f8cff !important; outline-offset: -2px; border-radius: 8px;
            transition: outline-color ${FADE_TIME}ms ease; }
        .${SELECTED}.${FADE} { outline-color: transparent !important; }
        .${ACTIVE} { background: rgba(79, 140, 255, .28) !important; }
    `;
    (document.head || document.documentElement).appendChild(style);

    let selected = null;      // 当前选中的 .ml-item
    let fadeTimer = 0;
    let removeTimer = 0;
    let menu = null;          // 我们打开的右键菜单
    let menuItems = [];
    let menuIndex = -1;
    let menuOurs = false;

    // 消息列表的滚动容器（.q-scroll-view.ml-root），从消息条目往上找。
    function scroller() {
        const item = document.querySelector('.ml-item');
        if (!item) return null;
        for (let el = item.parentElement; el && el !== document.body; el = el.parentElement) {
            const s = getComputedStyle(el);
            if ((s.overflowY === 'auto' || s.overflowY === 'scroll' || s.overflowY === 'overlay') &&
                el.scrollHeight > el.clientHeight + 4)
                return el;
        }
        return null;
    }

    function editing(el) {
        if (!(el instanceof Element)) return false;
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (el.isContentEditable) return true;
        return !!el.closest('input, textarea, [contenteditable="true"], [contenteditable=""]');
    }

    // 当前视口内能看到的 .ml-item（虚拟列表只渲染可见的几条）。
    function visibleItems() {
        const out = [];
        for (const el of document.querySelectorAll('.ml-item')) {
            const r = el.getBoundingClientRect();
            if (r.height > 8 && r.bottom > 0 && r.top < window.innerHeight) out.push(el);
        }
        return out;
    }

    // 每次选中/操作都重新计时；超时后蓝环淡出，最后清掉选中状态。
    function scheduleFade() {
        clearTimeout(fadeTimer);
        clearTimeout(removeTimer);
        if (!selected) return;
        selected.classList.remove(FADE);
        fadeTimer = setTimeout(() => {
            const el = selected;
            if (!el || !document.contains(el)) {
                selected = null;
                return;
            }
            el.classList.add(FADE);
            removeTimer = setTimeout(() => {
                if (!el.classList.contains(FADE)) return;
                el.classList.remove(SELECTED, FADE);
                if (selected === el) selected = null;
            }, FADE_TIME);
        }, FADE_DELAY);
    }

    function select(el) {
        if (el === selected) {
            scheduleFade();
            return;
        }
        if (selected) selected.classList.remove(SELECTED, FADE);
        selected = el;
        if (selected) {
            selected.classList.add(SELECTED);
            selected.scrollIntoView({ block: 'nearest' });
        }
        scheduleFade();
    }

    // dir = -1 向上（更早），1 向下（更新）。到列表边缘时滚一屏再重新锚定。
    function moveSelection(dir) {
        const items = visibleItems();
        if (!items.length) return;
        if (!selected || !document.contains(selected) || !items.includes(selected)) {
            select(dir < 0 ? items[items.length - 1] : items[0]);
            return;
        }
        const next = items[items.indexOf(selected) + dir];
        if (next) {
            select(next);
            return;
        }
        const box = scroller();
        if (!box) return;
        box.scrollBy({ top: dir * box.clientHeight * 0.8, behavior: 'instant' });
        setTimeout(() => {
            const vis = visibleItems();
            if (vis.length) select(dir < 0 ? vis[vis.length - 1] : vis[0]);
        }, 60);
    }

    // 聊天输入框。优先按 QQ 的容器类名找，最后退回窗口下半部分最大的 contenteditable。
    function chatInput() {
        for (const sel of ['.chat-input-area [contenteditable="true"]', '.chat-input [contenteditable="true"]',
            '[class*="chat-input"] [contenteditable="true"]', '[class*="input-area"] [contenteditable="true"]',
            '.ExEditor-qq-msg-editor[contenteditable="true"]']) {
            const el = document.querySelector(sel);
            if (el && el.getBoundingClientRect().height > 8) return el;
        }
        let best = null, bestArea = 0;
        for (const el of document.querySelectorAll('[contenteditable="true"], textarea')) {
            const r = el.getBoundingClientRect();
            if (r.width < 80 || r.height < 8 || r.top < window.innerHeight * 0.5) continue;
            if (r.width * r.height > bestArea) { best = el; bestArea = r.width * r.height; }
        }
        return best;
    }

    function focusInput(el) {
        el.focus();
        try {
            if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
                el.setSelectionRange(el.value.length, el.value.length);
            } else {
                const range = document.createRange();
                range.selectNodeContents(el);
                range.collapse(false);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
            }
        } catch {}
    }

    // 对选中的消息模拟一次左键点击：优先点图片/链接，其次点消息内容容器。
    function clickSelected() {
        if (!selected || !document.contains(selected)) return false;
        const target = selected.querySelector('.pic-element img[data-role="pic"], .pic-element, a[href], [role="img"]') ||
            selected.querySelector('.msg-content-container') ||
            selected.querySelector('.message-content') || selected;
        const r = target.getBoundingClientRect();
        if (r.height < 2) return false;
        const opts = {
            bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, detail: 1,
            clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2),
        };
        const fire = extra => {
            const o = { ...opts, ...extra };
            const pointer = (type, more = {}) => {
                if (typeof PointerEvent !== 'function') return;
                target.dispatchEvent(new PointerEvent(type, {
                    ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...more,
                }));
            };
            pointer('pointerover');
            pointer('pointerenter', { bubbles: false });
            pointer('pointermove');
            pointer('pointerdown');
            target.dispatchEvent(new MouseEvent('mousedown', o));
            pointer('pointerup');
            target.dispatchEvent(new MouseEvent('mouseup', o));
            target.dispatchEvent(new MouseEvent('click', o));
        };
        fire({});
        return true;
    }

    // 在选中消息的气泡上派发右键，弹出 QQ 自己的消息菜单。
    function openContextMenu() {
        if (!selected || !document.contains(selected)) return false;
        scheduleFade();   // 打开菜单也算一次操作，重新计时
        const target = selected.querySelector('.msg-content-container') ||
            selected.querySelector('.message-content') || selected;
        const r = target.getBoundingClientRect();
        if (r.height < 2) return false;
        const opts = {
            bubbles: true, cancelable: true, view: window, button: 2, buttons: 2,
            clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2),
        };
        target.dispatchEvent(new MouseEvent('mousedown', opts));
        target.dispatchEvent(new MouseEvent('contextmenu', opts));
        target.dispatchEvent(new MouseEvent('mouseup', opts));
        menuOurs = true;
        return true;
    }

    function currentMenu() {
        return document.querySelector('.q-context-menu[role="menu"]');
    }

    function refreshMenu() {
        if (!menuOurs || !menu || !document.contains(menu)) {
            menu = null;
            menuItems = [];
            menuIndex = -1;
            return;
        }
        menuItems = [...menu.querySelectorAll('[role="menuitem"]')].filter(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        });
        if (menuIndex >= menuItems.length) menuIndex = menuItems.length - 1;
        menuItems.forEach(el => el.classList.toggle(ACTIVE, el === menuItems[menuIndex]));
    }

    function moveMenu(delta) {
        if (!menuItems.length) return;
        if (menuIndex < 0) menuIndex = delta > 0 ? 0 : menuItems.length - 1;
        else menuIndex = (menuIndex + delta + menuItems.length) % menuItems.length;
        refreshMenu();
    }

    function closeMenu() {
        if (!menu) return;
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        setTimeout(() => {
            currentMenu()?.remove();
            document.querySelectorAll('.q-context-menu__overlay').forEach(el => el.remove());
            menu = null;
            menuItems = [];
            menuIndex = -1;
            menuOurs = false;
        }, 0);
    }

    // 菜单出现/消失时同步状态（菜单是 QQ 动态创建和移除的）。
    new MutationObserver(() => {
        const m = currentMenu();
        if (m !== menu) {
            menu = m;
            menuItems = [];
            menuIndex = -1;
            if (!m) menuOurs = false;
            refreshMenu();
        }
    }).observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener('keydown', event => {
        const key = event.key;

        if (menuOurs && currentMenu()) {
            if (key === 'ArrowLeft' || key === 'ArrowUp') {
                event.preventDefault();
                event.stopPropagation();
                moveMenu(-1);
                return;
            }
            if (key === 'ArrowRight' || key === 'ArrowDown') {
                event.preventDefault();
                event.stopPropagation();
                moveMenu(1);
                return;
            }
            if (key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                const item = menuItems[menuIndex];
                if (!item) return;
                const label = (item.innerText || '').trim();
                if (DANGER_LABEL.test(label)) {
                    console.log('[qq-paging] 跳过危险菜单项:', label);
                    return;   // 不执行，菜单保持打开
                }
                item.click();
                menu = null;
                menuItems = [];
                menuIndex = -1;
                menuOurs = false;
                return;
            }
            if (key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeMenu();
                return;
            }
            return;
        }

        // Alt+↓ 进输入框；Alt+↑ 从输入框回到消息列表
        if (key === 'ArrowDown' && event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
            if (editing(document.activeElement)) return;
            const input = chatInput();
            if (input) {
                event.preventDefault();
                event.stopPropagation();
                focusInput(input);
            }
            return;
        }
        if (key === 'ArrowUp' && event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
            if (!editing(document.activeElement)) return;
            event.preventDefault();
            event.stopPropagation();
            document.activeElement.blur();
            return;
        }

        if (key !== 'PageUp' && key !== 'PageDown' && key !== 'Enter') return;
        if (editing(event.target) || editing(document.activeElement)) return;

        if ((key === 'PageUp' || key === 'PageDown') && !visibleItems().length) {
            if (!warnedNoList) {
                console.log('[qq-paging] 当前页面没有消息列表，按键被忽略');
                warnedNoList = true;
            }
            return;
        }

        if (key === 'Enter') {
            const handled = event.shiftKey ? clickSelected() : openContextMenu();
            if (handled) {
                event.preventDefault();
                event.stopPropagation();
            }
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        moveSelection(key === 'PageUp' ? -1 : 1);
    }, true);

    Object.defineProperty(window, '__qqfixPaging', { value: true });

})();
