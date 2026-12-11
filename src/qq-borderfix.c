/*
 * qq-borderfix：修掉 QQ 在 Wayland 下的两个窗口问题。
 *
 * ── 问题 1：共享时的「屏幕共享」全屏边框窗口 ──
 * Wayland 下发起屏幕共享后，QQ 会显示一个标题为「屏幕共享」的全屏边框窗口。
 * 它是 QQ 原生代码（标题串在 wrapper.node 里）通过 Chromium/Ozone 建的
 * Wayland toplevel：
 *   - Electron 的 BrowserWindow / BaseWindow API 看不到它；
 *   - QQ 的 Chromium 静态链接了自带 Wayland client（qq 二进制既没有对系统
 *     libwayland 的符号引用，也没有 NEEDED），符号级 LD_PRELOAD 拦不到。
 * 所以本库退到 socket 层：拦 libc 的 sendmsg，解析出站的 Wayland 线协议，
 * 把这条 surface 的 wl_surface.attach(buffer) 原地改写成 attach(NULL)，
 * 让它永远不映射；其它窗口一律不碰。
 * 注意（KWin 的 explicit sync）：KWin 6.x 上 Chromium 会走
 * wp_linux_drm_syncobj_v1，同一个 commit 里还给 surface 设 acquire/release
 * point；只摘 buffer 会让 KWin 报「explicit sync is used, but no buffer is
 * attached」协议错误并断开连接（QQ 随之崩溃）。这两条消息也会被原地改写成
 * 同长度的 attach(NULL)（见 IF_SYNCOBJ_SURFACE）。
 *
 * ── 问题 2：截图覆盖层在平铺合成器里被当普通窗口 ──
 * 截图窗口是 Electron 的 Wayland toplevel（app_id "QQ"、标题为空、尺寸为
 * 屏幕大小）。这里在协议层替它补一条 xdg_toplevel.set_title("QQ 截图")
 * 和一条 xdg_toplevel.set_fullscreen，前者方便合成器窗口规则匹配，后者
 * 让合成器把它精确铺满当前输出。
 *
 * ── 问题 3：QQ 的提示条（如「正在使用…作为您的麦克风」）──
 * 这类提示是 app_id "QQ"、标题「提示」的宽扁小窗口（实测 1200x64）。
 * 这里在协议层把它的绘制缓冲摘掉，已经映射出来的再补一条 attach(NULL)。
 * 尺寸限制（高 ≤128、宽 ≥400）避免误伤同名的正常对话框。
 *
 * ── 问题 4：HEVC 视频在「视频播放器」里黑屏 ──
 * QQ 内置 Chromium 没编进 VA-API，自带 libffmpeg 也没有 HEVC 解码器，
 * HEVC（H.265，手机常见）视频只有黑屏（X11 下也一样，是 QQ 本身的限制）。
 * 这里认出 app_id "QQ"、标题「视频播放器」的窗口，配合 open 系列拦截记下的
 * 视频路径，按编码判断 QQ 播不了的，改用 xdg-open 交给系统播放器，并在接收方向补一条
 * xdg_toplevel.close 让 QQ 自己关掉播放器（细节见「视频改用系统播放器打开」）。
 * 启动器在没有默认视频播放器时传 QQ_WAYLAND_FIX_VIDEO_PLAYER=qq 关掉它。
 *
 * ── 实现要点 ──
 * - connect 时识别 Wayland socket 并记下 fd；一个进程可能有多条 Wayland
 *   连接（不同组件的连接对象 id 空间独立），所有状态按连接隔离；
 * - 按创建关系重建对象链：
 *     wl_display.get_registry → wl_registry.bind（载荷里带接口名字符串）
 *     → wl_compositor.create_surface → xdg_wm_base.get_xdg_surface
 *     → xdg_surface.get_toplevel → set_title / set_app_id / set_min_size /
 *       set_max_size / xdg_surface.set_window_geometry
 *   → 找到每个 xdg_toplevel 对应的 wl_surface；
 * - 边框判定：标题 ==「屏幕共享」，min < 600 且 max > 10000（不设限）；
 *   同标题但 min == max 的固定小窗（共享预览、87x40 工具条）排除；
 * - 覆盖层判定：app_id == "QQ"，标题为空，window_geometry ≥ 600x400；
 * - explicit sync：解析 wp_linux_drm_syncobj_manager_v1.get_surface 建立
 *   syncobj surface ↔ wl_surface 映射；被隐藏 surface 的 set_acquire_point /
 *   set_release_point 原地改写成 attach(NULL)（同为 20 字节）；
 * - 隐藏是原地改写 attach 的 buffer id；全屏是在消息边界上补发一条完整消息。
 *
 * ── 维护注意（踩过的坑）──
 * - 注入消息必须严格在「解析确认处于消息边界、且上一整块发送成功」时进行
 *   （见 flush_injection）。曾经在不确定边界时补发 attach(NULL)+commit，
 *   sendmsg 部分发送 / 携带 fd 分两次发时插进了半个消息中间，合成器报
 *   `invalid object` 并杀死 QQ；
 * - sendmsg 可能只发出一部分，被切断的消息要在下次跳过，保持消息边界对齐
 *   （见 wl_skip）；
 * - libwayland 环形缓冲的 iovec 可能是 2 段，需要拼起来解析。
 *
 * ── 环境变量 ──
 *   QQ_BORDER_FIX_DISABLE=1  关掉本库（边框隐藏 + 截图覆盖层全屏 + 提示条隐藏 + 视频转系统播放器）
 *   QQ_WAYLAND_FIX_VIDEO_PLAYER=qq  只关掉视频转系统播放器
 *   QQ_BORDER_FIX_DEBUG=1    输出跟踪细节
 *
 * ── 如何整体删除本功能 ──
 * 1. 删除本文件 src/qq-borderfix.c；
 * 2. Makefile：删 BF_LIB 定义、$(BF_LIB) 构建规则、all / install / clean 里
 *    的 $(BF_LIB)；
 * 3. linuxqq-wayland-fix.in：删 BORDERFIX_LIB 定义、preload 循环里的
 *    "$BORDERFIX_LIB"、--doctor 的对应一行、帮助头部
 *    QQ_BORDER_FIX_DISABLE 注释；
 * 4. 删 README / docs 里相关段落。
 * 以上删掉后其余修复不受影响，本库也不依赖仓库内其它代码。
 */
#define _GNU_SOURCE
/* 本文件要定义 open/open64 等同名函数：关掉会把它们改名或换成内联包装的宏 */
#undef _FILE_OFFSET_BITS
#undef _FORTIFY_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <spawn.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define LOG(...) do { fprintf(stderr, "[qq-borderfix] " __VA_ARGS__); fputc('\n', stderr); } while (0)

#define MAX_WL_OBJECTS 128
#define MAX_WL_FDS 8

