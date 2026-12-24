// 会话列表多选移除（主进程部分）：主窗口加载时注入 multiremove-renderer.js。
//
// 渲染层在会话右键菜单里加「多选」，勾选后给出一组 contactId。界面里拿不到 contactId 对应的 peer，
// 所以在这里用内核的会话快照查出 chatType / peerUid，再调用 QQ 自己「从消息列表中移除」用的接口
// recentContactService.deleteRecentContactsVer2([{ chatType, peerUid, guildId }])。
// 内核会通知界面刷新列表。群助手的 peerUid 是空的，QQ 自己也是照样传空值。
//
// 环境变量：QQ_MULTIREMOVE_DISABLE=1 关闭。
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const ntkernel = require('./ntkernel.cjs');

const TAG = '[qq-multiremove]';
const RENDERER_PAGE = 'app://./renderer/index.html';
const SNAPSHOT_LIMIT = 10000;   // 会话数上限，取得比实际列表大即可
const ID_RE = /^\d+$/;

const log = (...a) => console.log(TAG, ...a);
const errMsg = e => e && e.message || String(e);

// 返回 { removed, failed: [contactId], error }
async function removeContacts(ids) {
    const service = ntkernel.session().getRecentContactService();
    const snapshot = await service.getRecentContactListSnapShot(SNAPSHOT_LIMIT);
    const list = snapshot && snapshot.info && snapshot.info.changedList;
    if (!Array.isArray(list)) throw new Error('读不到会话列表');
    const byId = new Map(list.map(c => [c.contactId, c]));

    const failed = [];
    const groups = new Map();   // 内核有「mixed chatType」检查，按会话类型分批
    for (const id of ids) {
        const c = byId.get(id);
        if (!c) { failed.push(id); continue; }
        if (!groups.has(c.chatType)) groups.set(c.chatType, []);
        groups.get(c.chatType).push({ id, peer: { chatType: c.chatType, peerUid: c.peerUid || '', guildId: '' } });
    }

    let removed = 0, error = '';
    for (const [chatType, batch] of groups) {
        try {
            const r = await service.deleteRecentContactsVer2(batch.map(x => x.peer));
            if (!r || r.result !== 0) throw new Error(r && r.errMsg || `错误码 ${r && r.result}`);
            removed += batch.length;
        } catch (e) {
            error = errMsg(e);
            failed.push(...batch.map(x => x.id));
            log(`移除失败（会话类型 ${chatType}，${batch.length} 个）:`, error);
        }
    }
    log(`移除了 ${removed} 个会话` + (failed.length ? `，${failed.length} 个失败` : ''));
    return { removed, failed, error };
}

// 渲染层的 __qqfixMultiRemoveNext() 返回 Promise，用户点「移除」时才 resolve，不用定时轮询。
// 页面重新加载后 dom-ready 会重新注入，旧页面的这个 Promise 不会再有结果。
async function serve(wc) {
    for (;;) {
        const ids = await wc.executeJavaScript('window.__qqfixMultiRemoveNext()');
        const valid = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && ID_RE.test(id)) : [];
        let result;
        try {
            result = await removeContacts(valid);
        } catch (e) {
            log('移除异常:', errMsg(e));
            result = { removed: 0, failed: valid, error: errMsg(e) };
        }
        if (wc.isDestroyed()) return;
        await wc.executeJavaScript(`window.__qqfixMultiRemoveDone(${JSON.stringify(result)})`);
    }
}

function install() {
    if (process.env.QQ_MULTIREMOVE_DISABLE && process.env.QQ_MULTIREMOVE_DISABLE !== '0') {
        log('已由 QQ_MULTIREMOVE_DISABLE 关闭');
        return;
    }
    ntkernel.install();   // 要赶在 QQ 加载 wrapper.node 之前
    const renderer = fs.readFileSync(path.join(__dirname, 'multiremove-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => {
            if (wc.isDestroyed() || !wc.getURL().startsWith(RENDERER_PAGE)) return;
            wc.executeJavaScript(renderer)
                .then(fresh => { if (fresh) return serve(wc); })
                .catch(error => { if (!wc.isDestroyed()) log('注入或执行失败:', errMsg(error)); });
        });
    });
    log('会话列表多选移除已加载');
}

module.exports = { install };
