/*
 * qq-wl-portal：给 QQ 补上缺失的 Wayland 共享源选择器。
 *
 * 背景（QQ 3.2.34，avsdk/broadcast-core.so）：
 *   - IsWayland() 只看 getenv("XDG_SESSION_TYPE") == "wayland"；
 *   - Wayland 分支 MonitorCapture_WaylandProc 把上层传来的 64 位「显示器句柄」
 *     拆成 fd（低 32 位）和 node id（高 32 位），
 *     分别交给 pw_context_connect_fd / pw_stream_connect；
 *   - 本该由 CaptureSelector 通过 portal 填好这两个值，但上层从不调用它，
 *     传进来的仍是 X11 显示器编号，于是连不上。
 *
 * 另外修正「共享设备音频」：broadcast-core 的 AudioCapture_Init 只接受采样格式为
 * S16LE / FLOAT32LE 的输出设备，否则返回 E_NOTIMPL（0x80004001），声卡是 s32le 时
 * 系统声音就共享不了。见文件末尾的 pa_context_get_*_info_by_name 包装。
 *
 * 还修正了 QQ 采集代码的一个 bug：共享内存帧它按 width*4 整块 memcpy，
 * 忽略了 chunk->stride / offset，合成器给的行有填充时（常见于共享单个窗口）画面会斜切成条纹。
 * 见「5. 修正共享内存帧的行跨度」。
 *
 * 本库做三件事（只影响 broadcast-core.so，QQ 其余部分看到的一切照旧）：
 *   1. broadcast-core 读取 XDG_SESSION_TYPE 时返回 "wayland"，让它走 Wayland 分支；
 *   2. broadcast-core 通过 dlsym 取 pw_context_connect_fd / pw_stream_connect /
 *      pw_core_disconnect 时，换成本库的包装函数；
 *   3. 包装函数里自己走一遍 xdg-desktop-portal ScreenCast 流程（会弹出合成器的
 *      选择框），把真正的 PipeWire fd 和 node id 换进去；断开时关闭 portal 会话。
 *
 * 另外修正 QQ 采集代码的另一个 bug：Wayland 采集每帧都会重建采集用的上传纹理和
 * PBO（尺寸没变也不会跳过），4K 下每帧多出两个 31.6MB 的 DRM GEM，i915 上不回收，
 * drm-total-system0 无限增长直到 OOM。见「7. 共享时每帧重建上传纹理与 PBO」。
 *
 * 另外修正语音通话的麦克风延迟：语音引擎（avsdk/libAVSDKPlugin.so）打开麦克风时不给缓冲参数，
 * 服务端按默认给 2 秒的录音分片，对方 3 秒多才听到。见「4½. 语音通话的麦克风缓冲」。
 *
 * 另外在 QQ 主进程里去掉一处 Chromium 的崩溃检查（窗口几何为空时闪退，issue #1），
 * 见「6. 窗口几何为空时不再闪退」。
 *
 * 用法：LD_PRELOAD=libqq-wl-portal.so XDG_SESSION_TYPE=x11 linuxqq ...
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <gio/gio.h>
#include <gio/gunixfdlist.h>
#include <pthread.h>
#include <pipewire/stream.h>
#include <pulse/introspect.h>
#include <pulse/stream.h>
#include <pulse/timeval.h>
#include <spa/param/video/format-utils.h>
#include <stddef.h>
#include <stdlib.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/mman.h>
#include <link.h>
#include <limits.h>
#include <unistd.h>

#define LOG(...) fprintf(stderr, "[qq-wl-portal pid=%ld] " __VA_ARGS__), \
                 fputc('\n', stderr)

#define PORTAL_BUS "org.freedesktop.portal.Desktop"
#define PORTAL_PATH "/org/freedesktop/portal/desktop"
#define SCREENCAST_IFACE "org.freedesktop.portal.ScreenCast"

/* ---------- 调用方判断 ---------- */

static int from_library(const void *caller, const char *lib)
{
    Dl_info info;

    if (!dladdr(caller, &info) || !info.dli_fname)
        return 0;

    const char *base = strrchr(info.dli_fname, '/');
    return !strcmp(base ? base + 1 : info.dli_fname, lib);
}

static int from_broadcast_core(const void *caller)
{
    return from_library(caller, "broadcast-core.so");
}

/* ---------- 总开关 ---------- */

#ifndef QQWL_VERSION
#define QQWL_VERSION "dev"
#endif

static char *lookup_env(const char *name);

/* 环境变量开关：存在且不为 "0" 即为开。 */
static int qqwl_flag(const char *name)
{
    const char *v = lookup_env(name);
    return v && *v && strcmp(v, "0");
}

/* QQ_WL_NATIVE_DISABLE=1 时所有拦截都不生效，用于排查问题。 */
static int enabled(void)
{
    static int state = -1;

    if (state < 0)
        state = !qqwl_flag("QQ_WL_NATIVE_DISABLE");
    return state;
}

/* ---------- 1. getenv ---------- */

/*
 * 交给加载顺序在我们之后的那个 getenv（RTLD_NEXT），不一定是 libc 的：
 * flatpak 版 QQ 由 zypak 启动，zypak 在沙盒子进程里自己也替换了 getenv（据此伪装 getpid
 * 通过 Chromium 的沙盒自检），而 ZYPAK_LD_PRELOAD 里的库排在它前面。自己遍历 environ
 * 或直接取 libc 的版本都会绕过它，沙盒中的 zygote 就起不来（Failed sending zygote boot message）。
 *
 * 我们拦截了 dlsym，所以先用 dlvsym 取真正的 dlsym，再从本库里调用它，RTLD_NEXT 才以本库为起点。
 */
static char *lookup_env(const char *name)
{
    static char *(*next)(const char *);

    if (!next) {
        void *(*real_dlsym)(void *, const char *) =
            (void *(*)(void *, const char *))dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.34");
        if (!real_dlsym)
            real_dlsym = (void *(*)(void *, const char *))dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.2.5");
        if (real_dlsym)
            next = (char *(*)(const char *))real_dlsym(RTLD_NEXT, "getenv");
    }
    return next && name ? next(name) : NULL;
}

char *getenv(const char *name)
{
    if (name && !strcmp(name, "XDG_SESSION_TYPE") && enabled() &&
        from_broadcast_core(__builtin_return_address(0)))
        return (char *)"wayland";

    return lookup_env(name);
}

/* ---------- 3. portal 流程 ---------- */

struct pw_core;
struct pw_context;
struct pw_properties;
struct pw_stream;
struct spa_pod;

typedef struct pw_core *(*connect_fd_fn)(struct pw_context *, int,
                                         struct pw_properties *, size_t);
typedef int (*stream_connect_fn)(struct pw_stream *, int, uint32_t, int,
                                 const struct spa_pod **, uint32_t);
typedef int (*core_disconnect_fn)(struct pw_core *);

static connect_fd_fn real_connect_fd;
static stream_connect_fn real_stream_connect;
static core_disconnect_fn real_core_disconnect;

/* 当前（唯一）一次共享的状态。QQ 同一时间只有一路屏幕共享。 */
static pthread_mutex_t state_lock = PTHREAD_MUTEX_INITIALIZER;
static struct pw_core *active_core;
static char *active_session;
static uint32_t active_node = UINT32_MAX;

/*
 * portal 会话绑定在发起请求的 D-Bus 连接上，连接一断会话就被收回。
 * g_bus_get_sync 返回的共享连接在最后一个引用释放时会被关闭，
 * 而 ppapi 进程里没有别人持有它，所以这里常驻持有一份。
 */
static GDBusConnection *bus(void)
{
    static GDBusConnection *conn;
    static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

    pthread_mutex_lock(&lock);
    if (!conn || g_dbus_connection_is_closed(conn)) {
        GError *error = NULL;
        if (conn)
            g_object_unref(conn);
        conn = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, &error);
        if (!conn) {
            LOG("session bus: %s", (long)getpid(), error->message);
            g_error_free(error);
        }
    }
    pthread_mutex_unlock(&lock);
    return conn;
}

struct waiter {
    GMainLoop *loop;
    guint32 response;
    GVariant *results;
    int done;
};

static void on_response(GDBusConnection *conn, const char *sender,
                        const char *path, const char *iface,
                        const char *signal, GVariant *params, gpointer data)
{
    (void)conn; (void)sender; (void)path; (void)iface; (void)signal;
    struct waiter *w = data;

    g_variant_get(params, "(u@a{sv})", &w->response, &w->results);
    w->done = 1;
    g_main_loop_quit(w->loop);
}

static gboolean on_timeout(gpointer data)
{
    g_main_loop_quit(((struct waiter *)data)->loop);
    return G_SOURCE_REMOVE;
}

