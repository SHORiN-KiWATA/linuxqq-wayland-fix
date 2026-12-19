// Linux PPAPI shim (.so). Loaded by QQ as application/x-ppapi-remoteSDK.
// Talks to the Wine host that runs Tencent's qremoting_sdk.dll.
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <stdarg.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <dlfcn.h>
#include <time.h>

#include "ppapi/c/ppb.h"
#include "ppapi/c/pp_completion_callback.h"
#include "ppapi/c/ppb_core.h"
#include "ppapi/c/ppb_instance.h"
#include "ppapi/c/ppb_graphics_2d.h"
#include "ppapi/c/ppb_image_data.h"
#include "ppapi/c/ppb_var.h"
#include "ppapi/c/ppb_view.h"
#include "ppapi/c/ppb_input_event.h"
#include "ppapi/c/ppb_mouse_cursor.h"
#include "ppapi/c/ppb_text_input_controller.h"
#include "ppapi/c/ppb_var_dictionary.h"
#include "ppapi/c/ppb_var_array.h"
#include "ppapi/c/ppb_var_array_buffer.h"
#include "ppapi/c/ppb_messaging.h"
#include "ppapi/c/ppp_instance.h"
#include "ppapi/c/ppp_messaging.h"
#include "ppapi/c/ppp_input_event.h"

#include "proto.h"

// ---------------------------------------------------------------------------
static FILE *g_log;
static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_verbose;
static void logmsg(const char *fmt, ...) {
    if (!g_log && !g_verbose) return;
    char buf[1024];
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if (g_log) { pthread_mutex_lock(&g_log_mu); fprintf(g_log, "[linux] %s\n", buf); fflush(g_log); pthread_mutex_unlock(&g_log_mu); }
    else fprintf(stderr, "[qq-remote-assist] %s\n", buf);
}

// Real browser interfaces provided by Chromium.
static PPB_GetInterface g_get;
static const PPB_Core *r_core;
static const PPB_Instance *r_instance;
static const PPB_Graphics2D *r_g2d;
static const PPB_ImageData *r_image;
static const PPB_Var *r_var;
static const PPB_View *r_view;
static const PPB_InputEvent *r_ie;
static const PPB_MouseInputEvent *r_mie;
static const PPB_WheelInputEvent *r_wie;
static const PPB_KeyboardInputEvent *r_kie;
static const PPB_MouseCursor *r_cursor;
static const PPB_TextInputController *r_tic;
static const PPB_VarDictionary *r_vdict;
static const PPB_VarArray *r_varr;
static const PPB_VarArrayBuffer *r_vab;
static const PPB_Messaging *r_msg;

// ---------------------------------------------------------------------------
// Socket / RPC
static int g_fd = -1;
static pid_t g_child = -1;
static pthread_mutex_t g_send_mu = PTHREAD_MUTEX_INITIALIZER;
static uint32_t g_seq;
static int g_connected;

typedef struct Pending {
    struct Pending *next;
    uint32_t seq;
    pthread_cond_t cond;
    int done;
    int32_t status;
    Buf resp;
} Pending;
static pthread_mutex_t g_pend_mu = PTHREAD_MUTEX_INITIALIZER;
static Pending *g_pend;

static void pump_jobs(void);

static int send_all_fd(int fd, const void *data, size_t n) {
    const uint8_t *p = (const uint8_t *)data;
    while (n) {
        ssize_t r = send(fd, p, n, MSG_NOSIGNAL);
        if (r <= 0) { if (errno == EINTR) continue; return -1; }
        p += r; n -= (size_t)r;
    }
    return 0;
}
static void send_frame(uint8_t type, uint32_t seq, const uint8_t *body, size_t n) {
    if (g_fd < 0) return;
    uint8_t hdr[9];
    uint32_t len = (uint32_t)(5 + n);
    memcpy(hdr, &len, 4); hdr[4] = type; memcpy(hdr + 5, &seq, 4);
    pthread_mutex_lock(&g_send_mu);
    if (send_all_fd(g_fd, hdr, 9) == 0 && n) send_all_fd(g_fd, body, n);
    pthread_mutex_unlock(&g_send_mu);
}
static void send_rsp(uint32_t seq, int32_t status, const Buf *resp) {
    Buf b = {0};
    put_i32(&b, status);
    if (resp && resp->len) buf_put(&b, resp->p, resp->len);
    send_frame(RPC_RSP, seq, b.p, b.len);
    buf_free(&b);
}

static int rpc_call(uint16_t iface, uint16_t method, const Buf *args, Buf *resp) {
    Pending p;
    memset(&p, 0, sizeof p);
    pthread_cond_init(&p.cond, NULL);
    p.seq = __atomic_add_fetch(&g_seq, 1, __ATOMIC_SEQ_CST);
    pthread_mutex_lock(&g_pend_mu);
    p.next = g_pend; g_pend = &p;
    pthread_mutex_unlock(&g_pend_mu);

    Buf body = {0};
    uint8_t h[4]; memcpy(h, &iface, 2); memcpy(h + 2, &method, 2);
    buf_put(&body, h, 4);
    if (args && args->len) buf_put(&body, args->p, args->len);
    send_frame(RPC_REQ, p.seq, body.p, body.len);
    buf_free(&body);

    // Wait while servicing PPB requests from the Wine plugin on this thread.
    struct timespec ts;
    for (;;) {
        pump_jobs();
        pthread_mutex_lock(&g_pend_mu);
        if (p.done) { pthread_mutex_unlock(&g_pend_mu); break; }
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_nsec += 5 * 1000 * 1000;
        if (ts.tv_nsec >= 1000000000) { ts.tv_sec++; ts.tv_nsec -= 1000000000; }
        pthread_cond_timedwait(&p.cond, &g_pend_mu, &ts);
        pthread_mutex_unlock(&g_pend_mu);
        if (!g_connected) break;
    }
    pthread_mutex_lock(&g_pend_mu);
    Pending **pp = &g_pend;
    while (*pp && *pp != &p) pp = &(*pp)->next;
    if (*pp == &p) *pp = p.next;
    int done = p.done;
    pthread_mutex_unlock(&g_pend_mu);
    pthread_cond_destroy(&p.cond);
    if (!done) { buf_free(&p.resp); return -1; }
    if (resp) *resp = p.resp; else buf_free(&p.resp);
    return p.status;
}

