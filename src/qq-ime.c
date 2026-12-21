/*
 * qq-ime：修掉 QQ（Chromium 144）在 niri、sway 下输入法浮窗停在旧位置（#94）。
 *
 * ── 问题 ──
 * 用 fcitx5 时，点进 QQ 输入框、切换输入法，提示浮窗或候选窗会出现在窗口角落或上一次
 * 光标的位置，打出第一个字母后才跳到当前输入框。
 *
 * ── 根因 ──
 * Chromium 144 的 ZwpTextInputV3Impl 把 set_cursor_rectangle / set_surrounding_text /
 * set_content_type 先存着，等 zwp_text_input_v3.done 的 serial 等于自己发过的 commit 次数
 * 才发（DoneSerialEqualsCommitCount）。但协议不要求合成器给每个 commit 都回 done，
 * niri（Smithay）和 sway（wlroots）只在输入法 commit 时才回，所以新光标位置一直扣在 QQ 里。
 * Chromium 上游的修复是不再等 done、直接发送：
 *   0fda7673c51703fe96b419b1bce1dacb7aa0a108
 *   "[Wayland] Send text-input-v3 state without waiting for done"
 * QQ 自带的 144 还没有这个提交，也没有开关。
 *
 * ── 修法 ──
 * 源码里只有 4 处用到这个条件：SendPendingImeData() 开头的提前返回，和它随后调用的
 * SendContentType() / SendCursorRect() / SendSurroundingText() 开头的 CHECK（不满足就崩溃）。
 * 把这 4 个条件跳转改掉，效果就和上游修复一样。QQ 3.2.36-55539 / 55723 里：
 *
 *   SendPendingImeData（qq+0x39fb890）
 *     8b 87 b8 00 00 00   mov  0xb8(%rdi),%eax     commit_count
 *     3b 47 78            cmp  0x78(%rdi),%eax     last_done_serial
 *     74 01               je   +1                  → 改成 eb 01（jmp）
 *     c3                  ret
 *     55 48 89 e5 …       push rbp …
 *     e8 …  e8 …  e8 …    依次调用上面三个 Send*()
 *   每个 Send*()
 *     8b 87 b8 00 00 00 3b 47 78                   同一个比较
 *     0f 85 xx xx xx xx   jne  崩溃桩（cc 0f 0b）  → 改成 6 字节 nop
 *
 * 三个 Send*() 的地址从 call 指令里算出来。两个字段的偏移不写死，只要求 4 处一致。
 * 任何一处对不上（QQ 更新了，或已经带上游修复）就一处都不改，保持 QQ 原样。
 * 只改内存，不动磁盘上的 QQ 文件；只在 QQ 主进程里做。
 *
 * ── 环境变量 ──
 *   QQ_IME_FIX_DISABLE=1   关闭本修复
 */
#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <link.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define LOG(...) do { fprintf(stderr, "[qq-ime] " __VA_ARGS__); fputc('\n', stderr); } while (0)

#if defined(__x86_64__)

/* SendPendingImeData() 从提前返回到第三个 call 为止；-1 表示任意字节 */
static const short pending_sig[] = {
    0x8b, 0x87, -1, -1, 0, 0,            /* mov  commit_count(%rdi),%eax */
    0x3b, 0x47, -1,                      /* cmp  last_done_serial(%rdi),%eax */
    0x74, 0x01, 0xc3,                    /* je +1; ret */
    0x55, 0x48, 0x89, 0xe5, 0x41, 0x57, 0x41, 0x56, 0x53, 0x50, /* push rbp … push rax */
    0x48, 0x89, 0xfb,                    /* mov  %rdi,%rbx */
    0xe8, -1, -1, -1, -1,                /* call SendContentType */
    0x41, 0x89, 0xc6, 0x48, 0x89, 0xdf,  /* mov  %eax,%r14d; mov %rbx,%rdi */
    0xe8, -1, -1, -1, -1,                /* call SendCursorRect */
    0x41, 0x89, 0xc7, 0x48, 0x89, 0xdf,  /* mov  %eax,%r15d; mov %rbx,%rdi */
    0xe8, -1, -1, -1, -1,                /* call SendSurroundingText */
    0x84, 0xc0,                          /* test %al,%al */
};
#define SIG_LEN (sizeof pending_sig / sizeof *pending_sig)
#define CMP_LEN 9                        /* 开头的 mov + cmp */
#define JE_OFF 9
static const size_t call_off[3] = { 25, 36, 47 };
/* 特征里连续的固定字节，先用它快速定位（je +1; ret; push rbp …） */
#define ANCHOR_OFF 9
#define ANCHOR_LEN 16

static const unsigned char jne_op[] = { 0x0f, 0x85 };
static const unsigned char crash_stub[] = { 0xcc, 0x0f, 0x0b };
static const unsigned char nop6[] = { 0x66, 0x0f, 0x1f, 0x44, 0x00, 0x00 };

struct scan {
    uintptr_t base;
    unsigned char *seg;
    size_t len;
    unsigned char *pending;   /* SendPendingImeData */
    unsigned char *send[3];   /* 三个 Send*() */
    int found;
};

static int32_t rel32(const unsigned char *p)
{
    int32_t v;
    memcpy(&v, p, 4);
    return v;
}

