/*
 * qq-ptt-decode：把 QQ 的 SILK 语音消息解码成 WAV，用的是 QQ 自带的解码器。
 *
 *   qq-ptt-decode <libAVSDKPlugin.so> <输入语音> <输出.wav>
 *   成功时在标准输出打印时长（毫秒），退出码 0。
 *
 * QQ 的语音缓存（nt_data/Ptt/…/Ori/ 下的 .amr 文件）大多是 SILK v3：可选的 1 字节前缀
 * （0x02 / 0x03），"#!SILK_V3"，然后是一串「2 字节小端长度 + 一帧数据」，
 * 以 0xFFFF 或文件末尾结束。QQ 音视频 SDK（avsdk/libAVSDKPlugin.so）里带着
 * Skype SILK SDK 1.0.9 的解码接口（SKP_Silk_SDK_*），这里直接 dlopen 它来解码，
 * 不另带第三方解码器。
 *
 * libAVSDKPlugin.so 依赖 QQ 的崩溃上报库 libbugly.so，后者又要 QQ 主程序里的
 * gnutls、psl 等一大批符号，单独加载会失败。libAVSDKPlugin.so 从 bugly 只用了
 * InitBuglyManager，所以本程序自己带 SONAME「libbugly.so」并导出这个函数：
 * 动态链接器发现同名库已经加载，就不会再去找 QQ 的那个。
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define SAMPLE_RATE 24000
#define MAX_INPUT (8 << 20)      /* 8 MB：QQ 语音最长 5 分钟左右，远小于此 */
#define MAX_FRAME_BYTES 5120
#define MAX_SAMPLES_PER_FRAME (SAMPLE_RATE / 1000 * 20 * 5) /* 一包最多 5 帧 × 20ms */

/* Skype SILK SDK 1.0.9 的 SKP_SILK_SDK_DecControlStruct */
struct silk_dec_control {
    int32_t API_sampleRate;
    int frameSize;
    int framesPerPacket;
    int moreInternalDecoderFrames;
    int inBandFECOffset;
};

/* 顶替 QQ 的 libbugly.so（见文件头） */
__attribute__((visibility("default"))) int InitBuglyManager(void)
{
    return 0;
}

static void put_le16(uint8_t *p, uint32_t v)
{
    p[0] = v & 0xff;
    p[1] = (v >> 8) & 0xff;
}

static void put_le32(uint8_t *p, uint32_t v)
{
    put_le16(p, v & 0xffff);
    put_le16(p + 2, v >> 16);
}

static uint8_t *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return NULL;
    uint8_t *buf = malloc(MAX_INPUT);
    size_t n = buf ? fread(buf, 1, MAX_INPUT, f) : 0;
    int too_big = buf && n == MAX_INPUT && fgetc(f) != EOF;
    fclose(f);
    if (!buf || too_big || n == 0) {
        free(buf);
        return NULL;
    }
    *len = n;
    return buf;
}

