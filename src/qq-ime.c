/*
 * qq-ime：修掉 QQ（Chromium 144）在 Wayland 下「切输入法时输入法浮窗不在输入框上」。
 *
 * ── 问题 ──
 * 用 fcitx5 在 QQ 聊天输入框里切输入法（或输入第一个拼音字母）时，候选/输入法
 * 提示浮窗有时会先出现在上一次光标的位置（别的输入框、别的程序，甚至窗口左上角），
 * 然后才跳到当前输入框。切焦点窗口、移动/缩放窗口、切工作区、滚动聊天记录后更容易出现。
 *
 * ── 根因 ──
 * QQ 3.2.36 的 Chromium 144 里，ZwpTextInputV3Impl 把 set_cursor_rectangle /
 * set_surrounding_text / set_content_type 扣在 pending_ime_data_ 里，必须等
 * zwp_text_input_v3.done 的 serial 等于本地 commit_count 才肯发（DoneSerialEqualsCommitCount）。
 * 但 text-input-v3 并不要求合成器给每个 commit 回 done：
 *   - niri（Smithay）和 sway（wlroots）只在输入法主动 commit（打字产生预编辑）时才回 done；
 *   - 单纯点进输入框、切换焦点、切换输入法时，fcitx5 不会 commit，合成器也就不回 done。
 * 于是 Chromium 算出来的新光标矩形一直发不出去，niri 用上一次的矩形（可能是别的程序
 * 留下的，或者 (0,0,0,0)）摆输入法浮窗。等到第一次预编辑 round-trip 才补发并跳回。
 *
 * Chromium 上游已修复（0fda7673c51703fe96b419b1bce1dacb7aa0a108，"[Wayland] Send
 * text-input-v3 state without waiting for done"）：状态请求不再等 done，直接发送。
 * 但 QQ 内置的 Chromium 144 还没带上，也没法用命令行开关打开。
 *
 * ── 修法 ──
 * QQ 的 Chromium 静态链接了自带的 Wayland client（qq 二进制没有对系统 libwayland
 * 的符号引用），符号级 LD_PRELOAD 拦不到，跟 libqq-borderfix 一样退到 socket 层：
 *   - 拦 connect 认 Wayland socket；拦 sendmsg 解析出站线协议，按创建关系认出
 *     wl_registry.bind("zwp_text_input_manager_v3") → get_text_input(new_id)
 *     → 每个 zwp_text_input_v3 对象，数它发了多少次 commit（即 Chromium 的 commit_count）；
 *   - 拦 recvmsg 解析入站线协议，跟踪每个 text-input 对象的 preedit_string / commit_string /
 *     done，记下「Chromium 当前已应用的 preedit」（applied_preedit）；
 *   - 当某个 text-input 对象有未确认的 commit、且没有正在路上的合成器 text-input 事件时，
 *     往 QQ 的入站流里补一条完整消息：zwp_text_input_v3.done(serial)（如果正处于预编辑，
 *     先补一条与已应用预编辑完全相同的 preedit_string，保证 Chromium 的 OnDone 不会把
 *     预编辑当成变化而清掉，只做状态确认）；
 *   - Chromium 的 Wayland 事件线程在 epoll_wait 上阻塞，没有真实事件就收不到补的 done，
 *     所以同时拦 epoll_ctl / epoll_wait / epoll_pwait：在注册了 Wayland fd 的 epoll 上
 *     把等待时间限制在 20 ms，有待确认的 done 时伪造一次 EPOLLIN；事件线程随后调用
 *     recvmsg（真实 socket 是 EAGAIN），我们在 recvmsg 里把补的消息写进它提供的缓冲区。
 *
 * 效果等同于 Chromium 上游修复：状态请求立刻发出去，niri 在切输入法/聚焦输入框时
 * 就能拿到当前光标矩形。
 *
 * 只在 QQ 主进程（可执行文件叫 qq / .qq-wrapped，命令行没有 --type=）里生效；
 * 不改 QQ 文件，不动文本输入内容，也不改任何坐标。
 *
 * ── 环境变量 ──
 *   QQ_IME_FIX_DISABLE=1   关闭本修复（排查用）
 *   QQ_IME_FIX_DEBUG=1     输出补发 done / 唤醒事件线程等调试日志
 *
 * ── 如何整体删除本功能 ──
 * 1. 删除本文件 src/qq-ime.c；
 * 2. Makefile：删 IME_LIB 定义、$(IME_LIB) 构建规则、all / install / clean 里的 $(IME_LIB)；
 * 3. linuxqq-wayland-fix.in：删 IME_LIB 定义、preload 循环里的 "$IME_LIB"、--doctor 的对应一行、
 *    帮助头部 QQ_IME_FIX_DISABLE 注释；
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
#include <limits.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define LOG(...) do { fprintf(stderr, "[qq-ime] " __VA_ARGS__); fputc('\n', stderr); } while (0)

#define MAX_WL_FDS 8
#define MAX_WL_OBJECTS 256
#define MAX_IN_MSG 16384
#define SYNTH_MAX 3840      /* 小于 libwayland 的空闲读缓冲（4096） */
#define EPOLL_POLL_MS 20    /* 有 Wayland fd 的 epoll 最长一次等待，用来及时唤醒补 done */

