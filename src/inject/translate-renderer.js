// 聊天消息翻译（渲染层部分），由 translate.cjs 注入聊天窗口。
(() => {
    if (window.__qqfixTranslateInstalled) return;
    window.__qqfixTranslateInstalled = true;

    const MENU = '.aio-right-click-menu';
    const ITEM = '.q-context-menu-item';
    const TEXT = '.q-context-menu-item__text';
    const BUBBLE = '.msg-content-container';
    const MAX_TEXT = 5000;
    const XLINK = 'http://www.w3.org/1999/xlink';
    let context = null;
    let nextId = 1;
    const queue = [];
    const pending = new Map();

    const style = document.createElement('style');
    style.textContent =
        '.qqfix-translation{grid-column:content-start/-1;grid-row:-1;justify-self:start;box-sizing:border-box;' +
        'max-width:min(432px,100%);margin-top:4px;padding:7px 10px;border-radius:8px;' +
        'background:color-mix(in srgb,currentColor 8%,transparent);color:currentColor;' +
        'font-size:13px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}' +
        '.message-container--align-right>.qqfix-translation{grid-column:2/content-end;justify-self:end}' +
        '.qqfix-translation[data-error]{opacity:.72}';
    document.head.appendChild(style);

    function textOf(bubble) {
        const parts = [];
        for (const el of bubble.querySelectorAll('.text-element')) {
            if (el.closest('.reply-element') || el.closest('.qqfix-translation')) continue;
            const text = (el.innerText || el.textContent || '').trim();
            if (text) parts.push(text);
        }
        const value = parts.join('\n').replace(/\u00a0/g, ' ').trim();
        return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value;
    }

    function bubbleOf(target) {
        return target instanceof Element ? target.closest(BUBBLE) : null;
    }

    document.addEventListener('contextmenu', event => {
        if (event.target instanceof Element && event.target.closest(MENU)) return;
        const bubble = bubbleOf(event.target);
        context = bubble ? { bubble, text: textOf(bubble), time: Date.now() } : null;
    }, true);

    function closeMenu() {
        try { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch {}
    }

    function show(bubble, value, error = false) {
        const host = bubble.closest('.message-container') || bubble.parentElement;
        if (!host) return;
        let box = host.querySelector(':scope > .qqfix-translation');
        if (!box) {
            box = document.createElement('div');
            box.className = 'qqfix-translation';
            box.title = '点击关闭翻译';
            box.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                box.remove();
            });
            host.append(box);
        }
        box.toggleAttribute('data-error', error);
        box.textContent = value;
    }

    function addItem(menu) {
        if (!context || Date.now() - context.time > 2000 || !context.text) return;
        if (menu.querySelector('[data-qqfix-translate]')) return;
        const items = [...menu.querySelectorAll(ITEM)];
        if (!items.length || items.some(item => (item.querySelector(TEXT)?.textContent || item.textContent || '').trim() === '翻译')) return;
        const item = items[0].cloneNode(true);
        item.removeAttribute('id');
        item.dataset.qqfixTranslate = '';
        const label = item.querySelector(TEXT);
        if (label) label.textContent = '翻译';
        const icon = item.querySelector('use');
        if (icon) icon.setAttributeNS(XLINK, 'xlink:href', '/_upper_/resource/icons/translate_24.svg#translate_24');
        item.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const request = context;
            context = null;
            closeMenu();
            if (!request || !request.bubble.isConnected || !request.text) return;
            show(request.bubble, '正在翻译…');
            const id = nextId++;
            pending.set(id, request);
            queue.push({ id, text: request.text });
        }, true);
        const copyItem = items.find(entry =>
            (entry.querySelector(TEXT)?.textContent || entry.textContent || '').trim() === '复制');
        (copyItem || items[0]).after(item);
    }

    window.__qqfixTranslatePoll = () => queue.splice(0, queue.length);
    window.__qqfixTranslateDone = result => {
        const id = result && Number(result.id);
        const request = pending.get(id);
        if (!request) return;
        pending.delete(id);
        if (!request.bubble.isConnected || textOf(request.bubble) !== request.text) return;
        show(request.bubble, result.ok ? result.text : `翻译失败：${result.error || '请稍后重试'}`, !result.ok);
    };

    const observer = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes)
            if (node instanceof Element && node.matches(MENU)) addItem(node);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
})();
