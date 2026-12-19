// 只识别本机录音；不调用 QQ 的消息接口或网络服务。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const SAMPLE_RATE = 16000;
const MAX_BYTES = SAMPLE_RATE * 2 * 61;
const MIN_BYTES = SAMPLE_RATE * 2 * 0.35;

function getSttConfig(env = process.env) {
    if (env.QQ_PTT_STT_DISABLE && env.QQ_PTT_STT_DISABLE !== '0') return null;
    const model = path.resolve(env.QQ_PTT_STT_MODEL ||
        path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
            'whisper', 'models', 'ggml-small-q5_1.bin'));
    const cli = path.isAbsolute(env.QQ_PTT_STT_CLI || '') ? env.QQ_PTT_STT_CLI : '/usr/bin/whisper-cli';
    try {
        if (!fs.statSync(model).isFile() || !fs.statSync(cli).isFile()) return null;
        fs.accessSync(model, fs.constants.R_OK);
        fs.accessSync(cli, fs.constants.X_OK);
    } catch { return null; }
    return { model, cli };
}

function makeWav(base64) {
    if (typeof base64 !== 'string' || base64.length > Math.ceil(MAX_BYTES / 3) * 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('录音数据无效');
    const pcm = Buffer.from(base64, 'base64');
    if (pcm.length % 2 || pcm.length < MIN_BYTES || pcm.length > MAX_BYTES)
        throw new Error('录音长度超出范围');
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
    if (peak < 128) throw new Error('没有检测到足够响的声音');

    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + pcm.length, 4);
    head.write('WAVEfmt ', 8);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);  // PCM
    head.writeUInt16LE(1, 22);  // 单声道
    head.writeUInt32LE(SAMPLE_RATE, 24);
    head.writeUInt32LE(SAMPLE_RATE * 2, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write('data', 36);
    head.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([head, pcm]);
}

async function transcribe(base64, config) {
    const wav = makeWav(base64);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qq-ptt-stt-'));
    const input = path.join(dir, 'speech.wav');
    try {
        await fs.promises.writeFile(input, wav, { mode: 0o600, flag: 'wx' });
        const env = { ...process.env, NO_COLOR: '1' };
        delete env.LD_PRELOAD;
        const stdout = await new Promise((resolve, reject) => {
            execFile(config.cli, ['-m', config.model, '-f', input, '-l', 'zh',
                '-t', '4', '-ng', '-nt', '-np', '--prompt', '以下是普通话的简体中文转写。'],
            { env, timeout: 90000, maxBuffer: 256 * 1024 }, (error, output) => {
                if (error) reject(new Error(error.killed ? '本机识别超时' : '本机 Whisper 识别失败'));
                else resolve(output);
            });
        });
        return stdout.replace(/\s+/g, ' ').trim().slice(0, 8000);
    } finally {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

module.exports = { getSttConfig, makeWav, transcribe };