#define TI_DESTROY 0
#define TI_ENABLE 1
#define TI_DISABLE 2
#define TI_SET_CURSOR_RECTANGLE 6
#define TI_COMMIT 7

#define TI_EV_PREEDIT_STRING 2
#define TI_EV_COMMIT_STRING 3
#define TI_EV_DELETE_SURROUNDING_TEXT 4
#define TI_EV_DONE 5

enum wl_iface {
    IF_NONE = 0,
    IF_REGISTRY,
    IF_TEXT_INPUT_MANAGER, /* zwp_text_input_manager_v3 */
    IF_TEXT_INPUT_V3,      /* zwp_text_input_v3 */
};

struct wl_object_state {
    uint8_t used;
    uint8_t iface;
    int conn;
    uint32_t id;

    /* zwp_text_input_v3 */
    uint32_t commit_serial; /* 出站 commit 数，对应 Chromium 的 commit_count */
    uint8_t need_done;      /* 最新 commit 还没被 done 确认 */
    uint8_t pending_events; /* 收到合成器的 text-input 事件，还没等到真实 done */
    char *pending_preedit;  /* 本轮 done 之前的 preedit_string 文本 */
    int32_t p_cb, p_ce;
    char *applied_preedit;  /* 上一次真实 done 后 Chromium 已应用的 preedit */
    int32_t a_cb, a_ce;
};

struct conn_state {
    int fd;
    int alive;      /* 已在 tracked_fd 里登记 */
    size_t out_skip;/* 部分发送后要跳过的消息余量 */
    int broken;

    /* 入站消息边界 + 当前消息重组 */
    uint8_t in_hdr[8];
    size_t in_hdr_len;
    size_t in_remain;
    uint32_t in_id, in_opcode;
    uint8_t in_track;   /* 当前消息的对象是不是 text-input，需要保存载荷 */
    uint8_t in_overflow;
    size_t in_got;
    uint8_t in_buf[MAX_IN_MSG];

    /* epoll 里对应的 Wayland fd 注册信息（用来唤醒事件线程） */
    uint8_t epoll_watched;
    int epoll_fd;
    uint64_t epoll_data;
};

static struct wl_object_state objects[MAX_WL_OBJECTS];
static struct conn_state conns[MAX_WL_FDS];
static int conn_count;

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t io_once = PTHREAD_ONCE_INIT;
static int (*real_connect)(int, const struct sockaddr *, socklen_t);
static ssize_t (*real_sendmsg)(int, const struct msghdr *, int);
static ssize_t (*real_recvmsg)(int, struct msghdr *, int);
static int (*real_epoll_ctl)(int, int, int, struct epoll_event *);
static int (*real_epoll_wait)(int, struct epoll_event *, int, int);
static int (*real_epoll_pwait)(int, struct epoll_event *, int, int, const sigset_t *);

