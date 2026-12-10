// 键盘选中消息 + 右键菜单键盘操作（聊天窗口部分，由 paging.cjs 在
// app://./renderer/index.html 的 dom-ready 时注入）。
//
// Linux QQ 的消息列表只能用鼠标。这里补上键盘操作：
//   - PageUp / PageDown：在当前聊天里上/下移动选中的消息（高亮一条）；
//   - 回车：在选中的消息上弹出右键菜单（复制、转发、收藏…）；
//   - Shift+回车：对选中的消息模拟一次鼠标左键点击（打开图片、链接等）；
//   - 鼠标滚轮/滚动：清掉已滚出视野的选中；点到别的消息则把选中迁过去；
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
    // 键盘执行菜单时只放行白名单里的项；删除/撤回这类会改服务器状态的操作，以及
    // 任何没见过的项，一律不执行，避免一次误按把消息删掉或撤回。
    const SAFE_LABEL = /^(复制|转发|收藏|引用|回复|多选|翻译|转文字|保存|另存为|查看)/;
    let warnedNoList = false;
    const FADE_DELAY = 10000;   // 选中后 10 秒没操作就开始淡出
    const FADE_TIME = 800;      // 淡出动画时长
    const MENU_WAIT = 3000;     // 回车后等菜单出现的时间，超时就放弃接管
    const MOUSE_GRACE = 200;    // 自己滚屏后忽略 scroll 事件的时间窗
    const REANCHOR_MAX = 200;   // 滚屏后等虚拟列表渲染新条目的最长时间

    const style = document.createElement('style');
    style.textContent = `
        .${SELECTED} { outline: 2px solid #4f8cff !important; outline-offset: -2px; border-radius: 8px;
            transition: outline-color ${FADE_TIME}ms ease; }
        .${SELECTED}.${FADE} { outline-color: transparent !important; }
        .${ACTIVE} { background: rgba(79, 140, 255, .28) !important; }
    `;
    (document.head || document.documentElement).appendChild(style);

    let selected = null;      // 当前选中的 .ml-item
    let selectedId = '';      // 选中条目的 id，节点被复用成别的消息时靠它发现
    let fadeTimer = 0;
    let removeTimer = 0;
    let menu = null;          // 我们打开的右键菜单
    let menuItems = [];
    let menuIndex = -1;
    let menuIndexLabel = '';  // 当前菜单项的文字，节点重挂后靠它找回位置
    let menuOurs = false;     // 当前这个菜单是我们合成右键弹出的（才接管方向键）
    let pendingMenu = false;  // 已经派发了右键、还在等菜单出现
    let pendingTimer = 0;
    let menuObserver = null;  // 只盯菜单容器的观察器（childList / attributes）
    let ignoreScrollAt = 0;   // 我们自己滚屏的时间，紧接着的 scroll 事件要放过
    let pendingPoll = 0;      // 等菜单出现时的兜底轮询计时器
    let selectEpoch = 0;      // 选中被清掉的次数，滚屏重锚定靠它发现自己已过时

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

    // 捕获阶段接管的范围：焦点在页面本身（body），或者落在消息列表 .ml-root 里。
    // 焦点在按钮、链接、iframe、可聚焦控件上时，按键留给 QQ，不抢它们自己的
    // 回车/翻页；.ml-root 本身（Alt+↑ 之后会聚焦它）除外。
    // 事件目标在按钮/链接里时同样不接管：按键的派发目标不一定已成为
    // activeElement，只看焦点的话回车会把聚焦控件上的回车抢成弹菜单/点消息。
    function inActivatable(el) {
        return el instanceof Element && !!el.closest('button, a, [role="button"], [role="link"], iframe');
    }

    function inPagingScope(target) {
        if (inActivatable(target)) return false;
        const el = document.activeElement;
        if (inActivatable(el)) return false;
        if (!el || el === document.body || el === document.documentElement) return true;
        const root = el.closest ? el.closest('.ml-root') : null;
        if (!root) return false;
        if (el !== root && el.closest('[tabindex]')) return false;
        return true;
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

    // 清掉选中状态和计时器。会话切换、条目被移出文档、用户动鼠标时调用。
    function clearSelection() {
        clearTimeout(fadeTimer);
        clearTimeout(removeTimer);
        fadeTimer = 0;
        removeTimer = 0;
        selectEpoch++;
        if (selected) selected.classList.remove(SELECTED, FADE);
        selected = null;
        selectedId = '';
    }

    // 菜单是否开着。menu 变量可能还指着已被摘掉的节点，所以也直接看文档里
    // 实际的菜单；菜单同步还没跑到时它也能把淡出先暂停住。
    function menuIsOpen() {
        return !!((menu && menu.isConnected) || currentMenu());
    }

    // 每次选中/操作都重新计时；超时后蓝环淡出，最后清掉选中状态。
    // 菜单开着时不计时：关菜单时 syncState / closeMenu 会再调一次 scheduleFade，
    // 到时才重新计满 FADE_DELAY；计时到点时发现菜单开着也只做同样的暂停。
    function scheduleFade() {
        clearTimeout(fadeTimer);
        clearTimeout(removeTimer);
        fadeTimer = 0;
        removeTimer = 0;
        if (!selected) return;
        selected.classList.remove(FADE);
        if (menuIsOpen()) return;
        fadeTimer = setTimeout(() => {
            if (menuIsOpen()) {
                scheduleFade();
                return;
            }
            const el = selected;
            if (!el || !el.isConnected) {
                clearSelection();
                return;
            }
            el.classList.add(FADE);
            removeTimer = setTimeout(() => {
                if (menuIsOpen()) {
                    scheduleFade();
                    return;
                }
                if (!el.classList.contains(FADE)) return;
                el.classList.remove(SELECTED, FADE);
                if (selected === el) {
                    selected = null;
                    selectedId = '';
                }
            }, FADE_TIME);
        }, FADE_DELAY);
    }

    function select(el, scroll = true) {
        if (el === selected) {
            scheduleFade();
            return;
        }
        if (selected) selected.classList.remove(SELECTED, FADE);
        selected = el;
        selectedId = el ? (el.id || '') : '';
        if (selected) {
            selected.classList.add(SELECTED);
            ignoreScrollAt = performance.now();
            // 鼠标点中的条目本来就在眼前，不要为了对齐它在点击处理中滚动
            if (scroll) selected.scrollIntoView({ block: 'nearest' });
        }
        scheduleFade();
    }

    // 动手前确认选中的还是原来那一条：条目可能已随会话切换被移除，也可能被虚拟
    // 列表复用来显示别的消息（此时 isConnected 仍为真，只能靠 id 认出来）。
    function stillSelected() {
        if (!selected) return null;
        if (!selected.isConnected || selected.id !== selectedId) {
            clearSelection();
            return null;
        }
        return selected;
    }

    // dir = -1 向上（更早），1 向下（更新）。到列表边缘时滚一屏再重新锚定。
    function moveSelection(dir) {
        const items = visibleItems();
        if (!items.length) return;
        const cur = stillSelected();
        if (!cur) {
            select(dir < 0 ? items[items.length - 1] : items[0]);
            return;
        }
        if (!items.includes(cur)) {
            // 选中的条目已经滚出视野：不能直接跳到视口另一边。沿消息顺序朝
            // 请求的方向找最近的可见条目；那个方向上没有可见条目时，先把原来
            // 选中的那条滚回视野里保持选中，下一次按键再从它出发。
            const all = [...document.querySelectorAll('.ml-item')];
            const idx = all.indexOf(cur);
            if (idx >= 0) {
                const vis = new Set(items);
                for (let i = idx + dir; i >= 0 && i < all.length; i += dir) {
                    if (vis.has(all[i])) {
                        select(all[i]);
                        return;
                    }
                }
                ignoreScrollAt = performance.now();   // 自己滚回去的，别被 scroll 监听当用户滚动清掉
                try { cur.scrollIntoView({ block: 'nearest' }); } catch {}
                select(cur);   // 已经是选中，只把淡出计时重新开始
                return;
            }
            select(dir < 0 ? items[items.length - 1] : items[0]);
            return;
        }
        const next = items[items.indexOf(cur) + dir];
        if (next) {
            select(next);
            return;
        }
        const box = scroller();
        if (!box) return;
        const top = box.scrollTop;
        ignoreScrollAt = performance.now();
        box.scrollBy({ top: dir * box.clientHeight * 0.8, behavior: 'instant' });
        // 已经滚到顶/底，位置没动：不用等渲染，直接用现有的边缘条目
        if (box.scrollTop === top) {
            select(dir < 0 ? items[items.length - 1] : items[0]);
            return;
        }
        reanchor(dir, items);
    }

    // 滚屏后虚拟列表要等下一帧（有时几帧）才把新条目渲染出来，固定 60ms 偶尔
    // 会早于渲染、锚到滚屏前那条上。改成 rAF 轮询可见条目，等集合和滚屏前不
    // 一样了再锚定；最多等 REANCHOR_MAX，到点仍没变化就用手上现有的，按键不卡。
    function reanchor(dir, before) {
        const start = performance.now();
        const epoch = selectEpoch;
        const tick = () => {
            // 等渲染的这几十毫秒里用户用鼠标清掉了选中，就别再把它锚回来
            if (epoch !== selectEpoch) return;
            const vis = visibleItems();
            const changed = vis.length !== before.length || vis.some((el, i) => el !== before[i]);
            if ((vis.length && changed) || performance.now() - start >= REANCHOR_MAX) {
                if (vis.length) select(dir < 0 ? vis[vis.length - 1] : vis[0]);
                return;
            }
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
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

    // 头像和引用块里的图片/链接不属于这条消息本身：点头像会打开别人的资料，
    // 点引用会跳到被引用的那条消息，都算点错。
    const NOT_CONTENT = '.avatar, blockquote, [class*="quote"]';

    // Shift+回车要点的目标只从这条消息的气泡 .msg-content-container 里找：
    // 优先消息图片 img[data-role="pic"]，其次链接 a[href]，都没有就点气泡本身。
    // 找不到气泡（结构变了）就什么都不点，宁可不响应也不点错地方。
    function clickTarget(item) {
        const box = item.querySelector('.msg-content-container');
        if (!box) return null;
        const usable = el => {
            if (el.closest(NOT_CONTENT)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 2 && r.height > 2;
        };
        const pick = sel => [...box.querySelectorAll(sel)].find(usable) || null;
        return pick('img[data-role="pic"]') || pick('a[href]') || box;
    }

    // 对选中的消息模拟一次左键点击：打开图片预览或者跳转链接。
    function clickSelected() {
        const item = stillSelected();
        if (!item) return false;
        const target = clickTarget(item);
        if (!target) return false;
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
        const item = stillSelected();
        if (!item) return false;
        scheduleFade();   // 打开菜单也算一次操作，重新计时
        const target = item.querySelector('.msg-content-container') ||
            item.querySelector('.message-content') || item;
        const r = target.getBoundingClientRect();
        if (r.height < 2) return false;
        const opts = {
            bubbles: true, cancelable: true, view: window, button: 2, buttons: 2,
            clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2),
        };
        // 先记下 pending：菜单有可能根本不弹（或者弹得很晚）。只有观察器真的看到
        // 菜单出现，才算我们的菜单；否则 3 秒后放弃，不能永久接管鼠标右键的菜单。
        pendingMenu = true;
        menuIndex = -1;
        menuIndexLabel = '';
        clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => {
            pendingTimer = 0;
            pendingMenu = false;
            if (!menuOurs) console.log('[qq-paging] 右键菜单没有出现，不再接管方向键');
        }, MENU_WAIT);
        target.dispatchEvent(new MouseEvent('mousedown', opts));
        target.dispatchEvent(new MouseEvent('contextmenu', opts));
        target.dispatchEvent(new MouseEvent('mouseup', opts));
        pollPending();   // 菜单可能挂在深层浮层里，观察器看不到，轮询兜底
        return true;
    }

    // 菜单根节点一般带 role="menu"，但有的版本只有 .q-context-menu 类名，两种都认。
    function currentMenu() {
        return document.querySelector('.q-context-menu[role="menu"]') ||
            document.querySelector('.q-context-menu');
    }

    // 菜单项的文字来源：innerText、textContent、aria-label、title，逐个取非空的
    // （去重）。有的菜单项只有图标、没有可见文字，「删除」「撤回」可能只写在
    // aria-label/title 里；核对白名单时必须把这些来源都算上，不能当它们不存在。
    function menuLabels(el) {
        if (!el) return [];
        const raw = [el.innerText, el.textContent,
            el.getAttribute ? el.getAttribute('aria-label') : null,
            el.getAttribute ? el.getAttribute('title') : null];
        const out = [];
        for (const v of raw) {
            const t = v ? String(v).trim() : '';
            if (t && !out.includes(t)) out.push(t);
        }
        return out;
    }

    // 菜单项的显示文字。Vue 重渲染会把菜单节点拆掉重挂，下标会失效，只能靠
    // 文字把当前选中的那一项找回来，取上面来源里的第一个。
    function menuLabel(el) {
        const labels = menuLabels(el);
        return labels.length ? labels[0] : '';
    }

    // 键盘执行菜单时只放行白名单里的项：任何一个来源的文字不在白名单里
    // （删除/撤回、没见过的项、只有图标没有文字的项）都不执行。
    function isSafeMenuItem(el) {
        const labels = menuLabels(el);
        return labels.length > 0 && labels.every(label => SAFE_LABEL.test(label));
    }

    // 隐藏或禁用的菜单项不能停、也不能执行：除了尺寸，还要看 hidden、
    // aria-hidden、aria-disabled、disabled 和计算样式。只靠尺寸的话，被样式
    // 撑着尺寸的禁用项或者被别的规则改了尺寸的隐藏项都会漏过去。
    function menuItemUsable(el) {
        if (!el) return false;
        if (el.hidden || el.disabled) return false;
        const attr = name => (el.getAttribute ? el.getAttribute(name) : null);
        if (attr('aria-hidden') === 'true' || attr('aria-disabled') === 'true') return false;
        if (el.hasAttribute && el.hasAttribute('disabled')) return false;
        if (el.classList && (el.classList.contains('disabled') || el.classList.contains('is-disabled') ||
            el.classList.contains('hidden'))) return false;
        if (el.closest && el.closest('[hidden], [aria-hidden="true"]')) return false;
        const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse')) return false;
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (r && (r.width <= 0 || r.height <= 0)) return false;
        return true;
    }

    // 只盯菜单容器：菜单里的项会被 QQ 反复拆分、重挂，或者改 class/aria 属性。
    // 盯着它比盯着整个文档便宜，节点重新挂上时也能马上恢复高亮。
    function watchMenu(m) {
        if (menuObserver) menuObserver.disconnect();
        menuObserver = null;
        if (!m) return;
        menuObserver = new MutationObserver(() => refreshMenu());
        menuObserver.observe(m, {
            childList: true, subtree: true, attributes: true,
            attributeFilter: ['class', 'style', 'hidden', 'aria-selected', 'aria-activedescendant'],
        });
    }

    function refreshMenu() {
        // 菜单根节点如果只是被 Vue 暂时摘下来，先只清空列表；menuIndexLabel 留着，
        // 重新挂上后还能按文字找回原来那一项。真正的消失由主观察器处理。
        if (!menuOurs || !menu || !document.contains(menu)) {
            menuItems = [];
            return;
        }
        menuItems = [...menu.querySelectorAll('[role="menuitem"]')].filter(menuItemUsable);
        // 先按文字找上一次高亮的项。找到就继续用它；找不到（比如那一项只是暂时
        // 被隐藏）先按下标退化，但 menuIndexLabel 保留，等节点重新挂上再找回。
        let idx = -1;
        if (menuIndexLabel) idx = menuItems.findIndex(el => menuLabel(el) === menuIndexLabel);
        if (idx >= 0) menuIndexLabel = menuLabel(menuItems[idx]);
        else if (menuIndex >= 0) idx = Math.min(menuIndex, menuItems.length - 1);
        menuIndex = idx;
        menuItems.forEach(el => el.classList.toggle(ACTIVE, el === menuItems[menuIndex]));
    }

    function moveMenu(delta) {
        if (!menuItems.length) return;
        const n = menuItems.length;
        let idx = menuIndex;
        // 跳过刚变成隐藏/禁用的项（它们可能在上次 refreshMenu 之后才变的）
        for (let step = 0; step < n; step++) {
            idx = idx < 0 ? (delta > 0 ? 0 : n - 1) : (idx + delta + n) % n;
            if (menuItemUsable(menuItems[idx])) break;
        }
        if (!menuItemUsable(menuItems[idx])) return;
        menuIndex = idx;
        menuIndexLabel = menuLabel(menuItems[menuIndex]);
        refreshMenu();
    }

    // 只把 Esc 交给 QQ，让菜单按它自己的流程关闭。直接 remove 节点和遮罩会打断
    // Vue 的卸载过程，残留的全局遮罩挡住后续点击；菜单真的从文档里消失后，
    // 观察器会把 menu / menuOurs 等状态清掉。
    function closeMenu() {
        if (!menu) return;
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        scheduleFade();   // Esc 若已把菜单关掉，淡出从此刻重新计时；还开着就继续暂停
    }

    // 执行当前菜单项。点下去之后先看菜单还在不在：
    // - 子菜单开着，或者这一击点到的是已被重挂的旧节点、菜单根本没动：状态
    //   留着别清，等菜单真的被移除时由 syncState 清掉，方向键接着能用；
    // - 菜单确认已经不在文档里：这时才清掉状态，免得下一次按键还当菜单开着。
    function activateMenuItem() {
        refreshMenu();   // 先按当前 DOM 重建列表，菜单项可能已被 Vue 换了一批
        const item = menuItems[menuIndex];
        if (!item || !item.isConnected || (menu && !menu.contains(item))) return;
        if (!isSafeMenuItem(item)) {
            console.log('[qq-paging] 跳过白名单外的菜单项:', menuLabel(item));
            return;   // 不执行，菜单保持打开
        }
        item.click();
        const remain = currentMenu();
        if (remain) {
            if (remain !== menu) {
                menu = remain;
                menuItems = [];
                menuIndex = -1;
                watchMenu(remain);
            }
            menuOurs = true;
            refreshMenu();
            scheduleFade();   // 菜单还开着，淡出继续暂停
            return;
        }
        menu = null;
        menuItems = [];
        menuIndex = -1;
        menuIndexLabel = '';
        menuOurs = false;
        watchMenu(null);
        clearPending();
        scheduleFade();   // 菜单关了，淡出重新计时
    }

    // 取消「等菜单出现」的状态，超时后也不会再接管。
    function clearPending() {
        clearTimeout(pendingTimer);
        clearTimeout(pendingPoll);
        pendingTimer = 0;
        pendingPoll = 0;
        pendingMenu = false;
    }

    // 菜单出现/消失时同步状态（菜单是 QQ 动态创建和移除的）。
    function syncState() {
        // 会话切换、列表重渲染会把选中的条目拿走（或者复用成别的消息），直接清空，
        // 免得之后的按键作用到已经不对的消息上。
        if (selected && (!selected.isConnected || selected.id !== selectedId)) clearSelection();

        const m = currentMenu();
        if (m === menu) return;
        menu = m;
        menuItems = [];
        menuIndex = -1;
        watchMenu(m);
        if (!m) {
            menuOurs = false;
            menuIndexLabel = '';
            clearPending();
        } else if (pendingMenu) {
            // 我们合成的右键真的把菜单弹出来了：从现在起接管方向键
            clearPending();
            menuOurs = true;
        } else if (!menuOurs) {
            menuIndexLabel = '';   // 新出现的鼠标菜单，不沿用上一次的项
        }
        // menuOurs 仍为 true 说明是我们的菜单换了根节点（Vue 重挂），接着按
        // menuIndexLabel 找回刚才那一项；鼠标菜单则在上面的分支里清掉。
        // 菜单的开/关都重置淡出：开着时暂停，关掉后重新计满 FADE_DELAY。
        scheduleFade();
        refreshMenu();
    }

    // 同一帧里可能来好多次变更（菜单重挂时每个节点都算一次），用 rAF 合并。
    let syncQueued = false;
    function queueSync() {
        if (syncQueued) return;
        syncQueued = true;
        requestAnimationFrame(() => {
            syncQueued = false;
            syncState();
        });
    }

    // 只看 body 的直接子节点：菜单根节点就挂在这里，比盯整棵文档便宜得多。
    // 选中条目被移除/复用的情况交给 stillSelected() 在按键时按需检查，不必
    // 为了它去盯消息列表；菜单内部的变动另有 watchMenu 盯着。
    // 回调里先看变更记录里有没有菜单节点（新挂上的、被摘掉的，或者把菜单包在
    // 里面的容器）：无关的变更（消息列表渲染新消息之类）直接跳过，不做那次
    // 全文档 querySelector；菜单真的出现/消失时才 queueSync 去同步状态。
    function mutationTouchesMenu(records) {
        for (const rec of records) {
            const changed = [...(rec.addedNodes || []), ...(rec.removedNodes || [])];
            for (const node of changed) {
                if (node.nodeType !== 1) continue;
                if (node === menu) return true;
                if (node.classList && node.classList.contains('q-context-menu')) return true;
                if (menu && (menu.contains(node) || node.contains(menu))) return true;
                if (node.querySelector && node.querySelector('.q-context-menu')) return true;
            }
            if (menu && rec.target instanceof Node && menu.contains(rec.target)) return true;
            if (rec.target instanceof Element && rec.target.closest('.q-context-menu')) return true;
        }
        return false;
    }

    new MutationObserver(records => {
        if (mutationTouchesMenu(records)) queueSync();
    }).observe(document.body, { childList: true });

    // 菜单根节点一般直接挂在 body 下，观察器看得到；有的版本会挂进别的浮层
    // 容器里。等菜单出现的这段时间低频轮询一次兜底，MENU_WAIT 一到自动停下。
    function pollPending() {
        pendingPoll = 0;
        if (!pendingMenu) return;
        syncState();
        if (pendingMenu) pendingPoll = setTimeout(pollPending, 100);
    }

    // 用户自己按了右键：不管菜单是之前就有的还是同时出现的，都不归我们管。
    window.addEventListener('contextmenu', event => {
        if (!event.isTrusted) return;   // 我们合成的右键不算
        clearPending();
        menuOurs = false;
    }, true);

    // ---- 鼠标参与 ----
    // 用户一用鼠标翻列表，键盘的蓝环很可能已经滚出视野，留着只会误导，直接
    // 清掉；点到另一条消息上则把选中迁过去，接下来接着用 PageUp/PageDown 也
    // 顺。只认真实事件：我们合成的点击 isTrusted 为 false，select() 自己滚屏
    // 后紧跟着的 scroll 也靠 ignoreScrollAt 放过。
    window.addEventListener('wheel', () => {
        clearSelection();
    }, { capture: true, passive: true });

    window.addEventListener('scroll', () => {
        if (performance.now() - ignoreScrollAt < MOUSE_GRACE) return;
        clearSelection();
    }, { capture: true, passive: true });

    window.addEventListener('click', event => {
        if (!event.isTrusted) return;   // 我们合成的左键点击不算
        const el = event.target instanceof Element ? event.target : null;
        const item = el && el.closest('.ml-item');
        if (item) {
            select(item, false);   // 选中跟着鼠标走，键盘从这里继续
            return;
        }
        if (selected && el && selected.contains(el)) return;   // 消息里的小按钮
        clearSelection();   // 点到别处了，键盘焦点已不在消息上
    }, true);

    window.addEventListener('keydown', event => {
        const key = event.key;

        if (menuOurs && currentMenu()) {
            if (!menuItems.length) refreshMenu();
            // 菜单项还没渲染出来（或者根本没有可选项）：不拦截，按键交给 QQ 自己处理
            if (!menuItems.length) return;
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
            if (key === 'Enter' || key === ' ' || key === 'Spacebar' || key === 'Space' || event.code === 'Space') {
                // 空格和回车一样是菜单的激活键：不处理的话空格会滚页面，或者
                // 落到别处把菜单晾在一边。当前项不在白名单/已失效时不执行，
                // 菜单保持打开（activateMenuItem 里处理）。
                event.preventDefault();
                event.stopPropagation();
                activateMenuItem();
                return;
            }
            if (key === 'Escape') {
                // closeMenu 自己派发的 Esc 会再走到这里，不拦（否则会无限套娃），
                // 直接放给 QQ 的监听器去关菜单。
                if (!event.isTrusted) return;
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
            if (event.isComposing) return;   // 输入法组字中，别抢按键
            const input = chatInput();
            const active = document.activeElement;
            const root = document.querySelector('.ml-root');
            // 只处理聊天输入框：搜索框、备注等其它输入控件里的 Alt+↑ 不碰，更不
            // 能随便 blur 别人；没有消息列表时也不抢这个键。
            if (!input || !root || !active || (active !== input && !input.contains(active))) return;
            event.preventDefault();
            event.stopPropagation();
            active.blur();
            // 焦点交给消息列表：tabindex=-1 让它可聚焦但不进 Tab 顺序，之后
            // PageUp/PageDown 才有地方落。
            root.tabIndex = -1;
            root.focus();
            return;
        }

        // 只在页面本身或消息列表里接管翻页/回车，其它控件上的按键不插手。
        if (!inPagingScope(event.target)) return;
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
