/*
 * qq-inject：让 QQ 主进程先加载本项目的 JS 入口，再照常启动 QQ。
 *
 * QQ 的界面逻辑在加密的 application.asar 里，打包版 Electron 又不认
 * NODE_OPTIONS=--require，没有别的官方入口能在 QQ 主进程里跑我们的代码。
 * Electron 启动时会读 resources/app/package.json 的 "main" 决定入口脚本，
 * 这里拦截主进程对这个文件的 open，返回一份只改了 "main" 的内存副本（memfd），
 * 让它指向 QQ_WAYLAND_FIX_INJECT（本项目的入口，如 inject/main.cjs）；
 * 原来的 main 绝对路径放进 QQ_WAYLAND_FIX_INJECT_MAIN，入口脚本最后 require 它。
 * 磁盘上的 QQ 文件不动，也不需要挂载命名空间或沙盒。
 *
 * 只在 QQ 主进程（可执行文件叫 qq、命令行没有 --type=）里生效；
 * QQ_WAYLAND_FIX_INJECT 没设就什么都不做。
 *
 * ── 环境变量 ──
 *   QQ_WAYLAND_FIX_INJECT       入口脚本的绝对路径（启动器设置）
 *   QQ_WAYLAND_FIX_INJECT_MAIN  （本库设置）QQ 原来的入口脚本绝对路径
 */
#define _GNU_SOURCE
/* 本文件要定义 open/open64 等同名函数：关掉会把它们改名或换成内联包装的宏 */
#undef _FILE_OFFSET_BITS
#undef _FORTIFY_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define LOG(...) do { fprintf(stderr, "[qq-inject] " __VA_ARGS__); fputc('\n', stderr); } while (0)

#define PKG_SUFFIX "/resources/app/package.json"

static const char *entry;  /* QQ_WAYLAND_FIX_INJECT；NULL 表示不注入 */
static int is_main_process;

__attribute__((constructor))
static void qq_inject_init(void)
{
    const char *v = getenv("QQ_WAYLAND_FIX_INJECT");
    if (!v || v[0] != '/' || strchr(v, '"') || strchr(v, '\\'))
        return;

    /* Chromium 的子进程（--type=renderer/gpu-process/utility…）不读 package.json，也不该改 */
    char cmd[4096];
    int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return;
    ssize_t n = read(fd, cmd, sizeof cmd - 1);
    close(fd);
    if (n <= 0)
        return;
    for (ssize_t i = 0; i < n; i++)
        if (cmd[i] == '\0')
            cmd[i] = ' ';
    cmd[n] = '\0';
    if (strstr(cmd, "--type="))
        return;
    /* 只认 QQ 本体（安装版 /opt/QQ/qq、AppImage 里的 …/qq）：QQ 打开的其它 Electron 程序
     * 可能继承 LD_PRELOAD，不能改它们的入口。Nix 用 makeWrapper 包装时叫 .qq-wrapped */
    char exe[PATH_MAX];
    ssize_t el = readlink("/proc/self/exe", exe, sizeof exe - 1);
    if (el <= 0)
        return;
    exe[el] = '\0';
    const char *base = strrchr(exe, '/');
    if (!base || (strcmp(base + 1, "qq") != 0 && strcmp(base + 1, ".qq-wrapped") != 0))
        return;
    /* 复制一份：Chromium 设置进程标题时会覆盖原 environ 所在的内存 */
    entry = strdup(v);
    is_main_process = entry != NULL;
}

static int is_package_json(const char *path, int flags)
{
    if (!entry || !path || path[0] != '/' || (flags & O_ACCMODE) != O_RDONLY)
        return 0;
    size_t n = strlen(path), s = sizeof(PKG_SUFFIX) - 1;
    return n > s && !strcmp(path + n - s, PKG_SUFFIX);
}

/* 从 from 目录到 to 的相对路径（两者都是绝对路径；Electron 用 path.join 拼 main）。 */
static int relative_path(const char *from_dir, const char *to, char *out, size_t outlen)
{
    size_t depth = 0;
    for (const char *p = from_dir; *p; p++)
        if (*p == '/' && p[1] && p[1] != '/')
            depth++;
    size_t used = 0;
    out[0] = '\0';
    for (size_t i = 0; i < depth; i++) {
        int w = snprintf(out + used, outlen - used, "../");
        if (w < 0 || (size_t)w >= outlen - used)
            return -1;
        used += (size_t)w;
    }
    int w = snprintf(out + used, outlen - used, "%s", to + 1);
    return (w < 0 || (size_t)w >= outlen - used) ? -1 : 0;
}