// ---------------------------------------------------------------------------
// Main-thread job queue for PPB calls coming from the Wine plugin.
typedef struct Job {
    struct Job *next;
    uint32_t seq;
    uint16_t iface, method;
    Buf args;
} Job;
static pthread_mutex_t g_q_mu = PTHREAD_MUTEX_INITIALIZER;
static Job *g_q_head, *g_q_tail;

static void main_thread_dispatch_cb(void *ud, int32_t result) {
    (void)ud; (void)result;
    pump_jobs();
}
static void schedule_main(void) {
    if (!r_core) return;
    struct PP_CompletionCallback cb;
    cb.func = main_thread_dispatch_cb; cb.user_data = NULL; cb.flags = 0;
    r_core->CallOnMainThread(0, cb, 0);
}
static void enqueue_job(Job *j) {
    pthread_mutex_lock(&g_q_mu);
    if (g_q_tail) g_q_tail->next = j; else g_q_head = j;
    g_q_tail = j;
    pthread_mutex_unlock(&g_q_mu);
    // Make sure the Chromium main thread runs pump_jobs even when it is idle.
    schedule_main();
}
static Job *dequeue_job(void) {
    pthread_mutex_lock(&g_q_mu);
    Job *j = g_q_head;
    if (j) { g_q_head = j->next; if (!g_q_head) g_q_tail = NULL; }
    pthread_mutex_unlock(&g_q_mu);
    return j;
}

// ---------------------------------------------------------------------------
// Real PP_Var serialization
static void put_real_var(Buf *b, struct PP_Var v, int depth) {
    if (depth > 32) { put_u8(b, PP_VARTYPE_UNDEFINED); return; }
    uint8_t t = (uint8_t)v.type;
    put_u8(b, t);
    switch (v.type) {
    case PP_VARTYPE_BOOL: put_u8(b, v.value.as_bool ? 1 : 0); break;
    case PP_VARTYPE_INT32: put_i32(b, v.value.as_int); break;
    case PP_VARTYPE_DOUBLE: put_f64(b, v.value.as_double); break;
    case PP_VARTYPE_STRING: {
        uint32_t len = 0; const char *s = r_var ? r_var->VarToUtf8(v, &len) : NULL;
        put_str(b, s ? s : "", s ? len : 0);
        break;
    }
    case PP_VARTYPE_ARRAY: {
        uint32_t len = (r_varr) ? r_varr->GetLength(v) : 0;
        if (len > 1000000) len = 0;
        put_u32(b, len);
        for (uint32_t i = 0; i < len; i++) {
            struct PP_Var e = r_varr ? r_varr->Get(v, i) : (struct PP_Var){ PP_VARTYPE_UNDEFINED, 0, {.as_id = 0} };
            put_real_var(b, e, depth + 1);
            if (r_var) r_var->Release(e);
        }
        break;
    }
    case PP_VARTYPE_DICTIONARY: {
        struct PP_Var keys = r_vdict ? r_vdict->GetKeys(v) : (struct PP_Var){ PP_VARTYPE_UNDEFINED, 0, {.as_id = 0} };
        uint32_t len = (r_varr && r_vdict) ? r_varr->GetLength(keys) : 0;
        if (len > 1000000) len = 0;
        put_u32(b, len);
        for (uint32_t i = 0; i < len; i++) {
            struct PP_Var key = r_varr->Get(keys, i);
            uint32_t kn = 0; const char *ks = r_var ? r_var->VarToUtf8(key, &kn) : NULL;
            put_str(b, ks ? ks : "", ks ? kn : 0);
            struct PP_Var val = r_vdict->Get(v, key);
            put_real_var(b, val, depth + 1);
            if (r_var) { r_var->Release(val); r_var->Release(key); }
        }
        if (r_var && keys.type != PP_VARTYPE_UNDEFINED) r_var->Release(keys);
        break;
    }
    case PP_VARTYPE_ARRAY_BUFFER: {
        uint32_t len = 0;
        if (r_vab && r_vab->ByteLength(v, &len) && len <= 64u * 1024u * 1024u) {
            void *p = r_vab->Map(v);
            put_u32(b, len);
            if (p) buf_put(b, p, len);
            else { for (uint32_t i = 0; i < len; i++) put_u8(b, 0); }
            r_vab->Unmap(v);
        } else put_u32(b, 0);
        break;
    }
    case PP_VARTYPE_RESOURCE:
        put_u32(b, (uint32_t)v.value.as_id);
        break;
    default: break;
    }
}

static void real_var_manual(struct PP_Var *v, int type) {
    memset(v, 0, sizeof *v); v->type = (PP_VarType)type; v->padding = 0;
}
static int get_real_var(Rdr *r, struct PP_Var *out, int depth) {
    real_var_manual(out, PP_VARTYPE_UNDEFINED);
    if (depth > 32) return 1;
    uint8_t t;
    if (!get_u8(r, &t)) return 0;
    switch (t) {
    case PP_VARTYPE_BOOL: { uint8_t b; if (!get_u8(r, &b)) return 0; real_var_manual(out, PP_VARTYPE_BOOL); out->value.as_bool = b ? PP_TRUE : PP_FALSE; break; }
    case PP_VARTYPE_INT32: { int32_t i; if (!get_i32(r, &i)) return 0; real_var_manual(out, PP_VARTYPE_INT32); out->value.as_int = i; break; }
    case PP_VARTYPE_DOUBLE: { double d; if (!get_f64(r, &d)) return 0; real_var_manual(out, PP_VARTYPE_DOUBLE); out->value.as_double = d; break; }
    case PP_VARTYPE_STRING: {
        const char *s; uint32_t n; if (!get_str(r, &s, &n)) return 0;
        *out = r_var ? r_var->VarFromUtf8(s, n) : (struct PP_Var){ PP_VARTYPE_UNDEFINED, 0, {.as_id=0} };
        break;
    }
    case PP_VARTYPE_ARRAY: {
        uint32_t count; if (!get_u32(r, &count) || count > 1000000) return 0;
        *out = r_varr ? r_varr->Create() : (struct PP_Var){ PP_VARTYPE_UNDEFINED, 0, {.as_id=0} };
        for (uint32_t i = 0; i < count; i++) {
            struct PP_Var e;
            if (!get_real_var(r, &e, depth + 1)) return 0;
            if (r_varr) r_varr->Set(*out, i, e);
            if (r_var) r_var->Release(e);
        }
        break;
    }
    case PP_VARTYPE_DICTIONARY: {
        uint32_t count; if (!get_u32(r, &count) || count > 1000000) return 0;
        *out = r_vdict ? r_vdict->Create() : (struct PP_Var){ PP_VARTYPE_UNDEFINED, 0, {.as_id=0} };
        for (uint32_t i = 0; i < count; i++) {
            const char *k; uint32_t kn;
            if (!get_str(r, &k, &kn)) return 0;
            struct PP_Var key = r_var ? r_var->VarFromUtf8(k, kn) : (struct PP_Var){ PP_VARTYPE_UNDEFINED, 0, {.as_id=0} };
            struct PP_Var val;
            if (!get_real_var(r, &val, depth + 1)) return 0;
            if (r_vdict) r_vdict->Set(*out, key, val);
            if (r_var) { r_var->Release(val); r_var->Release(key); }
        }
        break;
    }
    case PP_VARTYPE_ARRAY_BUFFER: {
        uint32_t len; if (!get_u32(r, &len) || !rd_avail(r, len)) return 0;
        *out = r_vab ? r_vab->Create(len) : (struct PP_Var){ PP_VARTYPE_UNDEFINED, 0, {.as_id=0} };
        if (r_vab && len) {
            void *p = r_vab->Map(*out);
            if (p) memcpy(p, r->p, len);
            r_vab->Unmap(*out);
        }
        r->p += len;
        break;
    }
    case PP_VARTYPE_RESOURCE: {
        uint32_t res; if (!get_u32(r, &res)) return 0;
        real_var_manual(out, PP_VARTYPE_RESOURCE); out->value.as_id = res;
        break;
    }
    default: real_var_manual(out, t); break;
    }
    return 1;
}

