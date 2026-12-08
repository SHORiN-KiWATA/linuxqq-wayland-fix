const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');

const rate = 24000;
const maxBytes = 2 * 1024 * 1024;

async function decodePtt(input) {
    const { decode } = require('./vendor/index.cjs');
    const start = input[0] === 2 ? 1 : 0;
    if (input.length > maxBytes || input.toString('ascii', start, start + 9) !== '#!SILK_V3')
        throw new Error('无法识别这条语音的格式');
    // QQ stores one length-prefixed SILK packet per frame.
    let frames = 0;
    for (let i = start + 9; i < input.length;) {
        if (i + 2 > input.length) throw new Error('语音文件不完整');
        const size = input.readUInt16LE(i);
        i += 2;
        if (size === 0xffff && i === input.length) break;
        if (!size || size > 5120 || i + size > input.length || ++frames > 15000)
            throw new Error('语音文件损坏或过长');
        i += size;
    }
    if (!frames) throw new Error('语音文件为空');
    const pcm = (await decode(input, rate)).data;
    if (!pcm.length) throw new Error('语音解码失败');
    const wav = Buffer.alloc(44 + pcm.length);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(pcm.length, 40);
    wav.set(pcm, 44);
    return wav;
}

async function readPtt(root, filename) {
    // Only QQ's original PTT cache can be used by the chat renderer.
    const base = await fs.realpath(root);
    const local = await fs.realpath(filename);
    if (!/^nt_qq_[\w-]+\/nt_data\/Ptt\/\d{4}-\d{2}\/Ori\/[a-f\d]{32}\.(amr|silk)$/i.test(path.relative(base, local)))
        throw new Error('语音路径不属于 QQ 缓存');
    const file = await fs.open(local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw new Error('语音文件大小异常');
        const data = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < data.length) {
            const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
            if (!bytesRead) throw new Error('语音文件不完整');
            offset += bytesRead;
        }
        return data;
    } finally {
        await file.close();
    }
}

module.exports = { decodePtt, readPtt };