/*
 * 调用一个返回 Request 的 portal 方法并等待其 Response 信号。
 * options 必须是尚未 end 的 a{sv} builder，本函数会往里加 handle_token。
 * 成功返回 results（调用方 unref），失败/取消返回 NULL。
 */
static GVariant *portal_request(GDBusConnection *conn, GMainContext *ctx,
                                const char *method, const char *session,
                                GVariantBuilder *options, int timeout_s)
{
    static int counter;
    char token[64];
    snprintf(token, sizeof(token), "qqwlportal%ld_%d",
             (long)getpid(), ++counter);
    g_variant_builder_add(options, "{sv}", "handle_token",
                          g_variant_new_string(token));

    /* 预测 request 路径，先订阅再调用，避免错过信号。 */
    char *sender = g_strdup(g_dbus_connection_get_unique_name(conn) + 1);
    for (char *p = sender; *p; ++p)
        if (*p == '.')
            *p = '_';
    char *request_path = g_strdup_printf(
        PORTAL_PATH "/request/%s/%s", sender, token);
    g_free(sender);

    struct waiter w = { .loop = g_main_loop_new(ctx, FALSE) };
    guint sub = g_dbus_connection_signal_subscribe(
        conn, PORTAL_BUS, "org.freedesktop.portal.Request", "Response",
        request_path, NULL, G_DBUS_SIGNAL_FLAGS_NO_MATCH_RULE, on_response,
        &w, NULL);

    GVariant *params;
    if (!strcmp(method, "CreateSession"))
        params = g_variant_new("(a{sv})", options);
    else if (!strcmp(method, "Start"))
        params = g_variant_new("(osa{sv})", session, "", options);
    else
        params = g_variant_new("(oa{sv})", session, options);

    GError *error = NULL;
    GVariant *reply = g_dbus_connection_call_sync(
        conn, PORTAL_BUS, PORTAL_PATH, SCREENCAST_IFACE, method, params,
        G_VARIANT_TYPE("(o)"), G_DBUS_CALL_FLAGS_NONE, -1, NULL, &error);

    if (!reply) {
        LOG("%s failed: %s", (long)getpid(), method, error->message);
        g_error_free(error);
    } else {
        g_variant_unref(reply);
        GSource *timer = g_timeout_source_new_seconds(timeout_s);
        g_source_set_callback(timer, on_timeout, &w, NULL);
        g_source_attach(timer, ctx);
        if (!w.done)
            g_main_loop_run(w.loop);
        g_source_destroy(timer);
        g_source_unref(timer);
        if (!w.done)
            LOG("%s timed out", (long)getpid(), method);
        else if (w.response != 0)
            LOG("%s response=%u (1=用户取消, 2=失败)",
                (long)getpid(), method, w.response);
    }

    g_dbus_connection_signal_unsubscribe(conn, sub);
    g_main_loop_unref(w.loop);
    g_free(request_path);

    if (w.done && w.response == 0)
        return w.results;
    if (w.results)
        g_variant_unref(w.results);
    return NULL;
}

static void close_session(GDBusConnection *conn, const char *session)
{
    GVariant *r = g_dbus_connection_call_sync(
        conn, PORTAL_BUS, session, "org.freedesktop.portal.Session", "Close",
        NULL, NULL, G_DBUS_CALL_FLAGS_NONE, -1, NULL, NULL);
    if (r)
        g_variant_unref(r);
}

static guint32 cursor_mode(GDBusConnection *conn)
{
    GVariant *r = g_dbus_connection_call_sync(
        conn, PORTAL_BUS, PORTAL_PATH, "org.freedesktop.DBus.Properties",
        "Get", g_variant_new("(ss)", SCREENCAST_IFACE, "AvailableCursorModes"),
        G_VARIANT_TYPE("(v)"), G_DBUS_CALL_FLAGS_NONE, -1, NULL, NULL);
    guint32 modes = 0;

    if (r) {
        GVariant *v;
        g_variant_get(r, "(v)", &v);
        modes = g_variant_get_uint32(v);
        g_variant_unref(v);
        g_variant_unref(r);
    }
    /* 2 = 光标画进画面；不支持就 1 = 隐藏。 */
    return (modes & 2) ? 2 : 1;
}

/*
 * 完整走一遍 CreateSession → SelectSources → Start → OpenPipeWireRemote。
 * 成功返回 PipeWire fd 并填 node/session，失败返回 -1。
 */
static int run_portal(uint32_t *node, char **session_out)
{
    GError *error = NULL;
    GDBusConnection *conn = bus();
    if (!conn)
        return -1;

    /* 在本线程私有的 main context 里等信号，不干扰 QQ 自己的事件循环。 */
    GMainContext *ctx = g_main_context_new();
    g_main_context_push_thread_default(ctx);

    int fd = -1;
    char *session = NULL;
    GVariant *results;
    GVariantBuilder opts;

    g_variant_builder_init(&opts, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&opts, "{sv}", "session_handle_token",
                          g_variant_new_string("qqwlportal"));
    results = portal_request(conn, ctx, "CreateSession", NULL, &opts, 30);
    if (!results)
        goto out;
    g_variant_lookup(results, "session_handle", "s", &session);
    g_variant_unref(results);
    if (!session)
        goto out;

    g_variant_builder_init(&opts, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&opts, "{sv}", "types", g_variant_new_uint32(1 | 2));
    g_variant_builder_add(&opts, "{sv}", "multiple",
                          g_variant_new_boolean(FALSE));
    g_variant_builder_add(&opts, "{sv}", "cursor_mode",
                          g_variant_new_uint32(cursor_mode(conn)));
    results = portal_request(conn, ctx, "SelectSources", session, &opts, 30);
    if (!results)
        goto fail;
    g_variant_unref(results);

    /* 这一步合成器弹出选择框，给用户足够时间。 */
    g_variant_builder_init(&opts, G_VARIANT_TYPE("a{sv}"));
    results = portal_request(conn, ctx, "Start", session, &opts, 300);
    if (!results)
        goto fail;

    GVariant *streams = g_variant_lookup_value(
        results, "streams", G_VARIANT_TYPE("a(ua{sv})"));
    if (streams && g_variant_n_children(streams) > 0)
        g_variant_get_child(streams, 0, "(u@a{sv})", node, NULL);
    else
        *node = UINT32_MAX;
    if (streams)
        g_variant_unref(streams);
    g_variant_unref(results);
    if (*node == UINT32_MAX) {
        LOG("Start returned no stream", (long)getpid());
        goto fail;
    }

    GUnixFDList *fds = NULL;
    GVariant *reply = g_dbus_connection_call_with_unix_fd_list_sync(
        conn, PORTAL_BUS, PORTAL_PATH, SCREENCAST_IFACE, "OpenPipeWireRemote",
        g_variant_new("(oa{sv})", session, NULL), G_VARIANT_TYPE("(h)"),
        G_DBUS_CALL_FLAGS_NONE, -1, NULL, &fds, NULL, &error);
    if (!reply) {
        LOG("OpenPipeWireRemote: %s", (long)getpid(), error->message);
        g_clear_error(&error);
        goto fail;
    }
    gint32 index;
    g_variant_get(reply, "(h)", &index);
    fd = g_unix_fd_list_get(fds, index, NULL);
    g_variant_unref(reply);
    g_object_unref(fds);
    if (fd < 0)
        goto fail;

    *session_out = session;
    session = NULL;
    goto out;

fail:
    close_session(conn, session);
out:
    g_free(session);
    g_main_context_pop_thread_default(ctx);
    g_main_context_unref(ctx);
    return fd;
}

/* ---------- 包装函数 ---------- */

static struct pw_core *wrap_connect_fd(struct pw_context *context, int fd,
                                       struct pw_properties *props,
                                       size_t user_data_size)
{
    /* 真函数没解析出来时只好原样失败，让 QQ 走它自己的失败路径。 */
    if (!real_connect_fd)
        return NULL;

    /* fd 其实是 QQ 传来的 X11 显示器编号的低 32 位，不能交给 PipeWire（会被关掉）。 */
    LOG("v" QQWL_VERSION ": broadcast-core asked to connect fd=%d, opening portal",
        (long)getpid(), fd);

    uint32_t node = UINT32_MAX;
    char *session = NULL;
    int real_fd = run_portal(&node, &session);

    if (real_fd < 0) {
        /* 取消或失败：给一个必然连不上的 socket，让 QQ 走它自己的失败路径。 */
        int pair[2];
        if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) < 0)
            return NULL;
        close(pair[1]);
        real_fd = pair[0];
        LOG("portal failed or cancelled; capture will show nothing",
            (long)getpid());
    } else {
        LOG("portal ok: pipewire fd=%d node=%u", (long)getpid(), real_fd,
            node);
    }

    struct pw_core *core = real_connect_fd(context, real_fd, props,
                                           user_data_size);

    pthread_mutex_lock(&state_lock);
    if (active_session) {
        /* 上一轮没走到 disconnect（理论上不会发生），这里兜底关掉。 */
        if (bus())
            close_session(bus(), active_session);
        g_free(active_session);
    }
    active_core = core;
    active_session = session;
    active_node = node;
    pthread_mutex_unlock(&state_lock);
    return core;
}

