/*
 * qq-popup：让 QQ 的资料卡在 Wayland 下弹在点击的位置、盖在主窗口上面（#103）。
 *
 * ── 问题 ──
 * 点头像或群名后，资料卡出现在屏幕中央，在有些桌面上还被 QQ 主窗口盖住。
 *
 * ── 根因 ──
 * 资料卡是一个独立的 BrowserWindow（标题「资料卡」），QQ 用 setBounds 把它摆到头像旁边。
 * X11 / XWayland 下这样可行；Wayland 下它是一个普通的 xdg_toplevel，协议不让程序决定普通
 * 窗口的位置和层级，坐标不起作用，合成器把它当成一个毫不相干的新窗口来摆，
 * 放在屏幕中央，之后主窗口还能盖到它上面。
 * Wayland 里「贴着某个窗口弹出来的东西」要用 xdg_popup：可以相对父窗口定位，并且总在
 * 父窗口上面。Chromium 只对菜单、提示用 xdg_popup，Electron 没有让 BrowserWindow 用它的选项。
 *
 * ── 修法 ──
 * QQ 的 Chromium 静态链接了 libwayland，按符号拦不到，所以和 qq-borderfix 一样在 socket 层
 * 改协议：只对资料卡这个窗口，把「建 xdg_toplevel」换成「建 xdg_popup」，QQ 仍以为自己有一个
 * 普通窗口。位置由 inject/profilecard.cjs 在窗口显示前告诉本库（见「和 JS 的约定」）。
 *
 * 发送方向：
 *   xdg_surface.get_toplevel(T)
 *       → xdg_wm_base.create_positioner(P) … xdg_surface.get_popup(T, 父窗口, P)
 *         xdg_positioner.destroy(P)
 *   xdg_toplevel(T) 的其它请求（标题、尺寸限制……）→ 丢掉；destroy 的编号都是 0，原样发
 *   get_toplevel_decoration(D, T)  → create_positioner(D)，占住 D 这个编号，否则服务端和
 *         QQ 的编号会对不上；D 的 destroy 编号也是 0，其它请求丢掉
 *   set_icon / 激活 / 导出 / set_parent 这些带着 T 或它的 surface 的请求 → 丢掉或换成父窗口
 *   资料卡里弹出的菜单的 xdg_popup.grab → 丢掉（协议要求父 popup 也有 grab，否则断开连接）
 * 接收方向：
 *   xdg_popup.configure(x, y, w, h) → xdg_toplevel.configure(0, 0, [activated])，都是 24 字节
 *   xdg_popup.popup_done            → xdg_toplevel.close，字节完全相同
 *
 * ── 键盘焦点 ──
 * QQ 用 showInactive 显示资料卡，焦点留在主窗口，点进资料卡才换过去；主窗口失去焦点或被点击时
 * QQ 自己收起资料卡。所以这里不 grab：合成器一直把焦点放在主窗口的 surface 上，点别的程序时
 * QQ 照常收到 leave。用户点进资料卡时，由本库补 wl_keyboard.leave / enter，让 QQ 认为焦点到了
 * 资料卡（按键事件不带 surface，Chromium 发给它以为有焦点的窗口），点回主窗口或资料卡收起后再
 * 还回去。输入法（zwp_text_input_v3）的焦点同样处理，否则 Chromium 不会在资料卡里启用输入法；
 * 合成器仍按主窗口的 surface 给候选窗定位，所以把 set_cursor_rectangle 加上资料卡的位置。
 *
 * ── 对象编号 ──
 * 临时的 P 需要一个对象编号，而编号由 QQ 里的 libwayland 分配。这里截下一条
 * wl_display.delete_id，不让 QQ 知道这个编号已经空出来，它就不会再用，归本库使用；
 * 之后每次 P 销毁，服务端再发来的 delete_id 也同样截下。
 *
 * 任何条件不满足（找不到父窗口、消息没在同一批里……）就不改，资料卡照旧是普通窗口。
 *
 * ── 和 JS 的约定 ──
 * inject/profilecard.cjs 用 fs.accessSync() 访问下面的虚构路径，本库拦下 access()：
 *   /qq-wayland-fix/popup/arm/<x>/<y>/<w>/<h>/<标题>  下一个这个标题的窗口改成弹出层；
 *                                   坐标相对父窗口左上角。返回成功表示现在具备条件
 *   /qq-wayland-fix/popup/dismissed 合成器是不是刚刚收起了弹出层（读一次就清掉）
 *
 * ── 环境变量 ──
 *   QQ_PROFILECARD_FIX_DISABLE=1  关闭（JS 部分也会关闭）
 *   QQ_PROFILECARD_FIX_DEBUG=1    输出跟踪细节
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define LOG(...) do { fprintf(stderr, "[qq-popup] " __VA_ARGS__); fputc('\n', stderr); } while (0)
#define DBG(...) do { if (debug) LOG(__VA_ARGS__); } while (0)

#define MAX_CONNS 8
#define MAX_ID 65536          /* 只跟踪这个范围内的客户端对象编号，QQ 平时只用到几百 */
#define ARM_SECONDS 2.0
#define RESERVE 128           /* 每次少收这么多字节，留给补进去的事件（一次最多 SYNC_MAX） */
#define SYNC_MAX 60
#define PATH_PREFIX "/qq-wayland-fix/popup/"