static int disabled = 1;
static int debug;

static void resolve_io(void)
{
    real_connect = dlsym(RTLD_NEXT, "connect");
    real_sendmsg = dlsym(RTLD_NEXT, "sendmsg");
    real_recvmsg = dlsym(RTLD_NEXT, "recvmsg");
    real_epoll_ctl = dlsym(RTLD_NEXT, "epoll_ctl");
    real_epoll_wait = dlsym(RTLD_NEXT, "epoll_wait");
    real_epoll_pwait = dlsym(RTLD_NEXT, "epoll_pwait");
}

__attribute__((constructor))
static void qq_ime_init(void)
{
    resolve_io();
    const char *v = getenv("QQ_IME_FIX_DISABLE");
    if (v && *v && strcmp(v, "0") != 0)
        return;
    v = getenv("QQ_IME_FIX_DEBUG");
    debug = v && *v && strcmp(v, "0") != 0;

    /* 只在 QQ 主进程（浏览器进程）里生效：子进程（--type=...）不碰 Wayland text-input */
    char cmd[4096];
    int fd = open("/proc/self/cmdline", O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
        ssize_t n = read(fd, cmd, sizeof cmd - 1);
        close(fd);
        if (n <= 0)
            return;
        cmd[n] = '\0';
        for (ssize_t i = 0; i < n; i++)
            if (cmd[i] == '\0')
                cmd[i] = ' ';
        if (strstr(cmd, "--type="))
            return;
    } else {
        return;
    }
    char exe[PATH_MAX];
    ssize_t el = readlink("/proc/self/exe", exe, sizeof exe - 1);
    if (el <= 0)
        return;
    exe[el] = '\0';
    const char *base = strrchr(exe, '/');
    if (!base || (strcmp(base + 1, "qq") != 0 && strcmp(base + 1, ".qq-wrapped") != 0))
        return;

    disabled = 0;
    LOG("text-input-v3 immediate-state fix enabled (pid=%ld)", (long)getpid());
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

static int tracked_fd(int fd)
{
    if (fd < 0)
        return -1;
    for (int i = 0; i < conn_count; i++)
        if (conns[i].alive && conns[i].fd == fd)
            return i;
    return -1;
}

static void object_forget(int conn, uint32_t id);

static void free_object(struct wl_object_state *o)
{
    free(o->pending_preedit);
    free(o->applied_preedit);
    memset(o, 0, sizeof *o);
}

static struct wl_object_state *find_object(int conn, uint32_t id)
{
    for (size_t i = 0; i < MAX_WL_OBJECTS; i++)
        if (objects[i].used && objects[i].conn == conn && objects[i].id == id)
            return &objects[i];
    return NULL;
}

/* 记下对象接口；已存在同一个 id 时先清掉旧状态。 */
static struct wl_object_state *remember_object(int conn, uint32_t id, int iface)
{
    struct wl_object_state *o = find_object(conn, id);
    if (o) {
        if (o->iface == iface)
            return o;
        free_object(o);
    }
    static size_t hint;
    for (size_t n = 0; n < MAX_WL_OBJECTS; n++) {
        size_t i = (hint + n) % MAX_WL_OBJECTS;
        if (!objects[i].used) {
            memset(&objects[i], 0, sizeof objects[i]);
            objects[i].used = 1;
            objects[i].conn = conn;
            objects[i].id = id;
            objects[i].iface = (uint8_t)iface;
            hint = i + 1;
            return &objects[i];
        }
    }
    return NULL;
}

static void object_forget(int conn, uint32_t id)
{
    struct wl_object_state *o = find_object(conn, id);
    if (o)
        free_object(o);
}

/* ---------------- 连接表 ---------------- */

static void track_conn(int conn, int fd)
{
    conns[conn].fd = fd;
    conns[conn].alive = 1;
    conns[conn].out_skip = 0;
    conns[conn].broken = 0;
    conns[conn].in_hdr_len = 0;
    conns[conn].in_remain = 0;
    conns[conn].in_track = 0;
    conns[conn].in_overflow = 0;
    conns[conn].in_got = 0;
    conns[conn].epoll_watched = 0;
    conns[conn].epoll_fd = -1;
    for (size_t i = 0; i < MAX_WL_OBJECTS; i++)
        if (objects[i].used && objects[i].conn == conn)
            free_object(&objects[i]);
}

/* ---------------- 出站线协议：认接口、数 commit ---------------- */

static int iface_from_name(const uint8_t *name, size_t len)
{
    if (len == sizeof("zwp_text_input_manager_v3") &&
        !memcmp(name, "zwp_text_input_manager_v3", len))
        return IF_TEXT_INPUT_MANAGER;
    return IF_NONE;
}

static void handle_wire_request(int conn, uint32_t id, uint32_t opcode,
                                const uint8_t *args, size_t len)
{
    if (id == 1) { /* wl_display.get_registry(new_id) */
        if (opcode == 1 && len >= 4)
            remember_object(conn, get_u32(args), IF_REGISTRY);
        return;
    }

    struct wl_object_state *o = find_object(conn, id);
    if (!o)
        return;

    if (o->iface == IF_REGISTRY) {
        if (opcode == 0 && len >= 16) { /* bind(name, iface, version, new_id) */
            size_t slen = get_u32(args + 4);
            size_t padded = (slen + 3) & ~(size_t)3;
            if (slen < 1 || slen > 128 || len < 16 + padded)
                return;
            uint32_t new_id = get_u32(args + 12 + padded);
            int iface = iface_from_name(args + 8, slen);
            if (iface != IF_NONE)
                remember_object(conn, new_id, iface);
        }
        return;
    }

    if (o->iface == IF_TEXT_INPUT_MANAGER) {
        /* 0 = destroy, 1 = get_text_input(new_id, seat) */
        if (opcode == 1 && len >= 8) {
            uint32_t new_id = get_u32(args);
            if (debug)
                LOG("text-input-v3 object %u (conn=%d)", new_id, conn);
            remember_object(conn, new_id, IF_TEXT_INPUT_V3);
        }
        return;
    }

    if (o->iface == IF_TEXT_INPUT_V3) {
        if (opcode == TI_COMMIT) {
            o->commit_serial++;
            o->need_done = 1;
            if (debug)
                LOG("commit seq=%u (conn=%d id=%u)", o->commit_serial, conn, id);
        } else if (opcode == TI_DESTROY) {
            object_forget(conn, id);
        }
    }
}

/* 从缓冲区开头按消息头推进；size 不合法就整块停止（跟 borderfix 一样）。 */
static void parse_out_chunk(int conn, const uint8_t *buf, size_t len)
{
    size_t off = 0;
    while (off + 8 <= len) {
        uint32_t id = get_u32(buf + off);
        uint32_t word = get_u32(buf + off + 4);
        size_t size = word >> 16;
        uint32_t opcode = word & 0xffff;
        if (size < 8 || (size & 3) || size > len - off)
            break;
        handle_wire_request(conn, id, opcode, buf + off + 8, size - 8);
        off += size;
    }
}

/* 找到包含第 sent 个字节的那条消息的结束偏移（部分发送后的重同步用）。 */
static size_t message_end_at(const uint8_t *buf, size_t len, size_t start, size_t sent)
{
    size_t off = start;
    while (off + 8 <= len) {
        uint32_t word = get_u32(buf + off + 4);
        size_t size = word >> 16;
        if (size < 8 || (size & 3) || size > len - off)
            break;
        if (off + size > sent)
            return off + size;
        off += size;
    }
    return len;
}

/* ---------------- 入站线协议：跟 preedit / done ---------------- */

static void handle_wire_event(int conn, uint32_t id, uint32_t opcode,
                              const uint8_t *args, size_t len)
{
    struct wl_object_state *o = find_object(conn, id);
    if (!o || o->iface != IF_TEXT_INPUT_V3)
        return;

    if (opcode == TI_EV_PREEDIT_STRING) {
        o->pending_events = 1;
        if (len < 12 + 4) {
            conns[conn].broken = 1;
            return;
        }
        size_t slen = get_u32(args);
        size_t padded = (slen + 3) & ~(size_t)3;
        if (slen < 1 || 4 + padded + 8 > len) {
            conns[conn].broken = 1;
            return;
        }
        size_t n = slen - 1;
        char *text = malloc(n + 1);
        if (!text) {
            conns[conn].broken = 1;
            return;
        }
        memcpy(text, args + 4, n);
        text[n] = '\0';
        free(o->pending_preedit);
        o->pending_preedit = text;
        o->p_cb = (int32_t)get_u32(args + 4 + padded);
        o->p_ce = (int32_t)get_u32(args + 8 + padded);
    } else if (opcode == TI_EV_COMMIT_STRING ||
               opcode == TI_EV_DELETE_SURROUNDING_TEXT) {
        o->pending_events = 1;
    } else if (opcode == TI_EV_DONE) {
        if (len < 4) {
            conns[conn].broken = 1;
            return;
        }
        uint32_t serial = get_u32(args);
        /* Chromium 的 OnDone 会把 pending preedit 变成 applied preedit
         * （pending 为空也会用空串覆盖，即清掉预编辑）。 */
        char *applied = strdup(o->pending_preedit ? o->pending_preedit : "");
        if (!applied) {
            conns[conn].broken = 1;
            return;
        }
        free(o->applied_preedit);
        o->applied_preedit = applied;
        o->a_cb = o->p_cb;
        o->a_ce = o->p_ce;
        free(o->pending_preedit);
        o->pending_preedit = NULL;
        o->p_cb = o->p_ce = 0;
        o->pending_events = 0;
        if (o->need_done && o->commit_serial <= serial)
            o->need_done = 0;
    }
}

static int in_at_boundary(int conn)
{
    struct conn_state *c = &conns[conn];
    return !c->broken && c->in_hdr_len == 0 && c->in_remain == 0;
}

static void in_feed(int conn, const uint8_t *p, size_t n)
{
    struct conn_state *c = &conns[conn];
    while (n && !c->broken) {
        if (c->in_remain) {
            size_t k = n < c->in_remain ? n : c->in_remain;
            if (c->in_track && !c->in_overflow) {
                size_t room = sizeof c->in_buf - c->in_got;
                if (k > room) {
                    c->in_overflow = 1;
                } else {
                    memcpy(c->in_buf + c->in_got, p, k);
                    c->in_got += k;
                }
            }
            c->in_remain -= k;
            if (c->in_remain) {
                p += k;
                n -= k;
                continue;
            }
            if (c->in_track) {
                if (c->in_overflow) {
                    /* 正常 text-input 事件不可能这么大；保守起见不再在这条连接上补消息 */
                    c->broken = 1;
                    LOG("incoming text-input message too large, no longer injecting");
                } else {
                    handle_wire_event(conn, c->in_id, c->in_opcode,
                                      c->in_buf, c->in_got);
                }
                c->in_track = 0;
            }
            p += k;
            n -= k;
            continue;
        }
        size_t k = 8 - c->in_hdr_len;
        if (k > n)
            k = n;
        memcpy(c->in_hdr + c->in_hdr_len, p, k);
        c->in_hdr_len += k;
        p += k;
        n -= k;
        if (c->in_hdr_len == 8) {
            uint32_t id = get_u32(c->in_hdr);
            uint32_t word = get_u32(c->in_hdr + 4);
            size_t size = word >> 16;
            uint32_t opcode = word & 0xffff;
            c->in_hdr_len = 0;
            if (size < 8 || (size & 3)) {
                c->broken = 1;
                LOG("lost track of incoming wayland messages, no longer injecting");
                return;
            }
            c->in_remain = size - 8;
            c->in_id = id;
            c->in_opcode = opcode;
            c->in_got = 0;
            c->in_overflow = 0;
            struct wl_object_state *o = find_object(conn, id);
            c->in_track = o && o->iface == IF_TEXT_INPUT_V3;
            if (c->in_remain == 0) {
                if (c->in_track)
                    handle_wire_event(conn, id, opcode, c->in_buf, 0);
                c->in_track = 0;
            }
        }
    }
}

/* ---------------- 补发 done（入站方向） ---------------- */

static size_t preedit_event_size(const struct wl_object_state *o)
{
    if (!o->applied_preedit || !o->applied_preedit[0])
        return 0;
    size_t slen = strlen(o->applied_preedit) + 1;
    size_t padded = (slen + 3) & ~(size_t)3;
    return 8 + 4 + padded + 8;
}

static size_t synth_size(const struct wl_object_state *o)
{
    return preedit_event_size(o) + 12; /* + done */
}

static int conn_has_synth(int conn)
{
    for (size_t i = 0; i < MAX_WL_OBJECTS; i++) {
        struct wl_object_state *o = &objects[i];
        if (!o->used || o->conn != conn || o->iface != IF_TEXT_INPUT_V3)
            continue;
        if (o->need_done && !o->pending_events && synth_size(o) <= SYNTH_MAX)
            return 1;
    }
    return 0;
}

/* 把要补的消息写进 buf；返回长度，并在 idx 里记下对应对象。 */
static size_t build_synth(int conn, uint8_t *buf, size_t cap, size_t *idx, int *nidx)
{
    static const int max_idx = 16;
    size_t off = 0;
    int n = 0;
    if (cap > SYNTH_MAX)
        cap = SYNTH_MAX;
    for (size_t i = 0; i < MAX_WL_OBJECTS && n < max_idx; i++) {
        struct wl_object_state *o = &objects[i];
        if (!o->used || o->conn != conn || o->iface != IF_TEXT_INPUT_V3)
            continue;
        if (!o->need_done || o->pending_events)
            continue;
        size_t total = synth_size(o);
        if (total > SYNTH_MAX || off + total > cap)
            continue;
        uint8_t *p = buf + off;
        size_t ps = preedit_event_size(o);
        if (ps) {
            const char *text = o->applied_preedit;
            size_t slen = strlen(text) + 1;
            size_t padded = (slen + 3) & ~(size_t)3;
            memset(p, 0, ps);
            put_u32(p, o->id);
            put_u32(p + 4, (uint32_t)((ps << 16) | TI_EV_PREEDIT_STRING));
            put_u32(p + 8, (uint32_t)slen);
            memcpy(p + 12, text, slen - 1);
            put_u32(p + 12 + padded, (uint32_t)o->a_cb);
            put_u32(p + 16 + padded, (uint32_t)o->a_ce);
            p += ps;
        }
        put_u32(p, o->id);
        put_u32(p + 4, (uint32_t)((12u << 16) | TI_EV_DONE));
        put_u32(p + 8, o->commit_serial);
        off += total;
        idx[n++] = i;
    }
    *nidx = n;
    return off;
}

static void apply_synth(const size_t *idx, int n)
{
    for (int i = 0; i < n; i++) {
        struct wl_object_state *o = &objects[idx[i]];
        if (debug)
            LOG("sent done seq=%u for text-input %u (conn=%d, replay=%zu bytes)",
                o->commit_serial, o->id, o->conn,
                o->applied_preedit ? strlen(o->applied_preedit) : 0);
        o->need_done = 0;
    }
}

/* ---------------- 拦截：connect / sendmsg / recvmsg ---------------- */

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
    if (!disabled && rc == 0 && addr && addr->sa_family == AF_UNIX &&
        wayland_addr_matches((const struct sockaddr_un *)addr, len)) {
        pthread_mutex_lock(&lock);
        int conn = tracked_fd(fd);
        if (conn < 0 && conn_count < MAX_WL_FDS)
            conn = conn_count++;
        if (conn >= 0)
            track_conn(conn, fd);
        pthread_mutex_unlock(&lock);
        if (debug)
            LOG("tracking wayland fd=%d conn=%d", fd, conn);
    }
    return rc;
}

