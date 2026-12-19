'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getSttConfig, makeWav, transcribe } = require('../src/inject/ptt-stt.cjs');

const pcm = Buffer.alloc(32000);
pcm.writeInt16LE(500, 0);
const wav = makeWav(pcm.toString('base64'));
assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
assert.equal(wav.readUInt32LE(24), 16000);
assert.equal(wav.readUInt16LE(22), 1);
assert.equal(wav.readUInt16LE(34), 16);
assert.equal(wav.readUInt32LE(40), pcm.length);
assert.deepEqual(wav.subarray(44), pcm);
assert.throws(() => makeWav(Buffer.alloc(32000).toString('base64')), /够响/);
assert.throws(() => makeWav('%%%'), /无效/);
assert.throws(() => makeWav(pcm.subarray(0, 31455).toString('base64')), /长度/);
assert.equal(getSttConfig({ QQ_PTT_STT_DISABLE: '1' }), null);
assert.equal(getSttConfig({ QQ_PTT_STT_MODEL: '/nonexistent/stt-model' }), null);

(async () => {
    // 用替身验证进程参数、私有权限、正常和异常路径的录音清理。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-stt-test-'));
    const seen = path.join(root, 'seen');
    const stub = path.join(root, 'whisper-stub');
    try {
        fs.writeFileSync(stub, '#!/usr/bin/env node\n' + [
            "const fs = require('node:fs');",
            "const file = process.argv[process.argv.indexOf('-f') + 1];",
            "fs.writeFileSync(" + JSON.stringify(seen) + ", file);",
            "if ((fs.statSync(file).mode & 511) !== 384 || fs.readFileSync(file, 'ascii').slice(0, 4) !== 'RIFF') process.exit(2);",
            "if (process.argv.includes('fail')) process.exit(1);",
            "console.log(' 明天下午三点开会。 ');",
        ].join('\n'), { mode: 0o700 });
        assert.equal(await transcribe(pcm.toString('base64'), { cli: stub, model: 'model' }), '明天下午三点开会。');
        assert(!fs.existsSync(fs.readFileSync(seen, 'utf8')));
        await assert.rejects(transcribe(pcm.toString('base64'), { cli: stub, model: 'fail' }), /识别失败/);
        assert(!fs.existsSync(fs.readFileSync(seen, 'utf8')));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    console.log('PASS: WAV、静音与非法输入、权限、离线执行、失败后清理');

    if (!process.argv.includes('--live-model')) return;
    const config = getSttConfig();
    assert(config, '未找到本机 whisper-cli/模型');
    const say = spawnSync('espeak-ng', ['-v', 'cmn', '-s', '142', '--stdout',
        '你好，这是测试。我们明天下午三点开会。']);
    assert.equal(say.status, 0, String(say.stderr));
    const convert = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
        '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], { input: say.stdout });
    assert.equal(convert.status, 0, String(convert.stderr));
    const result = await transcribe(convert.stdout.toString('base64'), config);
    assert.match(result, /明天.{0,4}下午.{0,4}三点开[会會]/u);
    console.log('PASS: 真实本机 Whisper 转写合成普通话:', result);
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