enum kind {
    K_NONE = 0, K_REGISTRY, K_SUBCOMPOSITOR, K_WM_BASE, K_SEAT, K_POINTER, K_KEYBOARD, K_TOUCH,
    K_DECO_MANAGER, K_ICON_MANAGER, K_DRAG_MANAGER, K_DRAG, K_EXPORTER, K_ACTIVATION,
    K_XDG_SURFACE, K_TOPLEVEL, K_POPUP, K_SUBSURFACE, K_TEXT_MANAGER, K_TEXT_INPUT,
    K_CARD,                   /* 改成了 xdg_popup 的资料卡，QQ 以为是 xdg_toplevel */
    K_DUMMY,                  /* 占编号用的 xdg_positioner，QQ 以为是窗口装饰对象 */
};

static const struct { const char *name; uint8_t kind; } ifaces[] = {
    { "wl_subcompositor", K_SUBCOMPOSITOR },
    { "xdg_wm_base", K_WM_BASE },
    { "wl_seat", K_SEAT },
    { "zxdg_decoration_manager_v1", K_DECO_MANAGER },
    { "xdg_toplevel_icon_manager_v1", K_ICON_MANAGER },
    { "xdg_toplevel_drag_manager_v1", K_DRAG_MANAGER },
    { "zxdg_exporter_v1", K_EXPORTER },
    { "zxdg_exporter_v2", K_EXPORTER },
    { "xdg_activation_v1", K_ACTIVATION },
    { "zwp_text_input_manager_v3", K_TEXT_MANAGER },
};

struct object {
    uint8_t kind;
    uint32_t a;               /* xdg_surface：wl_surface；toplevel / popup：xdg_surface */
    uint32_t b;               /* xdg_surface：建它的 xdg_wm_base */
    uint32_t role;            /* wl_surface：对应的 xdg_surface；xdg_surface：对应的 toplevel */
    uint32_t parent;          /* wl_surface：popup / subsurface 的父 wl_surface */
};

struct conn {
    volatile int fd;          /* -1 表示空位 */
    int broken;               /* 认不出消息边界了：这条连接不再改任何东西 */
    size_t out_skip;          /* 上次只发出一部分，被切断的消息还剩多少字节 */
    struct object *obj;

    uint8_t hdr[8];           /* 接收方向：当前消息的头和参数（只存前面一段） */
    size_t hdr_len, body_len, body_off;
    uint8_t body[24];

    uint32_t spare;           /* 截下来的对象编号，0 表示还没有 */
    int spare_free;           /* 服务端也已经释放，可以用 */

    uint32_t kbd_focus, ptr_focus;   /* wl_surface */
    int32_t ptr_x;                   /* 鼠标在 ptr_focus 里的横坐标 */
    uint32_t kbd, kbd_serial;        /* 收到焦点的 wl_keyboard 和那次 enter 的 serial */
    uint32_t told_focus;             /* QQ 以为的键盘焦点，点进资料卡后和 kbd_focus 不同 */
    uint32_t text, text_focus, told_text;    /* zwp_text_input_v3 和它的焦点，同样分两份记 */

    uint32_t card;            /* 资料卡的 toplevel（实际是 popup），0 表示没有 */
    uint32_t card_surface, card_parent_surface;
    int32_t card_x, card_y;   /* 相对父窗口的位置，以合成器发来的 configure 为准 */
    int card_active;          /* 用户点进了资料卡，键盘焦点该在它上面 */
    int press;                /* 刚处理的这条事件是按下鼠标 / 手指 */
};

static struct conn conns[MAX_CONNS];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t once = PTHREAD_ONCE_INIT;
static int (*real_connect)(int, const struct sockaddr *, socklen_t);
static int (*real_close)(int);
static int (*real_access)(const char *, int);
static ssize_t (*real_sendmsg)(int, const struct msghdr *, int);
static ssize_t (*real_recvmsg)(int, struct msghdr *, int);

static int enabled, debug, dismissed;
static struct { double until; int32_t x, y, w, h; char title[64]; } armed;

static void resolve(void)
{
    real_connect = dlsym(RTLD_NEXT, "connect");
    real_close = dlsym(RTLD_NEXT, "close");
    real_access = dlsym(RTLD_NEXT, "access");
    real_sendmsg = dlsym(RTLD_NEXT, "sendmsg");
    real_recvmsg = dlsym(RTLD_NEXT, "recvmsg");
}

static int env_on(const char *name)
{
    const char *v = getenv(name);
    return v && *v && strcmp(v, "0") != 0;
}

