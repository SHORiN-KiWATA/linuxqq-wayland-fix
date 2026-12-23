// 群成员右键菜单「移出本群并拉黑」（主进程部分）：聊天窗口加载时注入 kickblock-renderer.js。
//
// 渲染层在群成员右键菜单出现「移出本群」时，在其紧下方插入「移出本群并拉黑」（复用 QQ 自身的
// 群主/管理员权限判断）。点击后把 {groupCode, uid, name} 放进队列，这里轮询取出并直接调用
// NT 内核 groupService.kickMember(groupCode, [uid], true, '')，第三个参数为 true 即永久拒绝再次加群。
//
// 环境变量：QQ_KICKBLOCK_DISABLE=1 关闭。
'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ntkernel = require('./ntkernel.cjs');

const TAG = '[qq-kickblock]';
const RENDERER_PAGE = 'app://./renderer/index.html';
const POLL_MS = 250;
const GROUP_RE = /^\d+$/;
const UID_RE = /^u_[A-Za-z0-9_-]{8,}$/;

const log = (...a) => console.log(TAG, ...a);
const errMsg = e => e && e.message || String(e);

function toast(wc, msg) {
    if (!wc || wc.isDestroyed()) return;
    wc.executeJavaScript(`window.__qqfixKickBlockToast && window.__qqfixKickBlockToast(${JSON.stringify(String(msg))})`).catch(() => {});
}

async function kickAndBlock(wc, req) {
    const groupCode = req && typeof req.groupCode === 'string' ? req.groupCode : '';
    const uid = req && typeof req.uid === 'string' ? req.uid : '';
    const name = req && typeof req.name === 'string' ? req.name.trim().slice(0, 64) : '';
    if (!GROUP_RE.test(groupCode) || !UID_RE.test(uid)) {
        log('参数无效', { groupCode, uid });
        toast(wc, '移出并拉黑失败：目标信息无效');
        return;
    }
    try {
        const gs = ntkernel.session().getGroupService();
        if (!gs || typeof gs.kickMember !== 'function') throw new Error('GroupService.kickMember 不可用');
        const res = await gs.kickMember(groupCode, [uid], true, '');
        const code = res && (res.errCode !== undefined ? res.errCode : res.result);
        const failed = res && Array.isArray(res.resultList) && res.resultList.find(x => x && x.result !== 0);
        if (!res || code !== 0 || failed) {
            const msg = (res && res.errMsg) || (failed && `错误码 ${failed.result}`) || `错误码 ${code}`;
            log('移出并拉黑失败', groupCode, uid, res);
            toast(wc, `移出并拉黑失败：${msg}`);
            return;
        }
        log('已移出并拉黑', groupCode, uid, name || '');
        toast(wc, `已移出本群并拉黑${name ? `：${name}` : ''}`);
    } catch (error) {
        log('移出并拉黑异常', groupCode, uid, errMsg(error));
        toast(wc, `移出并拉黑失败：${errMsg(error)}`);
    }
}

function poll(wc) {
    let busy = false;
    const timer = setInterval(() => {
        if (busy || wc.isDestroyed()) return;
        const win = BrowserWindow.fromWebContents(wc);
        if (win && (!win.isVisible() || win.isMinimized())) return;
        busy = true;
        wc.executeJavaScript('window.__qqfixKickBlockPoll ? window.__qqfixKickBlockPoll() : null')
            .then(list => {
                if (!Array.isArray(list)) return;
                for (const req of list.slice(0, 10)) {
                    kickAndBlock(wc, req).catch(e => log('执行失败', errMsg(e)));
                }
            })
            .catch(() => {})
            .finally(() => { busy = false; });
    }, POLL_MS);
    return () => clearInterval(timer);
}

function install() {
    if (process.env.QQ_KICKBLOCK_DISABLE && process.env.QQ_KICKBLOCK_DISABLE !== '0') {
        log('已由 QQ_KICKBLOCK_DISABLE 关闭');
        return;
    }
    ntkernel.install();   // 要赶在 QQ 加载 wrapper.node 之前
    const renderer = fs.readFileSync(path.join(__dirname, 'kickblock-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        let stop = null;
        wc.on('dom-ready', () => {
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer).catch(error => log('注入失败:', errMsg(error)));
            if (!stop) stop = poll(wc);
        });
        wc.once('destroyed', () => { if (stop) stop(); });
    });
    log('群成员移出并拉黑菜单已加载');
}

module.exports = { install };