int main(int argc, char **argv)
{
    if (argc != 4) {
        fprintf(stderr, "usage: %s <libAVSDKPlugin.so> <input> <output.wav>\n", argv[0]);
        return 2;
    }

    size_t len;
    uint8_t *in = read_file(argv[2], &len);
    if (!in) {
        fprintf(stderr, "qq-ptt-decode: cannot read %s\n", argv[2]);
        return 1;
    }
    size_t off = (len > 0 && in[0] != '#') ? 1 : 0;
    if (len < off + 9 || memcmp(in + off, "#!SILK_V3", 9) != 0) {
        fprintf(stderr, "qq-ptt-decode: not a SILK v3 file\n");
        return 1;
    }
    off += 9;

    void *lib = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!lib) {
        fprintf(stderr, "qq-ptt-decode: %s\n", dlerror());
        return 1;
    }
    int (*get_size)(int32_t *) = (int (*)(int32_t *))dlsym(lib, "SKP_Silk_SDK_Get_Decoder_Size");
    int (*init)(void *) = (int (*)(void *))dlsym(lib, "SKP_Silk_SDK_InitDecoder");
    int (*decode)(void *, struct silk_dec_control *, int, const uint8_t *, int, int16_t *, int16_t *) =
        (int (*)(void *, struct silk_dec_control *, int, const uint8_t *, int, int16_t *, int16_t *))
            dlsym(lib, "SKP_Silk_SDK_Decode");
    if (!get_size || !init || !decode) {
        fprintf(stderr, "qq-ptt-decode: SILK decoder not found in %s\n", argv[1]);
        return 1;
    }

    int32_t state_size = 0;
    if (get_size(&state_size) != 0 || state_size <= 0 || state_size > (1 << 20)) {
        fprintf(stderr, "qq-ptt-decode: bad decoder size\n");
        return 1;
    }
    void *state = calloc(1, (size_t)state_size);
    if (!state || init(state) != 0) {
        fprintf(stderr, "qq-ptt-decode: cannot init decoder\n");
        return 1;
    }

    /* 先数帧，按 20ms/帧 预留输出空间 */
    size_t frames = 0;
    for (size_t p = off; p + 2 <= len;) {
        size_t n = in[p] | (in[p + 1] << 8);
        p += 2;
        if (n == 0xffff || n > MAX_FRAME_BYTES || p + n > len)
            break;
        p += n;
        frames++;
    }
    if (!frames) {
        fprintf(stderr, "qq-ptt-decode: no audio frames\n");
        return 1;
    }
    size_t cap = (frames + 1) * MAX_SAMPLES_PER_FRAME;
    int16_t *pcm = malloc(cap * sizeof *pcm);
    if (!pcm)
        return 1;

    struct silk_dec_control ctl = { SAMPLE_RATE, 0, 0, 0, 0 };
    size_t total = 0;
    for (size_t p = off; p + 2 <= len;) {
        size_t n = in[p] | (in[p + 1] << 8);
        p += 2;
        if (n == 0xffff || n > MAX_FRAME_BYTES || p + n > len)
            break;
        do {
            int16_t got = 0;
            if (total + MAX_SAMPLES_PER_FRAME > cap)
                break;
            if (decode(state, &ctl, 0, in + p, (int)n, pcm + total, &got) != 0)
                break; /* 坏帧：跳过 */
            if (got > 0)
                total += (size_t)got;
        } while (ctl.moreInternalDecoderFrames);
        p += n;
    }
    if (!total) {
        fprintf(stderr, "qq-ptt-decode: decoding produced no audio\n");
        return 1;
    }

    /* 写到临时文件再改名，读的一方不会看到半个文件 */
    char tmp[4096];
    if (snprintf(tmp, sizeof tmp, "%s.tmp.%ld", argv[3], (long)getpid()) >= (int)sizeof tmp)
        return 1;
    FILE *out = fopen(tmp, "wb");
    if (!out) {
        fprintf(stderr, "qq-ptt-decode: cannot write %s: %s\n", tmp, strerror(errno));
        return 1;
    }
    uint32_t data_bytes = (uint32_t)(total * 2);
    uint8_t h[44];
    memcpy(h, "RIFF", 4);
    put_le32(h + 4, 36 + data_bytes);
    memcpy(h + 8, "WAVEfmt ", 8);
    put_le32(h + 16, 16);
    put_le16(h + 20, 1);               /* PCM */
    put_le16(h + 22, 1);               /* 单声道 */
    put_le32(h + 24, SAMPLE_RATE);
    put_le32(h + 28, SAMPLE_RATE * 2);
    put_le16(h + 32, 2);
    put_le16(h + 34, 16);
    memcpy(h + 36, "data", 4);
    put_le32(h + 40, data_bytes);
    /* WAV 是小端，x86/arm 上 int16 本身也是小端 */
    int ok = fwrite(h, 1, sizeof h, out) == sizeof h &&
             fwrite(pcm, 2, total, out) == total;
    ok = (fclose(out) == 0) && ok;
    if (!ok || rename(tmp, argv[3]) != 0) {
        unlink(tmp);
        fprintf(stderr, "qq-ptt-decode: cannot write %s\n", argv[3]);
        return 1;
    }
    printf("%zu\n", total * 1000 / SAMPLE_RATE);
    return 0;
}