// ---------------------------------------------------------------------------
// ImageData shared buffers
#define MAX_IMG_META 256
typedef struct ImgMeta {
    int used;
    PP_Resource res;
    void *real_ptr;
    uint8_t *shm_ptr;
    size_t shm_len;
    int shm_fd;
    char path[160];
} ImgMeta;
static ImgMeta g_imgs[MAX_IMG_META];

static ImgMeta *img_meta(PP_Resource res, int create) {
    for (int i = 0; i < MAX_IMG_META; i++) if (g_imgs[i].used && g_imgs[i].res == res) return &g_imgs[i];
    if (!create) return NULL;
    for (int i = 0; i < MAX_IMG_META; i++) if (!g_imgs[i].used) {
        memset(&g_imgs[i], 0, sizeof g_imgs[i]);
        g_imgs[i].used = 1; g_imgs[i].res = res; g_imgs[i].shm_fd = -1;
        return &g_imgs[i];
    }
    return NULL;
}

// ---------------------------------------------------------------------------
// Handlers for PPB calls from the Wine plugin.
static void handle_ppb(Job *j, Buf *resp) {
    if (g_verbose) logmsg("ppb iface=%u method=%u len=%zu", j->iface, j->method, j->args.len);
    Rdr r = {j->args.p, j->args.p + j->args.len};
    switch (j->iface) {
    case IF_CORE: {
        switch (j->method) {
        case CORE_AddRefResource: { uint32_t res = 0; get_u32(&r, &res); if (r_core) r_core->AddRefResource(res); break; }
        case CORE_ReleaseResource: { uint32_t res = 0; get_u32(&r, &res); if (r_core) r_core->ReleaseResource(res); break; }
        case CORE_GetTime: put_f64(resp, r_core ? r_core->GetTime() : 0); break;
        case CORE_GetTimeTicks: put_f64(resp, r_core ? r_core->GetTimeTicks() : 0); break;
        case CORE_CallOnMainThread: {
            int32_t delay = 0, result = 0; uint32_t token = 0;
            get_i32(&r, &delay); get_i32(&r, &result); get_u32(&r, &token);
            // Trampoline implemented below.
            extern void linux_async_callback(void *ud, int32_t res);
            struct PP_CompletionCallback cb;
            cb.func = linux_async_callback; cb.user_data = (void *)(uintptr_t)token; cb.flags = 0;
            if (r_core) r_core->CallOnMainThread(delay, cb, result);
            break;
        }
        case CORE_IsMainThread: put_u8(resp, (r_core && r_core->IsMainThread()) ? 1 : 0); break;
        default: break;
        }
        break;
    }
    case IF_INSTANCE: {
        uint32_t inst = 0; get_u32(&r, &inst);
        if (j->method == INSTANCE_BindGraphics) {
            uint32_t dev = 0; get_u32(&r, &dev);
            PP_Bool ok = r_instance ? r_instance->BindGraphics(inst, dev) : PP_FALSE;
            put_u8(resp, ok ? 1 : 0);
        } else if (j->method == INSTANCE_IsFullFrame) {
            PP_Bool ok = r_instance ? r_instance->IsFullFrame(inst) : PP_FALSE;
            put_u8(resp, ok ? 1 : 0);
        }
        break;
    }
    case IF_GRAPHICS2D: {
        switch (j->method) {
        case G2D_Create: {
            uint32_t inst = 0; int32_t w = 0, h = 0; uint8_t op = 0;
            get_u32(&r, &inst); get_i32(&r, &w); get_i32(&r, &h); get_u8(&r, &op);
            struct PP_Size sz = { w, h };
            PP_Resource res = r_g2d ? r_g2d->Create(inst, &sz, op ? PP_TRUE : PP_FALSE) : 0;
            put_u32(resp, res);
            break;
        }
        case G2D_IsGraphics2D: { uint32_t res = 0; get_u32(&r, &res); put_u8(resp, (r_g2d && r_g2d->IsGraphics2D(res)) ? 1 : 0); break; }
        case G2D_Describe: {
            uint32_t res = 0; get_u32(&r, &res);
            struct PP_Size sz = {0,0}; PP_Bool op = PP_FALSE;
            PP_Bool ok = r_g2d ? r_g2d->Describe(res, &sz, &op) : PP_FALSE;
            put_u8(resp, ok ? 1 : 0); put_i32(resp, sz.width); put_i32(resp, sz.height); put_u8(resp, op ? 1 : 0);
            break;
        }
        case G2D_PaintImageData: {
            uint32_t g = 0, img = 0; int32_t tx = 0, ty = 0, has = 0, sx = 0, sy = 0, sw = 0, sh = 0;
            get_u32(&r, &g); get_u32(&r, &img); get_i32(&r, &tx); get_i32(&r, &ty); get_u8(&r, (uint8_t *)&has);
            get_i32(&r, &sx); get_i32(&r, &sy); get_i32(&r, &sw); get_i32(&r, &sh);
            struct PP_Point tl = { tx, ty };
            struct PP_Rect src = { { sx, sy }, { sw, sh } };
            if (r_g2d) r_g2d->PaintImageData(g, img, &tl, has ? &src : NULL);
            break;
        }
        case G2D_Scroll: {
            uint32_t g = 0; int32_t cx = 0, cy = 0, cw = 0, ch = 0, ax = 0, ay = 0;
            get_u32(&r, &g); get_i32(&r, &cx); get_i32(&r, &cy); get_i32(&r, &cw); get_i32(&r, &ch); get_i32(&r, &ax); get_i32(&r, &ay);
            struct PP_Rect clip = { { cx, cy }, { cw, ch } }; struct PP_Point amt = { ax, ay };
            if (r_g2d) r_g2d->Scroll(g, &clip, &amt);
            break;
        }
        case G2D_ReplaceContents: {
            uint32_t g = 0, img = 0; get_u32(&r, &g); get_u32(&r, &img);
            if (r_g2d) r_g2d->ReplaceContents(g, img);
            break;
        }
        case G2D_Flush: {
            uint32_t g = 0, token = 0; get_u32(&r, &g); get_u32(&r, &token);
            extern void linux_async_callback(void *ud, int32_t res);
            struct PP_CompletionCallback cb;
            cb.func = token ? linux_async_callback : NULL; cb.user_data = (void *)(uintptr_t)token; cb.flags = 0;
            int32_t ret = r_g2d ? r_g2d->Flush(g, cb) : -1;
            put_i32(resp, ret);
            break;
        }
        case G2D_SetScale: { uint32_t res = 0; float sc = 1; get_u32(&r, &res); get_f32(&r, &sc);
            put_u8(resp, (r_g2d && r_g2d->SetScale(res, sc)) ? 1 : 0); break; }
        case G2D_GetScale: { uint32_t res = 0; get_u32(&r, &res); put_f32(resp, r_g2d ? r_g2d->GetScale(res) : 1); break; }
        case G2D_SetLayerTransform: { uint32_t res = 0; float sc = 1; int32_t ox=0, oy=0, tx=0, ty=0;
            get_u32(&r, &res); get_f32(&r, &sc); get_i32(&r, &ox); get_i32(&r, &oy); get_i32(&r, &tx); get_i32(&r, &ty);
            struct PP_Point org = {ox, oy}, tr = {tx, ty};
            put_u8(resp, (r_g2d && r_g2d->SetLayerTransform(res, sc, &org, &tr)) ? 1 : 0); break; }
        default: break;
        }
        break;
    }
    case IF_IMAGEDATA: {
        switch (j->method) {
        case IMG_GetNativeImageDataFormat: put_i32(resp, r_image ? (int32_t)r_image->GetNativeImageDataFormat() : 1); break;
        case IMG_IsImageDataFormatSupported: { int32_t f = 0; get_i32(&r, &f);
            put_u8(resp, (r_image && r_image->IsImageDataFormatSupported((PP_ImageDataFormat)f)) ? 1 : 0); break; }
        case IMG_Create: {
            uint32_t inst = 0; int32_t fmt = 0, w = 0, h = 0; uint8_t iz = 0;
            get_u32(&r, &inst); get_i32(&r, &fmt); get_i32(&r, &w); get_i32(&r, &h); get_u8(&r, &iz);
            struct PP_Size sz = { w, h };
            PP_Resource res = r_image ? r_image->Create(inst, (PP_ImageDataFormat)fmt, &sz, iz ? PP_TRUE : PP_FALSE) : 0;
            if (res) img_meta(res, 1);
            put_u32(resp, res);
            break;
        }
        case IMG_IsImageData: { uint32_t res = 0; get_u32(&r, &res); put_u8(resp, (r_image && r_image->IsImageData(res)) ? 1 : 0); break; }
        case IMG_Describe: { uint32_t res = 0; get_u32(&r, &res); struct PP_ImageDataDesc d; memset(&d, 0, sizeof d);
            PP_Bool ok = r_image ? r_image->Describe(res, &d) : PP_FALSE;
            put_u8(resp, ok ? 1 : 0); put_i32(resp, (int32_t)d.format); put_i32(resp, d.size.width); put_i32(resp, d.size.height); put_i32(resp, d.stride); break; }
        case IMG_Map: {
            uint32_t res = 0; get_u32(&r, &res);
            struct PP_ImageDataDesc d; memset(&d, 0, sizeof d);
            void *real = (r_image && r_image->Describe(res, &d)) ? r_image->Map(res) : NULL;
            if (!real) { put_u8(resp, 0); break; }
            size_t len = (size_t)d.stride * (size_t)d.size.height;
            ImgMeta *m = img_meta(res, 1);
            if (!m || !len) { r_image->Unmap(res); put_u8(resp, 0); break; }
            snprintf(m->path, sizeof m->path, "/dev/shm/qqra-%d-%u", (int)getpid(), res);
            int fd = open(m->path, O_CREAT | O_RDWR | O_TRUNC, 0600);
            if (fd < 0) { r_image->Unmap(res); put_u8(resp, 0); break; }
            if (ftruncate(fd, (off_t)len) != 0) { close(fd); unlink(m->path); r_image->Unmap(res); put_u8(resp, 0); break; }
            uint8_t *sp = (uint8_t *)mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
            if (sp == MAP_FAILED) { close(fd); unlink(m->path); r_image->Unmap(res); put_u8(resp, 0); break; }
            memcpy(sp, real, len);
            m->real_ptr = real; m->shm_ptr = sp; m->shm_len = len; m->shm_fd = fd;
            put_u8(resp, 1); put_u32(resp, (uint32_t)len); put_str(resp, m->path, (uint32_t)strlen(m->path));
            break;
        }
        case IMG_Unmap: {
            uint32_t res = 0; get_u32(&r, &res);
            ImgMeta *m = img_meta(res, 0);
            if (m && m->real_ptr) {
                if (m->shm_ptr && m->real_ptr && m->shm_len) memcpy(m->real_ptr, m->shm_ptr, m->shm_len);
                if (r_image) r_image->Unmap(res);
                if (m->shm_ptr) munmap(m->shm_ptr, m->shm_len);
                if (m->shm_fd >= 0) close(m->shm_fd);
                if (m->path[0]) unlink(m->path);
                m->real_ptr = NULL; m->shm_ptr = NULL; m->shm_len = 0; m->shm_fd = -1; m->path[0] = 0;
            }
            break;
        }
        default: break;
        }
        break;
    }
    case IF_VIEW: {
        uint32_t res = 0; get_u32(&r, &res);
        switch (j->method) {
        case VIEW_IsView: put_u8(resp, (r_view && r_view->IsView(res)) ? 1 : 0); break;
        case VIEW_GetRect: { struct PP_Rect rc; memset(&rc, 0, sizeof rc); PP_Bool ok = r_view ? r_view->GetRect(res, &rc) : PP_FALSE;
            put_u8(resp, ok ? 1 : 0); put_i32(resp, rc.point.x); put_i32(resp, rc.point.y); put_i32(resp, rc.size.width); put_i32(resp, rc.size.height); break; }
        case VIEW_IsFullscreen: put_u8(resp, (r_view && r_view->IsFullscreen(res)) ? 1 : 0); break;
        case VIEW_IsVisible: put_u8(resp, (r_view && r_view->IsVisible(res)) ? 1 : 0); break;
        case VIEW_IsPageVisible: put_u8(resp, (r_view && r_view->IsPageVisible(res)) ? 1 : 0); break;
        case VIEW_GetClipRect: { struct PP_Rect rc; memset(&rc, 0, sizeof rc); PP_Bool ok = r_view ? r_view->GetClipRect(res, &rc) : PP_FALSE;
            put_u8(resp, ok ? 1 : 0); put_i32(resp, rc.point.x); put_i32(resp, rc.point.y); put_i32(resp, rc.size.width); put_i32(resp, rc.size.height); break; }
        case VIEW_GetDeviceScale: put_f32(resp, r_view ? r_view->GetDeviceScale(res) : 1); break;
        case VIEW_GetCSSScale: put_f32(resp, r_view ? r_view->GetCSSScale(res) : 1); break;
        case VIEW_GetScrollOffset: { struct PP_Point pt = {0,0}; PP_Bool ok = r_view ? r_view->GetScrollOffset(res, &pt) : PP_FALSE;
            put_u8(resp, ok ? 1 : 0); put_i32(resp, pt.x); put_i32(resp, pt.y); break; }
        default: break;
        }
        break;
    }
    case IF_INPUTEVENT: {
        uint32_t a = 0, b = 0;
        switch (j->method) {
        case IE_RequestInputEvents: get_u32(&r, &a); get_u32(&r, &b); put_i32(resp, r_ie ? r_ie->RequestInputEvents(a, b) : -1); break;
        case IE_RequestFilteringInputEvents: get_u32(&r, &a); get_u32(&r, &b); put_i32(resp, r_ie ? r_ie->RequestFilteringInputEvents(a, b) : -1); break;
        case IE_ClearInputEventRequest: get_u32(&r, &a); get_u32(&r, &b); if (r_ie) r_ie->ClearInputEventRequest(a, b); break;
        case IE_IsInputEvent: get_u32(&r, &a); put_u8(resp, (r_ie && r_ie->IsInputEvent(a)) ? 1 : 0); break;
        case IE_GetType: get_u32(&r, &a); put_i32(resp, r_ie ? (int32_t)r_ie->GetType(a) : 0); break;
        case IE_GetTimeStamp: get_u32(&r, &a); put_f64(resp, r_ie ? r_ie->GetTimeStamp(a) : 0); break;
        case IE_GetModifiers: get_u32(&r, &a); put_u32(resp, r_ie ? r_ie->GetModifiers(a) : 0); break;
        default: break;
        }
        break;
    }
    case IF_MOUSEINPUT: {
        uint32_t res = 0; get_u32(&r, &res);
        switch (j->method) {
        case MIE_IsMouseInputEvent: put_u8(resp, (r_mie && r_mie->IsMouseInputEvent(res)) ? 1 : 0); break;
        case MIE_GetButton: put_i32(resp, r_mie ? (int32_t)r_mie->GetButton(res) : 0); break;
        case MIE_GetPosition: { struct PP_Point p = r_mie ? r_mie->GetPosition(res) : (struct PP_Point){0,0}; put_i32(resp, p.x); put_i32(resp, p.y); break; }
        case MIE_GetClickCount: put_i32(resp, r_mie ? r_mie->GetClickCount(res) : 0); break;
        case MIE_GetMovement: { struct PP_Point p = r_mie ? r_mie->GetMovement(res) : (struct PP_Point){0,0}; put_i32(resp, p.x); put_i32(resp, p.y); break; }
        default: break;
        }
        break;
    }
    case IF_WHEELINPUT: {
        uint32_t res = 0; get_u32(&r, &res);
        switch (j->method) {
        case WIE_IsWheelInputEvent: put_u8(resp, (r_wie && r_wie->IsWheelInputEvent(res)) ? 1 : 0); break;
        case WIE_GetDelta: { struct PP_FloatPoint p = r_wie ? r_wie->GetDelta(res) : (struct PP_FloatPoint){0,0}; put_f32(resp, p.x); put_f32(resp, p.y); break; }
        case WIE_GetTicks: { struct PP_FloatPoint p = r_wie ? r_wie->GetTicks(res) : (struct PP_FloatPoint){0,0}; put_f32(resp, p.x); put_f32(resp, p.y); break; }
        case WIE_GetScrollByPage: put_u8(resp, (r_wie && r_wie->GetScrollByPage(res)) ? 1 : 0); break;
        default: break;
        }
        break;
    }
    case IF_KEYBOARDINPUT: {
        uint32_t res = 0; get_u32(&r, &res);
        switch (j->method) {
        case KIE_IsKeyboardInputEvent: put_u8(resp, (r_kie && r_kie->IsKeyboardInputEvent(res)) ? 1 : 0); break;
        case KIE_GetKeyCode: put_u32(resp, r_kie ? r_kie->GetKeyCode(res) : 0); break;
        case KIE_GetCharacterText: { uint8_t ok = r_kie ? 1 : 0; struct PP_Var v = r_kie ? r_kie->GetCharacterText(res) : (struct PP_Var){PP_VARTYPE_UNDEFINED,0,{.as_id=0}};
            put_u8(resp, ok); if (ok) put_real_var(resp, v, 0); if (r_var && ok) r_var->Release(v); break; }
        case KIE_GetCode: { uint8_t ok = r_kie ? 1 : 0; struct PP_Var v = r_kie ? r_kie->GetCode(res) : (struct PP_Var){PP_VARTYPE_UNDEFINED,0,{.as_id=0}};
            put_u8(resp, ok); if (ok) put_real_var(resp, v, 0); if (r_var && ok) r_var->Release(v); break; }
        default: break;
        }
        break;
    }
    case IF_MOUSECURSOR: {
        uint32_t inst = 0; int32_t type = 0; uint32_t img = 0; int32_t hx = 0, hy = 0;
        get_u32(&r, &inst); get_i32(&r, &type); get_u32(&r, &img); get_i32(&r, &hx); get_i32(&r, &hy);
        struct PP_Point hs = { hx, hy };
        PP_Bool ok = r_cursor ? r_cursor->SetCursor(inst, (enum PP_MouseCursor_Type)type, img, &hs) : PP_FALSE;
        put_u8(resp, ok ? 1 : 0);
        break;
    }
    case IF_TEXTINPUT: {
        uint32_t inst = 0; get_u32(&r, &inst);
        switch (j->method) {
        case TIC_SetTextInputType: { int32_t t = 0; get_i32(&r, &t); if (r_tic) r_tic->SetTextInputType(inst, (PP_TextInput_Type)t); break; }
        case TIC_UpdateCaretPosition: { int32_t x=0,y=0,w=0,h=0; get_i32(&r,&x); get_i32(&r,&y); get_i32(&r,&w); get_i32(&r,&h);
            struct PP_Rect rc = {{x,y},{w,h}}; if (r_tic) r_tic->UpdateCaretPosition(inst, &rc); break; }
        case TIC_CancelCompositionText: if (r_tic) r_tic->CancelCompositionText(inst); break;
        case TIC_UpdateSurroundingText: { uint32_t caret=0, anchor=0; get_u32(&r,&caret); get_u32(&r,&anchor);
            struct PP_Var txt; if (!get_real_var(&r, &txt, 0)) txt = (struct PP_Var){PP_VARTYPE_UNDEFINED,0,{.as_id=0}};
            if (r_tic) r_tic->UpdateSurroundingText(inst, txt, caret, anchor);
            if (r_var) r_var->Release(txt);
            break; }
        default: break;
        }
        break;
    }
    case IF_MESSAGING: {
        uint32_t inst = 0; get_u32(&r, &inst);
        if (j->method == MSG_PostMessage) {
            struct PP_Var var; if (get_real_var(&r, &var, 0)) {
                if (r_msg) r_msg->PostMessage(inst, var);
                if (r_var) r_var->Release(var);
            }
        } else if (j->method == MSG_RegisterMessageHandler) {
            put_i32(resp, -1);
        }
        break;
    }
    default: logmsg("unhandled iface %u method %u", j->iface, j->method); break;
    }
}

