'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

function install() {
    const renderer = fs.readFileSync(path.join(__dirname, 'votepk-renderer.js'), 'utf8');
    app.on('web-contents-created', (_event, contents) => {
        contents.on('dom-ready', () => {
            if (contents.isDestroyed() || !contents.getURL().startsWith('app://./renderer/index.html')) return;
            contents.executeJavaScript(renderer).catch(error => {
                console.warn('[qq-votepk] 卡片注入失败:', error.message);
            });
        });
    });
}

module.exports = { install };