enum wl_iface {
    IF_NONE = 0,
    IF_REGISTRY,
    IF_COMPOSITOR,
    IF_SURFACE,
    IF_XDG_WM_BASE,
    IF_XDG_SURFACE,
    IF_XDG_TOPLEVEL,
    IF_SYNCOBJ_MANAGER, /* wp_linux_drm_syncobj_manager_v1 */
    IF_SYNCOBJ_SURFACE, /* wp_linux_drm_syncobj_surface_v1 */
};

struct wl_object_state {
    uint32_t id;
    int conn; /* 属于哪条 Wayland 连接：不同连接的对象 id 空间互相独立 */
    uint8_t iface;
    uint8_t border;
    uint8_t hide;        /* 该 wl_surface 的 attach 要改成 NULL */
    uint8_t hidden;      /* 该 toplevel 已经处理过隐藏（避免重复） */
    uint8_t has_title;   /* 标题是「屏幕共享」（共享边框判定用） */
    uint8_t title_set;   /* 调用过 set_title（截图覆盖层/通知判定用） */
    uint8_t app_id_set;
    uint8_t is_overlay;  /* 已确认是截图覆盖层并请求过全屏 */
    uint8_t is_player;   /* 已确认是「视频播放器」，进入判定流程 */
    uint32_t surface;    /* xdg_surface / xdg_toplevel 对应的 wl_surface */
    uint32_t xdg_surface;/* toplevel 对应的 xdg_surface 对象 id */
    int32_t min_w, min_h, max_w, max_h;
    int32_t geom_w, geom_h; /* xdg_surface.set_window_geometry */
    char app_id[64];
    char title[64];
};

static struct wl_object_state wl_objects[MAX_WL_OBJECTS];
static int wl_fds[MAX_WL_FDS];
static int wl_fd_count;
static size_t wl_skip[MAX_WL_FDS]; /* 部分发送后，需要跳过的消息余量 */
static uint8_t inject_buf[MAX_WL_FDS][64]; /* 待注入的完整消息（只在消息边界发） */
static size_t inject_len[MAX_WL_FDS];

/* 等待中的播放器窗口（lock 保护） */
static int player_conn = -1;
static uint32_t player_toplevel, player_surface;
static double player_time;

/* 接收方向：按消息头跟踪边界，在边界上补发 close 事件 */
static uint8_t in_hdr[MAX_WL_FDS][8];
static size_t in_hdr_len[MAX_WL_FDS];
static size_t in_remain[MAX_WL_FDS];
static uint8_t in_broken[MAX_WL_FDS];
static uint32_t in_close[MAX_WL_FDS][4]; /* 待发 close 的 toplevel id */
static size_t in_close_n[MAX_WL_FDS];

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t io_once = PTHREAD_ONCE_INIT;
static int (*real_connect)(int, const struct sockaddr *, socklen_t);
static ssize_t (*real_sendmsg)(int, const struct msghdr *, int);
static ssize_t (*real_recvmsg)(int, struct msghdr *, int);

static int disabled, debug;
static int video_redirect = 1;

__attribute__((constructor))
static void qq_borderfix_init(void)
{
    const char *v = getenv("QQ_BORDER_FIX_DISABLE");
    if (v && *v && strcmp(v, "0") != 0)
        disabled = 1;
    v = getenv("QQ_BORDER_FIX_DEBUG");
    debug = v && *v && strcmp(v, "0") != 0;
    v = getenv("QQ_WAYLAND_FIX_VIDEO_PLAYER");
    if (v && !strcmp(v, "qq"))
        video_redirect = 0;
    if (debug)
        LOG("watching wayland traffic (pid=%ld)%s", (long)getpid(),
            disabled ? " (disabled)" : "");
}

static void resolve_io(void)
{
    real_connect = dlsym(RTLD_NEXT, "connect");
    real_sendmsg = dlsym(RTLD_NEXT, "sendmsg");
    real_recvmsg = dlsym(RTLD_NEXT, "recvmsg");
}

/* ---------------- 小工具 ---------------- */

static uint32_t get_u32(const uint8_t *p)
{
    uint32_t v;
    memcpy(&v, p, 4);
    return v;
}

static void put_u32(uint8_t *p, uint32_t v)
{
    memcpy(p, &v, 4);
}

/* ---------------- 连接表 ---------------- */

static int tracked_fd(int fd)
{
    for (int i = 0; i < wl_fd_count; i++)
        if (wl_fds[i] == fd)
            return i;
    return -1;
}

/* 记录新连接；同一 fd 被新连接复用时清掉旧连接留下的状态。 */
static void track_conn(int conn, int fd)
{
    wl_fds[conn] = fd;
    wl_skip[conn] = 0;
    inject_len[conn] = 0;
    in_hdr_len[conn] = 0;
    in_remain[conn] = 0;
    in_broken[conn] = 0;
    in_close_n[conn] = 0;
    if (player_conn == conn)
        player_conn = -1;
    for (size_t i = 0; i < MAX_WL_OBJECTS; i++)
        if (wl_objects[i].conn == conn)
            memset(&wl_objects[i], 0, sizeof wl_objects[i]);
}

/* ---------------- 对象表（按连接隔离） ---------------- */

static struct wl_object_state *object_state(int conn, uint32_t id, int create)
{
    struct wl_object_state *free_slot = NULL;
    for (size_t i = 0; i < MAX_WL_OBJECTS; i++) {
        if (wl_objects[i].iface != IF_NONE && wl_objects[i].conn == conn &&
            wl_objects[i].id == id)
            return &wl_objects[i];
        if (create && !free_slot && wl_objects[i].iface == IF_NONE)
            free_slot = &wl_objects[i];
    }
    if (create && free_slot) {
        memset(free_slot, 0, sizeof *free_slot);
        free_slot->id = id;
        free_slot->conn = conn;
        return free_slot;
    }
    return NULL;
}

static void object_forget(int conn, uint32_t id)
{
    struct wl_object_state *o = object_state(conn, id, 0);
    if (o)
        memset(o, 0, sizeof *o);
}

static int iface_from_name(const uint8_t *name, size_t len)
{
    if (len == sizeof("wl_registry") && !memcmp(name, "wl_registry", len))
        return IF_REGISTRY;
    if (len == sizeof("wl_compositor") && !memcmp(name, "wl_compositor", len))
        return IF_COMPOSITOR;
    if (len == sizeof("xdg_wm_base") && !memcmp(name, "xdg_wm_base", len))
        return IF_XDG_WM_BASE;
    if (len == sizeof("wp_linux_drm_syncobj_manager_v1") &&
        !memcmp(name, "wp_linux_drm_syncobj_manager_v1", len))
        return IF_SYNCOBJ_MANAGER;
    return IF_NONE;
}

/* ---------------- 判定与改写 ---------------- */