static int connect_linear_dmabuf(struct pw_stream *stream, int direction,
                                 uint32_t target_id, int flags,
                                 const struct spa_pod **params, uint32_t n_params);

static int wrap_stream_connect(struct pw_stream *stream, int direction,
                               uint32_t target_id, int flags,
                               const struct spa_pod **params,
                               uint32_t n_params)
{
    /* 真函数没解析出来时无路可走，返回 ENOSYS 让 QQ 走失败路径。 */
    if (!real_stream_connect)
        return -ENOSYS;

    pthread_mutex_lock(&state_lock);
    uint32_t node = active_node;
    pthread_mutex_unlock(&state_lock);

    if (node != UINT32_MAX) {
        LOG("stream connect target %u -> %u", (long)getpid(), target_id, node);
        target_id = node;
    }
    return connect_linear_dmabuf(stream, direction, target_id, flags, params,
                                 n_params);
}

static void clear_stream_captures(void);

static int wrap_core_disconnect(struct pw_core *core)
{
    char *session = NULL;
    int result;

    pthread_mutex_lock(&state_lock);
    if (core && core == active_core) {
        session = active_session;
        active_session = NULL;
        active_core = NULL;
        active_node = UINT32_MAX;
    }
    pthread_mutex_unlock(&state_lock);

    /* 真函数没解析出来时只关 portal 会话，这边返回 ENOSYS。 */
    result = real_core_disconnect ? real_core_disconnect(core) : -ENOSYS;

    /* core 断开后 QQ 的 MonitorCapture 可能先于 stream 销毁；清掉保存的裸指针，
     * 避免后续 wrap_dequeue 把已释放对象当 capture 写坏。 */
    clear_stream_captures();

    if (session) {
        if (bus())
            close_session(bus(), session);
        LOG("share ended, portal session closed", (long)getpid());
        g_free(session);
    }
    return result;
}

/* ---------- 5. 修正共享内存帧的行跨度 ---------- */

/*
 * QQ 的 OnStreamProcess 对共享内存帧（MemPtr/MemFd）这样处理：
 *     memcpy(pbo, datas[0].data, width * height * 4);
 * 完全忽略 chunk->offset 和 chunk->stride。合成器的每行带填充时
 * （stride > width*4，共享宽度不规整的窗口时很常见），画面会逐行错位成斜条纹。
 *
 * 修法：额外挂一个监听器记录协商出的宽高；取帧时如果行有填充或有偏移，
 * 就把帧重新排成紧凑的一块，临时把 datas[0].data 指过去，还帧时再改回来。
 * DMA-BUF 帧 QQ 会正确使用 stride，不处理。
 */
typedef int (*add_listener_fn)(struct pw_stream *, struct spa_hook *,
                               const struct pw_stream_events *, void *);
typedef struct pw_buffer *(*dequeue_fn)(struct pw_stream *);
typedef int (*queue_fn)(struct pw_stream *, struct pw_buffer *);
typedef void (*stream_destroy_fn)(struct pw_stream *);

static add_listener_fn real_add_listener;
static dequeue_fn real_dequeue;
static queue_fn real_queue;
static stream_destroy_fn real_stream_destroy;

struct stream_info {
    struct stream_info *next;
    struct pw_stream *stream;
    /*
     * 引用计数，只在 streams_lock 下增减：链表本身持有一份，find_stream 借出时
     * 再加一份，调用方用完 stream_put 归还。归零时才释放 packed 和结构体，
     * 避免 find_stream 解锁后返回裸指针、另一边 wrap_stream_destroy 已经 free 的 UAF
     * （issue #83）。
     */
    int refs;
    struct spa_hook hook;
    uint32_t width, height;
    uint8_t *packed;
    size_t packed_size;
    /* 被 patch 的 buffer 与它原来的 data 指针。允许多帧同时在手（dequeue 多次再
     * queue），所以按 buffer 分别记录，不能只存一个槽位。读写都在 streams_lock 下。 */
    struct pw_buffer *patch_buf[16];
    void *patch_orig[16];
    int n_patches;
    int32_t logged_stride;
    /* QQ 的 MonitorCapture 对象（pw_stream_add_listener 传进来的 data），用于第 7 节。 */
    void *capture;
    uint32_t alloc_w, alloc_h;
    int reuse_logged;
    /* 只给 DMA-BUF 的合成器（niri 26.04）用：走 QQ 已有的单平面 EGL 导入路径。 */
    void *dmabuf_capture;
    int dmabuf_linear, dmabuf_ready, dmabuf_buffer_logged, dmabuf_invalidate;
    /* 连续被拒的 DMA-BUF 帧数，攒够就关掉 LINEAR 改走普通路径。 */
    int dmabuf_rejected;
};

static pthread_mutex_t streams_lock = PTHREAD_MUTEX_INITIALIZER;
static struct stream_info *streams;

/*
 * 找到对应的 stream_info 并借出一份引用（refs++），没找到返回 NULL。
 * 在调用方 stream_put 之前，返回的指针即使碰上别的线程 wrap_stream_destroy 也有效。
 */
static struct stream_info *find_stream(struct pw_stream *stream)
{
    pthread_mutex_lock(&streams_lock);
    struct stream_info *s = streams;
    while (s && s->stream != stream)
        s = s->next;
    if (s)
        s->refs++;
    pthread_mutex_unlock(&streams_lock);
    return s;
}

/* 归还一份引用（链表持有的或 find_stream 借出的），归零后真正释放。 */
static void stream_put(struct stream_info *s)
{
    int zero;

    if (!s)
        return;
    pthread_mutex_lock(&streams_lock);
    zero = --s->refs == 0;
    pthread_mutex_unlock(&streams_lock);
    if (zero) {
        free(s->packed);
        free(s);
    }
}

/* 记录被 patch 的 buffer 原指针；同一个 buffer 重复 patch 时只更新原指针。 */
static void patch_record(struct stream_info *s, struct pw_buffer *b, void *orig)
{
    pthread_mutex_lock(&streams_lock);
    for (int i = 0; i < s->n_patches; i++) {
        if (s->patch_buf[i] == b) {
            s->patch_orig[i] = orig;
            pthread_mutex_unlock(&streams_lock);
            return;
        }
    }
    if (s->n_patches < 16) {
        s->patch_buf[s->n_patches] = b;
        s->patch_orig[s->n_patches] = orig;
        s->n_patches++;
    }
    pthread_mutex_unlock(&streams_lock);
}

/* 取回并移除某 buffer 的原指针；没记录返回 NULL。 */
static void *patch_take(struct stream_info *s, struct pw_buffer *b)
{
    void *orig = NULL;
    pthread_mutex_lock(&streams_lock);
    for (int i = 0; i < s->n_patches; i++) {
        if (s->patch_buf[i] == b) {
            orig = s->patch_orig[i];
            s->patch_buf[i] = s->patch_buf[--s->n_patches];
            s->patch_orig[i] = s->patch_orig[s->n_patches];
            break;
        }
    }
    pthread_mutex_unlock(&streams_lock);
    return orig;
}

/* core 断开时清掉所有 stream 保存的 MonitorCapture 裸指针。 */
static void clear_stream_captures(void)
{
    pthread_mutex_lock(&streams_lock);
    for (struct stream_info *s = streams; s; s = s->next) {
        s->capture = NULL;
        s->dmabuf_capture = NULL;
    }
    pthread_mutex_unlock(&streams_lock);
}

