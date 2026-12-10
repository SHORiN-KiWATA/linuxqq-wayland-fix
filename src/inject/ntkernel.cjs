// QQ NT 内核（wrapper.node）的会话，给需要直接调内核服务的修复用（发送闪传、下载文件缩略图）。
//
// wrapper.node 由 QQ 自己的入口加载，这里在 process.dlopen 时记下它的导出。原生类的静态方法只读，
// 拦不了 create，但会话可以用 NodeIQQNTWrapperSession.getNTWrapperSession('nt_1') 取回。
// install() 要赶在 QQ 加载 wrapper.node 之前调用（inject/main.cjs 里各修复的 install 都在 QQ 入口之前）。
'use strict';

let wrapper = null;
let installed = false;

function install() {
    if (installed) return;
    installed = true;
    const orig = process.dlopen;
    process.dlopen = function (module, filename, ...rest) {
        const r = orig.call(this, module, filename, ...rest);
        if (!wrapper && /(^|\/)wrapper\.node$/.test(String(filename))) wrapper = module.exports;
        return r;
    };
}

function session() {
    const W = wrapper && wrapper.NodeIQQNTWrapperSession;
    const s = W && W.getNTWrapperSession('nt_1');
    if (!s) throw new Error('QQ 内核还没准备好');
    return s;
}

module.exports = { install, session };
