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
// 点了把当前聊天的 peer 交给主进程；这里弹文件选择框、建任务、发送，结果用小提示告诉渲染层。
'use strict';

const { app, dialog, nativeImage, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TAG = '[qq-flashsend]';
const VALIDITY = 14 * 86400;             // 有效期：14 天（也可 90 / 180 天）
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

async function send(wc, peer, toast) {
    if (!peer || !CHAT_TYPES.has(peer.chatType) || typeof peer.peerUid !== 'string' || !peer.peerUid)
        return toast('发送闪传失败：不知道当前是哪个聊天');
    const win = BrowserWindow.fromWebContents(wc);
    const opts = { title: '选择要用闪传发送的文件', defaultPath: app.getPath('home'), properties: ['openFile', 'multiSelections'] };
    const pick = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (pick.canceled || !pick.filePaths.length) return;
    const paths = pick.filePaths;
    try {
        const fts = service();
        const cover = makeCover(paths);
        const created = await fts.createFlashTransferUploadTask(Date.now(), {
            scene: 1,
            name: setName(paths),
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
            announcement: { announcementSegments: [], modifyTime: '', avatarUrl: '' },
            albumFilePathList: [],
            validitySeconds: VALIDITY,   // 新版内核不传会段错误（NapCat 的注释）
        });
        const res = created && created.createFlashTransferResult;
        if (!created || created.result !== 0 || !res || !res.fileSetId)
            throw new Error((created && created.errMsg) || `创建闪传失败（${created && created.result}）`);
        log('已创建闪传', res.shareLink, `${paths.length} 个文件`);
        const sent = await fts.sendFlashTransferMsg({
            fileSetId: res.fileSetId,
            targets: [{ destUid: peer.peerUid, destType: peer.chatType }],
        });
        const st = sent && sent.rsp && sent.rsp.sendStatus && sent.rsp.sendStatus[0];
        if (!sent || sent.errCode !== 0 || (st && st.result !== 0))
            throw new Error((st && st.msg) || (sent && sent.errMsg) || '发送失败');
        toast(`已发送闪传（${paths.length} 个文件），正在后台上传`);
    } catch (error) {
        log('发送闪传失败', errMsg(error));
        toast('发送闪传失败：' + errMsg(error));
    }
}

module.exports = { install, send };