__attribute__((constructor))
static void init(void)
{
    /* 只有 QQ 主进程连 Wayland、管窗口；子进程（--type=…）不用管 */
    char cmd[4096];
    FILE *f = fopen("/proc/self/cmdline", "re");
    size_t n = f ? fread(cmd, 1, sizeof cmd, f) : 0;
    if (f)
        fclose(f);
    for (int i = 0; i < MAX_CONNS; i++)
        conns[i].fd = -1;
    debug = env_on("QQ_PROFILECARD_FIX_DEBUG");
    enabled = n && !memmem(cmd, n, "--type=", 7) && !env_on("QQ_PROFILECARD_FIX_DISABLE");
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

static double now_sec(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

static struct conn *find_conn(int fd)
{
    for (int i = 0; i < MAX_CONNS; i++)
        if (conns[i].fd == fd)
            return &conns[i];
    return NULL;
}

static struct object *obj(struct conn *c, uint32_t id)
{
    static struct object none;
    if (id && id < MAX_ID)
        return &c->obj[id];
    memset(&none, 0, sizeof none);
    return &none;
}

static void new_obj(struct conn *c, uint32_t id, uint8_t kind, uint32_t a, uint32_t b)
{
    struct object *o = obj(c, id);
    memset(o, 0, sizeof *o);
    o->kind = kind;
    o->a = a;
    o->b = b;
}

/* 从 surface 往上找到普通窗口的 wl_surface；中途遇到资料卡就停在资料卡 */
static uint32_t root_surface(struct conn *c, uint32_t surface)
{
    for (int i = 0; i < 16 && surface && surface != c->card_surface; i++) {
        uint32_t up = obj(c, surface)->parent;
        if (!up)
            break;
        surface = up;
    }
    return surface;
}

/* surface 属于 QQ 的哪个普通窗口（返回它的 wl_surface）；不属于任何一个就返回 0 */
static uint32_t window_of(struct conn *c, uint32_t surface)
{
    uint32_t s = root_surface(c, surface);
    uint32_t xs = obj(c, s)->role;
    return s && s != c->card_surface && obj(c, obj(c, xs)->role)->kind == K_TOPLEVEL ? s : 0;
}

/* 资料卡的父窗口：有键盘焦点的窗口；都没有焦点时（鼠标悬停弹出）用鼠标所在的窗口 */
static uint32_t parent_window(struct conn *c)
{
    uint32_t s = window_of(c, c->kbd_focus);
    return s ? s : window_of(c, c->ptr_focus);
}

static int ready(struct conn *c)
{
    return c->fd >= 0 && !c->broken && c->spare && c->spare_free && !c->card && parent_window(c);
}

/* ---------------- 发送方向 ---------------- */

struct out {
    uint8_t *p;
    size_t len, cap;
    int failed;
};

static void out_put(struct out *o, const void *data, size_t n)
{
    if (!n)
        return;
    if (o->len + n > o->cap) {
        size_t cap = (o->len + n) * 2 + 512;
        uint8_t *p = realloc(o->p, cap);
        if (!p) {
            o->failed = 1;
            return;
        }
        o->p = p;
        o->cap = cap;
    }
    memcpy(o->p + o->len, data, n);
    o->len += n;
}

static void out_msg(struct out *o, uint32_t id, uint32_t opcode, const uint32_t *args, size_t n)
{
    uint32_t m[8] = { id, (uint32_t)((8 + 4 * n) << 16) | opcode };
    for (size_t i = 0; i < n; i++)
        m[2 + i] = args[i];
    out_put(o, m, 8 + 4 * n);
}
#define MSG(o, id, opcode, ...) do { \
        const uint32_t a_[] = { __VA_ARGS__ }; \
        out_msg(o, id, opcode, a_, sizeof a_ / sizeof *a_); \
    } while (0)

/* 同一批数据里，后面有没有把 toplevel 的标题设成 title */
static int title_follows(const uint8_t *buf, size_t len, uint32_t toplevel, const char *title)
{
    size_t want = strlen(title) + 1;
    for (size_t off = 0; off + 8 <= len; ) {
        uint32_t word = get_u32(buf + off + 4);
        size_t size = word >> 16;
        if (size < 8 || (size & 3) || size > len - off)
            break;
        if (get_u32(buf + off) == toplevel && (word & 0xffff) == 2 && size >= 12 + want)
            return get_u32(buf + off + 8) == want && !memcmp(buf + off + 12, title, want);
        off += size;
    }
    return 0;
}

static void make_popup(struct conn *c, struct out *o, uint32_t xdg_surface, uint32_t id)
{
    uint32_t p = c->spare, wm = obj(c, xdg_surface)->b;
    uint32_t parent = parent_window(c), parent_xs = obj(c, parent)->role;

    /* 资料卡在头像右边时，右边放不下就翻到左边：按点击位置对称，不挡住头像。
     * QQ 自己也会挑边，但它不知道窗口在屏幕上的位置，靠近屏幕边缘时会挑错 */
    int32_t ax = armed.x, aw = 1;
    if (c->ptr_focus == parent && c->ptr_x < armed.x && armed.x - c->ptr_x < 80) {
        aw = 2 * (armed.x - c->ptr_x);
        ax = armed.x - aw;
    }

    MSG(o, wm, 1, p);                                 /* create_positioner */
    MSG(o, p, 1, (uint32_t)armed.w, (uint32_t)armed.h);                    /* set_size */
    MSG(o, p, 2, (uint32_t)ax, (uint32_t)armed.y, (uint32_t)aw, 1);        /* set_anchor_rect */
    MSG(o, p, 3, aw > 1 ? 7 : 5);                     /* set_anchor(top_right / top_left) */
    MSG(o, p, 4, 8);                                  /* set_gravity(bottom_right) */
    MSG(o, p, 5, aw > 1 ? 1 | 2 | 4 : 1 | 2);         /* 出屏幕时：slide_x | slide_y (| flip_x) */
    MSG(o, xdg_surface, 2, id, parent_xs, p);         /* get_popup */
    out_msg(o, p, 0, NULL, 0);                        /* xdg_positioner.destroy */

    c->spare_free = 0;
    c->card = id;
    c->card_surface = obj(c, xdg_surface)->a;
    c->card_parent_surface = parent;
    c->card_x = armed.x;
    c->card_y = armed.y;
    c->card_active = 0;
    new_obj(c, id, K_CARD, xdg_surface, 0);
    obj(c, c->card_surface)->parent = parent;
    armed.until = 0;
    DBG("card %u on surface %u -> popup of surface %u at %d,%d %dx%d", id, c->card_surface,
        parent, armed.x, armed.y, armed.w, armed.h);
}

/* 处理一条请求，把实际要发的内容写进 o。rest 是从这条消息开始的剩余数据。返回 1 表示改过 */
static int request(struct conn *c, struct out *o, const uint8_t *rest, size_t rest_len, size_t size)
{
    uint32_t id = get_u32(rest), opcode = get_u32(rest + 4) & 0xffff;
    const uint8_t *args = rest + 8;
    size_t n = (size - 8) / 4;
#define ARG(i) get_u32(args + 4 * (size_t)(i))
    struct object *me = obj(c, id);

    if (id == 1) {
        if (opcode == 1 && n >= 1)
            new_obj(c, ARG(0), K_REGISTRY, 0, 0);
        goto keep;
    }

    switch (me->kind) {
    case K_REGISTRY:
        if (opcode == 0 && n >= 4) {      /* bind(name, interface, version, new_id) */
            size_t slen = ARG(1), words = (slen + 3) / 4;
            if (slen < 1 || slen > 128 || n < 4 + words)
                break;
            for (size_t i = 0; i < sizeof ifaces / sizeof *ifaces; i++)
                if (slen == strlen(ifaces[i].name) + 1 && !memcmp(args + 8, ifaces[i].name, slen))
                    new_obj(c, ARG(3 + words), ifaces[i].kind, 0, 0);
        }
        break;
    case K_SEAT:
        if (opcode <= 2 && n >= 1)        /* get_pointer / get_keyboard / get_touch */
            new_obj(c, ARG(0), (uint8_t)(K_POINTER + opcode), 0, 0);
        break;
    case K_TEXT_MANAGER:
        if (opcode == 1 && n >= 2)        /* get_text_input(new_id, seat) */
            new_obj(c, ARG(0), K_TEXT_INPUT, 0, 0);
        break;
    case K_TEXT_INPUT:                    /* set_cursor_rectangle(x, y, w, h) */
        if (opcode == 6 && n >= 4 && c->card && c->told_text == c->card_surface &&
            c->text_focus != c->card_surface) {
            MSG(o, id, 6, ARG(0) + (uint32_t)c->card_x, ARG(1) + (uint32_t)c->card_y, ARG(2), ARG(3));
            return 1;
        }
        if (opcode == 0 && id == c->text)
            c->text = c->text_focus = c->told_text = 0;
        break;
    case K_POPUP:                         /* grab */
        if (opcode == 1 && c->card && root_surface(c, obj(c, me->a)->a) == c->card_surface)
            return 1;
        break;
    case K_KEYBOARD:                      /* release：键盘换了，等新的 wl_keyboard 收到 enter */
        if (opcode == 0) {
            me->kind = K_NONE;
            if (id == c->kbd)
                c->kbd = c->kbd_focus = c->told_focus = 0;
        }
        break;
    case K_SUBCOMPOSITOR:
        if (opcode == 1 && n >= 3) {      /* get_subsurface(new_id, surface, parent) */
            new_obj(c, ARG(0), K_SUBSURFACE, ARG(1), 0);
            obj(c, ARG(1))->parent = ARG(2);
        }
        break;
    case K_SUBSURFACE:
        if (opcode == 0)
            obj(c, me->a)->parent = 0;
        break;
    case K_WM_BASE:
        if (opcode == 2 && n >= 2) {      /* get_xdg_surface(new_id, surface) */
            new_obj(c, ARG(0), K_XDG_SURFACE, ARG(1), id);
            obj(c, ARG(1))->role = ARG(0);
            obj(c, ARG(1))->parent = 0;
        }
        break;
    case K_XDG_SURFACE:
        if (opcode == 0) {
            obj(c, me->a)->role = 0;
            obj(c, me->a)->parent = 0;
        } else if (opcode == 1 && n >= 1) {   /* get_toplevel(new_id) */
            uint32_t t = ARG(0);
            if (armed.until > now_sec() && ready(c) &&
                title_follows(rest, rest_len, t, armed.title)) {
                make_popup(c, o, id, t);
                return 1;
            }
            new_obj(c, t, K_TOPLEVEL, id, 0);
            me->role = t;
        } else if (opcode == 2 && n >= 3) {   /* get_popup(new_id, parent, positioner) */
            new_obj(c, ARG(0), K_POPUP, id, 0);
            obj(c, me->a)->parent = obj(c, ARG(1))->a;
        }
        break;
    case K_TOPLEVEL:
        if (opcode == 1 && n >= 1 && c->card && ARG(0) == c->card) {   /* set_parent */
            MSG(o, id, 1, obj(c, obj(c, c->card_parent_surface)->role)->role);
            return 1;
        }
        break;
    case K_CARD:
        if (opcode != 0)
            return 1;
        c->card = c->card_surface = c->card_parent_surface = 0;
        c->card_active = 0;
        DBG("card %u destroyed", id);
        break;                            /* 编号到 delete_id 之前仍按 K_CARD 翻译事件 */
    case K_DUMMY:
        if (opcode != 0)
            return 1;
        break;
    case K_DECO_MANAGER:
        if (opcode == 1 && n >= 2 && obj(c, ARG(1))->kind == K_CARD) {
            uint32_t xs = obj(c, ARG(1))->a;
            MSG(o, obj(c, xs)->b, 1, ARG(0));     /* create_positioner */
            new_obj(c, ARG(0), K_DUMMY, 0, 0);
            return 1;
        }
        break;
    case K_ICON_MANAGER:
        if (opcode == 2 && n >= 1 && obj(c, ARG(0))->kind == K_CARD)
            return 1;
        break;
    case K_DRAG_MANAGER:
        if (opcode == 1 && n >= 1)
            new_obj(c, ARG(0), K_DRAG, 0, 0);
        break;
    case K_DRAG:
        if (opcode == 1 && n >= 1 && obj(c, ARG(0))->kind == K_CARD)
            return 1;
        break;
    case K_EXPORTER:                      /* 导出窗口给 portal 当父窗口：popup 不行，换成主窗口 */
        if (opcode == 1 && n >= 2 && c->card && ARG(1) == c->card_surface) {
            MSG(o, id, 1, ARG(0), c->card_parent_surface);
            return 1;
        }
        break;
    case K_ACTIVATION:                    /* activate(token, surface) */
        if (opcode == 2 && n >= 2 && c->card && ARG(n - 1) == c->card_surface)
            return 1;
        break;
    }
keep:
    out_put(o, rest, size);
    return 0;
#undef ARG
}

/* 改写过的数据必须整块发完：libwayland 只知道原来的长度，没法让它重发一部分 */
static int send_all(int fd, const struct msghdr *msg, int flags, uint8_t *p, size_t len)
{
    struct iovec iov = { p, len };
    struct msghdr m = *msg;               /* 文件描述符随第一段带上 */
    m.msg_iov = &iov;
    m.msg_iovlen = 1;
    while (iov.iov_len) {
        ssize_t w = real_sendmsg(fd, &m, flags);
        if (w < 0) {
            struct pollfd pf = { fd, POLLOUT, 0 };
            if (errno == EINTR ||
                ((errno == EAGAIN || errno == EWOULDBLOCK) && poll(&pf, 1, 3000) > 0))
                continue;
            return -1;
        }
        iov.iov_base = (uint8_t *)iov.iov_base + w;
        iov.iov_len -= (size_t)w;
        m.msg_control = NULL;
        m.msg_controllen = 0;
    }
    return 0;
}

ssize_t sendmsg(int fd, const struct msghdr *msg, int flags)
{
    pthread_once(&once, resolve);
    if (!enabled || !msg || !msg->msg_iov || !find_conn(fd))
        return real_sendmsg(fd, msg, flags);

    pthread_mutex_lock(&lock);
    struct conn *c = find_conn(fd);
    size_t total = 0;
    for (size_t i = 0; i < msg->msg_iovlen; i++)
        total += msg->msg_iov[i].iov_len;
    uint8_t *in = c && !c->broken ? malloc(total + 1) : NULL;
    if (!in) {
        if (c)
            c->broken = 1;
        pthread_mutex_unlock(&lock);
        return real_sendmsg(fd, msg, flags);
    }
    size_t off = 0;
    for (size_t i = 0; i < msg->msg_iovlen; i++) {
        if (msg->msg_iov[i].iov_len)
            memcpy(in + off, msg->msg_iov[i].iov_base, msg->msg_iov[i].iov_len);
        off += msg->msg_iov[i].iov_len;
    }

    struct out o = { 0 };
    int changed = 0;
    size_t skip = c->out_skip < total ? c->out_skip : total;
    out_put(&o, in, skip);
    off = skip;
    while (off < total) {
        size_t size = total - off >= 8 ? get_u32(in + off + 4) >> 16 : 0;
        if (size < 8 || (size & 3) || size > total - off) {
            /* libwayland 总是整条整条地写，不该走到这里 */
            LOG("cannot follow outgoing wayland messages, giving up on fd %d", fd);
            c->broken = 1;
            out_put(&o, in + off, total - off);
            break;
        }
        changed |= request(c, &o, in + off, total - off, size);
        off += size;
    }

    ssize_t rc;
    if (changed && !o.failed) {
        rc = !o.len || send_all(fd, msg, flags, o.p, o.len) == 0 ? (ssize_t)total : -1;
        if (rc >= 0)
            c->out_skip -= skip;
    } else {
        rc = real_sendmsg(fd, msg, flags);
        if (rc > 0 && !c->broken) {       /* 只发出一部分时，记下被切断的那条还剩多少 */
            size_t end = c->out_skip;
            while (end < (size_t)rc)
                end += get_u32(in + end + 4) >> 16;
            c->out_skip = end - (size_t)rc;
        }
    }
    int err = errno;
    pthread_mutex_unlock(&lock);
    free(in);
    free(o.p);
    errno = err;
    return rc;
}

/* ---------------- 接收方向 ---------------- */

/* 在 surface 上按下了鼠标 / 手指：点进资料卡（或它的菜单）就让它得到键盘焦点，点别处就还回去 */
static void pressed(struct conn *c, uint32_t surface)
{
    c->press = 1;
    c->card_active = c->card && root_surface(c, surface) == c->card_surface;
}

/* 一条事件收完整了。返回 1 表示不要交给 QQ */
static int event(struct conn *c, uint32_t id, uint32_t opcode)
{
    struct object *me = obj(c, id);
#define ARG(i) get_u32(c->body + 4 * (i))
    if (id == 1) {
        if (opcode != 1 || c->body_len != 4)
            return 0;
        uint32_t gone = ARG(0);           /* delete_id：这个编号可以重新用了 */
        if (c->spare && gone == c->spare) {
            c->spare_free = 1;
            return 1;
        }
        if (gone >= MAX_ID)
            return 0;
        memset(&c->obj[gone], 0, sizeof *c->obj);
        if (c->told_focus == gone)        /* 销毁了的 surface 不能再出现在补的事件里 */
            c->told_focus = 0;
        if (c->kbd_focus == gone)
            c->kbd_focus = 0;
        if (c->told_text == gone)
            c->told_text = 0;
        if (c->text_focus == gone)
            c->text_focus = 0;
        if (c->ptr_focus == gone)
            c->ptr_focus = 0;
        if (c->spare)
            return 0;
        c->spare = gone;
        c->spare_free = 1;
        DBG("keeping object id %u on fd %d", gone, c->fd);
        return 1;
    }
    switch (me->kind) {
    case K_POINTER:
        if (opcode == 0 && c->body_len >= 16) {
            c->ptr_focus = ARG(1);
            c->ptr_x = (int32_t)ARG(2) / 256;
        } else if (opcode == 2 && c->body_len >= 12) {
            c->ptr_x = (int32_t)ARG(1) / 256;
        } else if (opcode == 1) {
            c->ptr_focus = 0;
        } else if (opcode == 3 && c->body_len >= 16 && ARG(3) == 1) {
            pressed(c, c->ptr_focus);
        }
        break;
    case K_KEYBOARD:
        if (opcode == 1 && c->body_len >= 8) {
            c->kbd = id;
            c->kbd_serial = ARG(0);
            c->told_focus = c->kbd_focus = ARG(1);
        } else if (opcode == 2) {
            c->told_focus = c->kbd_focus = 0;
        }
        break;
    case K_TEXT_INPUT:
        if (opcode == 0 && c->body_len >= 4) {
            c->text = id;
            c->told_text = c->text_focus = ARG(0);
        } else if (opcode == 1) {
            c->told_text = c->text_focus = 0;
        }
        break;
    case K_TOUCH:
        if (opcode == 0 && c->body_len >= 12)
            pressed(c, ARG(2));
        break;
    case K_CARD:
        if (opcode == 0 && c->body_len >= 8 && id == c->card) {
            c->card_x = (int32_t)ARG(0);
            c->card_y = (int32_t)ARG(1);
            DBG("card %u placed at %d,%d", id, c->card_x, c->card_y);
        } else if (opcode == 1) {         /* popup_done，QQ 看到的就是 close */
            DBG("compositor dismissed card %u", id);
            dismissed = 1;
        }
        break;
    }
    return 0;
#undef ARG
}

static void ev_msg(uint8_t *p, uint32_t id, uint32_t opcode, uint32_t size)
{
    put_u32(p, id);
    put_u32(p + 4, size << 16 | opcode);
}

/* 合成器把焦点放在 real 上时，应该让 QQ 以为在哪个 surface 上 */
static uint32_t wanted_focus(struct conn *c, uint32_t real)
{
    int moved = real && c->card && c->card_active && window_of(c, real) == c->card_parent_surface;
    return moved ? c->card_surface : real;
}

/* QQ 以为的焦点和应有的不一致时，写出 leave / enter。返回写了多少字节 */
static size_t sync_focus(struct conn *c, uint8_t *p)
{
    uint32_t want = wanted_focus(c, c->kbd_focus);
    size_t w = 0;
    if (c->kbd && want != c->told_focus) {
        DBG("keyboard focus for QQ: surface %u -> %u", c->told_focus, want);
        if (c->told_focus) {
            ev_msg(p, c->kbd, 2, 16);         /* wl_keyboard.leave(serial, surface) */
            put_u32(p + 8, c->kbd_serial);
            put_u32(p + 12, c->told_focus);
            w += 16;
        }
        if (want) {
            ev_msg(p + w, c->kbd, 1, 20);     /* enter(serial, surface, 按着的键：空数组) */
            put_u32(p + w + 8, c->kbd_serial);
            put_u32(p + w + 12, want);
            put_u32(p + w + 16, 0);
            w += 20;
        }
        c->told_focus = want;
    }
    want = wanted_focus(c, c->text_focus);
    if (c->text && want != c->told_text) {
        if (c->told_text) {
            ev_msg(p + w, c->text, 1, 12);    /* zwp_text_input_v3.leave(surface) */
            put_u32(p + w + 8, c->told_text);
            w += 12;
        }
        if (want) {
            ev_msg(p + w, c->text, 0, 12);    /* enter(surface) */
            put_u32(p + w + 8, want);
            w += 12;
        }
        c->told_text = want;
    }
    return w;
}

/* 处理收到的一段数据：in 是原始内容，结果写进 out（最多比 in 多 room 字节）。返回结果长度 */
static size_t receive(struct conn *c, const uint8_t *in, size_t n, uint8_t *out, size_t room)
{
    size_t w = 0, start = 0;              /* start：当前消息在 out 里的开头 */
    int whole = 0;                        /* 当前消息是不是整条都在这一段里 */

    for (size_t i = 0; i < n; ) {
        if (c->hdr_len < 8) {
            if (c->hdr_len == 0) {
                start = w;
                whole = 1;
            }
            out[w++] = c->hdr[c->hdr_len++] = in[i++];
            if (c->hdr_len < 8)
                continue;
            size_t size = get_u32(c->hdr + 4) >> 16;
            if (size < 8 || (size & 3)) {
                LOG("cannot follow incoming wayland messages, giving up on fd %d", c->fd);
                c->broken = 1;
                memcpy(out + w, in + i, n - i);
                return w + n - i;
            }
            c->body_len = size - 8;
            c->body_off = 0;
        }
        uint32_t id = get_u32(c->hdr), opcode = get_u32(c->hdr + 4) & 0xffff;
        size_t k = c->body_len - c->body_off;
        if (k > n - i)
            k = n - i;
        /* xdg_popup.configure(x, y, w, h) → xdg_toplevel.configure(0, 0, 数组{activated})：
         * 尺寸填 0 表示由 QQ 自己定 */
        static const uint32_t cfg[4] = { 0, 0, 4, 4 };
        int is_cfg = obj(c, id)->kind == K_CARD && opcode == 0 && c->body_len == sizeof cfg;
        memcpy(out + w, is_cfg ? (const uint8_t *)cfg + c->body_off : in + i, k);
        if (c->body_off < sizeof c->body) {
            size_t s = sizeof c->body - c->body_off;
            memcpy(c->body + c->body_off, in + i, k < s ? k : s);
        }
        w += k;
        i += k;
        c->body_off += k;
        if (c->body_off < c->body_len)
            break;                        /* 这一段到头了，消息还没完 */

        c->hdr_len = 0;
        c->press = 0;
        if (event(c, id, opcode)) {
            if (whole) {
                w = start;
            } else {
                /* 前半条已经交给 QQ 了，截不下来：编号还给 QQ，下次再截一个 */
                c->spare = 0;
                c->spare_free = 0;
            }
        }
        if (room >= SYNC_MAX) {
            /* 点进资料卡时放在点击前面：先换焦点再处理点击。其它情况接在这条消息后面 */
            uint8_t ev[SYNC_MAX];
            size_t at = c->press && whole ? start : w, len = sync_focus(c, ev);
            if (len) {
                memmove(out + at + len, out + at, w - at);
                memcpy(out + at, ev, len);
                w += len;
                room -= len;
            }
        }
    }
    return w;
}

ssize_t recvmsg(int fd, struct msghdr *msg, int flags)
{
    pthread_once(&once, resolve);
    if (!enabled || !msg || !msg->msg_iov || (flags & MSG_PEEK) || !find_conn(fd))
        return real_recvmsg(fd, msg, flags);

    pthread_mutex_lock(&lock);
    struct conn *c = find_conn(fd);
    size_t cap = 0;
    for (size_t i = 0; i < msg->msg_iovlen; i++)
        cap += msg->msg_iov[i].iov_len;
    /* 自己收一份再拷给调用方；缓冲区快满时不留余量，要补的事件等下一次 */
    size_t room = cap >= 2 * RESERVE ? RESERVE : 0;
    uint8_t *in = c && !c->broken && cap ? malloc(2 * cap) : NULL;
    if (!in) {
        if (c && cap)
            c->broken = 1;
        pthread_mutex_unlock(&lock);
        return real_recvmsg(fd, msg, flags);
    }
    struct msghdr m;
    ssize_t rc;
    size_t w = 0;
    do {
        struct iovec iov = { in, cap - room };
        m = *msg;
        m.msg_iov = &iov;
        m.msg_iovlen = 1;
        rc = real_recvmsg(fd, &m, flags);
        /* 收到的刚好全被截下时接着收：返回 0 会被当成连接断开 */
    } while (rc > 0 && !(w = receive(c, in, (size_t)rc, in + cap, room)));
    int err = errno;
    if (rc > 0) {
        size_t off = 0;
        for (size_t i = 0; i < msg->msg_iovlen && off < w; i++) {
            size_t k = msg->msg_iov[i].iov_len;
            if (k > w - off)
                k = w - off;
            memcpy(msg->msg_iov[i].iov_base, in + cap + off, k);
            off += k;
        }
        rc = (ssize_t)w;
    }
    msg->msg_controllen = m.msg_controllen;
    msg->msg_namelen = m.msg_namelen;
    msg->msg_flags = m.msg_flags;
    pthread_mutex_unlock(&lock);
    free(in);
    errno = err;
    return rc;
}

/* ---------------- 连接和 JS 入口 ---------------- */

/* 地址是不是 Wayland socket：常规名字含 "wayland"，另外兼容自定义的 WAYLAND_DISPLAY */
static int is_wayland_addr(const struct sockaddr_un *un, socklen_t len)
{
    size_t base = offsetof(struct sockaddr_un, sun_path);
    size_t n = len > base ? (size_t)len - base : 0;
    const char *disp = getenv("WAYLAND_DISPLAY");
    const char *name = disp ? strrchr(disp, '/') : NULL;
    name = name ? name + 1 : disp;
    return memmem(un->sun_path, n, "wayland", 7) ||
           (name && *name && memmem(un->sun_path, n, name, strlen(name)));
}

int connect(int fd, const struct sockaddr *addr, socklen_t len)
{
    pthread_once(&once, resolve);
    int rc = real_connect(fd, addr, len);
    if (rc != 0 || !enabled || !addr || addr->sa_family != AF_UNIX ||
        !is_wayland_addr((const struct sockaddr_un *)addr, len))
        return rc;
    pthread_mutex_lock(&lock);
    struct conn *c = find_conn(fd);
    if (!c)
        c = find_conn(-1);
    if (c) {
        struct object *o = c->obj ? c->obj : malloc(MAX_ID * sizeof *o);
        memset(c, 0, sizeof *c);
        c->obj = o;
        c->fd = o ? fd : -1;
        if (o)
            memset(o, 0, MAX_ID * sizeof *o);
    }
    pthread_mutex_unlock(&lock);
    return rc;
}

/* 连接关掉后 fd 会被别的 socket 用，不能再当 Wayland 解析 */
int close(int fd)
{
    pthread_once(&once, resolve);
    if (enabled && fd >= 0 && find_conn(fd)) {
        pthread_mutex_lock(&lock);
        struct conn *c = find_conn(fd);
        if (c)
            c->fd = -1;
        pthread_mutex_unlock(&lock);
    }
    return real_close(fd);
}

static int js_request(const char *cmd)
{
    int ok = 0;
    pthread_mutex_lock(&lock);
    if (!strcmp(cmd, "dismissed")) {
        ok = dismissed;
        dismissed = 0;
    } else {
        int used = 0;
        int32_t x, y, w, h;
        if (sscanf(cmd, "arm/%d/%d/%d/%d/%n", &x, &y, &w, &h, &used) == 4 && used &&
            w > 0 && h > 0 && cmd[used] && strlen(cmd + used) < sizeof armed.title) {
            for (int i = 0; i < MAX_CONNS && !ok; i++)
                ok = ready(&conns[i]);
            armed.until = ok ? now_sec() + ARM_SECONDS : 0;
            armed.x = x;
            armed.y = y;
            armed.w = w;
            armed.h = h;
            strcpy(armed.title, cmd + used);
            dismissed = 0;
        }
    }
    pthread_mutex_unlock(&lock);
    if (ok)
        return 0;
    errno = ENOENT;
    return -1;
}

int access(const char *path, int mode)
{
    pthread_once(&once, resolve);
    if (enabled && !strncmp(path, PATH_PREFIX, sizeof PATH_PREFIX - 1))
        return js_request(path + sizeof PATH_PREFIX - 1);
    return real_access(path, mode);
}