static void border_check(struct wl_object_state *o)
{
    if (debug)
        LOG("candidate conn=%d id=%u title=%u surface=%u min=%dx%d max=%dx%d",
            o->conn, o->id, o->has_title, o->surface,
            o->min_w, o->min_h, o->max_w, o->max_h);
    if (o->border || !o->has_title || !o->surface)
        return;
    if (!(o->min_w < 600 && o->min_h < 600 && o->max_w > 10000 && o->max_h > 10000))
        return;

    o->border = 1;
    struct wl_object_state *surf = object_state(o->conn, o->surface, 0);
    if (surf)
        surf->border = 1;
    LOG("hiding 屏幕共享 border window (min %dx%d max %dx%d)",
        o->min_w, o->min_h, o->max_w, o->max_h);
}

/* ---------------- 截图覆盖层全屏 ----------------
 *
 * 截图窗口是 Electron 的 Wayland toplevel：app_id "QQ"、标题为空、尺寸为
 * 屏幕大小。平铺合成器会把它当普通窗口摆出来。这里在协议层替它补一条
 * xdg_toplevel.set_fullscreen，让合成器把它精确铺满当前输出。
 *
 * 注入只在「解析确认处于消息边界、且上一整块发送成功」时进行（见
 * flush_injection）：曾经在不确定边界时补发消息，插进了半个消息中间，
 * 合成器报 `invalid object` 把 QQ 杀了。
 */
static void queue_message(int conn, const uint8_t *msg, size_t len)
{
    if (conn < 0 || inject_len[conn] + len > sizeof inject_buf[conn])
        return;
    memcpy(inject_buf[conn] + inject_len[conn], msg, len);
    inject_len[conn] += len;
}

static void queue_fullscreen(int conn, uint32_t toplevel)
{
    uint8_t msg[12];
    put_u32(msg, toplevel);
    put_u32(msg + 4, (uint32_t)((12u << 16) | 11u)); /* xdg_toplevel.set_fullscreen */
    put_u32(msg + 8, 0);                             /* output = NULL */
    queue_message(conn, msg, sizeof msg);
}

/* 替覆盖层设一个稳定标题，方便合成器窗口规则匹配（Electron 自己不设标题）。 */
static void queue_title(int conn, uint32_t toplevel, const char *title)
{
    size_t slen = strlen(title) + 1; /* 线协议里的字符串长度含结尾 NUL */
    size_t padded = (slen + 3) & ~(size_t)3;
    size_t size = 8 + 4 + padded;
    if (inject_len[conn] + size > sizeof inject_buf[conn])
        return;
    uint8_t *p = inject_buf[conn] + inject_len[conn];
    put_u32(p, toplevel);
    put_u32(p + 4, (uint32_t)((size << 16) | 2u)); /* xdg_toplevel.set_title */
    put_u32(p + 8, (uint32_t)slen);
    memset(p + 12, 0, padded);
    memcpy(p + 12, title, slen);
    inject_len[conn] += size;
}

/* 补一条 attach(NULL)+commit，把已经映射出来的窗口撤下去。 */
static void queue_unmap(int conn, uint32_t surface)
{
    uint8_t msg[28];
    put_u32(msg, surface);
    put_u32(msg + 4, (uint32_t)((20u << 16) | 1u)); /* wl_surface.attach */
    put_u32(msg + 8, 0);
    put_u32(msg + 12, 0);
    put_u32(msg + 16, 0);
    put_u32(msg + 20, surface);
    put_u32(msg + 24, (uint32_t)((8u << 16) | 6u)); /* wl_surface.commit 无参数，须是 8 字节 */
    queue_message(conn, msg, 28);
}

/*
 * QQ 的麦克风设备提示条：app_id "QQ"、标题「提示」、宽扁小条
 * （实测 1200x64）。捡到就摘掉它的绘制缓冲；已经映射出来的补一条 unmap。
 * 尺寸限制是为了不误伤同名的正常对话框。
 */
static void notification_check(struct wl_object_state *o)
{
    if (disabled || o->hidden || o->border || o->is_overlay)
        return;
    if (!o->app_id_set || strcmp(o->app_id, "QQ") != 0)
        return;
    if (!o->title_set || strcmp(o->title, "提示") != 0)
        return;
    if (!(o->geom_w >= 400 && o->geom_h > 0 && o->geom_h <= 128))
        return;

    o->hidden = 1;
    struct wl_object_state *surf = object_state(o->conn, o->surface, 0);
    if (surf)
        surf->hide = 1;
    queue_unmap(o->conn, o->surface);
    LOG("hiding QQ notification window (提示, %dx%d)", o->geom_w, o->geom_h);
}

static void overlay_check(struct wl_object_state *o)
{
    if (disabled || o->is_overlay || o->border)
        return;
    if (!o->app_id_set || strcmp(o->app_id, "QQ") != 0)
        return;
    if (o->title_set && o->title[0] != '\0')
        return;
    if (!(o->geom_w >= 600 && o->geom_h >= 400))
        return;

    o->is_overlay = 1;
    queue_title(o->conn, o->id, "QQ 截图");
    queue_fullscreen(o->conn, o->id);
    LOG("requesting title + fullscreen for the screenshot overlay (window %u, %dx%d)",
        o->id, o->geom_w, o->geom_h);
}

/* ---------------- 视频改用系统播放器打开 ----------------
 *
 * QQ 内置 Chromium 没有 VA-API、自带 libffmpeg 也没有 HEVC 解码器，HEVC 视频
 * 在「视频播放器」里只有黑屏。QQ 播不了的视频（见 video_needs_system）就把播放器
 * 窗口截下来，改用 xdg-open 打开；QQ 能播的不动：
 *   - 路径：QQ 主进程打开视频时（libuv 先 open 一次，Chromium 线程池再 openat
 *     一次，都是只读、绝对路径）由 open 系列拦截记下最近一个视频文件；
 *   - 窗口：app_id "QQ"、标题「视频播放器」的 toplevel；判定要交给系统时摘掉 buffer（窗口出现前就拿到了视频的话不会闪）；
 *   - 两者在 PLAYER_WINDOW_SEC 秒内对上、且 QQ 播不了，就 xdg-open，并往 QQ 的接收方向补一条
 *     xdg_toplevel.close（相当于合成器请求关窗），让 QQ 自己把播放器关掉、
 *     不在后台出声；
 *   - 对不上（比如在线预览、没有本地文件）就恢复显示，照旧用 QQ 的播放器。
 * QQ_WAYLAND_FIX_VIDEO_PLAYER=qq 关掉本功能。
 */
#define PLAYER_WINDOW_SEC 5.0
#ifndef PLAYER_APP_ID
#define PLAYER_APP_ID "QQ" /* 测试时可在编译期改成别的 app_id */
#endif

