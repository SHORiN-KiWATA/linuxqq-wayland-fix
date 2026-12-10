// 发送闪传（主进程部分）。
//
// Linux QQ 的界面没有发闪传的入口，但 NT 内核（wrapper.node）里闪传服务是全的，和 Windows QQ
// 一样：session.getFlashTransferService() 上的
//   createFlashTransferUploadTask(seq, 参数)  建文件集、开始上传，立刻返回 fileSetId 和分享链接；
//   sendFlashTransferMsg({fileSetId, targets})  以闪传消息发出去（上传可以还没完成，和手机 QQ 一样）。
// 参数结构参考 NapCat（packages/napcat-core/apis/flash.ts），在 3.2.36 上实测可用。uploaders 留空即可，
// 服务端按登录身份填发送者。
//
// wrapper.node 由 QQ 自己的入口加载，这里只在 process.dlopen 时记下它的导出（类的静态方法只读，
// 拦不了 create，但会话可以用 NodeIQQNTWrapperSession.getNTWrapperSession('nt_1') 取回）。
//
// 入口：聊天窗口「文件」按钮的下拉菜单里补一项「发送闪传」（flashcard-renderer.js），
// 点了把当前聊天的 peer 交给主进程；这里弹文件选择框，再让渲染层弹「发送闪传」对话框
// （名称、有效期、公告），确认后建任务、发送。失败时对话框不关，显示原因。
//
// 有效期 validitySeconds：14 天不占额度；更长的（90 / 180 天）看会员，服务端会拒绝超出的。
// getLongTermQuota({}) 返回一句说明（如「你是 SVIP，尊享最长 90 天有效期、500 GB 长期分享总额度…」），
// 放在对话框里提示。
// 公告：announcement.announcementSegments = [{type: 1, text: {content}, mention: null}]；
// 自己的闪传（getFileSet 的 allowedActionMask 非 0）可以改：
// updateAnnouncement(seq, {fileSetId, announcement, isDelete})，isDelete 为真时删除公告。
'use strict';

const { app, dialog, nativeImage, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TAG = '[qq-flashsend]';
const DAYS = [14, 90, 180];               // 可选有效期
const UPLOAD_SCENE_AIO_FILE_SELECTOR = 10;
const COVER_DIR = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'linuxqq-wayland-fix', 'flash-cover');
const IMG_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const CHAT_TYPES = new Set([1, 2, 100]);  // 私聊、群聊、群临时会话

let wrapper = null;
const log = (...a) => console.log(TAG, ...a);
const errMsg = e => e && e.message || String(e);

function install() {
    const orig = process.dlopen;
    process.dlopen = function (module, filename, ...rest) {
        const r = orig.call(this, module, filename, ...rest);
        if (!wrapper && /(^|\/)wrapper\.node$/.test(String(filename))) wrapper = module.exports;
        return r;
    };
}

function service() {
    const W = wrapper && wrapper.NodeIQQNTWrapperSession;
    const session = W && W.getNTWrapperSession('nt_1');
    if (!session) throw new Error('QQ 内核还没准备好');
    return session.getFlashTransferService();
}

// 早先生成的封面（内核早已上传完）一小时后清掉
function cleanCovers() {
    try {
        for (const f of fs.readdirSync(COVER_DIR)) {
            const p = path.join(COVER_DIR, f);
            if (Date.now() - fs.statSync(p).mtimeMs > 3600e3) fs.rmSync(p, { force: true });
        }
    } catch {}
}

// 第一张图片缩小后当封面（手机上的闪传卡片显示它）；没有图片就用默认封面
function makeCover(paths) {
    cleanCovers();
    const img = paths.find(p => IMG_RE.test(p));
    if (!img) return '';
    try {
        let im = nativeImage.createFromPath(img);
        if (im.isEmpty()) return '';
        const { width, height } = im.getSize();
        if (Math.max(width, height) > 640) im = im.resize(width >= height ? { width: 640 } : { height: 640 });
        fs.mkdirSync(COVER_DIR, { recursive: true });
        const out = path.join(COVER_DIR, `cover-${Date.now()}.jpg`);
        fs.writeFileSync(out, im.toJPEG(85));
        return out;
    } catch (error) {
        log('生成封面失败', errMsg(error));
        return '';
    }
}

function setName(paths) {
    const base = path.basename(paths[0]);
    return paths.length === 1 ? base : `${base.replace(/\.[^.]+$/, '')} 等 ${paths.length} 个文件`;
}

const segments = text => text ? [{ type: 1, text: { content: text }, mention: null }] : [];
const seq = () => Date.now() % 2147483647;

