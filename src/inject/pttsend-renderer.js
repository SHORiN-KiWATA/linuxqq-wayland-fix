// 语音消息发送（聊天窗口部分，由 pttsend.cjs 在 app://./renderer/index.html 的 dom-ready 时注入）。
//
//   1. 在聊天输入栏工具栏（#id-func-bar-folder 旁）插入原生风格的麦克风按钮；
//   2. 点击开始录音，在工具栏下方展开融入当前主题的轻量录音条（实时波形 + 计时 + 取消 / 发送）；
//   3. 点击「发送」（或按 Enter）停止录音、重采样为 24kHz 单声道 16-bit PCM 并计算波形数组，
//      放入轮询队列交给主进程（pttsend.cjs）编码为 SILK v3 并调 NT 内核 sendMsg 发出。
(() => {
    if (window.__qqfixPttSend) return;
    window.__qqfixPttSend = true;

    const TARGET_SR = 24000;
    const STT_SR = 16000;
    const sttEnabled = window.__qqfixPttSttEnabled === true;
    let pendingStt = null;
    const MAX_SEC = 60;
    const MIN_SEC = 0.4;
    const BAR_COUNT = 32;
    const FOLDER_SEL = '#id-func-bar-folder';
    const MIC_SVG = '<svg viewBox="0 0 24 24" fill="none" class="qq-ps-mic-svg" aria-hidden="true">' +
        '<path d="M19 10.75C19.4142 10.75 19.75 11.0858 19.75 11.5V12C19.75 16.0272 16.6782 19.3356 12.75 19.7129V21.5' +
        'C12.75 21.9142 12.4142 22.25 12 22.25C11.5858 22.25 11.25 21.9142 11.25 21.5V19.7129' +
        'C7.32176 19.3356 4.25 16.0272 4.25 12V11.5C4.25 11.0858 4.58579 10.75 5 10.75' +
        'C5.41421 10.75 5.75 11.0858 5.75 11.5V12C5.75 15.4518 8.54822 18.25 12 18.25' +
        'C15.4518 18.25 18.25 15.4518 18.25 12V11.5C18.25 11.0858 18.5858 10.75 19 10.75Z' +
        'M12 1.82129C14.7809 1.82152 17.035 4.07653 17.0352 6.85742V12C17.0351 14.7809 14.7809 17.0349 12 17.0352' +
        'C9.21907 17.035 6.96394 14.781 6.96387 12V6.85742C6.964 4.07651 9.2191 1.82149 12 1.82129Z' +
        'M12 3.32129C10.0475 3.32149 8.464 4.90494 8.46387 6.85742V12C8.46394 13.9525 10.0475 15.535 12 15.5352' +
        'C13.9525 15.5349 15.5351 13.9525 15.5352 12V6.85742C15.535 4.90495 13.9524 3.32152 12 3.32129Z" fill="currentColor"/>' +
        '</svg>';

    const sendQueue = [];
    let nextId = 1;

    window.__qqfixPttSendPoll = () => sendQueue.splice(0);
    window.__qqfixPttSendResult = res => {
        if (res?.kind !== 'stt') {
            if (res && !res.ok) toast(`发送语音失败：${res.error || '未知错误'}`);
            return;
        }
        const job = pendingStt;
        if (!job || res.id !== job.id) return;
        clearTimeout(job.timer);
        clearInterval(job.guard);
        pendingStt = null;
        if (job.leftChat || !sameChat(job)) return;
        if (!res.ok) {
            toast(`转文字失败：${res.error || '未知错误'}`);
            return;
        }
        const text = typeof res.text === 'string' && res.text.trim();
        if (!text) { toast('没有识别到语音'); return; }
        if (!insertTranscript(job, text)) showTranscript(job, text);
    };

    // ---------- 主题同步（兼容浅色、深色与 QQ 自定义主题） ----------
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
        document.documentElement.classList.toggle('qq-ps-dark', dark);
    }

    // ---------- 样式 ----------
    function ensureStyle() {
        if (document.getElementById('qq-ps-style')) return;
        const st = document.createElement('style');
        st.id = 'qq-ps-style';
        st.textContent = `
:root{
  --qps-surface:rgba(0,0,0,.035);
  --qps-hover:rgba(0,0,0,.06);
  --qps-line:rgba(0,0,0,.08);
  --qps-text:#1f2329;
  --qps-text2:#7f8590;
  --qps-brand:var(--brand_standard,#0099ff);
  --qps-brand-hover:var(--brand_standard_hover,#0088e6);
  --qps-brand-soft:rgba(0,153,255,.12);
  --qps-danger:var(--feedback_error,#f74c30);
  --qps-toast-bg:rgba(28,30,34,.88);
}
:root.qq-ps-dark{
  --qps-surface:rgba(255,255,255,.06);
  --qps-hover:rgba(255,255,255,.1);
  --qps-line:rgba(255,255,255,.1);
  --qps-text:#e8e9eb;
  --qps-text2:#8d9099;
  --qps-brand:var(--brand_standard,#2ea6ff);
  --qps-brand-hover:var(--brand_standard_hover,#4cb3ff);
  --qps-brand-soft:rgba(46,166,255,.16);
  --qps-danger:var(--feedback_error,#ff5940);
  --qps-toast-bg:rgba(44,46,50,.94);
}
.qq-ps-btn{
  display:inline-flex;align-items:center;justify-content:center;
  width:28px;height:28px;border-radius:6px;cursor:pointer;
  color:var(--icon_primary,var(--text_primary,inherit));background:transparent;border:none;padding:0;margin:0;
  transition:background-color .15s ease,color .15s ease;
  flex-shrink:0;position:relative;user-select:none;
}
.qq-ps-btn:hover{background:var(--overlay_hover,var(--qps-hover))}
.qq-ps-btn.is-active{
  color:var(--qps-brand)!important;
  background:var(--qps-brand-soft)!important;
}
.qq-ps-mic-svg{width:20px;height:20px;display:block;pointer-events:none}
.qq-ps-bar{
  display:flex;align-items:center;gap:12px;
  margin:4px 14px 6px;padding:0 10px 0 12px;height:40px;
  border-radius:8px;box-sizing:border-box;
  background:var(--bg_top_light,var(--qps-surface));
  border:1px solid var(--border_standard,var(--qps-line));
  color:var(--text_primary,var(--qps-text));
  font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  font-size:13px;user-select:none;flex-shrink:0;
  animation:qq-ps-in .14s ease-out;
}
@keyframes qq-ps-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:translateY(0)}}
.qq-ps-left{display:flex;align-items:center;gap:8px;flex-shrink:0;min-width:62px}
.qq-ps-dot{
  width:8px;height:8px;border-radius:50%;background:var(--qps-danger);
  flex-shrink:0;animation:qq-ps-pulse 1.1s ease-in-out infinite;
}
.qq-ps-bar.is-sending .qq-ps-dot{background:var(--qps-brand);animation:none}
@keyframes qq-ps-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.82)}}
.qq-ps-time{
  font-variant-numeric:tabular-nums;font-weight:500;
  color:var(--text_primary,var(--qps-text));letter-spacing:.2px;
}
.qq-ps-time.is-warn{color:var(--qps-danger)}
.qq-ps-wave{
  flex:1;min-width:60px;height:24px;
  display:flex;align-items:center;gap:2.5px;overflow:hidden;
}
.qq-ps-wbar{
  flex:1;min-width:2px;max-width:4px;height:4px;border-radius:2px;
  background:var(--qps-brand);opacity:.78;
  transition:height 70ms linear,opacity 70ms linear;
}
.qq-ps-bar.is-sending .qq-ps-wbar{opacity:.4}
.qq-ps-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}
.qq-ps-act{
  height:26px;padding:0 12px;border-radius:6px;border:none;cursor:pointer;
  font-size:12px;font-weight:500;line-height:26px;font-family:inherit;
  transition:background-color .15s ease,opacity .15s ease;
}
.qq-ps-act:disabled{opacity:.55;cursor:default}
.qq-ps-cancel{
  background:transparent;color:var(--text_secondary,var(--qps-text2));
}
.qq-ps-cancel:hover:not(:disabled){
  background:var(--overlay_hover,var(--qps-hover));
  color:var(--text_primary,var(--qps-text));
}
.qq-ps-stt-preview textarea{flex:1;min-width:0;color:inherit;background:transparent;font:inherit}
.qq-ps-send{
  background:var(--qps-brand);color:#fff;
}
.qq-ps-send:hover:not(:disabled){background:var(--qps-brand-hover)}
.qq-ps-toast{
  position:fixed;left:50%;bottom:84px;transform:translateX(-50%);z-index:99999;
  padding:8px 16px;border-radius:8px;font-size:13px;line-height:1.4;
  color:#fff;background:var(--qps-toast-bg);
  box-shadow:0 4px 16px rgba(0,0,0,.22);pointer-events:none;
  font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
}
`;
        document.head.appendChild(st);
    }

    let toastTimer = null;
    function toast(msg) {
        let el = document.getElementById('qq-ps-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'qq-ps-toast';
            el.className = 'qq-ps-toast';
            document.body.appendChild(el);
        }
        el.textContent = String(msg);
        el.style.display = 'block';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2600);
    }

    // ---------- 提取当前聊天 peer（与 flashcard-renderer.js 相同策略） ----------
    function currentPeer() {
        const host = document.querySelector('[data-v-app]') || document.querySelector('#app');
        const stack = [host && host._vnode], seen = new Set(), all = new Map();
        let root = null, guard = 0;
        while (stack.length && guard++ < 300000) {
            const vn = stack.pop();
            if (!vn || typeof vn !== 'object') continue;
            const c = vn.component;
            if (c && !seen.has(c)) {
                seen.add(c);
                try {
                    const p = c.props && c.props.peer;
                    if (p && p.peerUid) {
                        const v = { chatType: p.chatType, peerUid: String(p.peerUid) };
                        all.set(v.chatType + ':' + v.peerUid, v);
                        if ('msgLogger' in c.props) root = v;
                    }
                } catch {}
                stack.push(c.subTree);
            }
            if (Array.isArray(vn.children)) stack.push(...vn.children);
            if (vn.suspense) stack.push(vn.suspense.activeBranch);
        }
        return root || (all.size === 1 ? [...all.values()][0] : null);
    }

    function sameChat(job) {
        if (!job.anchor?.isConnected) return false;
        const peer = currentPeer();
        return !!peer && `${peer.chatType}:${peer.peerUid}` === job.peerKey;
    }

    // 只在同一输入区找到唯一编辑器时写入；保留已有文字，绝不触发发送。
    function insertTranscript(job, text) {
        if (!sameChat(job)) return false;
        let editor = null;
        let scope = job.anchor;
        for (let hop = 0; hop < 4 && (scope = scope.parentElement); hop++) {
            if (scope === document.body || scope.matches('#app,[data-v-app]')) break;
            const editors = [...scope.querySelectorAll('[contenteditable="true"],[contenteditable="plaintext-only"]')]
                .filter(el => el.getClientRects().length && !el.closest('[aria-hidden="true"]') &&
                    !el.parentElement?.closest('[contenteditable="true"],[contenteditable="plaintext-only"]'));
            if (editors.length > 1) return false;
            if (editors.length === 1) { editor = editors[0]; break; }
        }
        if (!editor) return false;
        editor.focus({ preventScroll: true });
        const selection = window.getSelection();
        if (document.activeElement !== editor || !selection) return false;
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        const hasDraft = editor.textContent.trim() || editor.querySelector('img,[contenteditable="false"]');
        return document.execCommand('insertText', false, (hasDraft ? ' ' : '') + text);
    }

    function showTranscript(job, text) {
        const preview = document.createElement('div');
        preview.className = 'qq-ps-bar qq-ps-stt-preview';
        const field = document.createElement('textarea');
        field.setAttribute('aria-label', '识别结果，无法自动填入时可手动复制');
        field.value = text;
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'qq-ps-act qq-ps-cancel';
        close.textContent = '关闭';
        const dismiss = () => { clearInterval(guard); preview.remove(); };
        const guard = setInterval(() => {
            if (!preview.isConnected || !sameChat(job)) dismiss();
        }, 150);
        close.onclick = dismiss;
        preview.append(field, close);
        job.anchor.after(preview);
        field.focus();
        field.select();
        toast('找不到唯一的 QQ 输入框，可以手动复制识别结果');
    }

    // ---------- PCM 重采样、波形与 Base64 ----------
    function concatFloat32(chunks) {
        let total = 0;
        for (const c of chunks) total += c.length;
        const out = new Float32Array(total);
        let off = 0;
        for (const c of chunks) { out.set(c, off); off += c.length; }
        return out;
    }

    function resampleToInt16(input, srcRate, dstRate) {
        if (!input.length) return new Int16Array(0);
        let src = input;
        if (srcRate !== dstRate) {
            const ratio = srcRate / dstRate;
            const outLen = Math.max(1, Math.round(input.length / ratio));
            src = new Float32Array(outLen);
            for (let i = 0; i < outLen; i++) {
                const pos = i * ratio;
                const idx = Math.floor(pos);
                const frac = pos - idx;
                const a = input[idx] || 0;
                const b = input[Math.min(idx + 1, input.length - 1)] || 0;
                src[i] = a + (b - a) * frac;
            }
        }
        const pcm = new Int16Array(src.length);
        for (let i = 0; i < src.length; i++) {
            const s = Math.max(-1, Math.min(1, src[i]));
            pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        }
        return pcm;
    }

    function computeWaveAmplitudes(samples, durationSec) {
        const count = Math.min(48, Math.max(12, Math.round(durationSec * 4)));
        const step = Math.max(1, Math.floor(samples.length / count));
        const raw = [];
        let peak = 0;
        for (let i = 0; i < count; i++) {
            const start = i * step;
            const end = i === count - 1 ? samples.length : Math.min(samples.length, start + step);
            let sumSq = 0;
            for (let j = start; j < end; j++) {
                const v = samples[j];
                sumSq += v * v;
            }
            const rms = Math.sqrt(sumSq / Math.max(1, end - start));
            raw.push(rms);
            if (rms > peak) peak = rms;
        }
        const norm = Math.max(peak, 0.08);
        return raw.map(v => Math.max(6, Math.min(99, Math.round(Math.pow(v / norm, 0.7) * 95))));
    }

    function int16ToBase64(int16) {
        const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
        const CHUNK = 0x8000;
        const parts = [];
        for (let i = 0; i < bytes.length; i += CHUNK) {
            parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
        }
        return btoa(parts.join(''));
    }

    function fmtTime(sec) {
        const s = Math.max(0, Math.floor(sec));
        const m = Math.floor(s / 60);
        return `${m}:${String(s % 60).padStart(2, '0')}`;
    }

    // ---------- 录音状态机 ----------
    let rec = null;
    let starting = false;

    function setMicActive(active) {
        document.querySelectorAll('.qq-ps-btn').forEach(b => {
            b.classList.toggle('is-active', !!active);
            b.title = active ? '取消录音' : '发送语音';
            b.setAttribute('aria-label', b.title);
        });
    }

    function stopHardware(r) {
        if (!r) return;
        clearInterval(r.timer);
        cancelAnimationFrame(r.raf);
        if (r.onKey) document.removeEventListener('keydown', r.onKey, true);
        try { if (r.proc) r.proc.disconnect(); } catch {}
        try { if (r.source) r.source.disconnect(); } catch {}
        try { if (r.gain) r.gain.disconnect(); } catch {}
        try { if (r.stream) r.stream.getTracks().forEach(t => t.stop()); } catch {}
        try { if (r.ctx && r.ctx.state !== 'closed') r.ctx.close(); } catch {}
    }

    function cleanupRec(r) {
        if (r) {
            stopHardware(r);
            if (r.bar && r.bar.parentNode) r.bar.remove();
            if (rec === r) rec = null;
        }
        document.querySelectorAll('.qq-ps-bar').forEach(el => el.remove());
        setMicActive(false);
    }

    function findInsertAnchor(btn) {
        // 找到工具栏所在行，把录音条插在工具栏紧下方（聊天输入区内部）
        let toolbar = btn.closest('.chat-func-bar') || btn.closest('.func-bar');
        if (!toolbar) {
            let p = btn.parentElement;
            while (p && p.parentElement && p.getBoundingClientRect().height < 64) {
                toolbar = p;
                p = p.parentElement;
            }
        }
        return toolbar;
    }

    async function startRecording(btn) {
        if (starting) return;
        if (rec) {
            cleanupRec(rec);
            return;
        }
        const peer = currentPeer();
        if (!peer) {
            toast('发送语音失败：不知道当前是哪个聊天');
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            toast('当前环境不支持麦克风录音');
            return;
        }

        ensureStyle();
        syncTheme(btn);

        starting = true;
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                },
            });
        } catch (error) {
            toast(`无法打开麦克风：${error && error.message || '权限被拒绝'}`);
            return;
        } finally {
            starting = false;
        }
        if (rec) cleanupRec(rec);

        const Ctx = window.AudioContext || window.webkitAudioContext;
        let ctx;
        try {
            ctx = new Ctx({ sampleRate: TARGET_SR });
        } catch {
            ctx = new Ctx();
        }
        if (ctx.state === 'suspended') {
            try { await ctx.resume(); } catch {}
        }

        const source = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const gain = ctx.createGain();
        gain.gain.value = 0;

        const chunks = [];
        const levels = new Array(BAR_COUNT).fill(0.08);
        let latestLevel = 0.08;

        proc.onaudioprocess = ev => {
            const ch = ev.inputBuffer.getChannelData(0);
            chunks.push(new Float32Array(ch));
            let sumSq = 0;
            for (let i = 0; i < ch.length; i++) sumSq += ch[i] * ch[i];
            const rms = Math.sqrt(sumSq / ch.length);
            latestLevel = Math.min(1, Math.pow(rms * 4.5, 0.72));
        };
        source.connect(proc);
        proc.connect(gain);
        gain.connect(ctx.destination);

        // 构建录音条 UI
        const bar = document.createElement('div');
        bar.className = 'qq-ps-bar';
        bar.innerHTML =
            '<div class="qq-ps-left">' +
                '<span class="qq-ps-dot"></span>' +
                '<span class="qq-ps-time">0:00</span>' +
            '</div>' +
            '<div class="qq-ps-wave">' + '<span class="qq-ps-wbar"></span>'.repeat(BAR_COUNT) + '</div>' +
            '<div class="qq-ps-actions">' +
                '<button type="button" class="qq-ps-act qq-ps-cancel">取消</button>' +
                (sttEnabled ? '<button type="button" class="qq-ps-act qq-ps-cancel qq-ps-stt">转成文字</button>' : '') +
                '<button type="button" class="qq-ps-act qq-ps-send">发送语音</button>' +
            '</div>';

        const anchor = findInsertAnchor(btn);
        document.querySelectorAll('.qq-ps-bar').forEach(el => el.remove());
        if (anchor && anchor.parentElement) anchor.after(bar);
        else btn.parentElement.appendChild(bar);

        const timeEl = bar.querySelector('.qq-ps-time');
        const waveEls = [...bar.querySelectorAll('.qq-ps-wbar')];
        const cancelBtn = bar.querySelector('.qq-ps-cancel');
        const sendBtn = bar.querySelector('.qq-ps-send');
        const sttBtn = bar.querySelector('.qq-ps-stt');

        const r = {
            peer,
            peerKey: `${peer.chatType}:${peer.peerUid}`,
            stream,
            ctx,
            source,
            proc,
            gain,
            chunks,
            bar,
            startedAt: Date.now(),
            sending: false,
            timer: null,
            raf: 0,
            onKey: null,
        };
        rec = r;
        setMicActive(true);

        function finishAndSend(kind = 'voice') {
            if (r.sending || rec !== r) return;
            if (kind === 'stt' && pendingStt) { toast('上一条录音正在转文字'); return; }
            if (kind === 'stt' && !sameChat({ anchor, peerKey: r.peerKey })) {
                cleanupRec(r);
                toast('聊天已切换，已取消转文字');
                return;
            }
            const elapsed = ((r.stoppedAt || Date.now()) - r.startedAt) / 1000;
            if (elapsed < MIN_SEC) {
                cleanupRec(r);
                toast('说话时间太短');
                return;
            }
            r.sending = true;
            const srcRate = r.ctx.sampleRate || TARGET_SR;
            // 先关硬件和收起录音条，QQ 聊天流会立刻出现发送中的语音气泡
            cleanupRec(r);
            try {
                const raw = concatFloat32(r.chunks);
                if (kind === 'stt') {
                    const pcm = resampleToInt16(raw, srcRate, STT_SR);
                    const id = crypto.randomUUID();
                    const job = { id, anchor, peerKey: r.peerKey };
                    job.guard = setInterval(() => { if (!sameChat(job)) job.leftChat = true; }, 150);
                    job.timer = setTimeout(() => {
                        if (pendingStt !== job) return;
                        clearInterval(job.guard);
                        pendingStt = null;
                        const queued = sendQueue.findIndex(req => req.id === id);
                        if (queued >= 0) sendQueue.splice(queued, 1);
                        if (!job.leftChat && sameChat(job)) toast('转文字超时，请重试');
                    }, 100000);
                    pendingStt = job;
                    sendQueue.push({ kind: 'stt', id, pcmBase64: int16ToBase64(pcm) });
                    toast('正在本机转文字…');
                    return;
                }
                const durationSec = Math.max(1, Math.min(MAX_SEC, Math.round(raw.length / srcRate)));
                const pcm = resampleToInt16(raw, srcRate, TARGET_SR);
                const waveAmplitudes = computeWaveAmplitudes(raw, raw.length / srcRate);
                const pcmBase64 = int16ToBase64(pcm);
                sendQueue.push({ id: nextId++, peer: r.peer, pcmBase64, durationSec, waveAmplitudes });
            } catch (error) {
                toast(`${kind === 'stt' ? '转文字' : '发送语音'}失败：${error && error.message || error}`);
            }
        }

        cancelBtn.addEventListener('click', e => { e.stopPropagation(); cleanupRec(r); });
        sendBtn.addEventListener('click', e => { e.stopPropagation(); finishAndSend(); });

        sttBtn?.addEventListener('click', e => { e.stopPropagation(); finishAndSend('stt'); });

        r.onKey = e => {
            if (rec !== r || r.sending || e.isComposing) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cleanupRec(r);
            } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
                e.preventDefault();
                e.stopPropagation();
                if (!sttEnabled || e.target === sendBtn) finishAndSend();
                else if (e.target === sttBtn) finishAndSend('stt');
                else if (e.target === cancelBtn) cleanupRec(r);
            }
        };
        document.addEventListener('keydown', r.onKey, true);

        // 计时 & 检测切聊天（切聊天自动取消，防止发错人）
        r.timer = setInterval(() => {
            if (rec !== r || r.sending) return;
            if (!bar.isConnected) {
                cleanupRec(r);
                return;
            }
            const cur = currentPeer();
            if (cur && `${cur.chatType}:${cur.peerUid}` !== r.peerKey) {
                cleanupRec(r);
                return;
            }
            const elapsed = (Date.now() - r.startedAt) / 1000;
            timeEl.textContent = fmtTime(elapsed);
            timeEl.classList.toggle('is-warn', elapsed >= MAX_SEC - 10);
            if (elapsed >= MAX_SEC && !r.stoppedAt) {
                if (!sttEnabled) finishAndSend();
                else {
                    r.stoppedAt = Date.now();
                    stopHardware(r);
                    // 录满时保留选择，不因想转文字而意外发出原录音。
                    document.addEventListener('keydown', r.onKey, true);
                    r.timer = setInterval(() => {
                        if (!sameChat({ anchor, peerKey: r.peerKey })) cleanupRec(r);
                    }, 150);
                    toast('录音已停止，选择转成文字或发送语音');
                }
            }
        }, 150);

        // 实时波形滚动
        let lastWave = 0;
        function drawWave(ts) {
            if (rec !== r || r.sending) return;
            if (ts - lastWave >= 65) {
                lastWave = ts;
                levels.shift();
                levels.push(latestLevel);
                for (let i = 0; i < BAR_COUNT; i++) {
                    const h = Math.max(4, Math.min(22, Math.round(4 + levels[i] * 18)));
                    waveEls[i].style.height = `${h}px`;
                }
            }
            r.raf = requestAnimationFrame(drawWave);
        }
        r.raf = requestAnimationFrame(drawWave);
    }

    // ---------- 注入工具栏麦克风按钮 ----------
    function injectButton() {
        const folder = document.querySelector(FOLDER_SEL);
        if (!folder || !folder.parentElement) return;
        const parent = folder.parentElement;
        if (parent.querySelector('.qq-ps-btn')) return;

        ensureStyle();
        syncTheme(folder);

        const wrap = document.createElement('div');
        // 尽量沿用同级工具图标的容器类名，保持间距与对齐和原版一致
        if (folder.className) {
            wrap.className = folder.className
                .split(/\s+/)
                .filter(c => c && !/folder|active|open/i.test(c))
                .join(' ');
        }
        wrap.dataset.qqPttSendWrap = '';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'qq-ps-btn';
        btn.title = '发送语音';
        btn.setAttribute('aria-label', '发送语音');
        btn.innerHTML = MIC_SVG;
        btn.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            startRecording(btn);
        });

        wrap.appendChild(btn);
        folder.after(wrap);
        setMicActive(!!rec);
    }

    let pendingScan = false;
    function scan() {
        pendingScan = false;
        injectButton();
    }
    new MutationObserver(() => {
        if (!pendingScan && document.querySelector(FOLDER_SEL) && !document.querySelector('.qq-ps-btn')) {
            pendingScan = true;
            requestAnimationFrame(scan);
        }
    }).observe(document.documentElement, { childList: true, subtree: true });
    scan();
})();