static char video_path[4096];   /* 最近打开的视频（video_lock 保护） */
static double video_time;
static int video_used;          /* 已经处理过（交给系统播放器或留给 QQ），不再复用 */
static int video_system;        /* 这个视频 QQ 播不了，要交给系统播放器 */
static char video_why[24];      /* 判定依据（编码 4cc 等，日志用） */
static pthread_mutex_t video_lock = PTHREAD_MUTEX_INITIALIZER;

static double now_sec(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

/* ---- 判断 QQ 自己能不能播 ----
 * QQ 的 Chromium 能解：H.264（ffmpeg，限 8bit 4:2:0，即 profile ≤ High）、
 * VP8/VP9（libvpx）、AV1（dav1d）；HEVC、10bit H.264、MPEG-4 Part 2 等解不了。
 * mp4/mov/m4v 读 moov 里视频轨的 stsd 判断；webm 留给 QQ；mkv、avi、flv 等
 * Chromium 本来就不认的容器一律交给系统播放器。读不懂就留给 QQ（保持原样）。 */
#define FOURCC(a, b, c, d) ((uint32_t)(a) << 24 | (uint32_t)(b) << 16 | (uint32_t)(c) << 8 | (uint32_t)(d))

static uint32_t get_be32(const uint8_t *p)
{
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

struct mp4_track {
    uint32_t handler; /* hdlr 的 handler_type，视频轨是 'vide' */
    uint32_t format;  /* stsd 第一个条目的 4cc */
    int avc_profile;  /* avcC 的 AVCProfileIndication，没有为 0 */
};

/* 在内存里的一段盒子序列中递归找 hdlr / stsd。 */
static void mp4_walk(const uint8_t *b, size_t len, struct mp4_track *t, int depth)
{
    size_t off = 0;
    while (depth < 8 && off + 8 <= len) {
        uint64_t size = get_be32(b + off);
        uint32_t type = get_be32(b + off + 4);
        size_t hl = 8;
        if (size == 1) {
            if (off + 16 > len)
                return;
            size = (uint64_t)get_be32(b + off + 8) << 32 | get_be32(b + off + 12);
            hl = 16;
        } else if (size == 0) {
            size = len - off;
        }
        if (size < hl || size > len - off)
            return;
        const uint8_t *pl = b + off + hl;
        size_t pn = (size_t)size - hl;
        if (type == FOURCC('m', 'd', 'i', 'a') || type == FOURCC('m', 'i', 'n', 'f') ||
            type == FOURCC('s', 't', 'b', 'l')) {
            mp4_walk(pl, pn, t, depth + 1);
        } else if (type == FOURCC('h', 'd', 'l', 'r') && pn >= 12 && depth == 1) {
            /* 只认 mdia 直属的 hdlr；QuickTime 的 minf 里还有一个数据引用用的 */
            t->handler = get_be32(pl + 8);
        } else if (type == FOURCC('s', 't', 's', 'd') && pn >= 16 && !t->format) {
            /* ver/flags(4) entry_count(4)，然后第一个条目：size(4) format(4) ... */
            size_t esize = get_be32(pl + 8);
            t->format = get_be32(pl + 12);
            if (esize > pn - 8)
                esize = pn - 8;
            /* VisualSampleEntry 固定部分 86 字节，之后是子盒子（avcC 等） */
            for (size_t i = 8 + 86; i + 9 <= esize; i++)
                if (!memcmp(pl + 8 + i - 4, "avcC", 4)) {
                    t->avc_profile = pl[8 + i + 1];
                    break;
                }
        }
        off += (size_t)size;
    }
}

static int fourcc_ok(uint32_t c)
{
    return (c >> 24) >= 32 && (c >> 24) < 127;
}

/* 返回 1：交给系统播放器；0：留给 QQ。why 写判定依据。 */
static int video_needs_system(int fd, const char *path, char *why, size_t whylen)
{
    const char *ext = strrchr(path, '.') + 1;
    snprintf(why, whylen, "%s", ext);
    if (!strcasecmp(ext, "webm"))
        return 0;
    if (strcasecmp(ext, "mp4") && strcasecmp(ext, "m4v") && strcasecmp(ext, "mov"))
        return 1;

    /* 顶层盒子里找 moov（可能在 mdat 之后）。用 pread，不动 QQ 的文件偏移。 */
    off_t off = 0;
    uint8_t h[16];
    for (int n = 0; n < 64; n++) {
        if (pread(fd, h, 16, off) < 8)
            return 0;
        uint64_t size = get_be32(h);
        uint32_t type = get_be32(h + 4);
        size_t hl = 8;
        if (size == 1) {
            size = (uint64_t)get_be32(h + 8) << 32 | get_be32(h + 12);
            hl = 16;
        }
        if (size == 0 || size < hl)
            return 0;
        if (type != FOURCC('m', 'o', 'o', 'v')) {
            off += (off_t)size;
            continue;
        }
        if (size - hl > 64u << 20)
            return 0;
        size_t len = (size_t)size - hl;
        uint8_t *moov = malloc(len);
        if (!moov)
            return 0;
        int sys = 0;
        if (pread(fd, moov, len, off + (off_t)hl) == (ssize_t)len) {
            size_t t = 0;
            while (t + 8 <= len) { /* moov 的子盒子：逐个 trak */
                size_t ts = get_be32(moov + t);
                if (ts < 8 || ts > len - t)
                    break;
                if (!memcmp(moov + t + 4, "trak", 4)) {
                    struct mp4_track tr = { 0, 0, 0 };
                    mp4_walk(moov + t + 8, ts - 8, &tr, 0);
                    if (tr.handler == FOURCC('v', 'i', 'd', 'e') && fourcc_ok(tr.format)) {
                        uint32_t f = tr.format;
                        int ok = f == FOURCC('v', 'p', '0', '9') || f == FOURCC('v', 'p', '0', '8') ||
                                 f == FOURCC('a', 'v', '0', '1') ||
                                 ((f == FOURCC('a', 'v', 'c', '1') || f == FOURCC('a', 'v', 'c', '3')) &&
                                  tr.avc_profile <= 100);
                        snprintf(why, whylen, "%c%c%c%c", f >> 24, (f >> 16) & 0xff,
                                 (f >> 8) & 0xff, f & 0xff);
                        if (tr.avc_profile > 100)
                            snprintf(why + 4, whylen - 4, "/p%d", tr.avc_profile);
                        if (!ok)
                            sys = 1;
                    }
                }
                t += ts;
            }
        }
        free(moov);
        return sys;
    }
    return 0;
}

static int is_video_path(const char *p)
{
    static const char *const exts[] = {
        "mp4", "m4v", "mov", "mkv", "webm", "avi", "flv", "wmv", "3gp",
        "ts", "mts", "m2ts", "mpg", "mpeg", "rm", "rmvb", "ogv", "f4v", NULL,
    };
    const char *dot = strrchr(p, '.');
    if (!dot || strchr(dot, '/') || dot[1] == '\0' || strlen(dot + 1) > 5)
        return 0;
    for (size_t i = 0; exts[i]; i++)
        if (!strcasecmp(dot + 1, exts[i]))
            return 1;
    return 0;
}

static void *spawn_thread(void *arg)
{
    char *path = arg;
    extern char **environ;
    size_t n = 0;
    while (environ[n])
        n++;
    char **env = calloc(n + 1, sizeof *env);
    if (env) {
        size_t k = 0;
        for (size_t i = 0; i < n; i++)
            if (strncmp(environ[i], "LD_PRELOAD=", 11) != 0)
                env[k++] = environ[i];
        char *argv[] = { "xdg-open", path, NULL };
        pid_t pid;
        int err = posix_spawnp(&pid, "xdg-open", NULL, NULL, argv, env);
        if (err == 0) {
            LOG("opened video with the system player: %s", path);
            while (waitpid(pid, NULL, 0) < 0 && errno == EINTR)
                ;
        } else {
            LOG("cannot run xdg-open: %s", strerror(err));
        }
        free(env);
    }
    free(path);
    return NULL;
}

static void open_with_system(const char *path)
{
    char *dup = strdup(path);
    pthread_t th;
    pthread_attr_t attr;
    if (!dup)
        return;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&th, &attr, spawn_thread, dup) != 0)
        free(dup);
    pthread_attr_destroy(&attr);
}

