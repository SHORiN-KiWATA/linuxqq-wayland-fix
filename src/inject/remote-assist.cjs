'use strict';

const { app } = require('electron');
const { appendFileSync, constants, closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync } = require('node:fs');
const { endianness } = require('node:os');
const path = require('node:path');

const REMOTE_PLUGIN_MIME = 'application/x-ppapi-remoteSDK';
const PEPPER_SWITCH = 'register-pepper-plugins';
const CHAT_PAGE = 'app://./renderer/index.html';
const ACTION_TRACE = /^\[qq-remote-assist-trace\] ((request|invite) (call|true|false|undefined|other|error) enabled=(true|false|unknown) connecting=(true|false|unknown) embed=(present|absent))$/;
const NATIVE_TRACE = [
    ['[RemoteControlStore]isMainWindowGlobalUsingRemoting', 'native-global-session-check'],
    ['[RemoteControlStore]askRemoteControlPeer buddy', 'native-request-peer-lookup'],
    ['[RemoteControlStore]invitePeerToRemoteControl buddy', 'native-invite-peer-lookup'],
    ['[RemoteControlStore]receive ntApi onReceiveControlRequest', 'native-incoming-request'],
    ['[RemoteControlStore]remoteControlSwitchOn false', 'native-incoming-disabled'],
];
const ELF_TARGETS = {
    ia32: [1, 3],
    x64: [2, 62],
    arm: [1, 40],
    arm64: [2, 183],
    loong64: [2, 258],
    mipsel: [1, 8],
    mips: [1, 8],
    mips64el: [2, 8],
};

function hasRemotePlugin(plugins) {
    return plugins.split(',').some(entry =>
        entry.split(';').slice(1).some(mime => mime.trim().toLowerCase() === REMOTE_PLUGIN_MIME.toLowerCase()),
    );
}

function linuxPluginPath(filename) {
    if (!path.isAbsolute(filename)) throw new Error('组件路径必须是绝对路径');
    const resolved = realpathSync(filename);
    if (/[,;\r\n]/.test(resolved)) throw new Error('组件路径含有 Pepper 插件列表的分隔符');
    const target = ELF_TARGETS[process.arch];
    if (!target) throw new Error(`当前 QQ 架构 ${process.arch} 暂未适配`);
    const header = Buffer.alloc(20);
    const fd = openSync(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        if (!fstatSync(fd).isFile() || readSync(fd, header, 0, header.length, 0) !== header.length ||
            header.subarray(0, 4).toString('hex') !== '7f454c46') {
            throw new Error('远控组件必须是 Linux ELF 共享库，Windows DLL 无法直接加载');
        }
    } finally {
        closeSync(fd);
    }
    const littleEndian = endianness() === 'LE';
    const readWord = offset => littleEndian ? header.readUInt16LE(offset) : header.readUInt16BE(offset);
    if (header[4] !== target[0] || header[5] !== (littleEndian ? 1 : 2) ||
        readWord(16) !== 3 || readWord(18) !== target[1]) {
        throw new Error('远控组件必须是与当前 QQ 架构匹配的 ELF 共享库');
    }
    return resolved;
}

function registerLinuxPlugin(filename) {
    const commandLine = app.commandLine;
    const originalAppend = commandLine.appendSwitch;
    const plugin = `${linuxPluginPath(filename)};${REMOTE_PLUGIN_MIME}`;
    const withRemotePlugin = value => {
        if (hasRemotePlugin(value)) return value;
        return value ? `${value},${plugin}` : plugin;
    };

    // QQ 在加载原始入口时写入 AVSDK 的注册项。保留原有插件并合并远控项。
    function appendSwitch(name, value) {
        if (name === PEPPER_SWITCH) return originalAppend.call(this, name, withRemotePlugin(value ?? ''));
        return Reflect.apply(originalAppend, this, arguments);
    }
    commandLine.appendSwitch = appendSwitch;
    app.once('ready', () => {
        if (commandLine.appendSwitch === appendSwitch) commandLine.appendSwitch = originalAppend;
    });
    commandLine.appendSwitch(PEPPER_SWITCH, commandLine.getSwitchValue(PEPPER_SWITCH));
}

