(() => {
    if (!window.qqWaylandPtt || window.__qqWlNativePtt) return;
    window.__qqWlNativePtt = true;

    const rows = new WeakMap();
    const player = new Audio();
    let active;
    let generation = 0;
    let objectURL;

    function visit(vnode, match, row) {
        const stack = [vnode];
        while (stack.length) {
            const node = stack.pop();
            if (!node || typeof node !== 'object') continue;
            if (row && node.el instanceof Element && !row.contains(node.el) && !node.el.contains(row)) continue;
            const vm = node.component;
            if (vm) {
                if (match(vm)) return vm;
                stack.push(vm.subTree);
            }
            if (Array.isArray(node.children)) stack.push(...node.children);
            if (node.suspense) stack.push(node.suspense.activeBranch);
        }
    }

    function enable(container) {
        const row = container.closest('.ml-item');
        if (!row) return;
        const root = row.closest('[data-v-app]') || document.querySelector('#app');
        const owner = visit(root?._vnode, vm => vm.vnode.el instanceof Element &&
            row.contains(vm.vnode.el) && vm.vnode.el.contains(container) &&
            vm.type.components?.PttElement && vm.ctx?.firstMsgElement?.pttElement, row);
        if (!owner || rows.get(row) === owner) return;
        if (!container.classList.contains('ptt-message_unsupported') || owner.proxy.isSupported) return;
        // Only enable the individual Linux PTT component. Its existing slot renders PttElement.
        rows.set(row, owner);
        Object.defineProperty(owner.ctx, 'isSupported', { configurable: true, get: () => true });
        owner.update();
        owner.subTree.component?.proxy?.$forceUpdate();
    }

    function playbackTarget(element) {
        const row = element.closest('.ml-item');
        const owner = rows.get(row);
        if (!owner || owner.isUnmounted) return;
        const child = visit(owner.subTree, vm => vm.type === owner.type.components.PttElement ||
            (!!vm.proxy && 'playStatus' in vm.proxy && 'handleProgressClick' in vm.proxy));
        const ptt = owner.ctx.firstMsgElement?.pttElement;
        if (child?.proxy && ptt) return { row, id: row.id, vm: child.proxy, ptt };
    }

    function reset() {
        ++generation;
        player.pause();
        if (active) {
            active.vm.playStatus = active.ready;
            active.vm.currentTime = 0;
            active.vm.showLoading = false;
        }
        active = undefined;
        player.removeAttribute('src');
        player.load();
        if (objectURL) URL.revokeObjectURL(objectURL);
        objectURL = undefined;
    }

    function sync() {
        if (!active) return;
        if (!active.row.isConnected || active.row.id !== active.id) { reset(); return; }
        active.vm.currentTime = player.currentTime * 1000;
        active.vm.playStatus = player.paused ? 'PttPlayStatus/pause' : 'PttPlayStatus/playing';
    }

    async function play(target, position) {
        if (!active || target.vm !== active.vm || target.id !== active.id || target.ptt.filePath !== active.ptt.filePath) {
            reset();
            active = { ...target, ready: target.vm.playStatus };
            active.vm.showLoading = true;
            const token = generation;
            try {
                const result = await window.qqWaylandPtt.load(target.ptt.filePath);
                if (token !== generation) return;
                if (!target.row.isConnected || target.row.id !== target.id) { reset(); return; }
                if (result.error) throw new Error(result.error);
                objectURL = URL.createObjectURL(new Blob([result.wav], { type: 'audio/wav' }));
                player.src = objectURL;
                target.vm.fileDuration = (result.wav.byteLength - 44) / 48;
                target.vm.showLoading = false;
            } catch (error) {
                if (token === generation) {
                    reset();
                    target.row.querySelector('.ptt-element__button')?.setAttribute('title', error.message);
                }
                return;
            }
        } else if (!objectURL) {
            reset();
            return;
        } else if (position === undefined && !player.paused) {
            player.pause();
            sync();
            return;
        }
        if (position !== undefined) player.currentTime = position * active.vm.fileDuration / 1000;
        const token = generation;
        try { await player.play(); if (token === generation) sync(); }
        catch { if (token === generation) reset(); }
    }

    let drag;
    let skipClick;
    function fraction(progress, clientX) {
        const rect = progress.getBoundingClientRect();
        return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    }
    function handle(event) {
        if (!(event.target instanceof Element)) return;
        const area = event.target.closest('.ptt-element__top-area');
        if (!area) return;
        const target = playbackTarget(area);
        if (!target) return;
        const progress = event.target.closest('.ptt-element__progress');
        if (event.type === 'pointerdown') {
            skipClick = undefined;
            if (!progress || event.button !== 0) return;
            drag = { progress, target, pointer: event.pointerId };
            progress.setPointerCapture(event.pointerId);
        } else if (event.type === 'mousedown' && !progress) return;
        event.stopImmediatePropagation();
        if (event.type !== 'click') return;
        if (skipClick === progress && progress) { skipClick = undefined; return; }
        void play(target, progress ? fraction(progress, event.clientX) : undefined);
    }
    document.addEventListener('pointerdown', handle, true);
    document.addEventListener('pointerup', event => {
        if (!drag || event.pointerId !== drag.pointer) return;
        const { progress, target } = drag;
        drag = undefined;
        skipClick = progress;
        event.stopImmediatePropagation();
        if (target.row.isConnected && target.row.id === target.id)
            void play(target, fraction(progress, event.clientX));
    }, true);
    document.addEventListener('pointercancel', () => { drag = undefined; }, true);
    document.addEventListener('click', handle, true);
    document.addEventListener('mousedown', handle, true);
    player.addEventListener('timeupdate', sync);
    player.addEventListener('ended', reset);
    window.addEventListener('pagehide', reset);

    const selector = '.ptt-message_unsupported';
    function scan(el) {
        if (!(el instanceof Element)) return;
        if (el.matches(selector)) enable(el);
        el.querySelectorAll(selector).forEach(enable);
    }
    new MutationObserver(records => {
        if (active && (!active.row.isConnected || active.row.id !== active.id)) reset();
        for (const record of records) for (const el of record.addedNodes) scan(el);
    }).observe(document.body, { subtree: true, childList: true });
    document.querySelectorAll(selector).forEach(enable);
})();