static void queue_close_event(int conn, uint32_t toplevel)
{
    if (conn >= 0 && in_close_n[conn] < 4)
        in_close[conn][in_close_n[conn]++] = toplevel;
}

/* 调用方持有 lock：把播放器窗口撤下去（摘掉 buffer，已映射的补一条 unmap）。 */
static void player_hide(int conn, uint32_t toplevel, uint32_t surface)
{
    struct wl_object_state *t = object_state(conn, toplevel, 0);
    if (t)
        t->hidden = 1;
    struct wl_object_state *surf = object_state(conn, surface, 0);
    if (surf)
        surf->hide = 1;
    queue_unmap(conn, surface);
}

/* 调用方持有 lock：有待处理的播放器窗口、也有没用过的新视频，就交出去。 */
static int player_try_launch(double now)
{
    if (player_conn < 0)
        return 0;
    char path[sizeof video_path], why[sizeof video_why];
    int sys = 0;
    path[0] = '\0';
    pthread_mutex_lock(&video_lock);
    if (!video_used && video_path[0] && video_time >= player_time - PLAYER_WINDOW_SEC &&
        now - video_time <= PLAYER_WINDOW_SEC) {
        memcpy(path, video_path, sizeof path);
        memcpy(why, video_why, sizeof why);
        sys = video_system;
        video_used = 1;
    }
    pthread_mutex_unlock(&video_lock);
    if (!path[0])
        return 0;
    int conn = player_conn;
    player_conn = -1;
    if (!sys) {
        LOG("QQ can play this video (%s), leaving it to QQ's own player", why);
        return 0;
    }
    LOG("QQ cannot play this video (%s), handing it to the system player", why);
    open_with_system(path);
    player_hide(conn, player_toplevel, player_surface);
    queue_close_event(conn, player_toplevel);
    return 1;
}

/* 调用方持有 lock：等太久没等到本地视频文件（比如在线预览），就不管了，
 * 窗口一直没被动过，照旧是 QQ 自己的播放器。 */
static void player_timeout_check(double now)
{
    if (player_conn < 0 || now - player_time <= PLAYER_WINDOW_SEC)
        return;
    LOG("no local video file seen for 视频播放器, leaving QQ's own player");
    player_conn = -1;
}

static void player_check(struct wl_object_state *o)
{
    if (disabled || !video_redirect || o->is_player || o->border || o->is_overlay)
        return;
    if (!o->app_id_set || strcmp(o->app_id, PLAYER_APP_ID) != 0)
        return;
    if (!o->title_set || strcmp(o->title, "视频播放器") != 0)
        return;

    o->is_player = 1;
    player_conn = o->conn;
    player_toplevel = o->id;
    player_surface = o->surface;
    player_time = now_sec();
    /* 窗口出现前已经拿到视频（通常如此）就在映射前撤掉，不会闪一下；
     * 还没拿到就先不动窗口，等 note_open 对上再撤、再关。 */
    if (debug)
        LOG("视频播放器 window %u appeared", o->id);
    player_try_launch(player_time);
}

/* open 系列拦截：只记录主进程里以只读方式打开的、绝对路径的视频文件。 */
static void note_open(const char *path, int flags, int fd)
{
    if (fd < 0 || disabled || !video_redirect || !path || path[0] != '/' ||
        (flags & O_ACCMODE) != O_RDONLY || (flags & O_DIRECTORY) || !is_video_path(path))
        return;
    size_t n = strlen(path);
    if (n >= sizeof video_path)
        return;
    double now = now_sec();
    pthread_mutex_lock(&video_lock);
    int fresh = strcmp(video_path, path) != 0 || now - video_time > PLAYER_WINDOW_SEC;
    pthread_mutex_unlock(&video_lock);

    /* 新视频才判断编码（QQ 会连着打开同一个文件两次） */
    char why[sizeof video_why];
    int sys = fresh ? video_needs_system(fd, path, why, sizeof why) : 0;

    pthread_mutex_lock(&video_lock);
    if (fresh) {
        memcpy(video_path, path, n + 1);
        video_used = 0;
        video_system = sys;
        memcpy(video_why, why, sizeof why);
    }
    video_time = now;
    pthread_mutex_unlock(&video_lock);
    if (debug)
        LOG("video opened: %s", path);

    pthread_mutex_lock(&lock);
    player_try_launch(now);
    pthread_mutex_unlock(&lock);
}

/* 把注入消息写到 socket；调用方必须已确认 app 的流在消息边界上。 */
static void flush_injection(int conn)
{
    if (conn < 0 || !inject_len[conn])
        return;
    int fd = wl_fds[conn];
    while (inject_len[conn]) {
        ssize_t w = send(fd, inject_buf[conn], inject_len[conn], MSG_NOSIGNAL);
        if (w < 0) {
            if (errno == EINTR)
                continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                struct pollfd p = { fd, POLLOUT, 0 };
                if (poll(&p, 1, 1000) > 0)
                    continue;
            }
            LOG("cannot send injected wayland message: %s", strerror(errno));
            inject_len[conn] = 0;
            return;
        }
        if ((size_t)w < inject_len[conn])
            memmove(inject_buf[conn], inject_buf[conn] + w, inject_len[conn] - (size_t)w);
        inject_len[conn] -= (size_t)w;
    }
}

