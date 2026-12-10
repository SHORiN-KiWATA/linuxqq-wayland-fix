// QQ 主进程的入口（由 libqq-inject.so 改 package.json 的 main 指过来）。
// 先装上本项目的 JS 修复，再加载 QQ 原来的入口。修复出任何错都不能挡住 QQ 启动。
'use strict';

const original = process.env.QQ_WAYLAND_FIX_INJECT_MAIN;
delete process.env.QQ_WAYLAND_FIX_INJECT_MAIN;

const off = name => !!process.env[name] && process.env[name] !== '0';

if (!off('QQ_PTT_FIX_DISABLE')) {
    try {
        require('./ptt.cjs').install();
    } catch (error) {
        console.error('[qq-inject] 语音播放修复加载失败:', error && error.stack || error);
    }
}

try {
    require('./flashcard.cjs').install();
} catch (error) {
    console.error('[qq-inject] 闪传卡片修复加载失败:', error && error.stack || error);
}

try {
    require('./filethumb.cjs').install();
} catch (error) {
    console.error('[qq-inject] 图片文件预览加载失败:', error && error.stack || error);
}

try {
    require('./linkcard.cjs').install();
} catch (error) {
    console.error('[qq-inject] 链接卡片加载失败:', error && error.stack || error);
}

try {
    require('./bubblemarket.cjs').install();
} catch (error) {
    console.error('[qq-inject] 气泡商城加载失败:', error && error.stack || error);
}

try {
    // 气泡商城已经接管气泡皮肤；旧的 bubbleskin 只在没有商城时兜底
    if (!require('node:fs').existsSync(require('node:path').join(__dirname, 'bubblemarket.cjs')))
        require('./bubbleskin.cjs').install();
} catch (error) {
    console.error('[qq-inject] 聊天气泡皮肤加载失败:', error && error.stack || error);
}

require(original);