static void on_param_changed(void *data, uint32_t id, const struct spa_pod *param)
{
    struct stream_info *s = data;
    uint32_t media_type, media_subtype;
    struct spa_video_info_raw raw;

    if (id != SPA_PARAM_Format || !param)
        return;
    if (spa_format_parse(param, &media_type, &media_subtype) < 0 ||
        media_type != SPA_MEDIA_TYPE_video ||
        media_subtype != SPA_MEDIA_SUBTYPE_raw)
        return;
    spa_zero(raw);
    if (spa_format_video_raw_parse(param, &raw) < 0)
        return;
    s->width = raw.size.width;
    s->height = raw.size.height;
    s->logged_stride = 0;
    if (s->dmabuf_linear) {
        const struct spa_pod_prop *mod = spa_pod_find_prop(param, NULL,
                                                          SPA_FORMAT_VIDEO_modifier);
        s->dmabuf_ready = mod && !(mod->flags & SPA_POD_PROP_FLAG_DONT_FIXATE) &&
            (raw.flags & SPA_VIDEO_FLAG_MODIFIER) && raw.modifier == 0 &&
            raw.format == SPA_VIDEO_FORMAT_BGRx;
        s->dmabuf_invalidate = 1;
        /* 协商成共享内存时什么都不记，大多数合成器都走这条。 */
        if (mod)
            LOG("DMA-BUF format: %ux%u format=%u modifier=%#llx ready=%d",
                (long)getpid(), raw.size.width, raw.size.height, raw.format,
                (unsigned long long)raw.modifier, s->dmabuf_ready);
    }
    /*
     * 第 7 节：尺寸不变时格式也可能变（换像素格式、带不带 modifier 即 SHM/DMA-BUF），
     * 而 QQ 建纹理用的格式、swizzle、要不要建 PBO 都取决于它，所以每次重新协商都放行一次重建。
     */
    s->alloc_w = s->alloc_h = 0;
    LOG("stream format %ux%u (video format %u)", (long)getpid(),
        s->width, s->height, raw.format);
}

static const struct pw_stream_events stride_events = {
    PW_VERSION_STREAM_EVENTS,
    .param_changed = on_param_changed,
};

static void *frame_reuse_capture(const struct pw_stream_events *events, void *data);
static void *linear_dmabuf_capture(const struct pw_stream_events *events, void *data);

static int wrap_add_listener(struct pw_stream *stream, struct spa_hook *hook,
                             const struct pw_stream_events *events, void *data)
{
    struct stream_info *found;
    int r;

    if (!real_add_listener)
        return -ENOSYS;
    r = real_add_listener(stream, hook, events, data);

    found = find_stream(stream);
    if (found) {
        /* 已经有记录，只归还借出的引用。 */
        stream_put(found);
    } else {
        struct stream_info *s = calloc(1, sizeof(*s));
        if (s) {
            s->stream = stream;
            s->refs = 1; /* 链表自己持有的那一份 */
            s->capture = frame_reuse_capture(events, data);
            s->dmabuf_capture = linear_dmabuf_capture(events, data);
            /* 在 QQ 自己的监听器之后注册，param_changed 时两者都会收到。 */
            real_add_listener(stream, &s->hook, &stride_events, s);
            pthread_mutex_lock(&streams_lock);
            struct stream_info *dup = streams;
            while (dup && dup->stream != stream) dup = dup->next;
            if (dup) {
                /* 另一个线程在 find_stream 之后先插入了；丢弃自己这份，避免两条记录。 */
                pthread_mutex_unlock(&streams_lock);
                stream_put(s);
            } else {
                s->next = streams;
                streams = s;
                pthread_mutex_unlock(&streams_lock);
            }
        }
    }
    return r;
}

static void wrap_stream_destroy(struct pw_stream *stream)
{
    struct stream_info *s = NULL;

    /* 真函数没解析出来就什么都不能做，链表也不能动。 */
    if (!real_stream_destroy)
        return;

    pthread_mutex_lock(&streams_lock);
    for (struct stream_info **p = &streams; *p; p = &(*p)->next) {
        if ((*p)->stream == stream) {
            s = *p;
            *p = s->next;
            break;
        }
    }
    pthread_mutex_unlock(&streams_lock);

    /* pw_stream_destroy 会清掉流上所有监听器，包括我们的 hook。 */
    real_stream_destroy(stream);
    /* 归还链表持有的引用；还有人在用就等它 stream_put 后再释放。 */
    stream_put(s);
}

/* ---------- 7. 共享时每帧重建上传纹理与 PBO ---------- */

/*
 * QQ 3.2.34 的 OnStreamProcess（broadcast-core，0x52af0）每帧都会重建采集用的
 * 上传纹理和 PBO：重建前它比较 capture+0x1f8 / capture+0x1fc 和本帧协商出的宽高，
 * 但这两个字段在整个库的代码里只被读、从未被写，于是条件恒成立，
 * 每帧都 glDeleteTextures + glTexImage2D 一个 宽×高×4 的纹理，非 DMA-BUF 时
 * 再 glDeleteBuffers + glBufferData 一个同样大的 PBO。
 *
 * 4K 下这是每帧 2 × 31.6MB 的 DRM GEM 分配；i915 上这些对象不回收，
 * /proc/<ppapi>/fdinfo 的 drm-total-system0 随帧数单调增长（issue 的 GEM 泄漏）。
 *
 * QQ 把 MonitorCapture 对象作为 pw_stream_add_listener 的 data 传了进来，
 * 而这正是本库已经拦的函数，所以这里替它把「已分配的宽高」写回去：
 * 尺寸没变时让 QQ 跳过重建，只在第一帧（和尺寸、格式变了的那一帧）放行。
 *
 * 写错了的代价远大于多重建一次：QQ 不检查 glMapBuffer 的返回值，跳过了不该跳过的重建，
 * 就会按新尺寸往旧的（或根本没建过的）PBO 里 memcpy。所以：
 *   - 只对认得的代码生效：add_listener 时按 events->process（即 OnStreamProcess）
 *     比对几条用到这些偏移的指令，对不上就整个关掉；
 *   - 只在取到帧时处理：取不到帧时 OnStreamProcess 直接返回、不会重建；
 *   - 放行时把两个字段清零：同一个对象上一次共享结束时纹理和 PBO 已删，
 *     但留下的宽高可能恰好和这次相同。
 *
 * QQ_WL_FRAME_REUSE_DISABLE=1 可以关掉。
 */
#define QQCAP_STREAM  0x1d0   /* MonitorCapture 里存本流 pw_stream 的位置 */
#define QQCAP_FRAME_W 0x1f8   /* 已分配的上传纹理宽 */
#define QQCAP_FRAME_H 0x1fc   /* 已分配的上传纹理高 */
#define QQCAP_TEXTURE 0x204   /* 上传纹理名，0 表示还没建过 */

static int frame_reuse_enabled(void)
{
    static int state = -1;

    if (state < 0)
        state = !qqwl_flag("QQ_WL_FRAME_REUSE_DISABLE");
    return state;
}

/* OnStreamProcess 里用到这些偏移的指令（3.2.34-53644，相对函数开头）。 */
static int capture_code_known(const void *process)
{
#if defined(__x86_64__)
    static const struct {
        uint16_t off;
        uint8_t len;
        uint8_t code[7];
    } sig[] = {
        { 0x011, 7, { 0x48, 0x8b, 0xbf, 0xd0, 0x01, 0x00, 0x00 } }, /* mov 0x1d0(%rdi),%rdi */
        { 0x11a, 7, { 0x44, 0x39, 0xb3, 0xf8, 0x01, 0x00, 0x00 } }, /* cmp %r14d,0x1f8(%rbx) */
        { 0x123, 7, { 0x44, 0x39, 0xbb, 0xfc, 0x01, 0x00, 0x00 } }, /* cmp %r15d,0x1fc(%rbx) */
        { 0x13c, 6, { 0x8b, 0x83, 0x04, 0x02, 0x00, 0x00 } },       /* mov 0x204(%rbx),%eax */
    };

    if (!process || !from_broadcast_core(process))
        return 0;
    /* 只验证「指针落在 broadcast-core 里」不够：偏移可能落到相邻函数。
     * 有符号大小时要求它覆盖最高的偏移 0x2af。 */
    {
        Dl_info info;
        void *extra = NULL;
        if (dladdr1(process, &info, &extra, RTLD_DL_SYMENT) && extra) {
            const ElfW(Sym) *sym = (const ElfW(Sym) *)extra;
            if (sym->st_size > 0 && sym->st_size < 0x2b0)
                return 0;
        }
    }
    for (size_t i = 0; i < sizeof(sig) / sizeof(sig[0]); ++i)
        if (memcmp((const uint8_t *)process + sig[i].off, sig[i].code, sig[i].len))
            return 0;
    return 1;
#else
    (void)process;
    return 0;
#endif
}

/* 认得 QQ 的代码时返回 MonitorCapture 对象，否则返回 NULL（不做第 7 节）。 */
static void *frame_reuse_capture(const struct pw_stream_events *events, void *data)
{
    static int logged;

    if (!data || !events || !frame_reuse_enabled())
        return NULL;
    if (!capture_code_known((const void *)events->process)) {
        if (!logged) {
            logged = 1;
            LOG("unknown OnStreamProcess code, texture reuse off (QQ changed?)",
                (long)getpid());
        }
        return NULL;
    }
    return data;
}

/*
 * QQ_WL_DMABUF：不设时 LINEAR DMA-BUF 排在 QQ 原有格式之后，只在合成器不给共享内存时才会选中；
 * off 关掉；first 排到最前（支持共享内存的合成器上也走 DMA-BUF，排查用）。
 */
