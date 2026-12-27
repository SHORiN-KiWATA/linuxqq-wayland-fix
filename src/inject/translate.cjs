// 聊天消息翻译（主进程部分）：聊天窗口加载时注入 translate-renderer.js。
// 使用微软必应翻译网页接口，不需要 API 密钥。目标语言可由 QQ_TRANSLATE_TARGET 指定。
// 只有点了「翻译」的那一条消息会发出去。QQ_TRANSLATE_FALLBACK=1 才会在必应失败时改发给别家。
'use strict';

const { app, BrowserWindow, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-translate]';
const RENDERER_PAGE = 'app://./renderer/index.html';
const POLL_MS = 250;
const MAX_TEXT = 5000;
const TIMEOUT_MS = 10000;             // 每个请求最多等这么久
const CHUNK = 1000;                   // 必应一次最多收 1000 个字符，长消息分段翻译
const MYMEMORY_MAX_BYTES = 500;
const BING_PAGE_TTL = 30 * 60000;     // 翻译页给的 token 有效期是 1 小时
const TARGET = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

const log = (...args) => console.log(TAG, ...args);
const errMsg = error => error && error.message || String(error);

function targetLanguage() {
    const value = String(process.env.QQ_TRANSLATE_TARGET || 'zh-CN').trim();
    return TARGET.test(value) ? value : 'zh-CN';
}

const BING_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';

const timeoutError = () => Object.assign(new Error('翻译服务没有响应'), { timeout: true });

async function request(url, init = {}) {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let response, body;
    try {
        response = await net.fetch(url, { ...init, signal });
        body = await response.text();
    } catch (error) {
        throw signal.aborted ? timeoutError() : error;
    }
    if (!response.ok) throw new Error(`翻译服务返回 HTTP ${response.status}`);
    return { response, body };
}

// 把长文字切成不超过 CHUNK 的几段：优先在换行处断开，其次句末，再次空格
function split(text) {
    const parts = [];
    let rest = text;
    while (rest.length > CHUNK) {
        const head = rest.slice(0, CHUNK);
        let cut = head.lastIndexOf('\n') + 1;
        if (cut < CHUNK / 2) cut = Math.max(...[...'。！？'].map(c => head.lastIndexOf(c) + 1), ...['. ', '! ', '? '].map(c => head.lastIndexOf(c) + 1));
        if (cut < CHUNK / 2) cut = head.lastIndexOf(' ') + 1;
        if (cut < CHUNK / 2) cut = /[\ud800-\udbff]$/.test(head) ? CHUNK - 1 : CHUNK;   // 不拆开一个 emoji
        parts.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    parts.push(rest);
    return parts;
}

// 分段翻译再拼回去；段首段尾的空白、换行原样保留
async function bySegments(text, translateOne) {
    const parts = await Promise.all(split(text).map(async part => {
        const body = part.trim();
        if (!body) return part;
        const start = part.indexOf(body);
        return part.slice(0, start) + await translateOne(body) + part.slice(start + body.length);
    }));
    return parts.join('');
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

// 打开翻译页，返回 { origin, html }。cn.bing.com 在中国大陆以外会跳转到 www.bing.com，
// 翻译请求必须发给跳转后的域名：发给 cn.bing.com 的 POST 也会被跳转，正文丢掉，只拿到一个空网页。
// net.fetch 不给出跳转后的地址（response.url 是空的），所以这里用 net.request。
function openBingPage() {
    return new Promise((resolve, reject) => {
        let origin = 'https://cn.bing.com';
        const req = net.request({ url: `${origin}/translator`, useSessionCookies: true });
        const timer = setTimeout(() => { req.abort(); reject(timeoutError()); }, TIMEOUT_MS);
        const fail = error => { clearTimeout(timer); reject(error); };
        req.setHeader('Accept', 'text/html');
        req.setHeader('User-Agent', BING_UA);
        req.on('redirect', (_status, _method, to) => {
            const url = new URL(to);
            if (url.protocol === 'https:' && url.hostname.endsWith('.bing.com')) { origin = url.origin; return; }
            req.abort();
            fail(new Error('微软翻译页面跳转到了别的网站'));
        });
        req.on('response', response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('error', fail);
            response.on('end', () => {
                clearTimeout(timer);
                if (response.statusCode !== 200) reject(new Error(`翻译服务返回 HTTP ${response.statusCode}`));
                else resolve({ origin, html: Buffer.concat(chunks).toString('utf8') });
            });
        });
        req.on('error', fail);
        req.end();
    });
}

let bingPage = null;    // 翻译页有 600 多 KB，token 没过期就不重新打开

async function bingParams() {
    if (bingPage && Date.now() - bingPage.time < BING_PAGE_TTL) return bingPage;
    const { origin, html } = await openBingPage();
    const ig = html.match(/\bIG\s*:\s*["']([^"']+)["']/)?.[1];
    const iid = html.match(/data-iid=["']([^"']+)["']/)?.[1];
    const params = html.match(/params_AbusePreventionHelper\s*=\s*(\[[\s\S]*?\]);/)?.[1];
    let abuse;
    try { abuse = params && JSON.parse(params); } catch {}
    if (!ig || !iid || !Array.isArray(abuse) || abuse.length < 2) throw new Error('微软翻译页面参数异常');
    bingPage = { origin, ig, iid, key: String(abuse[0]), token: String(abuse[1]), time: Date.now() };
    return bingPage;
}

async function translateBing(text, target) {
    const run = async () => {
        const page = await bingParams();
        return bySegments(text, part => bingRequest(page, part, target));
    };
    const reused = !!bingPage;
    try {
        return await run();
    } catch (error) {
        bingPage = null;
        if (!reused || error.timeout) throw error;
        return run();   // 旧 token 可能失效了，重新打开翻译页再试一次
    }
}

async function bingRequest(page, text, target) {
    const form = new URLSearchParams({
        text,
        fromLang: 'auto-detect',
        to: bingTarget(target),
        token: page.token,
        key: page.key,
        isAuthv2: 'true',
        tryFetchingGenderDebiasedTranslations: 'true',
    });
    const url = new URL('/ttranslatev3', page.origin);
    url.searchParams.set('isVertical', '1');
    url.searchParams.set('IG', page.ig);
    url.searchParams.set('IID', page.iid);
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
    if (Buffer.byteLength(text) > MYMEMORY_MAX_BYTES) throw new Error('文字超过 MyMemory 的长度上限');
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

async function googleRequest(text, target) {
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

const translateGoogle = (text, target) => bySegments(text, part => googleRequest(part, target));

const SERVICES = [['微软必应', translateBing], ['MyMemory', translateMyMemory], ['Google', translateGoogle]];

// 返回 { text, service }。service 给界面显示译文来自哪一家
async function translate(text) {
    const target = targetLanguage();
    const services = process.env.QQ_TRANSLATE_FALLBACK === '1' ? SERVICES : SERVICES.slice(0, 1);
    let first;
    for (const [service, run] of services) {
        try {
            return { text: await run(text, target), service };
        } catch (error) {
            log(`${service} 翻译失败:`, errMsg(error));
            first ||= error;
        }
    }
    throw first;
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
                        for (const request of requests) {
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
