// 群通知里的加群申请显示处理人（渲染层部分），由 noticeactor.cjs 注入到 QQ 窗口。
//
// 移出群、设置管理员等通知，QQ 自己就有一行「处理人：某某」；加群申请用的是另一个卡片组件，
// 处理后只写「已同意」「已拒绝」。处理人其实在通知数据的 actionUser 里，这里照 QQ 自己那一行的
// 样子补上。数据里没有处理人时不显示。
(() => {
    if (window.__qqfixNoticeActorInstalled) return;
    window.__qqfixNoticeActorInstalled = true;

    const CARD_SEL = '.group-notify-card';
    const BODY_SEL = '.sys-notify-card__summary-wrapper';
    const TYPES = [5, 7];         // 被邀请入群待审核、申请入群待审核
    const HANDLED = [2, 3, 4];    // 已同意、已拒绝、已忽略

    const seen = new WeakSet();

    function row(vm, user) {
        const el = document.createElement('div');
        // 单独一行接在摘要后面：群通知页的摘要竖排，「被过滤的通知」窗口的横排，放进摘要里会挤在一起
        el.className = 'sys-notify-card__summary-wrapper';
        el.style.cssText = 'flex-direction:row;gap:0;margin-top:4px';
        const label = document.createElement('span');
        label.textContent = '处理人：';
        label.style.flexShrink = '0';
        const name = document.createElement('span');
        name.className = 'card-summary__name';
        name.style.cursor = 'default';
        name.textContent = user.nickName;
        // 和 QQ 自己的处理人一样，点名字打开资料卡
        name.addEventListener('click', e => {
            if (typeof vm.openMiniProfile !== 'function') return;
            vm.openMiniProfile(e, { peerUid: user.uid, nickName: user.nickName, peerName: user.nickName, chatType: 1 });
        });
        el.append(label, name);
        return el;
    }

    function attach(card, vm) {
        let shown = null;
        const actor = () => {
            const d = vm.notifyData;
            const u = d && TYPES.includes(d.type) && HANDLED.includes(d.status) && d.actionUser;
            return u && u.uid && u.nickName ? { uid: u.uid, nickName: u.nickName } : null;
        };
        // 跟着组件的数据走：在别处处理完、列表复用卡片时都会更新，卡片卸载时自动停
        vm.$watch(() => { const u = actor(); return u && `${u.uid}\n${u.nickName}`; }, () => {
            if (shown) shown.remove();
            shown = null;
            const user = actor();
            const body = user && card.querySelector(BODY_SEL);
            if (body) body.parentElement.appendChild(shown = row(vm, user));
        }, { immediate: true, flush: 'post' });
    }

    // 从 Vue 根节点沿 _vnode 往下，只走通向新卡片的分支，找到卡片组件
    function scan(cards) {
        const path = new Set();   // 新卡片和它们的所有祖先
        const hosts = new Set();
        for (const card of cards) {
            for (let n = card; n && !path.has(n); n = n.parentElement) {
                path.add(n);
                if (n._vnode) hosts.add(n);
            }
        }
        const stack = [...hosts].map(h => h._vnode);
        while (stack.length) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.el instanceof Element && !path.has(n.el)) continue;
            const c = n.component;
            if (c) {
                const el = c.subTree && c.subTree.el;
                if (c.props && c.props.notifyData && typeof c.proxy.openMiniProfile === 'function' && cards.has(el)) {
                    cards.delete(el);
                    attach(el, c.proxy);
                    continue;
                }
                stack.push(c.subTree);
            }
            if (Array.isArray(n.children)) stack.push(...n.children);
            if (n.suspense) stack.push(n.suspense.activeBranch);
        }
    }

    function collect(roots) {
        const fresh = new Set();
        const add = el => { if (el.isConnected && !seen.has(el)) { seen.add(el); fresh.add(el); } };
        for (const root of roots) {
            if (!(root instanceof Element)) continue;
            if (root.matches(CARD_SEL)) add(root);
            else root.querySelectorAll(CARD_SEL).forEach(add);
        }
        if (fresh.size) scan(fresh);
    }

    new MutationObserver(list => collect(list.flatMap(m => [...m.addedNodes])))
        .observe(document.documentElement, { childList: true, subtree: true });
    collect([document.documentElement]);
})();