static const char *dmabuf_mode(void)
{
    const char *mode = lookup_env("QQ_WL_DMABUF");
    return mode && (!strcmp(mode, "off") || !strcmp(mode, "first")) ? mode : "auto";
}

/* QQ 3.2.34：EGLDisplay 在 +0x10，DMA-BUF 导入缓存的 fd 在 +0x1f4。 */
static void *linear_dmabuf_capture(const struct pw_stream_events *events, void *data)
{
    static int logged;

    if (!strcmp(dmabuf_mode(), "off"))
        return NULL;
#if defined(__x86_64__)
    if (data && events && capture_code_known((const void *)events->process)) {
        const uint8_t *code = (const uint8_t *)events->process;
        if (!memcmp(code + 0x269, "\x39\x83\xf4\x01\x00\x00", 6) &&
            !memcmp(code + 0x2ab, "\x48\x8b\x7b\x10", 4))
            return data;
    }
#else
    (void)events; (void)data;
#endif
    if (!logged) {
        logged = 1;
        LOG("DMA-BUF linear disabled: unknown QQ capture layout", (long)getpid());
    }
    return NULL;
}

static int has_egl_extension(const char *extensions, const char *name)
{
    size_t len = strlen(name);
    const char *p = extensions;
    while (p && (p = strstr(p, name))) {
        if ((p == extensions || p[-1] == ' ') && (p[len] == ' ' || !p[len]))
            return 1;
        p += len;
    }
    return 0;
}

/* 只查询 QQ 自己已初始化的 EGLDisplay；不创建/切换 GL context，不增加链接依赖。 */
static int can_import_linear(void *display)
{
    typedef void (*egl_proc)(void);
    typedef egl_proc (*get_proc_fn)(const char *);
    typedef const char *(*query_string_fn)(void *, int);
    typedef unsigned int (*query_formats_fn)(void *, int, int *, int *);
    typedef unsigned int (*query_modifiers_fn)(void *, int, int, uint64_t *,
                                               unsigned int *, int *);
    void *egl = dlopen("libEGL.so.1", RTLD_LAZY | RTLD_NOLOAD);
    if (!egl || !display) {
        if (egl) dlclose(egl);
        return 0;
    }
    query_string_fn query = (query_string_fn)dlsym(egl, "eglQueryString");
    get_proc_fn proc = (get_proc_fn)dlsym(egl, "eglGetProcAddress");
    int result = 0;
    const char *ext = query ? query(display, 0x3055 /* EGL_EXTENSIONS */) : NULL;
    if (!proc || !has_egl_extension(ext, "EGL_EXT_image_dma_buf_import") ||
        !has_egl_extension(ext, "EGL_EXT_image_dma_buf_import_modifiers"))
        goto out;
    query_formats_fn formats = (query_formats_fn)proc("eglQueryDmaBufFormatsEXT");
    query_modifiers_fn modifiers = (query_modifiers_fn)proc("eglQueryDmaBufModifiersEXT");
    if (!formats || !modifiers || !proc("eglCreateImageKHR") ||
        !proc("glEGLImageTargetTexture2DOES"))
        goto out;
    int fmts[256], nf = 0, nm = 0, found = 0;
    uint64_t mods[256];
    unsigned int external[256];
    /* DRM_FORMAT_XRGB8888；QQ 把 SPA BGRx 转成这个 fourcc。 */
    const int xrgb = 0x34325258;
    if (!formats(display, 256, fmts, &nf) || nf < 0 || nf > 256)
        goto out;
    for (int i = 0; i < nf; ++i)
        if (fmts[i] == xrgb) found = 1;
    if (!found || !modifiers(display, xrgb, 256, mods, external, &nm) ||
        nm < 0 || nm > 256)
        goto out;
    for (int i = 0; i < nm; ++i)
        if (mods[i] == 0 && !external[i]) result = 1;
out:
    dlclose(egl);
    return result;
}

/* 保留 QQ 的尺寸、帧率等限制；仅把 BGRx + LINEAR 作为候选格式。 */
static struct spa_pod *linear_dmabuf_format(const struct spa_pod *param)
{
    uint32_t media, subtype, count, choice;
    const struct spa_pod_prop *prop;
    if (!param || spa_format_parse(param, &media, &subtype) < 0 ||
        media != SPA_MEDIA_TYPE_video || subtype != SPA_MEDIA_SUBTYPE_raw ||
        SPA_POD_OBJECT_ID(param) != SPA_PARAM_EnumFormat ||
        spa_pod_find_prop(param, NULL, SPA_FORMAT_VIDEO_modifier))
        return NULL;
    prop = spa_pod_find_prop(param, NULL, SPA_FORMAT_VIDEO_format);
    if (!prop)
        return NULL;
    const struct spa_pod *values = spa_pod_get_values(&prop->value, &count, &choice);
    if (!values || !spa_pod_is_id(values) ||
        (choice != SPA_CHOICE_None && choice != SPA_CHOICE_Enum))
        return NULL;
    /* Choice 的 n_values 只受 pod 自身体积约束；按 body 长度夹紧，防止越界读。 */
    size_t body = SPA_POD_BODY_SIZE(values);
    if ((size_t)count * sizeof(uint32_t) > body)
        count = (uint32_t)(body / sizeof(uint32_t));
    const uint32_t *ids = SPA_POD_BODY_CONST(values);
    int bgrx = 0;
    for (uint32_t i = 0; i < count; ++i)
        if (ids[i] == SPA_VIDEO_FORMAT_BGRx) bgrx = 1;
    if (!bgrx || SPA_POD_SIZE(param) > 65536)
        return NULL;
    uint32_t size = SPA_POD_SIZE(param) + 64;
    void *storage = malloc(size);
    if (!storage)
        return NULL;
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(storage, size);
    struct spa_pod_frame frame;
    spa_pod_builder_push_object(&b, &frame, SPA_POD_OBJECT_TYPE(param),
                                SPA_POD_OBJECT_ID(param));
    SPA_POD_OBJECT_FOREACH((const struct spa_pod_object *)param, prop) {
        if (prop->key == SPA_FORMAT_VIDEO_format) {
            spa_pod_builder_prop(&b, prop->key, prop->flags);
            spa_pod_builder_id(&b, SPA_VIDEO_FORMAT_BGRx);
        } else {
            spa_pod_builder_raw_padded(&b, prop, SPA_POD_PROP_SIZE(prop));
        }
    }
    spa_pod_builder_prop(&b, SPA_FORMAT_VIDEO_modifier, SPA_POD_PROP_FLAG_MANDATORY);
    spa_pod_builder_long(&b, 0 /* DRM_FORMAT_MOD_LINEAR */);
    struct spa_pod *result = spa_pod_builder_pop(&b, &frame);
    /* ENOSPC 时 builder 会把 offset 推过分配长度但照样返回非 NULL pod，
     * 直接交给 PipeWire 会越界读；按实际写入长度再校验一次。 */
    if (!result || b.state.offset > size) {
        free(storage);
        return NULL;
    }
    return result;
}

static int connect_linear_dmabuf(struct pw_stream *stream, int direction,
                                 uint32_t target_id, int flags,
                                 const struct spa_pod **params, uint32_t n_params)
{
    struct stream_info *s = find_stream(stream);
    if (!s || !s->dmabuf_capture || !params || !n_params || n_params > 64)
        goto original;
    void *display = *(void **)((char *)s->dmabuf_capture + 0x10);
    if (!can_import_linear(display)) {
        LOG("DMA-BUF linear disabled: QQ EGLDisplay cannot import XRGB8888 LINEAR as TEXTURE_2D",
            (long)getpid());
        goto original;
    }
    /*
     * PipeWire 按消费端（QQ）给的顺序挑第一个双方都接受的格式。LINEAR 排在原有格式后面，
     * 给共享内存的合成器（KDE、GNOME、wlroots 系、新版 niri）照旧协商成共享内存，
     * 只给 DMA-BUF 的（niri 26.04）才会落到它。
     */
    int first = !strcmp(dmabuf_mode(), "first");
    const struct spa_pod *offers[128];
    struct spa_pod *owned[64];
    uint32_t n = 0, added = 0;
    for (uint32_t i = 0; i < n_params; ++i) {
        struct spa_pod *dma = linear_dmabuf_format(params[i]);
        if (dma)
            owned[added++] = dma;
    }
    if (!added)
        goto original;
    if (!first)
        for (uint32_t i = 0; i < n_params; ++i)
            offers[n++] = params[i];
    for (uint32_t i = 0; i < added; ++i)
        offers[n++] = owned[i];
    if (first)
        for (uint32_t i = 0; i < n_params; ++i)
            offers[n++] = params[i];
    s->dmabuf_linear = 1;
    LOG("DMA-BUF offer: BGRx modifier=0 (LINEAR) %s %u original params",
        (long)getpid(), first ? "before" : "after", n_params);
    int result = real_stream_connect(stream, direction, target_id, flags, offers, n);
    for (uint32_t i = 0; i < added; ++i) free(owned[i]);
    /* 不再用 s 了，归还借出的引用（可能正好有人要销毁这条流）。 */
    stream_put(s);
    return result;
original:
    stream_put(s);
    if (!real_stream_connect)
        return -ENOSYS;
    return real_stream_connect(stream, direction, target_id, flags, params, n_params);
}