/* 读真正的 package.json，改掉 "main"，放进 memfd 返回；失败返回 -1（调用方照常打开原文件）。 */
static int patched_package_json(const char *path, int flags,
                                 int (*real_open)(const char *, int, ...))
{
    int src = real_open(path, O_RDONLY | O_CLOEXEC);
    if (src < 0)
        return -1;
    struct stat st;
    char *buf = NULL;
    int out = -1;
    if (fstat(src, &st) < 0 || st.st_size <= 0 || st.st_size > (1 << 20))
        goto done;
    buf = malloc((size_t)st.st_size + 1);
    if (!buf || read(src, buf, (size_t)st.st_size) != st.st_size)
        goto done;
    buf[st.st_size] = '\0';

    /* "main" : "<值>" —— 定位值的起止 */
    char *k = strstr(buf, "\"main\"");
    if (!k)
        goto done;
    char *p = k + 6;
    while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')
        p++;
    if (*p++ != ':')
        goto done;
    while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')
        p++;
    if (*p != '"')
        goto done;
    char *vstart = ++p;
    char *vend = strchr(vstart, '"');
    if (!vend || memchr(vstart, '\\', (size_t)(vend - vstart)))
        goto done;

    /* 原 main 的绝对路径交给入口脚本 */
    char dir[PATH_MAX], orig[PATH_MAX], rel[PATH_MAX];
    size_t dlen = strlen(path) - (sizeof("/package.json") - 1);
    if (dlen >= sizeof dir)
        goto done;
    memcpy(dir, path, dlen);
    dir[dlen] = '\0';
    if (snprintf(orig, sizeof orig, "%s/%.*s", dir, (int)(vend - vstart), vstart) >= (int)sizeof orig)
        goto done;
    if (relative_path(dir, entry, rel, sizeof rel) < 0)
        goto done;

    out = memfd_create("package.json", (flags & O_CLOEXEC) ? MFD_CLOEXEC : 0);
    if (out < 0)
        goto done;
    size_t head = (size_t)(vstart - buf), rl = strlen(rel), tail = strlen(vend);
    if (write(out, buf, head) != (ssize_t)head || write(out, rel, rl) != (ssize_t)rl ||
        write(out, vend, tail) != (ssize_t)tail || lseek(out, 0, SEEK_SET) != 0) {
        close(out);
        out = -1;
        goto done;
    }
    setenv("QQ_WAYLAND_FIX_INJECT_MAIN", orig, 1);
    static int logged;
    if (!logged++)
        LOG("QQ starts through %s (original entry %s)", entry, orig);
done:
    free(buf);
    close(src);
    return out;
}

/* ---------------- open 系列 ---------------- */

typedef int (*open_fn)(const char *, int, ...);
typedef int (*openat_fn)(int, const char *, int, ...);
typedef int (*open2_fn)(const char *, int);
typedef int (*openat2_fn)(int, const char *, int);

#define OPEN_MODE(flags, mode)                                          \
    do {                                                                \
        if ((flags) & O_CREAT || ((flags) & O_TMPFILE) == O_TMPFILE) {  \
            va_list ap;                                                 \
            va_start(ap, flags);                                        \
            mode = va_arg(ap, mode_t);                                  \
            va_end(ap);                                                 \
        }                                                               \
    } while (0)

#define REAL(name, type)                                                \
    static type real_##name;                                            \
    if (!real_##name)                                                   \
        real_##name = (type)dlsym(RTLD_NEXT, #name)

static open_fn real_open_any(void)
{
    REAL(open, open_fn);
    return real_open;
}

static int try_patch(const char *path, int flags)
{
    if (!is_main_process || !is_package_json(path, flags))
        return -1;
    int saved = errno;
    int fd = patched_package_json(path, flags, real_open_any());
    errno = saved;
    return fd;
}

int open(const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(open, open_fn);
    return real_open(path, flags, mode);
}

int open64(const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(open64, open_fn);
    return real_open64(path, flags, mode);
}

int openat(int dirfd, const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(openat, openat_fn);
    return real_openat(dirfd, path, flags, mode);
}

int openat64(int dirfd, const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(openat64, openat_fn);
    return real_openat64(dirfd, path, flags, mode);
}

int __open_2(const char *path, int flags)
{
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(__open_2, open2_fn);
    return real___open_2(path, flags);
}

int __open64_2(const char *path, int flags)
{
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(__open64_2, open2_fn);
    return real___open64_2(path, flags);
}

int __openat_2(int dirfd, const char *path, int flags)
{
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(__openat_2, openat2_fn);
    return real___openat_2(dirfd, path, flags);
}

int __openat64_2(int dirfd, const char *path, int flags)
{
    int fd = try_patch(path, flags);
    if (fd >= 0)
        return fd;
    REAL(__openat64_2, openat2_fn);
    return real___openat64_2(dirfd, path, flags);
}
