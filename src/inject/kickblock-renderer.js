// 群成员右键菜单「移出本群并拉黑」（渲染层部分），由 kickblock.cjs 注入到聊天窗口。
//
// 1. 捕获 contextmenu 事件，沿 Vue _vnode 树提取当前群号（groupCode）与右键目标成员的 uid / 昵称：
//    - 聊天区消息头像/昵称：从 msgRecord 取 peerUid / senderUid / sendMemberName；
//    - 右侧群成员列表：从 .group-user 的 data-key / data-uid 及 .group-user__name 提取 uid 与昵称。
// 2. 监听 .group-member-menu 挂载：只要菜单里存在「移出本群」（QQ 已完成群主/管理员权限判定），
//    就在其紧下方克隆插入一项「移出本群并拉黑」（复用内置 add_block_24.svg 图标）。
// 3. 点击后立刻关闭菜单并将目标推入队列，由主进程 kickblock.cjs 轮询并调用 kickMember(..., true, '')。
(() => {
    if (window.__qqfixKickBlockInstalled) return;
    window.__qqfixKickBlockInstalled = true;

    const MENU_SEL = '.group-member-menu';
    const ITEM_SEL = '.q-context-menu-item';
    const TEXT_SEL = '.q-context-menu-item__text';
    const ICON_HREF = '/_upper_/resource/icons/add_block_24.svg#add_block_24';
    const GROUP_RE = /^\d+$/;
    const UID_RE = /^u_[A-Za-z0-9_-]{8,}$/;
    const TARGET_TTL_MS = 30000;

    const queue = [];
    let lastTarget = null;   // { groupCode, uid, name, ts }

    // ---------- 轻量提示条（独立样式，不依赖 flashcard） ----------
    const style = document.createElement('style');
    style.textContent =
        '.qq-kb-toast{position:fixed;left:50%;bottom:36px;transform:translateX(-50%);z-index:2147483647;' +
        'padding:8px 14px;border-radius:8px;background:rgba(24,24,28,.92);color:#fff;font-size:13px;' +
        'box-shadow:0 6px 20px rgba(0,0,0,.32);pointer-events:none;white-space:nowrap}';
    document.head.appendChild(style);

    let toastEl = null, toastTimer = 0;
    function toast(msg) {
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.className = 'qq-kb-toast';
        }
        toastEl.textContent = msg;
        document.body.appendChild(toastEl);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { if (toastEl) toastEl.remove(); }, 2600);
    }

    const isGroupCode = v => typeof v === 'string' && GROUP_RE.test(v) || typeof v === 'number' && v > 0;
    const isUid = v => typeof v === 'string' && UID_RE.test(v);

    function pickMemberFromObj(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
        if (isUid(obj.uid)) {
            return {
                uid: obj.uid,
                name: String(obj.cardName || obj.nick || obj.nickName || obj.remark || obj.name || ''),
            };
        }
        if (isUid(obj.memberUid)) {
            return {
                uid: obj.memberUid,
                name: String(obj.cardName || obj.nick || obj.nickName || obj.name || ''),
            };
        }
        return null;
    }

    // 沿 Vue _vnode 树向下定位包含 targetEl 的路径，提取 groupCode 与目标成员 uid
    function resolveTarget(targetEl) {
        if (!(targetEl instanceof Element)) return null;
        const host = targetEl.closest('[data-v-app]') || document.querySelector('#app');
        if (!host || !host._vnode) return null;

        let groupCode = '';
        let msgHit = null;
        let deepHit = null;

        // 右侧群成员列表项（.group-user）在 DOM 上直接带 data-key="u_..."
        const keyEl = targetEl.closest('[data-key], [data-uid]');
        if (keyEl) {
            const rawUid = keyEl.dataset.key || keyEl.dataset.uid;
            if (isUid(rawUid)) {
                const nameEl = keyEl.querySelector('.group-user__name');
                deepHit = { uid: rawUid, name: nameEl ? (nameEl.textContent || '').trim() : '' };
            }
        }

        const stack = [host._vnode];
        let guard = 0;
        while (stack.length && guard++ < 250000) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.el instanceof Element && !n.el.contains(targetEl) && !targetEl.contains(n.el)) continue;

            // v-for 列表项常用 uid 作 key 或 data-uid
            if (isUid(n.key)) deepHit = { uid: n.key, name: (deepHit && deepHit.name) || '' };
            if (n.props && typeof n.props === 'object') {
                if (isUid(n.props.uid)) deepHit = { uid: n.props.uid, name: (deepHit && deepHit.name) || '' };
                else if (isUid(n.props['data-uid'])) deepHit = { uid: n.props['data-uid'], name: (deepHit && deepHit.name) || '' };
                else if (isUid(n.props['data-key'])) deepHit = { uid: n.props['data-key'], name: (deepHit && deepHit.name) || '' };
            }

            const c = n.component;
            if (c) {
                try {
                    const p = c.props;
                    if (p && typeof p === 'object') {
                        if (p.peer && p.peer.chatType === 2 && isGroupCode(p.peer.peerUid)) groupCode = String(p.peer.peerUid);
                        else if (isGroupCode(p.groupId)) groupCode = String(p.groupId);
                        else if (isGroupCode(p.peerUid)) groupCode = String(p.peerUid);
                        else if (isGroupCode(p.chatUin)) groupCode = String(p.chatUin);

                        const rec = p.msgRecord;
                        if (rec && rec.chatType === 2 && isUid(rec.senderUid)) {
                            if (isGroupCode(rec.peerUid)) groupCode = String(rec.peerUid);
                            msgHit = {
                                uid: String(rec.senderUid),
                                name: String(rec.sendMemberName || rec.sendNickName || ''),
                            };
                        } else if (!msgHit && !deepHit) {
                            // 排除消息外层组件（其 props.uid 是当前登录账号自己的 uid）
                            if (isUid(p.memberUid)) deepHit = { uid: p.memberUid, name: '' };
                            else if (isUid(p.targetUid)) deepHit = { uid: p.targetUid, name: '' };
                            else if (isUid(p.uid) && !('peerUin' in p) && !('isGroupEssence' in p)) {
                                deepHit = { uid: p.uid, name: '' };
                            }
                            for (const k of Object.keys(p)) {
                                if (k === 'msgRecord' || k === 'peer') continue;
                                const m = pickMemberFromObj(p[k]);
                                if (m) { deepHit = m; break; }
                            }
                        }
                    }
                } catch {}
                if (c.subTree) stack.push(c.subTree);
            }

            if (Array.isArray(n.children)) {
                // 反序压栈以保持从浅到深顺序
                for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
            }
            if (n.suspense) stack.push(n.suspense.activeBranch);
        }

        const hit = msgHit || deepHit;
        if (!groupCode || !hit || !isUid(hit.uid)) return null;
        return { groupCode, uid: hit.uid, name: hit.name || '', ts: Date.now() };
    }

    document.addEventListener('contextmenu', e => {
        if (!(e.target instanceof Element)) return;
        if (e.target.closest(MENU_SEL)) return;   // 右键点在菜单自己上面不覆盖目标
        // 解析不到时也清空旧目标，避免误踢上一次右键的成员
        lastTarget = resolveTarget(e.target);
    }, true);

    function closeMenu() {
        // 不要派发 Escape：QQ 的 Esc 快捷键会把聊天窗口关闭/最小化到托盘
        try {
            document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        } catch {}
    }

    function enhanceMenu(menu) {
        if (!menu || menu.querySelector('[data-qq-kb-item]')) return;
        const items = menu.querySelectorAll(ITEM_SEL);
        let kickItem = null;
        for (const it of items) {
            const txt = (it.querySelector(TEXT_SEL)?.textContent || it.textContent || '').trim();
            if (txt === '移出本群') { kickItem = it; break; }
        }
        if (!kickItem) return;

        const item = kickItem.cloneNode(true);
        item.removeAttribute('id');
        item.dataset.qqKbItem = '';
        item.setAttribute('aria-label', '移出本群并拉黑');
        const textEl = item.querySelector(TEXT_SEL);
        if (textEl) textEl.textContent = '移出本群并拉黑';
        const useEl = item.querySelector('use');
        if (useEl) {
            useEl.setAttribute('href', ICON_HREF);
            useEl.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', ICON_HREF);
        }

        item.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            const t = lastTarget;
            closeMenu();
            if (!t || Date.now() - t.ts > TARGET_TTL_MS || !GROUP_RE.test(t.groupCode) || !UID_RE.test(t.uid)) {
                toast('移出并拉黑失败：未识别到目标成员');
                return;
            }
            lastTarget = null;
            queue.push({ groupCode: t.groupCode, uid: t.uid, name: t.name });
        }, true);

        kickItem.after(item);
    }

    function scanMenus() {
        document.querySelectorAll(MENU_SEL).forEach(enhanceMenu);
    }

    const mo = new MutationObserver(mutations => {
        if (mutations.some(m => m.addedNodes.length)) scanMenus();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    scanMenus();

    window.__qqfixKickBlockPoll = () => queue.splice(0, queue.length);
    window.__qqfixKickBlockToast = msg => toast(msg);
})();
