// 屏蔽 QQ 热更新（主进程部分，#102）。默认不启用，QQ_HOTUPDATE_DISABLE=1 才生效。
//
// QQ 的热更新在主进程里完成：先用 HEAD 查 https://qqpatch.gtimg.cn/hotUpdate_new/… 上有没有更新包，
// 再用 GET 下载到 ~/.config/QQ/versions/，全部走 Node 的 https.request。这里让发往这个路径的请求
// 直接失败，QQ 当成网络不通，停在当前版本。
//
// 同一个域名上还有主题图片（/images、/static_theme …）和 QQ 首次启动要下载的模块（/dynamic_module），
// 所以按路径拦，不按域名拦。已经下载好、等着下次启动安装的更新不归这里管。
'use strict';

const http = require('node:http');
const https = require('node:https');

const TAG = '[qq-hotupdate]';
const HOST = 'qqpatch.gtimg.cn';
const PATH_PREFIX = '/hotUpdate';

// http(s).request 的参数是 (url[, options][, callback]) 或 (options[, callback])
function parse(args) {
    const rest = [...args];
    const callback = typeof rest[rest.length - 1] === 'function' ? rest.pop() : undefined;
    const url = typeof rest[0] === 'string' || rest[0] instanceof URL ? new URL(rest.shift()) : null;
    const options = rest[0] || {};
    return {
        host: String(options.hostname || options.host || (url && url.hostname) || '').toLowerCase(),
        path: String(options.path || (url && url.pathname) || ''),
        method: options.method,
        callback,
    };
}

function patch(mod) {
    const { request, get } = mod;
    // 是更新请求就返回一个不联网、马上报 ECONNREFUSED 的请求，否则返回 null
    const block = args => {
        let target;
        try {
            target = parse(args);
        } catch {
            return null;    // 参数不合法，交给原函数报错
        }
        const { host, path, method, callback } = target;
        if (host !== HOST || !path.startsWith(PATH_PREFIX)) return null;
        console.log(TAG, `已拦下更新请求: ${method || 'GET'} ${path}`);
        const error = Object.assign(new Error('QQ 热更新已由 QQ_HOTUPDATE_DISABLE 屏蔽'), { code: 'ECONNREFUSED' });
        return request.call(mod, {
            host, path, method,
            createConnection: (_options, done) => { done(error); },
        }, callback);
    };
    mod.request = function (...args) {
        return block(args) || request.apply(this, args);
    };
    mod.get = function (...args) {
        const req = block(args);
        if (!req) return get.apply(this, args);
        req.end();
        return req;
    };
}

function install() {
    if (!process.env.QQ_HOTUPDATE_DISABLE || process.env.QQ_HOTUPDATE_DISABLE === '0') return;
    patch(https);
    patch(http);
    console.log(TAG, '已屏蔽 QQ 热更新');
}

module.exports = { install };