static void keep_frame_buffers(struct stream_info *s, struct pw_stream *stream)
{
    char *cap = s->capture;
    uint32_t tex;

    if (*(void **)(cap + QQCAP_STREAM) != stream) {
        if (!s->reuse_logged) {
            s->reuse_logged = -1;
            LOG("capture layout mismatch at +%#x, texture reuse off (QQ changed?)",
                (long)getpid(), (unsigned)QQCAP_STREAM);
        }
        return;
    }

    tex = *(uint32_t *)(cap + QQCAP_TEXTURE);
    if (tex && s->alloc_w == s->width && s->alloc_h == s->height) {
        *(uint32_t *)(cap + QQCAP_FRAME_W) = s->width;
        *(uint32_t *)(cap + QQCAP_FRAME_H) = s->height;
        if (!s->reuse_logged) {
            s->reuse_logged = 1;
            LOG("reuse capture texture: %ux%u (skip per-frame glTexImage2D/glBufferData)",
                (long)getpid(), s->width, s->height);
        }
        return;
    }
    /* 还没建过、尺寸或格式变了：放行这一帧，清零确保 QQ 一定重建。 */
    *(uint32_t *)(cap + QQCAP_FRAME_W) = 0;
    *(uint32_t *)(cap + QQCAP_FRAME_H) = 0;
    s->alloc_w = s->width;
    s->alloc_h = s->height;
}

static struct pw_buffer *wrap_dequeue(struct pw_stream *stream)
{
    struct pw_buffer *b;
    struct stream_info *s;

    if (!real_dequeue)
        return NULL;
    b = real_dequeue(stream);

    /*
     * 第 7 节必须赶在 OnStreamProcess 的尺寸判断之前，而它就是通过
     * pw_stream_dequeue_buffer 进到这里的。取不到帧时它直接返回、不会重建，
     * 这时若记下「已按新尺寸重建」，下一帧就会跳过真正需要的重建，所以只在有帧时处理。
     */
    s = find_stream(stream);
    if (b && s && s->dmabuf_linear) {
        struct spa_buffer *buffer = b->buffer;
        struct spa_data *d = buffer && buffer->n_datas ? buffer->datas : NULL;
        if (d && d->type == SPA_DATA_DmaBuf) {
            if (buffer->n_datas != 1 || !s->dmabuf_ready || d->fd < 0 || d->fd > INT_MAX ||
                !d->chunk || d->chunk->stride < 0 ||
                (uint64_t)d->chunk->stride < (uint64_t)s->width * 4 ||
                (uint64_t)d->chunk->offset +
                    (uint64_t)d->chunk->stride * s->height > d->maxsize) {
                if (s->dmabuf_buffer_logged != -1)
                    LOG("DMA-BUF frame rejected: planes=%u ready=%d; check fd/stride/chunk/size",
                        (long)getpid(), buffer->n_datas, s->dmabuf_ready);
                s->dmabuf_buffer_logged = -1;
                /*
                 * 一直被拒说明这条路在本机走不通，还回去也只是重复丢帧。
                 * 连续 30 帧后关掉 LINEAR DMA-BUF：后面的帧不再在这里拦截，
                 * 改走普通路径，交给 QQ 自己处理。
                 */
                if (++s->dmabuf_rejected >= 30) {
                    s->dmabuf_linear = 0;
                    s->dmabuf_ready = 0;
                    LOG("DMA-BUF frame rejected %d times in a row; "
                        "linear DMA-BUF off, falling back to normal path",
                        (long)getpid(), s->dmabuf_rejected);
                    s->dmabuf_rejected = 0;
                }
                /* 队列包装还没装时没法把帧还回去，就照原样交给 QQ。 */
                if (!real_queue)
                    goto out;
                real_queue(stream, b);
                b = NULL; /* 帧已还回去 */
                goto out;
            }
            /* 这一帧通过了，连续被拒的计数清零。 */
            s->dmabuf_rejected = 0;
            if (s->dmabuf_invalidate) {
                /* 格式/尺寸重协商时，即使 fd 号码相同也要重新导入。 */
                *(int32_t *)((char *)s->dmabuf_capture + 0x1f4) = -1;
                s->dmabuf_invalidate = 0;
            }
            if (s->dmabuf_buffer_logged != 1)
                LOG("DMA-BUF frame: fd=%lld planes=1 stride=%d offset=%u modifier=0",
                    (long)getpid(), (long long)d->fd, d->chunk->stride, d->chunk->offset);
            s->dmabuf_buffer_logged = 1;
        }
    }
    if (b && s && s->capture && s->width && s->height && enabled())
        keep_frame_buffers(s, stream);

    if (!b || !b->buffer || b->buffer->n_datas < 1 || !enabled())
        goto out;
    if (!s || !s->width || !s->height)
        goto out;

    struct spa_data *d = &b->buffer->datas[0];
    if (d->type == SPA_DATA_DmaBuf || !d->data || !d->chunk)
        goto out;

    size_t row = (size_t)s->width * 4;
    size_t stride = d->chunk->stride > 0 ? (size_t)d->chunk->stride : row;
    size_t offset = d->chunk->offset;
    if ((stride == row && offset == 0) || stride < row || offset >= d->maxsize)
        goto out;

    /* QQ 会从 data 读 width*height*4 字节，所以缓冲区至少这么大。 */
    size_t need = row * s->height;
    if (s->packed_size < need) {
        /* 还有 buffer 的 datas[0].data 指向 s->packed 时不能 realloc，否则旧指针悬空。 */
        pthread_mutex_lock(&streams_lock);
        int busy = s->n_patches > 0;
        pthread_mutex_unlock(&streams_lock);
        if (busy)
            goto out;
        uint8_t *p = realloc(s->packed, need);
        if (!p)
            goto out;
        s->packed = p;
        s->packed_size = need;
    }

    size_t avail = d->maxsize - offset;
    size_t rows = avail >= row ? (avail - row) / stride + 1 : 0;
    if (rows > s->height)
        rows = s->height;

    const uint8_t *src = (const uint8_t *)d->data + offset;
    for (size_t y = 0; y < rows; ++y)
        memcpy(s->packed + y * row, src + y * stride, row);
    if (rows < s->height)
        memset(s->packed + rows * row, 0, (s->height - rows) * row);

    if (s->logged_stride != (int32_t)stride) {
        s->logged_stride = (int32_t)stride;
        LOG("repacking frames: %ux%u stride %zu -> %zu offset %zu", (long)getpid(),
            s->width, s->height, stride, row, offset);
    }

    patch_record(s, b, d->data);
    d->data = s->packed;
out:
    /* 所有分支都在这里归还借出的引用。 */
    stream_put(s);
    return b;
}

static int wrap_queue(struct pw_stream *stream, struct pw_buffer *b)
{
    struct stream_info *s;

    if (!real_queue)
        return -ENOSYS;
    s = find_stream(stream);
    if (s && b && b->buffer && b->buffer->n_datas) {
        void *orig = patch_take(s, b);
        if (orig)
            b->buffer->datas[0].data = orig;
    }
    stream_put(s);
    return real_queue(stream, b);
}

/* ---------- 2. dlsym ---------- */

typedef void *(*dlsym_fn)(void *, const char *);

/* 汇编蹦床（dlsym_trampoline.S）直接跳到这里，所以不能是 static。 */
__attribute__((visibility("hidden"))) dlsym_fn qqwl_real_dlsym;

static void resolve_dlsym(void)
{
    qqwl_real_dlsym = (dlsym_fn)dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.34");
    if (!qqwl_real_dlsym)
        qqwl_real_dlsym = (dlsym_fn)dlvsym(RTLD_NEXT, "dlsym", "GLIBC_2.2.5");
}

__attribute__((constructor))
static void init_dlsym(void)
{
    if (!qqwl_real_dlsym)
        resolve_dlsym();
}

