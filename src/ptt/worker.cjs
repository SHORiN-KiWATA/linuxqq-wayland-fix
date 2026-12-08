const { parentPort, workerData } = require('node:worker_threads');
const { decodePtt, readPtt } = require('./decoder.cjs');

async function run() {
    const input = await readPtt(workerData.root, workerData.filename);
    const wav = await decodePtt(input);
    parentPort.postMessage({ wav: wav.buffer }, [wav.buffer]);
}

run().catch(error => parentPort.postMessage({
    error: error.code === 'ENOENT' ? '语音尚未下载或缓存已清除' : '语音文件无法读取或解码',
}));
