// 本地自绘聊天气泡皮肤（主进程部分）：聊天窗口加载时注入 bubbleskin-renderer.js，说明见 docs/气泡皮肤.md。
//
// 环境变量：
//   QQ_BUBBLE_SKIN_DISABLE=1   关闭（与其它模块一致，设为 0 也视为开启）
//   QQ_BUBBLE_SKIN=<皮肤名>     选择皮肤，默认 aurora；可选 aurora / paper / neon
//   QQ_BUBBLE_SKIN_VERBOSE=1   打印调试日志
'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const TAG = '[qq-bubbleskin]';
const RENDERER_PAGE = 'app://./renderer/index.html';

const enabled = name => !!process.env[name] && process.env[name] !== '0';

function install() {
    if (enabled('QQ_BUBBLE_SKIN_DISABLE')) {
        console.log(TAG, '已由 QQ_BUBBLE_SKIN_DISABLE 关闭');
        return;
    }

    const skin = String(process.env.QQ_BUBBLE_SKIN || 'aurora').trim().toLowerCase() || 'aurora';
    const config = { skin, verbose: enabled('QQ_BUBBLE_SKIN_VERBOSE') };

    let renderer;
    try {
        renderer = fs.readFileSync(path.join(__dirname, 'bubbleskin-renderer.js'), 'utf8');
    } catch (error) {
        console.error(TAG, '读取渲染脚本失败:', error && error.stack || error);
        return;
    }

    // 皮肤名和调试开关由主进程透传给渲染层；JSON 里的 < 转义掉，避免配置内容干扰脚本执行。
    const payload = 'window.__qqBubbleSkinConfig=' +
        JSON.stringify(config).replace(/</g, '\\u003c') + ';\n' + renderer;

    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => {
            try {
                if (!wc.isDestroyed() && wc.getURL().startsWith(RENDERER_PAGE))
                    wc.executeJavaScript(payload).catch(error => console.log(TAG, '注入失败:', error && error.message || error));
            } catch (error) {
                console.log(TAG, '注入失败:', error && error.message || error);
            }
        });
    });
    console.log(TAG, '聊天气泡皮肤已加载，皮肤=' + skin);
}

module.exports = { install };