ssize_t sendmsg(int fd, const struct msghdr *msg, int flags)
{
    pthread_once(&io_once, resolve_io);
    if (disabled || !msg)
        return real_sendmsg(fd, msg, flags);

    int conn = tracked_fd(fd);
    if (conn < 0)
        return real_sendmsg(fd, msg, flags);

    struct iovec *iov = msg->msg_iov;
    size_t total = 0;
    uint8_t *tmp = NULL;
    uint8_t *buf = NULL;
    size_t parse_start = 0;

    if (msg->msg_iovlen >= 1 && iov && iov[0].iov_base) {
        total = iov[0].iov_len;
        if (msg->msg_iovlen >= 2 && iov[1].iov_base && iov[1].iov_len > 0) {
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
        if (conns[conn].out_skip >= total) {
            conns[conn].out_skip -= total;
        } else {
            if (conns[conn].out_skip > 0) {
                parse_start = conns[conn].out_skip;
                conns[conn].out_skip = 0;
            }
            parse_out_chunk(conn, buf + parse_start, total - parse_start);
        }
        pthread_mutex_unlock(&lock);
    }
    free(tmp);

    ssize_t rc = real_sendmsg(fd, msg, flags);

    if (buf && rc > 0 && (size_t)rc < total) {
        size_t skip;
        if ((size_t)rc < parse_start)
            skip = parse_start - (size_t)rc;
        else
            skip = message_end_at(buf, total, parse_start, (size_t)rc) - (size_t)rc;
        pthread_mutex_lock(&lock);
        conns[conn].out_skip = skip;
        pthread_mutex_unlock(&lock);
        if (debug)
            LOG("partial send (%zd/%zu), skip %zu next", rc, total, skip);
    }
    return rc;
}

static size_t iov_capacity(const struct msghdr *msg)
{
    size_t cap = 0;
    for (size_t i = 0; i < msg->msg_iovlen; i++)
        cap += msg->msg_iov[i].iov_len;
    return cap;
}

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
    if (disabled || !msg || !msg->msg_iov || (flags & MSG_PEEK))
        return rc;
    int conn = tracked_fd(fd);
    if (conn < 0)
        return rc;

    int saved_errno = errno;
    uint8_t synth[SYNTH_MAX];
    size_t sidx[16];

    pthread_mutex_lock(&lock);
    size_t cap = iov_capacity(msg);
    if (rc > 0) {
        size_t left = (size_t)rc;
        for (size_t i = 0; i < msg->msg_iovlen && left; i++) {
            struct iovec *v = &msg->msg_iov[i];
            size_t k = v->iov_len < left ? v->iov_len : left;
            in_feed(conn, v->iov_base, k);
            left -= k;
        }
        if (in_at_boundary(conn) && cap > (size_t)rc) {
            int n = 0;
            size_t len = build_synth(conn, synth, cap - (size_t)rc, sidx, &n);
            if (len) {
                iov_write(msg, (size_t)rc, synth, len);
                rc += (ssize_t)len;
                apply_synth(sidx, n);
            }
        }
    } else if (rc < 0 && (saved_errno == EAGAIN || saved_errno == EWOULDBLOCK)) {
        if (in_at_boundary(conn) && conn_has_synth(conn)) {
            int n = 0;
            size_t len = build_synth(conn, synth, cap, sidx, &n);
            if (len) {
                iov_write(msg, 0, synth, len);
                rc = (ssize_t)len;
                apply_synth(sidx, n);
            } else {
                /* 正常不会走到这里（libwayland 空读缓冲 4096，SYNTH_MAX 更小）；
                 * 真发生了就放弃这条连接的注入，避免反复唤醒空转。 */
                conns[conn].broken = 1;
                LOG("cannot fit synthetic text-input event, no longer injecting");
                errno = saved_errno;
            }
        } else {
            errno = saved_errno;
        }
    } else {
        errno = saved_errno;
    }
    pthread_mutex_unlock(&lock);
    return rc;
}