static void pump_jobs(void) {
    for (;;) {
        Job *j = dequeue_job();
        if (!j) break;
        Buf resp = {0};
        handle_ppb(j, &resp);
        send_rsp(j->seq, 0, &resp);
        buf_free(&resp);
        buf_free(&j->args);
        free(j);
    }
}

// Called by Chromium on the plugin main thread when an async PPB callback fires.
void linux_async_callback(void *ud, int32_t result) {
    uint32_t token = (uint32_t)(uintptr_t)ud;
    Buf a = {0}, r = {0};
    put_u32(&a, token); put_i32(&a, result);
    rpc_call(IF_CALLBACK, CB_Invoke, &a, &r);
    buf_free(&a); buf_free(&r);
}

// ---------------------------------------------------------------------------
// Reader thread: handles RSP and incoming REQ from Wine.
static void *reader_thread(void *arg) {
    (void)arg;
    uint8_t *buf = NULL;
    for (;;) {
        uint32_t len = 0;
        ssize_t got = 0;
        while (got < 4) {
            ssize_t n = recv(g_fd, (uint8_t *)&len + got, (size_t)(4 - got), 0);
            if (n <= 0) goto done;
            got += n;
        }
        if (len < 5 || len > RPC_MAX_MSG) { logmsg("bad frame len=%u", len); break; }
        buf = (uint8_t *)realloc(buf, len);
        if (!buf) break;
        got = 0;
        while ((uint32_t)got < len) {
            ssize_t n = recv(g_fd, buf + got, len - (size_t)got, 0);
            if (n <= 0) goto done;
            got += n;
        }
        uint8_t type = buf[0];
        uint32_t seq; memcpy(&seq, buf + 1, 4);
        if (type == RPC_HELLO) continue;
        if (type == RPC_RSP) {
            if (len < 9) continue;
            int32_t st; memcpy(&st, buf + 5, 4);
            pthread_mutex_lock(&g_pend_mu);
            for (Pending *p = g_pend; p; p = p->next) if (p->seq == seq) {
                p->status = st;
                if (len > 9) { p->resp.p = (uint8_t *)malloc(len - 9); memcpy(p->resp.p, buf + 9, len - 9); p->resp.len = p->resp.cap = len - 9; }
                p->done = 1; pthread_cond_signal(&p->cond); break;
            }
            pthread_mutex_unlock(&g_pend_mu);
        } else if (type == RPC_REQ) {
            if (len < 9) continue;
            Job *j = (Job *)calloc(1, sizeof *j);
            j->seq = seq;
            memcpy(&j->iface, buf + 5, 2); memcpy(&j->method, buf + 7, 2);
            if (len > 9) { j->args.p = (uint8_t *)malloc(len - 9); memcpy(j->args.p, buf + 9, len - 9); j->args.len = j->args.cap = len - 9; }
            enqueue_job(j);
        }
    }
done:
    g_connected = 0;
    free(buf);
    logmsg("wine connection closed");
    return NULL;
}