static void *intercept(void *handle, const char *name)
{
    void *real = qqwl_real_dlsym(handle, name);

    if (!real)
        return NULL;
    if (!strcmp(name, "pw_context_connect_fd")) {
        real_connect_fd = (connect_fd_fn)real;
        return (void *)wrap_connect_fd;
    }
    if (!strcmp(name, "pw_stream_connect")) {
        real_stream_connect = (stream_connect_fn)real;
        return (void *)wrap_stream_connect;
    }
    if (!strcmp(name, "pw_core_disconnect")) {
        real_core_disconnect = (core_disconnect_fn)real;
        return (void *)wrap_core_disconnect;
    }
    if (!strcmp(name, "pw_stream_add_listener")) {
        real_add_listener = (add_listener_fn)real;
        return (void *)wrap_add_listener;
    }
    if (!strcmp(name, "pw_stream_dequeue_buffer")) {
        real_dequeue = (dequeue_fn)real;
        /*
         * 取帧包装里被拒的 DMA-BUF 帧要直接用 real_queue 还回去，所以必须等
         * pw_stream_queue_buffer 也解析出来之后才装它（issue #83），没等到
         * 就先返回原始函数：QQ 拿不到包装只是少了行跨度修正而已。
         */
        if (!real_queue)
            return real;
        return (void *)wrap_dequeue;
    }
    if (!strcmp(name, "pw_stream_queue_buffer")) {
        real_queue = (queue_fn)real;
        return (void *)wrap_queue;
    }
    if (!strcmp(name, "pw_stream_destroy")) {
        real_stream_destroy = (stream_destroy_fn)real;
        return (void *)wrap_stream_destroy;
    }
    return real;
}

/*
 * 由 dlsym 蹦床调用。返回非 NULL：直接把它作为 dlsym 的结果；
 * 返回 NULL：蹦床用尾跳转把原调用转给真 dlsym。
 *
 * 为什么要蹦床：glibc 的 dlsym 用返回地址判断调用者（RTLD_NEXT 依赖它），
 * 转发时必须保持返回地址不变，即尾跳转而不是普通调用。
 * GCC 15 之前没有 musttail，Debian 12 / Ubuntu 24.04 的编译器做不到，所以用汇编。
 */
__attribute__((visibility("hidden")))
void *qqwl_dlsym_decide(void *handle, const char *name, const void *caller)
{
    if (!qqwl_real_dlsym)
        resolve_dlsym();

    if (name && !strncmp(name, "pw_", 3) && enabled() &&
        from_broadcast_core(caller))
        return intercept(handle, name);
    return NULL;
}

#if !defined(__x86_64__) && !defined(__aarch64__)
/* 其它架构没有汇编蹦床，要求编译器支持 musttail（GCC 15+ / clang 13+）。 */
void *dlsym(void *handle, const char *name)
{
    void *r = qqwl_dlsym_decide(handle, name, __builtin_return_address(0));
    if (r)
        return r;
    __attribute__((musttail)) return qqwl_real_dlsym(handle, name);
}
#endif

/* ---------- 4. 共享设备音频的采样格式 ---------- */

/*
 * broadcast-core 先查默认输出设备的 sample_spec，再按同样的格式去录它的 .monitor。
 * 它只支持 S16LE / FLOAT32LE；其它格式（常见的 S32LE、S24LE）一律报 E_NOTIMPL。
 * 这里在回调里把格式改报成 FLOAT32LE。录音端可以要求任意格式，
 * 由 PipeWire/PulseAudio 负责转换，所以对实际声音没有影响。
 */
/*
 * 取 libpulse 里的真函数。libpulse 往往是作为 broadcast-core 的依赖被 dlopen 进来的，
 * 处在局部作用域，dlsym(RTLD_NEXT) 搜不到（会得到 NULL），所以直接问已加载的 libpulse。
 */
static void *real_pa(const char *name)
{
    void *f = dlsym(RTLD_NEXT, name);
    if (!f) {
        void *h = dlopen("libpulse.so.0", RTLD_NOW | RTLD_NOLOAD);
        if (h) {
            f = dlsym(h, name);
            dlclose(h);
        }
    }
    if (!f)
        LOG("cannot resolve %s", (long)getpid(), name);
    return f;
}

struct info_trampoline {
    void (*cb)(pa_context *, const void *, int, void *);
    void *userdata;
};

static void fix_spec(pa_sample_spec *spec)
{
    if (spec->format != PA_SAMPLE_S16LE && spec->format != PA_SAMPLE_FLOAT32LE) {
        /* 不调用 pa_sample_format_to_string：本库不链接 libpulse，避免硬依赖。 */
        LOG("device audio: report sample format %d as float32le (5) to broadcast-core",
            (long)getpid(), (int)spec->format);
        spec->format = PA_SAMPLE_FLOAT32LE;
    }
}

static void sink_trampoline(pa_context *c, const pa_sink_info *i, int eol,
                            void *data)
{
    struct info_trampoline *t = data;
    if (i) {
        pa_sink_info copy = *i;
        fix_spec(&copy.sample_spec);
        t->cb(c, &copy, eol, t->userdata);
    } else {
        t->cb(c, NULL, eol, t->userdata);
    }
    if (eol)
        free(t);
}

static void source_trampoline(pa_context *c, const pa_source_info *i, int eol,
                              void *data)
{
    struct info_trampoline *t = data;
    if (i) {
        pa_source_info copy = *i;
        fix_spec(&copy.sample_spec);
        t->cb(c, &copy, eol, t->userdata);
    } else {
        t->cb(c, NULL, eol, t->userdata);
    }
    if (eol)
        free(t);
}

pa_operation *pa_context_get_sink_info_by_name(pa_context *c, const char *name,
                                               pa_sink_info_cb_t cb,
                                               void *userdata)
{
    static pa_operation *(*real)(pa_context *, const char *,
                                 pa_sink_info_cb_t, void *);
    if (!real)
        real = real_pa("pa_context_get_sink_info_by_name");

    struct info_trampoline *t;
    if (cb && enabled() && from_broadcast_core(__builtin_return_address(0)) &&
        (t = malloc(sizeof(*t)))) {
        t->cb = (void *)cb;
        t->userdata = userdata;
        pa_operation *op = real(c, name, sink_trampoline, t);
        if (!op)
            free(t);
        return op;
    }
    return real(c, name, cb, userdata);
}

pa_operation *pa_context_get_source_info_by_name(pa_context *c,
                                                 const char *name,
                                                 pa_source_info_cb_t cb,
                                                 void *userdata)
{
    static pa_operation *(*real)(pa_context *, const char *,
                                 pa_source_info_cb_t, void *);
    if (!real)
        real = real_pa("pa_context_get_source_info_by_name");

    struct info_trampoline *t;
    if (cb && enabled() && from_broadcast_core(__builtin_return_address(0)) &&
        (t = malloc(sizeof(*t)))) {
        t->cb = (void *)cb;
        t->userdata = userdata;
        pa_operation *op = real(c, name, source_trampoline, t);
        if (!op)
            free(t);
        return op;
    }
    return real(c, name, cb, userdata);
}

/* ---------- 4½. 语音通话的麦克风缓冲 ---------- */

/*
 * 语音通话的音频引擎在 avsdk/libAVSDKPlugin.so（腾讯 QAV RTC SDK，日志前缀 TRAE），
 * 它这样打开麦克风（3.2.34-53644，libAVSDKPlugin.so+0xb13258）：
 *     pa_stream_connect_record(s, dev, NULL,
 *                              ADJUST_LATENCY | AUTO_TIMING_UPDATE | INTERPOLATE_TIMING);
 * attr 为 NULL 时服务端按默认分片：pipewire-pulse 的 pulse.default.frag 是 96000/48000，
 * 即 2 秒（PulseAudio 也是 2 秒）；没有 fragsize，ADJUST_LATENCY 也不起作用。于是录音每攒满
 * 2 秒才交给 QQ 一次，对方 3 秒多才听到（issue #17，实测 fragsize=384000 = 2.0s）。
 *
 * 修法与 libpulse 处理 PULSE_LATENCY_MSEC 一样：fragsize 设成 30ms 的字节数，其余交给服务端，
 * 加上 ADJUST_LATENCY。但只改 libAVSDKPlugin 没给 fragsize 的录音流：直接设 PULSE_LATENCY_MSEC
 * 会把 Chromium 自己给了参数的播放流也一起改小。
 *
 * QQ_VOICE_LATENCY_MSEC 改毫秒数（默认 30），设为 0 关闭。设了 PULSE_LATENCY_MSEC 时不插手
 * （libpulse 会按它来）。
 */
static unsigned voice_latency_ms(void)
{
    static int ms = -1;

    if (ms < 0) {
        /* 不用 strtol：新 glibc 头文件会把它换成 __isoc23_strtol（GLIBC_2.38）。 */
        const char *v = lookup_env("QQ_VOICE_LATENCY_MSEC");

        ms = 30;
        if (v && *v) {
            int n = 0;
            while (*v >= '0' && *v <= '9' && n <= 2000)
                n = n * 10 + (*v++ - '0');
            if (!*v)
                ms = n > 2000 ? 2000 : n;
        }
    }
    return (unsigned)ms;
}