// 选文件，交给渲染层的对话框；确认后由 confirm() 发送
const pending = new Map();   // id -> {paths, peer}
let nextId = 1;

async function pick(wc, peer, ui) {
    if (!peer || !CHAT_TYPES.has(peer.chatType) || typeof peer.peerUid !== 'string' || !peer.peerUid)
        return ui.toast('发送闪传失败：不知道当前是哪个聊天');
    const win = BrowserWindow.fromWebContents(wc);
    const opts = { title: '选择要用闪传发送的文件', defaultPath: app.getPath('home'), properties: ['openFile', 'multiSelections'] };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths.length) return;
    const paths = res.filePaths;
    const files = paths.map(p => { let size = 0; try { size = fs.statSync(p).size; } catch {} return { name: path.basename(p), size }; });
    let quota = null;
    try {
        const q = await service().getLongTermQuota({});
        const r = q && q.rsp;
        if (r && r.result === 0) quota = { desc: r.desc || '', left: Math.max(0, Number(r.totalSize || 0) - Number(r.usedSize || 0)) };
    } catch (error) { log('查询有效期额度失败', errMsg(error)); }
    const id = nextId++;
    pending.set(id, { paths, peer });
    ui.dialog({ id, name: setName(paths), files, days: DAYS, quota });
}

async function confirm(wc, req, ui) {
    const job = req && pending.get(req.id);
    if (!job) return;
    const name = String(req.name || '').trim().slice(0, 100) || setName(job.paths);
    const days = DAYS.includes(req.days) ? req.days : DAYS[0];
    const text = String(req.announcement || '').trim().slice(0, 500);
    const { paths, peer } = job;
    try {
        const fts = service();
        const cover = makeCover(paths);
        const created = await fts.createFlashTransferUploadTask(Date.now(), {
            scene: 1,
            name,
            uploaders: [],
            permission: { code: 0 },
            coverPath: cover,
            paths,
            excludePaths: [],
            expireLeftTime: 0,
            isNeedDelDeviceInfo: false,
            isNeedDelLocation: false,
            coverOriginalInfos: [{ path: paths[0], thumbnailPath: cover }],
            uploadSceneType: UPLOAD_SCENE_AIO_FILE_SELECTOR,
            detectPrivacyInfoResult: { exists: false, allDetectResults: {} },
            announcement: { announcementSegments: segments(text), modifyTime: '', avatarUrl: '' },
            albumFilePathList: [],
            validitySeconds: days * 86400,   // 新版内核不传会段错误（NapCat 的注释）
        });
        const res = created && created.createFlashTransferResult;
        if (!created || created.result !== 0 || !res || !res.fileSetId)
            throw new Error((created && created.errMsg) || `创建闪传失败（${created && created.result}）`);
        log('已创建闪传', res.shareLink, `${paths.length} 个文件，${days} 天`);
        const sent = await fts.sendFlashTransferMsg({
            fileSetId: res.fileSetId,
            targets: [{ destUid: peer.peerUid, destType: peer.chatType }],
        });
        const st = sent && sent.rsp && sent.rsp.sendStatus && sent.rsp.sendStatus[0];
        if (!sent || sent.errCode !== 0 || (st && st.result !== 0))
            throw new Error((st && st.msg) || (sent && sent.errMsg) || '发送失败');
        pending.delete(req.id);
        ui.result(req.id, true, '');
        ui.toast(`已发送闪传（${paths.length} 个文件），正在后台上传`);
    } catch (error) {
        log('发送闪传失败', errMsg(error));
        ui.result(req.id, false, errMsg(error));   // 对话框不关，可以改了再发
    }
}

function cancel(req) { if (req) pending.delete(req.id); }

// 这个文件集能不能改公告（自己发的）。查不到就当不能。
async function canEdit(fileSetId) {
    try {
        const r = await service().getFileSet({ fileSetId });
        return !!(r && r.result === 0 && r.fileSet && r.fileSet.allowedActionMask);
    } catch { return false; }
}

async function setAnnouncement(fileSetId, text) {
    text = String(text || '').trim().slice(0, 500);
    const r = await service().updateAnnouncement(seq(), {
        fileSetId,
        announcement: { announcementSegments: segments(text), modifyTime: '', avatarUrl: '' },
        isDelete: !text,
    });
    if (!r || r.result !== 0) throw new Error((r && r.errMsg) || `修改公告失败（${r && r.result}）`);
}

module.exports = { install, pick, confirm, cancel, canEdit, setAnnouncement };
