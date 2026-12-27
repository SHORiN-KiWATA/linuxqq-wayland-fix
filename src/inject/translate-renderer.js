// 聊天消息翻译（渲染层部分），由 translate.cjs 注入聊天窗口。
//
// 译文和链接预览卡片（linkcard）一样，是 .message-container（网格）的直接子元素，放在表情回应下面单独的一行。
// 消息列表的节点会被复用给别的消息，所以页面有变化时核对气泡里的文字还是不是翻译时的那一段，不是就撤掉译文。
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
    const boxes = new Map();    // 译文元素 -> { bubble, key }

    const style = document.createElement('style');
    style.textContent =
        '.qqfix-translation{grid-column:content-start/-1;grid-row:-1;justify-self:start;box-sizing:border-box;' +
        'max-width:min(432px,100%);margin-top:4px;padding:7px 10px;border-radius:8px;' +
        'background:color-mix(in srgb,currentColor 8%,transparent);color:currentColor;' +
        'font-size:13px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}' +
        '.message-container--align-right>.qqfix-translation{grid-column:2/content-end;justify-self:end}' +
        // 同一条消息还有链接预览卡片时，后加进来的那个再往下一行，不然两个叠在一起
        '.qqfix-translation~.qqfix-lc,.qqfix-lc~.qqfix-translation{grid-row:5}' +
        '.qqfix-translation[data-error]{opacity:.72}';
    document.head.appendChild(style);

    function textOf(bubble) {
        // 一句话中间有 @ 或 QQ 表情时会分成几个 .text-element，要接成一句再翻译；隔着图片的才换行
        let value = '', gap = '';
        for (const el of bubble.querySelectorAll('.text-element,.pic-element')) {
            if (el.closest('.reply-element')) continue;
            if (!el.matches('.text-element')) { gap = '\n'; continue; }
            const text = el.innerText || el.textContent || '';
            if (!text.trim()) continue;
            if (value) value += gap || (/\s$/.test(value) || /^\s/.test(text) ? '' : ' ');
            value += text;
            gap = '';
        }
        value = value.replace(/\u00a0/g, ' ').trim();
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
        // 菜单靠外部的 click 关闭，mousedown 关不掉。不要派发 Escape：QQ 的 Esc 快捷键会把窗口收进托盘
        document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }

    function removeBox(box) {
        boxes.delete(box);
        box.remove();
    }

    // 只用来判断消息换没换。不用 textOf：innerText 会触发排版，页面每次变化都读会卡
    const keyOf = bubble => [...bubble.querySelectorAll('.text-element')].map(el => el.textContent).join('\n');

    function openBox(bubble) {
        const host = bubble.closest('.message-container') || bubble.parentElement;
        const old = host.querySelector(':scope > .qqfix-translation');
        if (old) removeBox(old);
        const box = document.createElement('div');
        box.className = 'qqfix-translation';
        box.textContent = '正在翻译…';
        box.title = '点击关闭翻译';
        box.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const selection = getSelection();
            if (!selection.isCollapsed && box.contains(selection.anchorNode)) return;   // 在选译文里的字，不是要关掉
            removeBox(box);
        });
        // 在气泡以外的地方按下拖动，QQ 会进入框选多选；译文里是要选字
        box.addEventListener('mousedown', event => event.stopPropagation());
        boxes.set(box, { bubble, key: keyOf(bubble) });
        host.append(box);
        return box;
    }

    const stale = (box, { bubble, key }) =>
        !box.isConnected || !bubble.isConnected || !box.parentElement.contains(bubble) || keyOf(bubble) !== key;

    function check() {
        for (const [box, source] of boxes) if (stale(box, source)) removeBox(box);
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
            const id = nextId++;
            pending.set(id, openBox(request.bubble));
            queue.push({ id, text: request.text });
        }, true);
        const copyItem = items.find(entry =>
            (entry.querySelector(TEXT)?.textContent || entry.textContent || '').trim() === '复制');
        (copyItem || items[0]).after(item);
    }

    window.__qqfixTranslatePoll = () => queue.splice(0, queue.length);
    window.__qqfixTranslateDone = result => {
        const id = result && Number(result.id);
        const box = pending.get(id);
        pending.delete(id);
        check();
        if (!box || !boxes.has(box)) return;   // 等结果时关掉了译文，或者消息已经换了
        box.toggleAttribute('data-error', !result.ok);
        box.textContent = result.ok ? result.text : `翻译失败：${result.error || '请稍后重试'}`;
        if (result.service) box.title = `由${result.service}翻译，点击关闭`;
    };

    const observer = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes)
            if (node instanceof Element && node.matches(MENU)) addItem(node);
        if (boxes.size) check();
    });
    // characterData：节点被复用时 Vue 可能只改文本节点
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
})();