/* ---------------- Wayland 线协议 ---------------- */

static void handle_wire_request(int conn, uint8_t *msg, uint32_t id, uint32_t opcode,
                                uint8_t *args, size_t len)
{
    if (id == 1) { /* wl_display：get_registry */
        if (opcode == 1 && len >= 4) {
            struct wl_object_state *o = object_state(conn, get_u32(args), 1);
            if (o)
                o->iface = IF_REGISTRY;
        }
        return;
    }

    struct wl_object_state *o = object_state(conn, id, 0);
    if (!o)
        return;

    switch (o->iface) {
    case IF_REGISTRY:
        if (opcode == 0 && len >= 16) { /* bind(name, interface, version, new_id) */
            size_t slen = get_u32(args + 4);
            size_t padded = (slen + 3) & ~(size_t)3;
            if (slen < 1 || slen > 128 || len < 16 + padded)
                return;
            uint32_t new_id = get_u32(args + 12 + padded);
            int iface = iface_from_name(args + 8, slen);
            struct wl_object_state *n = object_state(conn, new_id, 1);
            if (n)
                n->iface = (uint8_t)iface;
        }
        break;
    case IF_COMPOSITOR:
        if (opcode == 0 && len >= 4) { /* create_surface(new_id) */
            struct wl_object_state *n = object_state(conn, get_u32(args), 1);
            if (n)
                n->iface = IF_SURFACE;
        }
        break;
    case IF_XDG_WM_BASE:
        if (opcode == 2 && len >= 8) { /* get_xdg_surface(new_id, wl_surface) */
            struct wl_object_state *n = object_state(conn, get_u32(args), 1);
            if (n) {
                n->iface = IF_XDG_SURFACE;
                n->surface = get_u32(args + 4);
            }
        }
        break;
    case IF_XDG_SURFACE:
        if (opcode == 1 && len >= 4) { /* get_toplevel(new_id) */
            struct wl_object_state *n = object_state(conn, get_u32(args), 1);
            if (n) {
                n->iface = IF_XDG_TOPLEVEL;
                n->surface = o->surface;
                n->xdg_surface = id;
            }
        } else if (opcode == 3 && len >= 16) { /* set_window_geometry(x, y, w, h) */
            int32_t w = (int32_t)get_u32(args + 8);
            int32_t h = (int32_t)get_u32(args + 12);
            for (size_t i = 0; i < MAX_WL_OBJECTS; i++) {
                struct wl_object_state *t = &wl_objects[i];
                if (t->iface == IF_XDG_TOPLEVEL && t->conn == conn && t->xdg_surface == id) {
                    t->geom_w = w;
                    t->geom_h = h;
                    overlay_check(t);
                    notification_check(t);
                }
            }
        } else if (opcode == 0) { /* destroy */
            object_forget(conn, id);
        }
        break;
    case IF_XDG_TOPLEVEL:
        if (opcode == 2 && len >= 4) { /* set_title(string) */
            size_t slen = get_u32(args);
            size_t padded = (slen + 3) & ~(size_t)3;
            if (slen >= 1 && len >= 4 + padded) {
                o->title_set = 1;
                size_t n = slen - 1;
                if (n >= sizeof o->title)
                    n = sizeof o->title - 1;
                memcpy(o->title, args + 4, n);
                o->title[n] = '\0';
                if (slen == sizeof("屏幕共享") &&
                    !memcmp(args + 4, "屏幕共享", sizeof("屏幕共享")))
                    o->has_title = 1;
            }
            border_check(o);
            overlay_check(o);
            notification_check(o);
            player_check(o);
        } else if (opcode == 3 && len >= 4) { /* set_app_id(string) */
            size_t slen = get_u32(args);
            size_t padded = (slen + 3) & ~(size_t)3;
            if (slen >= 1 && len >= 4 + padded) {
                o->app_id_set = 1;
                size_t n = slen - 1;
                if (n >= sizeof o->app_id)
                    n = sizeof o->app_id - 1;
                memcpy(o->app_id, args + 4, n);
                o->app_id[n] = '\0';
            }
            overlay_check(o);
            notification_check(o);
            player_check(o);
        } else if (opcode == 7 && len >= 8) { /* set_max_size */
            o->max_w = (int32_t)get_u32(args);
            o->max_h = (int32_t)get_u32(args + 4);
            border_check(o);
            overlay_check(o);
            notification_check(o);
        } else if (opcode == 8 && len >= 8) { /* set_min_size */
            o->min_w = (int32_t)get_u32(args);
            o->min_h = (int32_t)get_u32(args + 4);
            border_check(o);
            overlay_check(o);
            notification_check(o);
        } else if (opcode == 0) { /* destroy */
            if (player_conn == conn && player_toplevel == id)
                player_conn = -1;
            /* 对象已销毁，id 可能被复用：别再给它发 close */
            for (size_t i = 0; i < in_close_n[conn]; i++)
                if (in_close[conn][i] == id) {
                    in_close[conn][i] = in_close[conn][--in_close_n[conn]];
                    i--;
                }
            object_forget(conn, id);
        }
        break;
    case IF_SYNCOBJ_MANAGER:
        if (opcode == 1 && len >= 8) { /* get_surface(new_id, wl_surface) */
            struct wl_object_state *n = object_state(conn, get_u32(args), 1);
            if (n) {
                n->iface = IF_SYNCOBJ_SURFACE;
                n->surface = get_u32(args + 4);
            }
        }
        break;
    case IF_SYNCOBJ_SURFACE:
        if ((opcode == 1 || opcode == 2) && len == 12) {
            /* set_acquire_point / set_release_point（12 字节载荷，共 20 字节）。
             * 对应 wl_surface 的 buffer 已被我们摘掉（共享边框）时，保留显式同步点
             * 会让 KWin 在 commit 时报「explicit sync is used, but no buffer is
             * attached」协议错误并断开连接，QQ 随之崩溃。把这条消息原地改写成
             * 同一 surface 的 attach(NULL,0,0)（同样 20 字节）：不产生同步状态，
             * 也不改变消息边界。 */
            struct wl_object_state *surf = object_state(conn, o->surface, 0);
            if (surf && (surf->border || surf->hide)) {
                put_u32(msg, o->surface);
                put_u32(msg + 4, (uint32_t)((20u << 16) | 1u)); /* wl_surface.attach */
                put_u32(args, 0);
                put_u32(args + 4, 0);
                put_u32(args + 8, 0);
                if (debug)
                    LOG("neutralized explicit-sync point on hidden surface %u", o->surface);
            }
        } else if (opcode == 0) { /* destroy */
            object_forget(conn, id);
        }
        break;
    case IF_SURFACE:
        if (opcode == 1 && (o->border || o->hide)) { /* attach(buffer, x, y) -> attach(NULL) */
            if (len >= 12 && get_u32(args) != 0)
                put_u32(args, 0);
        } else if (opcode == 0) { /* destroy */
            object_forget(conn, id);
        }
        break;
    }
}