// ---------------------------------------------------------------------------
// Spawn Wine host
static int wait_accept(int lfd, int timeout_ms) {
    struct pollfd pfd = { lfd, POLLIN, 0 };
    int r = poll(&pfd, 1, timeout_ms);
    if (r <= 0) return -1;
    return accept(lfd, NULL, NULL);
}
// Real implementation (kept separate to keep accept logic clear).
static int spawn_wine_impl(void) {
    char host_path[1024] = {0};
    const char *hp = getenv("QQ_REMOTE_ASSIST_WINE_HOST");
    if (hp && *hp) snprintf(host_path, sizeof host_path, "%s", hp);
    else {
        Dl_info info;
        if (dladdr((void *)&spawn_wine_impl, &info) && info.dli_fname) {
            snprintf(host_path, sizeof host_path, "%s", info.dli_fname);
            char *slash = strrchr(host_path, '/');
            if (slash) strcpy(slash + 1, "wine-host.exe");
        }
    }
    if (!host_path[0] || access(host_path, R_OK) != 0) { logmsg("Wine host not found: %s", host_path); return -1; }
    const char *wine = getenv("QQ_REMOTE_ASSIST_WINE");
    if (!wine || !*wine) wine = "wine";
    const char *unix_dll = getenv("QQ_REMOTE_ASSIST_DLL_PATH");
    char dflt[2048];
    if (!unix_dll || !*unix_dll) {
        const char *home = getenv("HOME");
        snprintf(dflt, sizeof dflt, "%s/.local/share/linuxqq-wayland-fix/remote/qremoting_sdk.dll", home ? home : "");
        unix_dll = dflt;
    }
    char win_dll[2048];
    if (unix_dll[0] == '/') {
        snprintf(win_dll, sizeof win_dll, "Z:");
        for (size_t i = 0; unix_dll[i] && strlen(win_dll) + 2 < sizeof win_dll; i++) {
            char c = unix_dll[i] == '/' ? '\\' : unix_dll[i];
            size_t l = strlen(win_dll); win_dll[l] = c; win_dll[l + 1] = 0;
        }
    } else {
        snprintf(win_dll, sizeof win_dll, "%s", unix_dll);
    }
    int lfd = socket(AF_INET, SOCK_STREAM, 0);
    if (lfd < 0) return -1;
    int one = 1; setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    struct sockaddr_in sa; memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET; sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK); sa.sin_port = 10100 + (getpid() % 1000);
    for (int attempt = 0; attempt < 20; attempt++) {
        if (bind(lfd, (struct sockaddr *)&sa, sizeof sa) == 0) break;
        sa.sin_port++;
    }
    if (listen(lfd, 1) != 0) { close(lfd); return -1; }
    uint16_t port = ntohs(sa.sin_port);
    uint32_t token = ((uint32_t)getpid() * 2654435761u) ^ (uint32_t)time(NULL);
    pid_t pid = fork();
    if (pid < 0) { close(lfd); return -1; }
    if (pid == 0) {
        char portstr[16], tokstr[32];
        snprintf(portstr, sizeof portstr, "%u", port);
        snprintf(tokstr, sizeof tokstr, "0x%08x", token);
        setenv("WINEDEBUG", "-all", 1);
        int devnull = open("/dev/null", O_RDONLY);
        if (devnull >= 0) { dup2(devnull, 0); close(devnull); }
        const char *logp = getenv("QQ_REMOTE_ASSIST_LOG");
        int out = -1;
        if (logp && *logp) out = open(logp, O_WRONLY | O_CREAT | O_APPEND, 0644);
        else out = open("/dev/null", O_WRONLY);
        if (out >= 0) { dup2(out, 1); dup2(out, 2); close(out); }
        for (int fd = 3; fd < 64; fd++) close(fd);
        char cdir[1024];
        const char *xdg_cache = getenv("XDG_CACHE_HOME");
        if (xdg_cache && *xdg_cache) snprintf(cdir, sizeof cdir, "%s/linuxqq-wayland-fix", xdg_cache);
        else { const char *home = getenv("HOME"); snprintf(cdir, sizeof cdir, "%s/.cache/linuxqq-wayland-fix", home ? home : "/tmp"); }
        mkdir(cdir, 0755);
        if (chdir(cdir) != 0) chdir("/tmp");
        execlp(wine, wine, host_path, portstr, tokstr, win_dll, (char *)NULL);
        _exit(127);
    }
    int cfd = wait_accept(lfd, 90000);
    close(lfd);
    if (cfd < 0) { logmsg("Wine host did not connect (port %u)", port); kill(pid, SIGKILL); waitpid(pid, NULL, WNOHANG); return -1; }
    // Receive HELLO.
    struct pollfd pfd = { cfd, POLLIN, 0 };
    uint32_t hello_len = 0; ssize_t got = 0;
    if (poll(&pfd, 1, 10000) <= 0) { close(cfd); return -1; }
    while (got < 4) { ssize_t n = recv(cfd, (uint8_t *)&hello_len + got, 4 - (size_t)got, 0); if (n <= 0) { close(cfd); return -1; } got += n; }
    uint8_t hb[16];
    if (hello_len < 5 || hello_len > sizeof hb) { close(cfd); return -1; }
    got = 0; while ((uint32_t)got < hello_len) { ssize_t n = recv(cfd, hb + got, hello_len - (size_t)got, 0); if (n <= 0) { close(cfd); return -1; } got += n; }
    uint32_t rtoken = 0; memcpy(&rtoken, hb + 1, 4);
    if (hb[0] != RPC_HELLO || rtoken != token) { logmsg("bad hello type=%u token=%08x expected=%08x", hb[0], rtoken, token); close(cfd); return -1; }
    g_fd = cfd; g_child = pid; g_connected = 1;
    pthread_t th; pthread_create(&th, NULL, reader_thread, NULL); pthread_detach(th);
    logmsg("wine host connected pid=%d port=%u", (int)pid, port);
    return 0;
}