function traceRemoteAssist(contents, filename) {
    contents.on('console-message', (event, levelOrDetails, legacyMessage) => {
        if (contents.isDestroyed() || !contents.getURL().startsWith('app://./renderer/')) return;
        const message = event?.message ?? levelOrDetails?.message ?? legacyMessage;
        if (typeof message !== 'string') return;
        const stage = ACTION_TRACE.exec(message)?.[1] ??
            NATIVE_TRACE.find(([prefix]) => message.startsWith(prefix))?.[1];
        if (!stage) return;
        try {
            appendFileSync(filename, `${new Date().toISOString()} window=${contents.id} ${stage}\n`, { mode: 0o600 });
        } catch {}
    });
}

function install() {
    const source = readFileSync(path.join(__dirname, 'remote-assist-renderer.js'), 'utf8');
    const plugin = process.env.QQ_REMOTE_ASSIST_PLUGIN;
    const debugLog = process.env.QQ_REMOTE_ASSIST_DEBUG_LOG;
    if (plugin) {
        try {
            registerLinuxPlugin(plugin);
        } catch (error) {
            console.error('[qq-remote-assist] 无法注册 Linux 远控组件', error.message);
        }
    }
    app.on('web-contents-created', (_event, contents) => {
        if (debugLog) traceRemoteAssist(contents, debugLog);
        if (process.env.QQ_REMOTE_ASSIST_TEST_EMBED) console.error('[qq-remote-assist] contents created url=' + (contents.getURL ? contents.getURL() : ''));
        contents.on('dom-ready', () => {
            if (process.env.QQ_REMOTE_ASSIST_TEST_EMBED) console.error('[qq-remote-assist] dom-ready url=' + (contents.isDestroyed() ? 'destroyed' : contents.getURL()));
            if (contents.isDestroyed() || (!process.env.QQ_REMOTE_ASSIST_TEST_EMBED && contents.getURL().split(/[?#]/, 1)[0] !== CHAT_PAGE)) return;
            if (process.env.QQ_REMOTE_ASSIST_TEST_EMBED) console.error('[qq-remote-assist] chat page matched');
            const registered = hasRemotePlugin(app.commandLine.getSwitchValue(PEPPER_SWITCH));
            if (registered && process.env.QQ_REMOTE_ASSIST_TEST_EMBED) {
                const postTest = process.env.QQ_REMOTE_ASSIST_TEST_POST ? '1' : '0';
                contents.executeJavaScript(`(() => {
                    const e = document.createElement('embed');
                    e.type = 'application/x-ppapi-remoteSDK';
                    e.style.cssText = 'width:2px;height:2px;position:fixed;left:-9999px;top:0;';
                    (document.documentElement || document.body).appendChild(e);
                    if (${postTest}) {
                        e.addEventListener('message', ev => {
                            try { window.__qqRaTestResponse = JSON.stringify(ev.data); } catch {}
                        });
                        setTimeout(() => {
                            try { e.postMessage({ cmd: 3, id: 1, param: ['123456'] }); } catch {}
                        }, 500);
                    }
                })()`).then(() => {
                    if (postTest === '1') setTimeout(() => {
                        if (!contents.isDestroyed()) contents.executeJavaScript('window.__qqRaTestResponse || null')
                            .then(v => console.error('[qq-remote-assist] test response=' + v))
                            .catch(() => {});
                    }, 800);
                }).catch(error => console.error('[qq-remote-assist] test embed', error.message));
            }
            contents.executeJavaScript(`(${source})(${registered}, ${Boolean(debugLog)})`).catch(error => {
                console.error('[qq-remote-assist] 入口加载失败', error.message);
            });
        });
    });
}

module.exports = { install };