/* 从缓冲区开头按消息头推进；size 不合法就整块停止。 */
static void rewrite_chunk(int conn, uint8_t *buf, size_t len)
{
    size_t off = 0;
    while (off + 8 <= len) {
        uint32_t id = get_u32(buf + off);
        uint32_t word = get_u32(buf + off + 4);
        size_t size = word >> 16;
        uint32_t opcode = word & 0xffff;
        if (size < 8 || (size & 3) || size > len - off)
            break;
        handle_wire_request(conn, buf + off, id, opcode, buf + off + 8, size - 8);
        off += size;
    }
}

/* 找到包含第 sent 个字节的那条消息的结束偏移（部分发送后的重同步用）。 */
static size_t message_end_at(const uint8_t *buf, size_t len, size_t start, size_t sent)
{
    size_t off = start;
    while (off + 8 <= len) {
        if (off == sent)
            return sent; /* 恰好落在消息边界：余量为 0，不能多跳一条消息 */
        uint32_t word = get_u32(buf + off + 4);
        size_t size = word >> 16;
        if (size < 8 || (size & 3) || size > len - off)
            break;
        if (off + size >= sent)
            return off + size;
        off += size;
    }
    return len;
}

/* ---------------- 拦截 ---------------- */

/* 地址是不是 Wayland socket：常规名字含 "wayland"，另外兼容自定义
 * WAYLAND_DISPLAY（可能是绝对路径或抽象名）。 */
static int wayland_addr_matches(const struct sockaddr_un *un, socklen_t len)
{
    const uint8_t *p = (const uint8_t *)un->sun_path;
    size_t base = offsetof(struct sockaddr_un, sun_path);
    size_t n = len > base ? (size_t)len - base : 0;

    for (size_t i = 0; i + 7 <= n; i++)
        if (!memcmp(p + i, "wayland", 7))
            return 1;

    const char *disp = getenv("WAYLAND_DISPLAY");
    if (!disp || !*disp)
        return 0;
    const char *name = strrchr(disp, '/');
    name = name ? name + 1 : disp;
    size_t dl = strlen(name);
    for (size_t i = 0; dl && i + dl <= n; i++)
        if (!memcmp(p + i, name, dl))
            return 1;
    return 0;
}

int connect(int fd, const struct sockaddr *addr, socklen_t len)
{
    pthread_once(&io_once, resolve_io);
    int rc = real_connect(fd, addr, len);

    if (rc == 0 && !disabled && addr && addr->sa_family == AF_UNIX &&
        wayland_addr_matches((const struct sockaddr_un *)addr, len)) {
        pthread_mutex_lock(&lock);
        int conn = tracked_fd(fd);
        if (conn < 0 && wl_fd_count < MAX_WL_FDS)
            conn = wl_fd_count++;
        if (conn >= 0)
            track_conn(conn, fd);
        pthread_mutex_unlock(&lock);
        if (debug)
            LOG("tracking wayland fd=%d", fd);
    }
    return rc;
}

ssize_t sendmsg(int fd, const struct msghdr *msg, int flags)
{
    pthread_once(&io_once, resolve_io);

    int conn = (!disabled && msg) ? tracked_fd(fd) : -1;

    if (debug && conn >= 0) {
        static int calls;
        if (calls < 12) {
            calls++;
            LOG("sendmsg fd=%d iovlen=%zu len0=%zu len1=%zu",
                fd, msg->msg_iovlen,
                msg->msg_iov ? msg->msg_iov[0].iov_len : 0,
                (msg->msg_iov && msg->msg_iovlen > 1) ? msg->msg_iov[1].iov_len : 0);
        }
    }

    struct iovec *iov = msg ? msg->msg_iov : NULL;
    size_t total = 0;
    uint8_t *tmp = NULL;
    uint8_t *buf = NULL;
    size_t parse_start = 0;
    size_t skip_before = 0; /* 调用开始时的 wl_skip 快照，发送后按它重算余量 */
    int have_skip_before = 0;

    if (conn >= 0 && msg && msg->msg_iovlen >= 1 && iov && iov[0].iov_base) {
        total = iov[0].iov_len;
        if (msg->msg_iovlen >= 2 && iov[1].iov_base && iov[1].iov_len > 0) {
            /* 环形缓冲可能拆成两段，拼起来一起解析/改写 */
            tmp = malloc(total + iov[1].iov_len);
            if (tmp) {
                memcpy(tmp, iov[0].iov_base, iov[0].iov_len);
                memcpy(tmp + iov[0].iov_len, iov[1].iov_base, iov[1].iov_len);
                total += iov[1].iov_len;
                buf = tmp;
            }
        } else {
            buf = iov[0].iov_base;
        }
    }

    if (buf && total >= 8) {
        pthread_mutex_lock(&lock);
        /* 先快照调用前的未解析余量：下面会清掉 wl_skip，发送后要靠它重算，
         * 否则第二次部分发送会把余量冲掉、跟丢消息边界。 */
        skip_before = wl_skip[conn];
        have_skip_before = 1;
        /* 余量没吃完（skip_before >= total）时整块都是那条消息的尾巴，不解析；
         * 余量统一在发送后按实际发出数重算，这里不再预先递减。 */
        parse_start = skip_before < total ? skip_before : total;
        wl_skip[conn] = 0;
        if (parse_start < total)
            rewrite_chunk(conn, buf + parse_start, total - parse_start);
        player_timeout_check(now_sec());
        pthread_mutex_unlock(&lock);
    }

    if (tmp) {
        memcpy(iov[0].iov_base, tmp, iov[0].iov_len);
        if (iov[1].iov_base)
            memcpy(iov[1].iov_base, tmp + iov[0].iov_len, total - iov[0].iov_len);
    }

    ssize_t rc = real_sendmsg(fd, msg, flags);

    /* 整块发送成功且落在消息边界上时，才把待注入消息写进去。 */
    if (conn >= 0 && buf && rc > 0 && (size_t)rc == total) {
        pthread_mutex_lock(&lock);
        /* 整块都在余量内时发出后仍未对齐：按调用前快照扣掉已发数后仍非 0，不注入。 */
        if (have_skip_before && skip_before > total)
            wl_skip[conn] = skip_before - total;
        /* flush_injection 自己会加 lock，这里必须先解锁再调用，否则 sender 线程
         * 对非递归 mutex 二次加锁，会卡死在 futex 上。 */
        int need_flush = (wl_skip[conn] == 0);
        pthread_mutex_unlock(&lock);
        if (need_flush)
            flush_injection(conn);
    }

    /* 发送失败/未发出时恢复调用前的余量，下次重试还要跳过它。 */
    if (buf && have_skip_before && rc <= 0) {
        pthread_mutex_lock(&lock);
        wl_skip[conn] = skip_before;
        pthread_mutex_unlock(&lock);
    }

    /* 部分发送把一条消息切成两半时，下次跳过它的余量，保持边界对齐。 */
    if (buf && rc > 0 && (size_t)rc < total) {
        size_t skip;
        if (have_skip_before && (size_t)rc <= skip_before)
            /* 还没发完余量那条消息：用调用前余量减已发数，不要另算、会丢掉没吃完的部分。 */
            skip = skip_before - (size_t)rc;
        else if ((size_t)rc < parse_start)
            skip = parse_start - (size_t)rc;
        else
            skip = message_end_at(buf, total, parse_start, (size_t)rc) - (size_t)rc;
        pthread_mutex_lock(&lock);
        wl_skip[conn] = skip;
        pthread_mutex_unlock(&lock);
        if (debug)
            LOG("partial send (%zd/%zu), skip %zu next", rc, total, skip);
    }

    free(tmp);
    return rc;
}

