// 悬停消息时显示发送时间（渲染层部分），由 hovertime.cjs 注入到聊天窗口。
//
// QQ 自己也有这个功能，但只有鼠标停在消息内容（.message-content__wrapper）上满 1 秒才显示，
// 停在头像、昵称或气泡旁边的空白处都不会触发。这里改成停在整条消息的任何位置都显示。
//
// 元素沿用 QQ 的类名 .send-time，插在同样的位置（有昵称放昵称行，没有就放 .only-time），
// 样式和左右对齐都由 QQ 自己的样式表管。时间取自消息组件的 msgRecord.msgTime，格式与 QQ 相同。
(() => {
    if (window.__qqfixHoverTimeInstalled) return;
    window.__qqfixHoverTimeInstalled = true;

    const MSG_SEL = '.message';
    const OWN = 'data-qqfix-hovertime';
    const DELAY_MS = 120;   // 鼠标划过、滚动时不逐条闪

    // 接管过的消息不再显示 QQ 自己插的那个，避免出现两个时间
    const style = document.createElement('style');
    style.textContent = `.message-container[${OWN}] .send-time:not([${OWN}]){display:none!important}`;
    document.head.appendChild(style);

    let current = null;   // 鼠标所在的 .message
    let label = null;     // 正在显示的时间
    let timer = 0;

    // 从 Vue 根节点沿 _vnode 往下，只走包含这条消息的分支，找到它的组件
    function findRecord(msgEl) {
        const host = msgEl.closest('[data-v-app]') || document.querySelector('#app');
        const stack = [host && host._vnode];
        while (stack.length) {
            const n = stack.pop();
            if (!n || typeof n !== 'object') continue;
            if (n.el instanceof Element && !n.el.contains(msgEl)) continue;
            const c = n.component;
            if (c) {
                if (c.props && c.props.msgRecord && c.subTree && c.subTree.el === msgEl) return c.props.msgRecord;
                stack.push(c.subTree);
            }
            if (Array.isArray(n.children)) stack.push(...n.children);
            if (n.suspense) stack.push(n.suspense.activeBranch);
        }
        return null;
    }

    function format(seconds) {
        const d = new Date(seconds * 1000);
        const p = v => String(v).padStart(2, '0');
        const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}-`;
        return `${year}${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    function hide() {
        clearTimeout(timer);
        timer = 0;
        if (label) label.remove();
        label = null;
    }

    function show(msgEl) {
        timer = 0;
        if (!msgEl.isConnected) return;
        const container = msgEl.querySelector('.message-container');
        const row = container && (container.querySelector('.user-name') || container.querySelector('.only-time'));
        if (!row) return;   // 灰字提示等没有发送者的消息
        // 没接管过却已经有时间，说明这里的时间是 QQ 常驻显示的
        if (!container.hasAttribute(OWN) && container.querySelector('.send-time')) return;
        const record = findRecord(msgEl);
        const seconds = Number(record && record.msgTime);
        if (!(seconds > 0)) return;
        container.setAttribute(OWN, '');
        label = document.createElement('span');
        label.className = 'send-time';
        label.setAttribute(OWN, '');
        label.textContent = format(seconds);
        row.appendChild(label);
    }

    document.addEventListener('mouseover', e => {
        const msgEl = e.target instanceof Element ? e.target.closest(MSG_SEL) : null;
        // 消息重绘会把插入的时间一起清掉，这时要重新显示
        if (msgEl === current && (!msgEl || timer || label && label.isConnected)) return;
        hide();
        current = msgEl;
        if (msgEl) timer = setTimeout(show, DELAY_MS, msgEl);
    }, true);
    document.documentElement.addEventListener('mouseleave', () => {
        hide();
        current = null;
    });
})();
