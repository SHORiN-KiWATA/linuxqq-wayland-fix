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
    if (!off('QQ_PTT_SEND_DISABLE')) {
        try {
            require('./pttsend.cjs').install();
        } catch (error) {
            console.error('[qq-inject] 语音发送功能加载失败:', error && error.stack || error);
        }
    }
}

try {
    require('./hotupdate.cjs').install();
} catch (error) {
    console.error('[qq-inject] 屏蔽热更新加载失败:', error && error.stack || error);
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
    console.error('[qq-inject] 链接预览卡片加载失败:', error && error.stack || error);
}

try {
    require('./kickblock.cjs').install();
} catch (error) {
    console.error('[qq-inject] 群成员移出并拉黑菜单加载失败:', error && error.stack || error);
}

try {
    require('./hovertime.cjs').install();
} catch (error) {
    console.error('[qq-inject] 悬停显示发送时间加载失败:', error && error.stack || error);
}

try {
    require('./noticeactor.cjs').install();
} catch (error) {
    console.error('[qq-inject] 群通知显示处理人加载失败:', error && error.stack || error);
}

try {
    require('./translate.cjs').install();
} catch (error) {
    console.error('[qq-inject] 聊天翻译加载失败:', error && error.stack || error);
}

try {
    require('./multiremove.cjs').install();
} catch (error) {
    console.error('[qq-inject] 会话列表多选移除加载失败:', error && error.stack || error);
}

try {
    require('./winresize.cjs').install();
} catch (error) {
    console.error('[qq-inject] 内置浏览器窗口尺寸修复加载失败:', error && error.stack || error);
}

try {
    require('./sharebar.cjs').install();
} catch (error) {
    console.error('[qq-inject] 屏幕共享工具栏开窗尺寸修复加载失败:', error && error.stack || error);
}

try {
    require('./profilecard.cjs').install();
} catch (error) {
    console.error('[qq-inject] 资料卡弹出位置修复加载失败:', error && error.stack || error);
}

try {
    require('./themesync.cjs').install();
} catch (error) {
    console.error('[qq-inject] 深浅色跟随系统加载失败:', error && error.stack || error);
}

require(original);