/* ---------------- 接收方向：补发 xdg_toplevel.close ---------------- */

/* 推进接收流的消息边界状态（消息头可能被拆在两次 recvmsg 之间）。 */
static void in_scan(int conn, const uint8_t *p, size_t n)
{
    while (n && !in_broken[conn]) {
        if (in_remain[conn]) {
            size_t k = n < in_remain[conn] ? n : in_remain[conn];
            in_remain[conn] -= k;
            p += k;
            n -= k;
            continue;
        }
        size_t k = 8 - in_hdr_len[conn];
        if (k > n)
            k = n;
        memcpy(in_hdr[conn] + in_hdr_len[conn], p, k);
        in_hdr_len[conn] += k;
        p += k;
        n -= k;
        if (in_hdr_len[conn] == 8) {
            size_t size = get_u32(in_hdr[conn] + 4) >> 16;
            in_hdr_len[conn] = 0;
            if (size < 8 || (size & 3)) {
                in_broken[conn] = 1; /* 跟丢了：这条连接不再注入 */
                LOG("lost track of incoming wayland messages, no longer injecting events");
                return;
            }
            in_remain[conn] = size - 8;
        }
    }
}

/* 把 len 字节写进 iov 里第 off 字节起的位置（调用方已确认放得下）。 */
static void iov_write(struct msghdr *msg, size_t off, const uint8_t *src, size_t len)
{
    for (size_t i = 0; i < msg->msg_iovlen && len; i++) {
        struct iovec *v = &msg->msg_iov[i];
        if (off >= v->iov_len) {
            off -= v->iov_len;
            continue;
        }
        size_t k = v->iov_len - off;
        if (k > len)
            k = len;
        memcpy((uint8_t *)v->iov_base + off, src, k);
        src += k;
        len -= k;
        off = 0;
    }
}

ssize_t recvmsg(int fd, struct msghdr *msg, int flags)
{
    pthread_once(&io_once, resolve_io);
    ssize_t rc = real_recvmsg(fd, msg, flags);
    if (disabled || rc <= 0 || !msg || !msg->msg_iov || (flags & MSG_PEEK))
        return rc;
    int conn = tracked_fd(fd);
    if (conn < 0)
        return rc;

    pthread_mutex_lock(&lock);
    size_t left = (size_t)rc, cap = 0;
    for (size_t i = 0; i < msg->msg_iovlen; i++) {
        struct iovec *v = &msg->msg_iov[i];
        cap += v->iov_len;
        if (left) {
            size_t k = v->iov_len < left ? v->iov_len : left;
            in_scan(conn, v->iov_base, k);
            left -= k;
        }
    }
    player_timeout_check(now_sec());

    /* 只在消息边界上、且这次读的缓冲区还放得下时才补发 */
    while (in_close_n[conn] && !in_broken[conn] && !in_remain[conn] && !in_hdr_len[conn] &&
           cap - (size_t)rc >= 8) {
        uint32_t id = in_close[conn][--in_close_n[conn]];
        uint8_t ev[8];
        put_u32(ev, id);
        put_u32(ev + 4, (uint32_t)((8u << 16) | 1u)); /* xdg_toplevel.close */
        iov_write(msg, (size_t)rc, ev, sizeof ev);
        rc += (ssize_t)sizeof ev;
        LOG("asked QQ to close its 视频播放器 window %u", id);
    }
    pthread_mutex_unlock(&lock);
    return rc;
}

/* ---------------- open 系列：记下主进程打开的视频文件 ---------------- */

#define OPEN_MODE(flags, mode)                                   \
    do {                                                         \
        if ((flags) & O_CREAT || ((flags) & O_TMPFILE) == O_TMPFILE) { \
            va_list ap;                                          \
            va_start(ap, flags);                                 \
            mode = va_arg(ap, mode_t);                           \
            va_end(ap);                                          \
        }                                                        \
    } while (0)

typedef int (*open_fn)(const char *, int, ...);
typedef int (*openat_fn)(int, const char *, int, ...);
typedef int (*open2_fn)(const char *, int);
typedef int (*openat2_fn)(int, const char *, int);

#define REAL(name, type)                                         \
    static type real_##name;                                     \
    if (!real_##name)                                            \
        real_##name = (type)dlsym(RTLD_NEXT, #name)

static int after_open(const char *path, int flags, int fd)
{
    if (fd >= 0 && video_redirect && !disabled) {
        int saved = errno;
        note_open(path, flags, fd);
        errno = saved;
    }
    return fd;
}

int open(const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    REAL(open, open_fn);
    return after_open(path, flags, real_open(path, flags, mode));
}

int open64(const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    REAL(open64, open_fn);
    return after_open(path, flags, real_open64(path, flags, mode));
}

int openat(int dirfd, const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    REAL(openat, openat_fn);
    return after_open(path, flags, real_openat(dirfd, path, flags, mode));
}

int openat64(int dirfd, const char *path, int flags, ...)
{
    mode_t mode = 0;
    OPEN_MODE(flags, mode);
    REAL(openat64, openat_fn);
    return after_open(path, flags, real_openat64(dirfd, path, flags, mode));
}

int __open_2(const char *path, int flags)
{
    REAL(__open_2, open2_fn);
    return after_open(path, flags, real___open_2(path, flags));
}

int __open64_2(const char *path, int flags)
{
    REAL(__open64_2, open2_fn);
    return after_open(path, flags, real___open64_2(path, flags));
}

int __openat_2(int dirfd, const char *path, int flags)
{
    REAL(__openat_2, openat2_fn);
    return after_open(path, flags, real___openat_2(dirfd, path, flags));
}

int __openat64_2(int dirfd, const char *path, int flags)
{
    REAL(__openat64_2, openat2_fn);
    return after_open(path, flags, real___openat64_2(dirfd, path, flags));
}