static void init_real_interfaces(void) {
    if (!g_get) return;
    r_core = g_get("PPB_Core;1.0");
    r_instance = g_get("PPB_Instance;1.0");
    r_g2d = g_get("PPB_Graphics2D;1.2");
    if (!r_g2d) r_g2d = g_get("PPB_Graphics2D;1.0");
    r_image = g_get("PPB_ImageData;1.0");
    r_var = g_get("PPB_Var;1.2");
    if (!r_var) r_var = g_get("PPB_Var;1.0");
    r_view = g_get("PPB_View;1.2");
    if (!r_view) r_view = g_get("PPB_View;1.0");
    r_ie = g_get("PPB_InputEvent;1.0");
    r_mie = g_get("PPB_MouseInputEvent;1.1");
    r_wie = g_get("PPB_WheelInputEvent;1.0");
    r_kie = g_get("PPB_KeyboardInputEvent;1.2");
    r_cursor = g_get("PPB_MouseCursor;1.0");
    r_tic = g_get("PPB_TextInputController;1.0");
    r_vdict = g_get("PPB_VarDictionary;1.0");
    r_varr = g_get("PPB_VarArray;1.0");
    r_vab = g_get("PPB_VarArrayBuffer;1.0");
    r_msg = g_get("PPB_Messaging;1.2");
    if (!r_msg) r_msg = g_get("PPB_Messaging;1.0");
    logmsg("real interfaces core=%p instance=%p g2d=%p image=%p var=%p view=%p ie=%p msg=%p vdict=%p varr=%p vab=%p",
           (void *)r_core, (void *)r_instance, (void *)r_g2d, (void *)r_image, (void *)r_var, (void *)r_view,
           (void *)r_ie, (void *)r_msg, (void *)r_vdict, (void *)r_varr, (void *)r_vab);
}

