// Linux QQ 收到了群投票和 PK 的 Ark 消息，但把它们渲染成了通用占位气泡。
// 卡片里的跳转指向手机 QQ，桌面端按消息中的内容显示标题和选项。
(() => {
    if (window.__qqfixVotePk || !document.body) return;
    window.__qqfixVotePk = true;

    const BUBBLE = '.msg-content-container';
    const PLACEHOLDER = /^\[(?:PK|投票)\][\s\S]*\[暂不支持该消息类型[，,]\s*请用手机\s*QQ\s*查看\]$/u;
    const views = new Map([
        ['com.tencent.votepk.md', 'vote'],
        ['com.tencent.votepk.pk.md', 'pk'],
    ]);
    const cards = new Map();

    function findRecord(bubble) {
        const row = bubble.closest('.ml-item');
        const host = bubble.closest('[data-v-app]') || document.querySelector('#app');
        if (!row || !host?._vnode) return null;

        // Vue 的 Fragment 节点可能没有元素边界。只有节点明确在消息行之外时才跳过。
        const stack = [host._vnode];
        while (stack.length) {
            const vnode = stack.pop();
            if (!vnode || typeof vnode !== 'object') continue;
            const el = vnode.el;
            if (el instanceof Element && !el.contains(row) && !row.contains(el)) continue;
            const component = vnode.component;
            const record = component?.props?.msgRecord;
            if (record?.msgId && el instanceof Element && row.contains(el)) return record;
            if (component?.subTree) stack.push(component.subTree);
            if (Array.isArray(vnode.children)) for (const child of vnode.children) stack.push(child);
            if (vnode.suspense?.activeBranch) stack.push(vnode.suspense.activeBranch);
        }
        return null;
    }

    function readVote(source) {
        if (typeof source !== 'string' || source.length > 256 * 1024) return null;
        let ark;
        try { ark = JSON.parse(source); } catch { return null; }
        const view = views.get(ark?.app);
        if (!view || ark.view !== view) return null;
        const vote = ark.meta?.[view];
        const title = typeof vote?.title === 'string' ? vote.title.trim() : '';
        if (!title || !Array.isArray(vote.options) || vote.options.length < 2 || vote.options.length > 20) return null;
        const options = vote.options.map(option => ({
            text: typeof option?.text === 'string' ? option.text.trim() : '',
            isPositive: option?.isPositive,
        }));
        if (options.some(option => !option.text)) return null;
        return { view, title, options };
    }

    function createCard(bubble, vote) {
        const card = document.createElement('section');
        card.className = 'qqfix-vote-pk';
        card.setAttribute('aria-label', vote.view === 'pk' ? 'PK 投票预览' : '群投票预览');

        const style = getComputedStyle(bubble);
        if (style.backgroundColor !== 'rgba(0, 0, 0, 0)') card.style.backgroundColor = style.backgroundColor;
        card.style.color = style.color;
        card.style.borderRadius = style.borderRadius;

        const kind = document.createElement('span');
        kind.textContent = vote.view === 'pk' ? 'PK 投票' : '群投票';
        const title = document.createElement('strong');
        title.textContent = vote.title;
        const choices = document.createElement('ul');
        for (const option of vote.options) {
            const choice = document.createElement('li');
            choice.textContent = option.text;
            if (vote.view === 'pk' && typeof option.isPositive === 'boolean') {
                choice.dataset.side = option.isPositive ? 'positive' : 'negative';
            }
            choices.append(choice);
        }
        const footer = document.createElement('small');
        footer.textContent = '请在手机 QQ 投票或查看结果';
        card.append(kind, title, choices, footer);
        return card;
    }

    function removeCard(bubble, entry) {
        if (!entry) return;
        entry.card.remove();
        delete bubble.dataset.qqfixVotePkHidden;
        cards.delete(bubble);
    }

    function updateCards() {
        for (const [bubble, entry] of cards) {
            if (!bubble.isConnected || !bubble.matches(BUBBLE) || bubble.closest('.reply-element') ||
                !PLACEHOLDER.test(bubble.textContent.trim())) {
                removeCard(bubble, entry);
            }
        }

        for (const bubble of document.querySelectorAll(BUBBLE)) {
            if (!PLACEHOLDER.test(bubble.textContent.trim()) || bubble.closest('.reply-element')) continue;
            const record = findRecord(bubble);
            const element = record?.chatType === 2 && record.elements?.length === 1 && record.elements[0];
            const source = element?.elementType === 10 ? element.arkElement?.bytesData : null;
            const entry = cards.get(bubble);
            if (entry && entry.source === source && entry.card.previousSibling === bubble) continue;
            removeCard(bubble, entry);
            const vote = readVote(source);
            if (!vote) continue;

            const card = createCard(bubble, vote);
            bubble.after(card);
            bubble.dataset.qqfixVotePkHidden = '';
            cards.set(bubble, { source, card });
        }
    }

    const sheet = document.createElement('style');
    sheet.textContent = `
[data-qqfix-vote-pk-hidden] { display: none !important; }
.qqfix-vote-pk {
    box-sizing: border-box;
    min-width: min(210px, 100%);
    max-width: min(330px, 100%);
    padding: 12px 14px;
    overflow-wrap: anywhere;
    background-color: color-mix(in srgb, currentColor 8%, transparent);
    border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
}
.qqfix-vote-pk > span { display: block; margin-bottom: 4px; font-size: 12px; opacity: 0.8; }
.qqfix-vote-pk strong { display: block; font-weight: 600; }
.qqfix-vote-pk ul { display: grid; gap: 6px; padding: 0; margin: 10px 0; list-style: none; }
.qqfix-vote-pk li {
    border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
    border-radius: 6px;
    padding: 5px 8px;
}
.qqfix-vote-pk li[data-side] { border-inline-start-width: 3px; }
.qqfix-vote-pk li[data-side=positive] { border-inline-start-color: #ed8f9b; }
.qqfix-vote-pk li[data-side=negative] { border-inline-start-color: #7ca9f7; }
.qqfix-vote-pk small { display: block; font-size: 12px; opacity: 0.8; }
`;
    document.head.append(sheet);

    let scheduled = false;
    const observer = new MutationObserver(() => {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            updateCards();
        });
    });
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    updateCards();
})();
