// 聊天消息翻译（主进程部分）：聊天窗口加载时注入 translate-renderer.js。
// 默认使用微软必应翻译网页接口，不需要 API 密钥。目标语言可由 QQ_TRANSLATE_TARGET 指定。
'use strict';

const { app, BrowserWindow, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-translate]';
const RENDERER_PAGE = 'app://./renderer/index.html';
const POLL_MS = 250;
const MAX_TEXT = 5000;
const TARGET = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

const log = (...args) => console.log(TAG, ...args);
const errMsg = error => error && error.message || String(error);

function targetLanguage() {
    const value = String(process.env.QQ_TRANSLATE_TARGET || 'zh-CN').trim();
    return TARGET.test(value) ? value : 'zh-CN';
}

const BING_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';

async function request(url, init = {}) {
    const response = await net.fetch(url, init);
    const body = await response.text();
    if (!response.ok) throw new Error(`翻译服务返回 HTTP ${response.status}`);
    return { response, body };
}

function bingTarget(target) {
    return target.toLowerCase() === 'zh-cn' ? 'zh-Hans' : target.toLowerCase() === 'zh-tw' ? 'zh-Hant' : target;
}

function memorySource(text) {
    if (/[\u3040-\u30ff]/.test(text)) return 'ja';
    if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
    if (/[\u0400-\u04ff]/.test(text)) return 'ru';
    return 'en';
}

async function translateBing(text, target) {
    const page = await request('https://cn.bing.com/translator', {
        headers: { 'Accept': 'text/html', 'User-Agent': BING_UA },
    });
    const html = page.body;
    const ig = html.match(/\bIG\s*:\s*["']([^"']+)["']/)?.[1];
    const iid = html.match(/data-iid=["']([^"']+)["']/)?.[1];
    const params = html.match(/params_AbusePreventionHelper\s*=\s*(\[[\s\S]*?\]);/)?.[1];
    let abuse;
    try { abuse = params && JSON.parse(params); } catch {}
    if (!ig || !iid || !Array.isArray(abuse) || abuse.length < 2) throw new Error('微软翻译页面参数异常');

    const form = new URLSearchParams({
        text,
        fromLang: 'auto-detect',
        to: bingTarget(target),
        token: String(abuse[1]),
        key: String(abuse[0]),
        isAuthv2: 'true',
        tryFetchingGenderDebiasedTranslations: 'true',
    });
    const url = new URL('https://cn.bing.com/ttranslatev3');
    url.searchParams.set('isVertical', '1');
    url.searchParams.set('IG', ig);
    url.searchParams.set('IID', iid);
    const result = await request(url, {
        method: 'POST',
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'User-Agent': BING_UA,
        },
        body: form.toString(),
    });
    let data;
    try { data = JSON.parse(result.body); } catch { throw new Error('微软翻译返回格式异常'); }
    const packet = Array.isArray(data) ? data[0] : data;
    const translated = packet && packet.translations && packet.translations
        .map(item => item && item.text || '').filter(Boolean).join('');
    if (!translated) throw new Error('微软翻译结果为空');
    return translated;
}

async function translateMyMemory(text, target) {
    const url = new URL('https://api.mymemory.translated.net/get');
    url.searchParams.set('q', text);
    url.searchParams.set('langpair', `${memorySource(text)}|${target}`);
    url.searchParams.set('mt', '1');
    const result = await request(url, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'linuxqq-wayland-fix translation' },
    });
    let data;
    try { data = JSON.parse(result.body); } catch { throw new Error('备用翻译服务返回格式异常'); }
    const translated = data && data.responseData && data.responseData.translatedText;
    if (!translated || data.responseStatus && Number(data.responseStatus) >= 400) throw new Error('备用翻译结果为空');
    return translated;
}

async function translateGoogle(text, target) {
    const url = new URL('https://translate.googleapis.com/translate_a/single');
    url.searchParams.set('client', 'gtx');
    url.searchParams.set('sl', 'auto');
    url.searchParams.set('tl', target);
    url.searchParams.set('dt', 't');
    url.searchParams.set('q', text);
    const result = await request(url, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'linuxqq-wayland-fix translation' },
    });
    let data;
    try { data = JSON.parse(result.body); } catch { throw new Error('Google 翻译返回格式异常'); }
    const parts = data && data[0];
    const translated = Array.isArray(parts) ? parts.map(part => Array.isArray(part) ? part[0] : '').filter(Boolean).join('') : '';
    if (!translated) throw new Error('Google 翻译结果为空');
    return translated;
}

async function translate(text) {
    const target = targetLanguage();
    let error;
    try {
        return { text: await translateBing(text, target), target };
    } catch (current) {
        error = current;
        if (process.env.QQ_TRANSLATE_FALLBACK === '0') throw current;
        log('微软翻译失败，尝试 MyMemory 备用接口:', errMsg(current));
        try {
            return { text: await translateMyMemory(text, target), target };
        } catch (fallback) {
            error = fallback;
            log('MyMemory 翻译失败，尝试 Google 备用接口:', errMsg(fallback));
            try {
                return { text: await translateGoogle(text, target), target };
            } catch (google) {
                error = google;
            }
        }
    }
    throw error || new Error('翻译服务不可用');
}

function install() {
    if (process.env.QQ_TRANSLATE_DISABLE && process.env.QQ_TRANSLATE_DISABLE !== '0') {
        log('已由 QQ_TRANSLATE_DISABLE 关闭');
        return;
    }
    const renderer = fs.readFileSync(path.join(__dirname, 'translate-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        let timer = null;
        let busy = false;
        wc.on('dom-ready', () => {
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer).catch(error => log('注入失败:', errMsg(error)));
            if (timer) return;
            timer = setInterval(() => {
                if (busy || wc.isDestroyed()) return;
                const win = BrowserWindow.fromWebContents(wc);
                if (win && (!win.isVisible() || win.isMinimized())) return;
                busy = true;
                wc.executeJavaScript('window.__qqfixTranslatePoll ? window.__qqfixTranslatePoll() : []')
                    .then(requests => {
                        if (!Array.isArray(requests)) return;
                        for (const request of requests.slice(0, 4)) {
                            const id = request && Number(request.id);
                            const text = request && typeof request.text === 'string' ? request.text.trim() : '';
                            if (!Number.isInteger(id) || id < 1 || !text || text.length > MAX_TEXT) continue;
                            translate(text).then(
                                result => wc.isDestroyed() ? null : wc.executeJavaScript(`window.__qqfixTranslateDone(${JSON.stringify({ id, ok: true, ...result })})`).catch(() => {}),
                                error => wc.isDestroyed() ? null : wc.executeJavaScript(`window.__qqfixTranslateDone(${JSON.stringify({ id, ok: false, error: errMsg(error) })})`).catch(() => {}),
                            );
                        }
                    })
                    .catch(() => {})
                    .finally(() => { busy = false; });
            }, POLL_MS);
        });
        wc.once('destroyed', () => { if (timer) clearInterval(timer); });
    });
    log(`聊天翻译已加载（目标语言：${targetLanguage()}）`);
}

module.exports = { install };