int pa_stream_connect_record(pa_stream *s, const char *dev,
                             const pa_buffer_attr *attr, pa_stream_flags_t flags)
{
    static int (*real)(pa_stream *, const char *, const pa_buffer_attr *,
                       pa_stream_flags_t);
    static const pa_sample_spec *(*get_spec)(pa_stream *);
    static int (*spec_valid)(const pa_sample_spec *);
    static size_t (*usec_to_bytes)(pa_usec_t, const pa_sample_spec *);
    static int logged;

    if (!real) {
        real = real_pa("pa_stream_connect_record");
        get_spec = real_pa("pa_stream_get_sample_spec");
        spec_valid = real_pa("pa_sample_spec_valid");
        usec_to_bytes = real_pa("pa_usec_to_bytes");
        if (!real)
            return -PA_ERR_NOTSUPPORTED;
    }

    unsigned ms = voice_latency_ms();
    const pa_sample_spec *spec;
    size_t bytes;

    if (!ms || !enabled() || (attr && attr->fragsize && attr->fragsize != (uint32_t)-1) ||
        lookup_env("PULSE_LATENCY_MSEC") ||
        !from_library(__builtin_return_address(0), "libAVSDKPlugin.so") ||
        !get_spec || !spec_valid || !usec_to_bytes ||
        !(spec = get_spec(s)) || !spec_valid(spec) ||
        !(bytes = usec_to_bytes((pa_usec_t)ms * PA_USEC_PER_MSEC, spec)))
        return real(s, dev, attr, flags);

    pa_buffer_attr a;
    if (attr)
        a = *attr;
    else
        memset(&a, 0xff, sizeof(a));   /* 全部 (uint32_t)-1：交给服务端 */
    a.fragsize = (uint32_t)bytes;

    if (!logged) {
        logged = 1;
        LOG("voice capture: libAVSDKPlugin gave no fragsize (server default is 2 s), "
            "using %zu bytes = %u ms", (long)getpid(), bytes, ms);
    }
    return real(s, dev, &a, flags | PA_STREAM_ADJUST_LATENCY);
}

/* ---------- 6. 窗口几何为空时不再闪退 ---------- */

/*
 * QQ 主程序（Chromium 的 Wayland 后端）在发 xdg_surface.set_window_geometry 之前
 * 检查宽、高都不为 0，否则 int3; ud2 主动崩溃（issue #1）。显示器坐标不从 0 开始时
 * （如 Hyprland 单屏 position=1920x0），QQ 给共享相关的某个窗口算出的几何为空，
 * 点「确定」开始共享就会闪退。最早由 @YoungJurry 在 #2 中定位。
 *
 * 不能只去掉检查：把 0 尺寸发给合成器，wlroots 和 niri 都会按协议报错并断开 QQ。
 * 这里改的是崩溃桩：几何为空时直接返回，不发这个请求，合成器按窗口内容决定大小。
 *
 * QQ 3.2.34-53644 里这个函数在 qq+0x39f81c0：
 *
 *   55 48 89 e5 41 57 41 56 41 55 41 54 53 50   push rbp … push rbx; push rax
 *   44 8b 7e 08 45 85 ff 74 xx                  width  = rect->w; je crash
 *   44 8b 66 0c 45 85 e4 74 xx                  height = rect->h; je crash
 *   …                                           wl_proxy_marshal_flags(…, 3, …, x, y, w, h)
 *   48 83 c4 28 5b 41 5c 41 5d 41 5e 41 5f 5d c3  add rsp; pop ×6; ret
 *   crash: cc 0f 0b cc cc cc …                  int3; ud2; 填充
 *
 * 崩溃桩改写为 48 83 c4 08（add $8,%rsp，弹掉 push rax）+ eb ef（jmp 到 pop rbx），
 * 正好落在函数自带的填充里。只在主进程做；任何一处字节对不上（QQ 更新了）就不动。
 * QQ_WL_GEOMETRY_FIX_DISABLE=1 可以单独关掉。
 */
#if defined(__x86_64__)
static const unsigned char geom_prologue[] = {
    0x55, 0x48, 0x89, 0xe5, 0x41, 0x57, 0x41, 0x56, 0x41, 0x55, 0x41, 0x54, 0x53, 0x50,
};
static const unsigned char geom_check_w[] = { 0x44, 0x8b, 0x7e, 0x08, 0x45, 0x85, 0xff, 0x74 };
static const unsigned char geom_check_h[] = { 0x44, 0x8b, 0x66, 0x0c, 0x45, 0x85, 0xe4, 0x74 };
static const unsigned char geom_epilogue[] = {
    0x5b, 0x41, 0x5c, 0x41, 0x5d, 0x41, 0x5e, 0x41, 0x5f, 0x5d, 0xc3,
};
static const unsigned char geom_stub[] = { 0xcc, 0x0f, 0x0b, 0xcc, 0xcc, 0xcc };
static const unsigned char geom_return[] = { 0x48, 0x83, 0xc4, 0x08, 0xeb, 0xef };

struct geom_scan {
    uintptr_t base;
    unsigned char *stub;
    int found;
};

static void geom_scan_segment(struct geom_scan *s, unsigned char *seg, size_t len)
{
    unsigned char *end = seg + len, *p = seg;

    while (p < end && (p = memmem(p, end - p, geom_check_w, sizeof geom_check_w))) {
        unsigned char *crash = p + 9 + (signed char)p[8];

        if (p - seg >= (ptrdiff_t)sizeof geom_prologue && end - p >= 18 &&
            !memcmp(p - sizeof geom_prologue, geom_prologue, sizeof geom_prologue) &&
            !memcmp(p + 9, geom_check_h, sizeof geom_check_h) &&
            p + 18 + (signed char)p[17] == crash &&
            crash - seg >= (ptrdiff_t)sizeof geom_epilogue &&
            end - crash >= (ptrdiff_t)sizeof geom_stub &&
            !memcmp(crash - sizeof geom_epilogue, geom_epilogue, sizeof geom_epilogue) &&
            !memcmp(crash, geom_stub, sizeof geom_stub)) {
            s->stub = crash;
            s->found++;
        }
        p++;
    }
}

static int geom_scan_main(struct dl_phdr_info *info, size_t size, void *data)
{
    struct geom_scan *s = data;

    (void)size;
    s->base = info->dlpi_addr;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
        if (ph->p_type == PT_LOAD && (ph->p_flags & PF_X))
            geom_scan_segment(s, (unsigned char *)(info->dlpi_addr + ph->p_vaddr), ph->p_memsz);
    }
    return 1; /* 第一项就是主程序，不看其它库 */
}

/* 只在 QQ 的主进程（浏览器进程）里做：它才有 Wayland 窗口；子进程的命令行带 --type=。 */
static int is_qq_main_process(void)
{
    char buf[4096];
    ssize_t n;
    int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);

    if (fd < 0)
        return 0;
    n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n <= 0)
        return 0;
    buf[n] = '\0';

    const char *base = strrchr(buf, '/');
    if (strcmp(base ? base + 1 : buf, "qq"))
        return 0;
    for (const char *a = buf; a < buf + n; a += strlen(a) + 1)
        if (!strncmp(a, "--type=", 7))
            return 0;
    return 1;
}

__attribute__((constructor))
static void geometry_fix_init(void)
{
    struct geom_scan s = { 0 };

    if (!enabled() || qqwl_flag("QQ_WL_GEOMETRY_FIX_DISABLE") ||
        !is_qq_main_process())
        return;

    dl_iterate_phdr(geom_scan_main, &s);
    if (s.found != 1) {
        LOG("empty-geometry fix: crash check found %d times, not patching (QQ changed?)",
            (long)getpid(), s.found);
        return;
    }

    long pg = sysconf(_SC_PAGESIZE);
    uintptr_t start = (uintptr_t)s.stub & ~(uintptr_t)(pg - 1);
    size_t len = (uintptr_t)s.stub + sizeof geom_return - start;

    if (mprotect((void *)start, len, PROT_READ | PROT_WRITE | PROT_EXEC)) {
        LOG("empty-geometry fix: mprotect failed: %s", (long)getpid(), strerror(errno));
        return;
    }
    memcpy(s.stub, geom_return, sizeof geom_return);
    mprotect((void *)start, len, PROT_READ | PROT_EXEC);
    LOG("empty-geometry fix: patched crash stub at qq+%#lx",
        (long)getpid(), (unsigned long)((uintptr_t)s.stub - s.base));
}
#endif
