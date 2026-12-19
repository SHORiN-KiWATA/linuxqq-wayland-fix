function installRemoteAssist(registeredRemotePlugin, traceEnabled) {
    'use strict';

    const toolbarAnchor = '#id-func-bar-folder';
    const entryId = 'qq-fix-remote-assist';
    const uidPattern = /^u_[A-Za-z0-9_-]{8,}$/;
    const requestControl = 'askRemoteControlPeer';
    const inviteHelper = 'invitePeerToRemoteControl';
    const remoteMime = 'application/x-ppapi-remoteSDK';
    const missingPlugin = '当前 QQ 版本未加载腾讯远程协助组件，暂时无法传输画面或键鼠。';

    if (window.__qqFixRemoteAssistInstalled) return;
    window.__qqFixRemoteAssistInstalled = true;

    function chatContext(findStore = false, wantedPeerUid) {
        const root = document.querySelector('[data-v-app]') || document.getElementById('app');
        const stack = [root?._vnode];
        const seen = new Set();
        const peers = new Map();
        let currentPeer;
        let store;

        while (stack.length && seen.size < 30000) {
            const node = stack.pop();
            if (!node || typeof node !== 'object' || seen.has(node)) continue;
            seen.add(node);
            const component = node.component;
            const props = component?.props;
            if (props?.peer?.peerUid && (!wantedPeerUid || props.peer.peerUid === wantedPeerUid)) {
                const { peer } = props;
                if ('msgLogger' in props) {
                    if (!findStore) return { peer };
                    currentPeer = peer;
                }
                peers.set(`${peer.chatType}:${peer.peerUid}`, peer);
            }
            if (findStore && component && !store) {
                let found = null;
                const isStore = candidate =>
                    typeof candidate?.[requestControl] === 'function' &&
                    typeof candidate?.[inviteHelper] === 'function';
                const sources = [component.setupState, component.ctx, component.proxy];
                for (const source of sources) {
                    if (!source) continue;
                    for (const key of Object.keys(source)) {
                        if (!/remote/i.test(key)) continue;
                        const candidate = source[key];
                        if (isStore(candidate)) { found = candidate; break; }
                    }
                    if (found) break;
                }
                if (!found) {
                    const pinia = component.appContext?.config?.globalProperties?.$pinia;
                    const stores = pinia?._s;
                    if (stores && typeof stores.get === 'function') {
                        const candidate = stores.get('remoteControlStore') || [...stores.values()].find(isStore);
                        if (isStore(candidate)) found = candidate;
                    }
                }
                if (found) store = found;
            }
            if (findStore && currentPeer && store) break;
            if (component?.subTree) stack.push(component.subTree);
            if (node.suspense?.activeBranch) stack.push(node.suspense.activeBranch);
            if (Array.isArray(node.children)) stack.push(...node.children);
        }
        return { peer: currentPeer || (peers.size === 1 ? peers.values().next().value : null), store };
    }

    function isDirectChat(peer) {
        return peer?.chatType === 1 && typeof peer.peerUid === 'string' && uidPattern.test(peer.peerUid);
    }

    function element(tag, text) {
        const node = document.createElement(tag);
        if (text) node.textContent = text;
        return node;
    }

    const style = element('style', `
#${entryId} { position: relative; flex: none; align-self: center; display: inline-flex; }
#${entryId} > summary { display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; padding: 0; margin: 0; border-radius: 6px; cursor: pointer; list-style: none;
    color: var(--icon_primary, var(--text_primary, inherit)); }
#${entryId} > summary::-webkit-details-marker { display: none; }
#${entryId} > summary:hover, #${entryId}[open] > summary { background: var(--overlay_hover, rgba(128,128,128,.16)); }
#${entryId} > summary:active { background: var(--overlay_pressed, rgba(128,128,128,.24)); }
#${entryId} .qq-ra-icon { width: 20px; height: 20px; display: block; pointer-events: none; color: inherit; fill: currentColor; }
#${entryId} > div { position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 20; min-width: 190px;
    padding: 6px; border: 1px solid var(--border_standard, rgba(128,128,128,.28)); border-radius: 8px;
    background: var(--bg_top_light, Canvas); color: var(--text_primary, CanvasText);
    box-shadow: 0 6px 20px rgba(0,0,0,.28); box-sizing: border-box; }
#${entryId} button { display: flex; align-items: center; width: 100%; height: 30px; padding: 0 10px;
    border: 0; border-radius: 5px; background: transparent; color: inherit; font-size: 13px; line-height: 1;
    text-align: start; white-space: nowrap; box-sizing: border-box; }
#${entryId} button:not(:disabled) { cursor: pointer; }
#${entryId} button:not(:disabled):hover { background: var(--overlay_hover, rgba(128,128,128,.16)); }
#${entryId} button:not(:disabled):active { background: var(--overlay_pressed, rgba(128,128,128,.24)); }
#${entryId} button:disabled { opacity: .55; }
#${entryId} p { margin: 6px 10px 4px; font-size: 12px; color: var(--text_secondary, inherit); opacity: .85; }
`);
    document.head.appendChild(style);

    const menu = element('details');
    menu.id = entryId;
    const summary = element('summary');
    summary.title = '远程协助';
    summary.setAttribute('aria-label', '远程协助');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    icon.classList.add('qq-ra-icon');
    const iconUse = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    iconUse.setAttribute('href', '/_upper_/resource/icons/remote_control_24.svg#remote_control_24');
    icon.appendChild(iconUse);
    summary.appendChild(icon);
    const panel = element('div');
    const status = element('p');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const pluginAvailable = registeredRemotePlugin ||
        Boolean(navigator.mimeTypes?.namedItem(remoteMime));
    const actions = [
        [requestControl, element('button', '请求控制对方电脑')],
        [inviteHelper, element('button', '邀请对方远程协助')],
    ];

    function report(message) {
        status.textContent = message;
        status.hidden = !message;
    }

    function traceAction(method, stage, store) {
        if (!traceEnabled) return;
        const action = method === requestControl ? 'request' : 'invite';
        const readFlag = key => {
            try {
                const value = store[key];
                if (typeof value === 'boolean') return String(value);
            } catch {}
            return 'unknown';
        };
        const embed = document.querySelector(`embed[type="${remoteMime}" i]`) ? 'present' : 'absent';
        console.info(`[qq-remote-assist-trace] ${action} ${stage} enabled=${readFlag('enableRemote')} connecting=${readFlag('isRemoteConnecting')} embed=${embed}`);
    }

    for (const [method, button] of actions) {
        button.type = 'button';
        button.disabled = !pluginAvailable;
        button.addEventListener('click', async () => {
            if (!pluginAvailable) {
                report(missingPlugin);
                return;
            }
            const wanted = menu.dataset.peerUid;
            const activePeer = chatContext().peer;
            if (!isDirectChat(activePeer) || activePeer.peerUid !== wanted) {
                report('当前私聊已切换，请从会话工具栏重新打开远程协助。');
                return;
            }
            const { peer, store } = chatContext(true, wanted);
            if (!isDirectChat(peer) || peer.peerUid !== wanted) {
                report('QQ 未能定位当前私聊会话。');
                return;
            }
            if (!store || typeof store[method] !== 'function') {
                report('QQ 当前会话没有找到远程协助控制器。');
                return;
            }
            for (const [, actionButton] of actions) actionButton.disabled = true;
            report('正在等待 QQ 处理远程协助请求…');
            try {
                traceAction(method, 'call', store);
                const result = await store[method](peer.peerUid);
                const outcome = result === true || result === false || result === undefined
                    ? String(result) : 'other';
                traceAction(method, outcome, store);
                if (!menu.isConnected || menu.dataset.peerUid !== wanted) return;
                if (result === false) {
                    report('QQ 未发起远程协助。');
                } else if (result === true) {
                    report('');
                    menu.open = false;
                } else {
                    report('QQ 尚未确认发起远程协助。若出现 QQ 确认窗口，请在窗口中继续。');
                }
            } catch (error) {
                traceAction(method, 'error', store);
                if (menu.isConnected && menu.dataset.peerUid === wanted) {
                    report('QQ 无法发起远程协助，' + (error?.message || '请重试'));
                }
            } finally {
                for (const [, actionButton] of actions) actionButton.disabled = false;
            }
        });
        panel.appendChild(button);
    }
    panel.appendChild(status);
    menu.append(summary, panel);
    if (!pluginAvailable) report(missingPlugin);

    menu.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !menu.open) return;
        event.stopPropagation();
        menu.open = false;
        summary.focus();
    });
    document.addEventListener('pointerdown', event => {
        if (menu.open && !menu.contains(event.target)) menu.open = false;
    });

    function parseRgb(s) {
        const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(s || '');
        return m && (m[4] === undefined || +m[4] > 0.5) ? [+m[1], +m[2], +m[3]] : null;
    }

    function syncTheme(el) {
        let rgb = null;
        for (let n = el; n && !rgb; n = n.parentElement) rgb = parseRgb(getComputedStyle(n).backgroundColor);
        const dark = rgb
            ? (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) < 128
            : matchMedia('(prefers-color-scheme: dark)').matches;
        menu.style.colorScheme = dark ? 'dark' : 'light';
    }

    function syncEntry() {
        const anchor = document.querySelector(toolbarAnchor);
        const peer = anchor && chatContext().peer;
        if (!isDirectChat(peer)) {
            menu.remove();
            return;
        }
        syncTheme(anchor);
        if (menu.dataset.peerUid !== peer.peerUid) {
            menu.open = false;
            menu.dataset.peerUid = peer.peerUid;
            report(pluginAvailable ? '' : missingPlugin);
        }
        if (anchor.nextElementSibling !== menu) anchor.after(menu);
    }

    let pending = false;
    new MutationObserver(() => {
        if (pending) return;
        pending = true;
        setTimeout(() => {
            pending = false;
            syncEntry();
        }, 120);
    }).observe(document.body, { childList: true, subtree: true });
    syncEntry();
}