/* p + off + n 落在代码段里时返回 p + off，否则返回 NULL */
static unsigned char *in_seg(const struct scan *s, const unsigned char *p, int64_t off, size_t n)
{
    int64_t at = (p - s->seg) + off;
    return at >= 0 && (uint64_t)at + n <= s->len ? s->seg + at : NULL;
}

static int check_candidate(struct scan *s, unsigned char *fn, unsigned char *send[3])
{
    for (size_t i = 0; i < SIG_LEN; i++)
        if (pending_sig[i] >= 0 && fn[i] != pending_sig[i])
            return 0;
    for (int i = 0; i < 3; i++) {
        unsigned char *call = fn + call_off[i];
        unsigned char *f = in_seg(s, call, 5 + (int64_t)rel32(call + 1), CMP_LEN + 6);
        /* 开头必须是同一个比较，后面是跳到崩溃桩的 jne */
        if (!f || memcmp(f, fn, CMP_LEN) || memcmp(f + CMP_LEN, jne_op, sizeof jne_op))
            return 0;
        unsigned char *crash = in_seg(s, f, CMP_LEN + 6 + (int64_t)rel32(f + CMP_LEN + 2),
                                      sizeof crash_stub);
        if (!crash || memcmp(crash, crash_stub, sizeof crash_stub))
            return 0;
        send[i] = f;
    }
    return send[0] != send[1] && send[1] != send[2] && send[0] != send[2];
}

static int scan_main(struct dl_phdr_info *info, size_t size, void *data)
{
    struct scan *s = data;
    unsigned char anchor[ANCHOR_LEN];

    (void)size;
    for (size_t i = 0; i < ANCHOR_LEN; i++)
        anchor[i] = (unsigned char)pending_sig[ANCHOR_OFF + i];

    s->base = info->dlpi_addr;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
        if (ph->p_type != PT_LOAD || !(ph->p_flags & PF_X) || ph->p_filesz < SIG_LEN)
            continue;
        s->seg = (unsigned char *)(info->dlpi_addr + ph->p_vaddr);
        s->len = ph->p_filesz;
        unsigned char *p = s->seg + ANCHOR_OFF;
        unsigned char *end = s->seg + s->len - (SIG_LEN - ANCHOR_OFF);
        while (p < end && (p = memmem(p, end - p + ANCHOR_LEN, anchor, ANCHOR_LEN))) {
            unsigned char *send[3];
            if (p <= end && check_candidate(s, p - ANCHOR_OFF, send)) {
                s->pending = p - ANCHOR_OFF;
                memcpy(s->send, send, sizeof send);
                s->found++;
            }
            p++;
        }
    }
    return 1; /* 第一项就是主程序，不看其它库 */
}

static int set_prot(unsigned char *p, size_t n, int prot)
{
    uintptr_t pg = (uintptr_t)sysconf(_SC_PAGESIZE);
    uintptr_t start = (uintptr_t)p & ~(pg - 1);
    return mprotect((void *)start, (uintptr_t)p + n - start, prot);
}

/* 只在 QQ 主进程（浏览器进程）里做：输入法协议只有它在用；子进程的命令行带 --type=。 */
static int is_qq_main_process(void)
{
    char exe[PATH_MAX], cmd[4096];
    ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);

    if (n <= 0)
        return 0;
    exe[n] = '\0';
    const char *base = strrchr(exe, '/');
    if (!base || (strcmp(base + 1, "qq") && strcmp(base + 1, ".qq-wrapped")))
        return 0;

    int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return 0;
    n = read(fd, cmd, sizeof cmd - 1);
    close(fd);
    if (n <= 0)
        return 0;
    cmd[n] = '\0';
    for (const char *a = cmd; a < cmd + n; a += strlen(a) + 1)
        if (!strncmp(a, "--type=", 7))
            return 0;
    return 1;
}

__attribute__((constructor))
static void ime_fix_init(void)
{
    const char *v = getenv("QQ_IME_FIX_DISABLE");
    struct scan s = { 0 };

    if ((v && *v && strcmp(v, "0")) || !is_qq_main_process())
        return;

    dl_iterate_phdr(scan_main, &s);
    if (s.found != 1) {
        LOG("text-input check found %d times, not patching (QQ changed?)", s.found);
        return;
    }

    /* 先把 4 处都改成可写，全部成功才动手，不留改了一半的状态 */
    const int rwx = PROT_READ | PROT_WRITE | PROT_EXEC, rx = PROT_READ | PROT_EXEC;
    unsigned char *site[4] = { s.send[0] + CMP_LEN, s.send[1] + CMP_LEN, s.send[2] + CMP_LEN,
                               s.pending + JE_OFF };
    int ok = 1;
    for (int i = 0; i < 4; i++)
        if (set_prot(site[i], sizeof nop6, rwx)) {
            LOG("mprotect failed: %s", strerror(errno));
            ok = 0;
            break;
        }
    if (ok) {
        for (int i = 0; i < 3; i++)
            memcpy(site[i], nop6, sizeof nop6);
        *site[3] = 0xeb;
    }
    for (int i = 0; i < 4; i++)
        set_prot(site[i], sizeof nop6, rx);
    if (ok)
        LOG("cursor position is sent without waiting for done (patched at qq+%#lx)",
            (unsigned long)((uintptr_t)s.pending - s.base));
}
#endif
