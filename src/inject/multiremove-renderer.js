// 会话列表多选移除（渲染层部分），由 multiremove.cjs 注入到主窗口。
//
// 1. 会话右键菜单里有「从消息列表中移除」时，在它上面插入「多选」，点击后进入多选并勾上这个会话。
// 2. 多选时点会话是勾选 / 取消，按住 Shift 点是勾上中间的一整段；列表底部出现「全选 / 取消 / 移除」，
//    全选不含置顶会话。Esc 也能退出。会话原有的点击、右键、拖拽在多选期间不触发。
// 3. 点「移除」后把 contactId 交给主进程，主进程做完调 __qqfixMultiRemoveDone。
//
// 会话列表是虚拟滚动，DOM 节点会被回收给别的会话用，所以不在节点上做标记：勾选状态按 contactId 存，
// 画勾用一张按 data-contact-id 选择的样式表。只处理主列表，群助手等子列表不管。
(() => {
    if (window.__qqfixMultiRemoveInstalled) return false;
    window.__qqfixMultiRemoveInstalled = true;

    const LIST_SEL = '.recent-contact .list-toggler > .recent-contact-list';
    const ITEM_SEL = '.recent-contact-item[data-contact-id]';
    const MENU_SEL = '.q-context-menu';
    const MENU_ITEM_SEL = '.q-context-menu-item';
    const MENU_TEXT_SEL = '.q-context-menu-item__text';
    const MENU_TARGET_TTL_MS = 30000;
    const ON = 'data-qqfix-multiremove';
    const ID_RE = /^\d+$/;

    const picked = new Set();     // 勾选的 contactId
    let active = false;
    let busy = false;             // 已交给主进程，等结果
    let anchor = null;            // Shift 连选的起点
    let menuTarget = null;        // { id, ts }：最近一次右键的会话

    // ---------- 样式 ----------
    const CIRCLE = 'content:"";width:18px;height:18px;box-sizing:border-box;border-radius:50%;' +
        'border:1.5px solid var(--text_secondary,#999);pointer-events:none';
    const CHECKED = 'border-color:transparent;background:var(--brand_standard,#0099ff) ' +
        `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 18 18' fill='none' stroke='%23fff' ` +
        `stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 9.4l2.8 2.8L13 6.6'/%3E%3C/svg%3E") center/18px no-repeat`;
    const style = document.createElement('style');
    style.textContent = `
[${ON}] ${LIST_SEL} .item__content{padding-left:42px!important;cursor:default}
[${ON}] ${LIST_SEL} .recent-contact-item .item__content::after{position:absolute;left:12px;top:50%;margin-top:-9px;${CIRCLE}}
.qqfix-mr-bar{flex:none;display:flex;align-items:center;gap:8px;padding:10px 12px;border-top:1px solid var(--border_standard,rgba(128,128,128,.2));
 color:var(--text_primary);font-size:13px;user-select:none;container-type:inline-size}
.qqfix-mr-all{flex:1;min-width:18px;display:flex;align-items:center;gap:8px;height:28px;overflow:hidden;white-space:nowrap;cursor:pointer}
.qqfix-mr-all::before{flex:none;${CIRCLE}}
.qqfix-mr-all.on::before{${CHECKED}}
@container (max-width:200px){.qqfix-mr-all span{display:none}}
.qqfix-mr-bar button{flex:none;height:28px;padding:0 10px;border:0;border-radius:6px;font:inherit;cursor:pointer;
 color:var(--text_primary);background:var(--fill_standard_primary,rgba(128,128,128,.2))}
.qqfix-mr-bar button.main{color:var(--on_brand_primary,#fff);background:var(--brand_standard,#0099ff)}
.qqfix-mr-bar button:hover{filter:brightness(1.08)}
.qqfix-mr-bar button:disabled{opacity:.45;cursor:default;filter:none}
.qqfix-mr-toast{position:fixed;left:50%;bottom:36px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:8px;
 background:rgba(24,24,28,.92);color:#fff;font-size:13px;box-shadow:0 6px 20px rgba(0,0,0,.32);pointer-events:none;white-space:nowrap}`;
    const pickedStyle = document.createElement('style');
    document.head.append(style, pickedStyle);

    let toastEl = null, toastTimer = 0;
    function toast(msg) {
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.className = 'qqfix-mr-toast';
        }
        toastEl.textContent = msg;
        document.body.appendChild(toastEl);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.remove(), 2600);
    }

    // ---------- 底部操作条 ----------
    const bar = document.createElement('div');
    bar.className = 'qqfix-mr-bar';
    const allBtn = document.createElement('div');
    allBtn.className = 'qqfix-mr-all';
    allBtn.title = '全选（不含置顶会话）；按住 Shift 点会话可以连选';
    allBtn.append(Object.assign(document.createElement('span'), { textContent: '全选' }));
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消';
    const removeBtn = document.createElement('button');
    removeBtn.className = 'main';
    bar.append(allBtn, cancelBtn, removeBtn);

    function render() {
        allBtn.classList.toggle('on', active && allPicked());
        removeBtn.textContent = busy ? '移除中…' : picked.size ? `移除 ${picked.size}` : '移除';
        removeBtn.disabled = busy || !picked.size;
        cancelBtn.disabled = busy;
        const sel = [...picked].map(id => `[data-contact-id="${id}"]`).join(',');
        pickedStyle.textContent = !active || !sel ? '' : `
[${ON}] ${LIST_SEL} .recent-contact-item:is(${sel}) .item__content{background-color:var(--overlay_hover,rgba(128,128,128,.16))}
[${ON}] ${LIST_SEL} .recent-contact-item:is(${sel}) .item__content::after{${CHECKED}}`;
    }

    function enter(id) {
        const list = document.querySelector(LIST_SEL);
        if (!list) return;
        active = true;
        picked.clear();
        picked.add(id);
        anchor = id;
        document.documentElement.setAttribute(ON, '');
        list.closest('.recent-contact').appendChild(bar);
        render();
    }

    function exit() {
        active = busy = false;
        picked.clear();
        anchor = null;
        document.documentElement.removeAttribute(ON);
        bar.remove();
        render();
    }

    // ---------- 完整的会话列表（连选、全选用） ----------
    // 虚拟滚动只渲染看得见的一段，完整顺序在列表组件的 dataSource（contactId 数组）里；
    // 置顶会话不在其中，直接画在它前面。取不到 dataSource 时退回已渲染的部分。
    function listIds() {
        const list = document.querySelector(LIST_SEL);
        if (!list) return { pinned: [], rest: [] };
        const items = [...list.querySelectorAll(ITEM_SEL)].filter(el => ID_RE.test(el.dataset.contactId));
        const idsOf = pinned => items.filter(el => el.classList.contains('recent-contact-item--top') === pinned).map(el => el.dataset.contactId);
        const rendered = { pinned: idsOf(true), rest: idsOf(false) };
        const inner = list.querySelector('.viewport-list');
        const app = list.closest('[data-v-app]');
        if (!inner || !app || !app._vnode) return rendered;
        let source = null;
        const stack = [app._vnode];
        while (stack.length && !source) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.el instanceof Element && !n.el.contains(inner)) continue;
            const c = n.component;
            if (c) {
                const ds = c.props && c.props.dataSource;
                if (Array.isArray(ds) && c.subTree && c.subTree.el === inner && ds.every(x => typeof x === 'string')) source = ds;
                stack.push(c.subTree);
            }
            if (Array.isArray(n.children)) stack.push(...n.children);
            if (n.suspense) stack.push(n.suspense.activeBranch);
        }
        if (!source) return rendered;
        const rest = source.filter(id => ID_RE.test(id)), inRest = new Set(rest);
        return { pinned: rendered.pinned.filter(id => !inRest.has(id)), rest };
    }

    function allPicked() {
        const { rest } = listIds();
        return rest.length > 0 && rest.every(id => picked.has(id));
    }

    function toggleAll() {
        if (busy) return;
        if (allPicked()) picked.clear();
        else listIds().rest.forEach(id => picked.add(id));
        anchor = null;
        render();
    }

    function toggle(id, range) {
        if (range && anchor && anchor !== id) {
            const { pinned, rest } = listIds(), ids = [...pinned, ...rest];
            const a = ids.indexOf(anchor), b = ids.indexOf(id);
            if (a >= 0 && b >= 0) {
                for (const x of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) picked.add(x);
                anchor = id;
                render();
                return;
            }
        }
        if (!picked.delete(id)) picked.add(id);
        anchor = id;
        render();
    }

    // ---------- 事件 ----------
    const itemOf = target => {
        const item = target instanceof Element ? target.closest(ITEM_SEL) : null;
        return item && item.closest(LIST_SEL) && ID_RE.test(item.dataset.contactId) ? item : null;
    };

    // 挂在 window 的捕获阶段，赶在 QQ 自己的监听之前
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'dragstart']) {
        window.addEventListener(type, e => {
            const item = itemOf(e.target);
            if (type === 'contextmenu' && !active && !(e.target instanceof Element && e.target.closest(MENU_SEL)))
                menuTarget = item ? { id: item.dataset.contactId, ts: Date.now() } : null;
            if (!active || !item) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (type === 'click' && !busy) toggle(item.dataset.contactId, e.shiftKey);
        }, true);
    }

    // QQ 的 Esc 会把窗口收进托盘，多选时先拿来退出多选
    window.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !active || bar.offsetParent === null) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!busy) exit();
    }, true);

    // ---------- 右键菜单 ----------
    const ICON = '<path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" ' +
        'd="M3.5 6.5l1.8 1.8L8.5 5M3.5 16.5l1.8 1.8 3.2-3.3M12 7h8.5M12 17h8.5"/>';

    function closeMenu() {
        // 菜单靠外部的 click 关闭，mousedown 关不掉。不要派发 Escape：QQ 的 Esc 快捷键会把窗口收进托盘
        document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }

    function enhanceMenu(menu) {
        if (!menuTarget || Date.now() - menuTarget.ts > MENU_TARGET_TTL_MS || menu.querySelector('[data-qqfix-mr-item]')) return;
        const textOf = el => (el.querySelector(MENU_TEXT_SEL)?.textContent || '').trim();
        const removeItem = [...menu.querySelectorAll(MENU_ITEM_SEL)].find(el => textOf(el) === '从消息列表中移除');
        if (!removeItem) return;
        const id = menuTarget.id;
        const item = removeItem.cloneNode(true);
        item.removeAttribute('id');
        item.dataset.qqfixMrItem = '';
        item.querySelector(MENU_TEXT_SEL).textContent = '多选';
        const svg = item.querySelector('svg');
        if (svg) svg.innerHTML = ICON;
        item.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            closeMenu();
            enter(id);
        }, true);
        removeItem.before(item);
    }

    new MutationObserver(mutations => {
        if (active && !bar.isConnected) exit();   // 列表所在的面板被 QQ 卸载了
        if (menuTarget && mutations.some(m => m.addedNodes.length)) document.querySelectorAll(MENU_SEL).forEach(enhanceMenu);
    }).observe(document.documentElement, { childList: true, subtree: true });

    // ---------- 和主进程交接 ----------
    let waiting = null, request = null;
    function flush() {
        if (!waiting || !request) return;
        const resolve = waiting, ids = request;
        waiting = request = null;
        resolve(ids);
    }

    allBtn.addEventListener('click', toggleAll);
    cancelBtn.addEventListener('click', exit);
    removeBtn.addEventListener('click', () => {
        if (busy || !picked.size) return;
        busy = true;
        request = [...picked];
        render();
        flush();
    });

    window.__qqfixMultiRemoveNext = () => new Promise(resolve => { waiting = resolve; flush(); });
    window.__qqfixMultiRemoveDone = ({ removed, failed, error }) => {
        busy = false;
        if (!failed.length) {
            exit();
            toast(`已移除 ${removed} 个会话`);
            return;
        }
        // 没移除成功的留着勾，可以直接再试
        picked.clear();
        if (active) failed.forEach(id => picked.add(id));
        render();
        toast(`${removed ? `已移除 ${removed} 个，` : ''}${failed.length} 个移除失败${error ? `：${error}` : ''}`);
    };
    return true;
})();