// ---------------------------------------------------------------------------
// PPP callbacks (Linux -> Wine)
static PP_Bool ppp_DidCreate(PP_Instance instance, uint32_t argc, const char *argn[], const char *argv[]) {
    if (g_verbose) logmsg("DidCreate inst=%d argc=%u", instance, argc);
    Buf a = {0}, r = {0};
    put_u32(&a, instance);
    uint32_t n = argc < 64 ? argc : 64;
    put_u32(&a, n);
    for (uint32_t i = 0; i < n; i++) {
        uint32_t l1 = argn && argn[i] ? (uint32_t)strlen(argn[i]) : 0;
        put_str(&a, argn && argn[i] ? argn[i] : "", l1);
        uint32_t l2 = argv && argv[i] ? (uint32_t)strlen(argv[i]) : 0;
        put_str(&a, argv && argv[i] ? argv[i] : "", l2);
    }
    rpc_call(IF_INSTANCE_PPP, PPPI_DidCreate, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; get_u8(&d, &ok);
    buf_free(&a); buf_free(&r);
    return ok ? PP_TRUE : PP_FALSE;
}
static void ppp_DidDestroy(PP_Instance instance) {
    Buf a = {0}, r = {0}; put_u32(&a, instance);
    rpc_call(IF_INSTANCE_PPP, PPPI_DidDestroy, &a, &r); buf_free(&a); buf_free(&r);
}
static void ppp_DidChangeView(PP_Instance instance, PP_Resource view) {
    if (g_verbose) logmsg("DidChangeView inst=%d view=%u", instance, view);
    Buf a = {0}, r = {0}; put_u32(&a, instance); put_u32(&a, view);
    rpc_call(IF_INSTANCE_PPP, PPPI_DidChangeView, &a, &r); buf_free(&a); buf_free(&r);
}
static void ppp_DidChangeFocus(PP_Instance instance, PP_Bool has_focus) {
    Buf a = {0}, r = {0}; put_u32(&a, instance); put_u8(&a, has_focus ? 1 : 0);
    rpc_call(IF_INSTANCE_PPP, PPPI_DidChangeFocus, &a, &r); buf_free(&a); buf_free(&r);
}
static PP_Bool ppp_HandleDocumentLoad(PP_Instance instance, PP_Resource url_loader) {
    Buf a = {0}, r = {0}; put_u32(&a, instance); put_u32(&a, url_loader);
    rpc_call(IF_INSTANCE_PPP, PPPI_HandleDocumentLoad, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static void ppp_HandleMessage(PP_Instance instance, struct PP_Var message) {
    if (g_verbose) logmsg("HandleMessage inst=%d type=%d", instance, message.type);
    Buf a = {0}, r = {0}; put_u32(&a, instance); put_real_var(&a, message, 0);
    rpc_call(IF_MESSAGING_PPP, PPPM_HandleMessage, &a, &r); buf_free(&a); buf_free(&r);
}
static PP_Bool ppp_HandleInputEvent(PP_Instance instance, PP_Resource ev) {
    if (g_verbose) logmsg("HandleInputEvent inst=%d ev=%u", instance, ev);
    Buf a = {0}, r = {0}; put_u32(&a, instance); put_u32(&a, ev);
    rpc_call(IF_INPUTEVENT_PPP, PPPIE_HandleInputEvent, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}

static PPP_Instance ppp_instance_if = {
    ppp_DidCreate, ppp_DidDestroy, ppp_DidChangeView, ppp_DidChangeFocus, ppp_HandleDocumentLoad
};
static PPP_Messaging ppp_messaging_if = { ppp_HandleMessage };
static PPP_InputEvent ppp_input_if = { ppp_HandleInputEvent };

// ---------------------------------------------------------------------------
// Exported PPAPI plugin entry points
__attribute__((visibility("default")))
int32_t PPP_InitializeModule(PP_Module module, PPB_GetInterface get_browser_interface) {
    const char *logp = getenv("QQ_REMOTE_ASSIST_LOG");
    if (logp && *logp) g_log = fopen(logp, "a");
    g_verbose = getenv("QQ_REMOTE_ASSIST_VERBOSE") != NULL;
    g_get = get_browser_interface;
    logmsg("PPP_InitializeModule module=%d", (int)module);
    init_real_interfaces();
    if (!r_core) { logmsg("no PPB_Core, abort"); return -1; }
    // Re-scan interfaces in case they are only available slightly later.
    if (!r_g2d || !r_image || !r_var) init_real_interfaces();
    if (spawn_wine_impl() != 0) return -1;
    Buf a = {0}, r = {0};
    put_u32(&a, (uint32_t)module);
    int st = rpc_call(IF_LIFECYCLE, LC_Init, &a, &r);
    int32_t ret = -1; Rdr d = {r.p, r.p + r.len};
    if (st == 0 && get_i32(&d, &ret)) { /* got */ } else ret = -1;
    buf_free(&a); buf_free(&r);
    logmsg("plugin InitializeModule -> %d", ret);
    return ret;
}

__attribute__((visibility("default")))
void PPP_ShutdownModule(void) {
    logmsg("PPP_ShutdownModule");
    if (g_connected) {
        Buf r = {0};
        rpc_call(IF_LIFECYCLE, LC_Shutdown, NULL, &r);
        buf_free(&r);
    }
    if (g_fd >= 0) { close(g_fd); g_fd = -1; }
    g_connected = 0;
    if (g_child > 0) {
        for (int i = 0; i < 20; i++) { if (waitpid(g_child, NULL, WNOHANG) == g_child) { g_child = -1; break; } usleep(50000); }
        if (g_child > 0) { kill(g_child, SIGTERM); waitpid(g_child, NULL, 0); g_child = -1; }
    }
}

__attribute__((visibility("default")))
const void *PPP_GetInterface(const char *name) {
    if (!name) return NULL;
    if (!strcmp(name, "PPP_Instance;1.1")) return &ppp_instance_if;
    if (!strcmp(name, "PPP_Messaging;1.0")) return &ppp_messaging_if;
    if (!strcmp(name, "PPP_InputEvent;0.1")) return &ppp_input_if;
    logmsg("PPP_GetInterface unknown: %s", name);
    return NULL;
}