/* ---------------- 唤醒 Chromium 的 Wayland 事件线程 ---------------- */

static int conn_for_epfd(int epfd, int need_pending)
{
    for (int i = 0; i < conn_count; i++) {
        struct conn_state *c = &conns[i];
        if (!c->alive || c->broken || !c->epoll_watched || c->epoll_fd != epfd)
            continue;
        if (!need_pending || conn_has_synth(i))
            return i;
    }
    return -1;
}

int epoll_ctl(int epfd, int op, int fd, struct epoll_event *event)
{
    pthread_once(&io_once, resolve_io);
    int rc = real_epoll_ctl(epfd, op, fd, event);
    if (disabled || rc != 0)
        return rc;
    int conn = tracked_fd(fd);
    if (conn < 0)
        return rc;
    pthread_mutex_lock(&lock);
    if (op == EPOLL_CTL_ADD || op == EPOLL_CTL_MOD) {
        if (event) {
            conns[conn].epoll_watched = 1;
            conns[conn].epoll_fd = epfd;
            conns[conn].epoll_data = event->data.u64;
        }
    } else if (op == EPOLL_CTL_DEL) {
        if (conns[conn].epoll_fd == epfd)
            conns[conn].epoll_watched = 0;
    }
    pthread_mutex_unlock(&lock);
    return rc;
}

/* 给有 Wayland fd 的 epoll 设等待上限，并在到点后有待确认 done 时伪造一次 EPOLLIN。 */
static int epoll_wait_common(int epfd, struct epoll_event *events, int maxevents,
                             int timeout, const sigset_t *sigmask, int use_pwait)
{
    pthread_once(&io_once, resolve_io);
    int watched;
    pthread_mutex_lock(&lock);
    watched = conn_for_epfd(epfd, 0) >= 0;
    pthread_mutex_unlock(&lock);

    int wait = timeout;
    if (watched && (wait < 0 || wait > EPOLL_POLL_MS))
        wait = EPOLL_POLL_MS;

    int rc;
    if (use_pwait && real_epoll_pwait)
        rc = real_epoll_pwait(epfd, events, maxevents, wait, sigmask);
    else
        rc = real_epoll_wait(epfd, events, maxevents, wait);

    if (rc == 0 && events && maxevents > 0 && watched) {
        pthread_mutex_lock(&lock);
        int conn = conn_for_epfd(epfd, 1);
        if (conn >= 0) {
            events[0].events = EPOLLIN;
            events[0].data.u64 = conns[conn].epoll_data;
            rc = 1;
            if (debug)
                LOG("waking wayland event thread for pending done (conn=%d)", conn);
        }
        pthread_mutex_unlock(&lock);
    }
    return rc;
}

int epoll_wait(int epfd, struct epoll_event *events, int maxevents, int timeout)
{
    return epoll_wait_common(epfd, events, maxevents, timeout, NULL, 0);
}

int epoll_pwait(int epfd, struct epoll_event *events, int maxevents, int timeout,
                const sigset_t *sigmask)
{
    return epoll_wait_common(epfd, events, maxevents, timeout, sigmask, 1);
}
