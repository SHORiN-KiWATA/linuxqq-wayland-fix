// Wine-side PPAPI host for Tencent's Windows qremoting_sdk.dll.
// Runs under Wine, implements the PPB_* browser interfaces the plugin uses and
// proxies them to the Linux PPAPI shim over a loopback TCP socket.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <time.h>
#include <stdarg.h>

#include "ppapi/c/ppb.h"
#include "ppapi/c/ppb_core.h"
#include "ppapi/c/ppb_instance.h"
#include "ppapi/c/ppb_graphics_3d.h"
#include "ppapi/c/ppb_graphics_2d.h"
#include "ppapi/c/ppb_image_data.h"
#include "ppapi/c/ppb_var.h"
#include "ppapi/c/ppb_view.h"
#include "ppapi/c/ppb_input_event.h"
#include "ppapi/c/ppb_audio.h"
#include "ppapi/c/ppb_audio_config.h"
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

#define MSABI __attribute__((ms_abi))
typedef void (MSABI *CbFn)(void *user_data, int32_t result);
typedef PP_Bool (MSABI *DidCreateFn)(PP_Instance, uint32_t, const char *[], const char *[]);
typedef void (MSABI *DidDestroyFn)(PP_Instance);
typedef void (MSABI *DidChangeViewFn)(PP_Instance, PP_Resource);
typedef void (MSABI *DidChangeFocusFn)(PP_Instance, PP_Bool);
typedef PP_Bool (MSABI *HandleDocLoadFn)(PP_Instance, PP_Resource);
typedef void (MSABI *HandleMessageFn)(PP_Instance, struct PP_Var);
typedef PP_Bool (MSABI *HandleInputFn)(PP_Instance, PP_Resource);
typedef void (MSABI *ShutdownFn)(void);



// ---------------------------------------------------------------------------
// Logging
static FILE *g_log;
static CRITICAL_SECTION g_log_cs;
static void logmsg(const char *fmt, ...) {
    if (!g_log) return;
    EnterCriticalSection(&g_log_cs);
    va_list ap; va_start(ap, fmt);
    fprintf(g_log, "[wine %lu] ", (unsigned long)GetCurrentThreadId());
    vfprintf(g_log, fmt, ap);
    fprintf(g_log, "\n"); fflush(g_log);
    va_end(ap);
    LeaveCriticalSection(&g_log_cs);
}

static void mod_for(void *addr, char *out, size_t n) {
    MEMORY_BASIC_INFORMATION mbi;
    if (VirtualQuery(addr, &mbi, sizeof mbi)) {
        char path[MAX_PATH]; DWORD l = GetModuleFileNameA((HMODULE)mbi.AllocationBase, path, MAX_PATH);
        if (l) { const char *base = strrchr(path, '\\'); base = base ? base + 1 : path;
            snprintf(out, n, "%s+0x%llx", base, (unsigned long long)((char *)addr - (char *)mbi.AllocationBase)); return; }
    }
    snprintf(out, n, "%p", addr);
}
static MSABI LONG WINAPI crash_filter(EXCEPTION_POINTERS *ep) {
    if (g_log) {
        EnterCriticalSection(&g_log_cs);
        fprintf(g_log, "[wine crash] tid=%lu code=%lx addr=%p\n", (unsigned long)GetCurrentThreadId(),
                (unsigned long)ep->ExceptionRecord->ExceptionCode, ep->ExceptionRecord->ExceptionAddress);
        CONTEXT *ctx = ep->ContextRecord;
#ifdef _WIN64
        fprintf(g_log, "rip=%llx rcx=%llx rdx=%llx r8=%llx r9=%llx rsp=%llx rbp=%llx\n",
                (unsigned long long)ctx->Rip,
                (unsigned long long)ctx->Rcx, (unsigned long long)ctx->Rdx, (unsigned long long)ctx->R8,
                (unsigned long long)ctx->R9, (unsigned long long)ctx->Rsp, (unsigned long long)ctx->Rbp);
        void **st = (void **)ctx->Rsp;
        for (int i = 0; i < 24; i++) {
            char b[160]; mod_for(st[i], b, sizeof b);
            fprintf(g_log, "  st[%02d] %p %s\n", i, st[i], b);
        }
#endif
        fflush(g_log); LeaveCriticalSection(&g_log_cs);
    }
    return EXCEPTION_EXECUTE_HANDLER;
}

// ---------------------------------------------------------------------------
// RPC
static SOCKET g_sock = INVALID_SOCKET;
static CRITICAL_SECTION g_send_cs;
static LONG g_seq = 0;

typedef struct Pending {
    struct Pending *next;
    uint32_t seq;
    HANDLE ev;
    int32_t status;
    Buf resp;
} Pending;

static CRITICAL_SECTION g_pend_cs;
static Pending *g_pend;

static void send_raw(const void *data, size_t n) {
    const char *p = (const char *)data;
    while (n) {
        int r = send(g_sock, p, (int)(n > 1u << 20 ? 1u << 20 : n), 0);
        if (r <= 0) { logmsg("send failed r=%d err=%d", r, WSAGetLastError()); return; }
        p += r; n -= (size_t)r;
    }
}
static void send_frame(uint8_t type, uint32_t seq, const uint8_t *body, size_t body_len) {
    uint32_t len = (uint32_t)(1 + 4 + body_len);
    uint8_t *frame = (uint8_t *)malloc(4 + len);
    if (!frame) return;
    memcpy(frame, &len, 4);
    frame[4] = type;
    memcpy(frame + 5, &seq, 4);
    if (body_len) memcpy(frame + 9, body, body_len);
    EnterCriticalSection(&g_send_cs);
    send_raw(frame, 4 + len);
    LeaveCriticalSection(&g_send_cs);
    free(frame);
}

static int rpc_call(uint16_t iface, uint16_t method, const Buf *args, Buf *resp) {
    Pending p;
    memset(&p, 0, sizeof p);
    p.seq = (uint32_t)InterlockedIncrement(&g_seq);
    p.ev = CreateEventA(NULL, FALSE, FALSE, NULL);
    if (!p.ev) return -1;
    EnterCriticalSection(&g_pend_cs);
    p.next = g_pend; g_pend = &p;
    LeaveCriticalSection(&g_pend_cs);

    Buf body = {0};
    uint8_t head[4] = {0};
    memcpy(head, &iface, 2); memcpy(head + 2, &method, 2);
    buf_put(&body, head, 4);
    if (args && args->len) buf_put(&body, args->p, args->len);
    send_frame(RPC_REQ, p.seq, body.p, body.len);
    buf_free(&body);

    DWORD w = WaitForSingleObject(p.ev, 180000);
    if (w != WAIT_OBJECT_0) logmsg("rpc timeout iface=%u method=%u seq=%u", iface, method, p.seq);

    EnterCriticalSection(&g_pend_cs);
    Pending **pp = &g_pend;
    while (*pp && *pp != &p) pp = &(*pp)->next;
    if (*pp == &p) *pp = p.next;
    LeaveCriticalSection(&g_pend_cs);
    CloseHandle(p.ev);
    if (w != WAIT_OBJECT_0) { buf_free(&p.resp); return -1; }
    if (resp) *resp = p.resp; else buf_free(&p.resp);
    return p.status;
}

// ---------------------------------------------------------------------------
// Queue of requests from Linux that must run on the Wine main thread.
typedef struct Job {
    struct Job *next;
    uint32_t seq;
    uint16_t iface, method;
    Buf args;
} Job;
static CRITICAL_SECTION g_q_cs;
static Job *g_q_head, *g_q_tail;
static HANDLE g_q_event;
static DWORD g_main_tid;
static volatile LONG g_stop;

static void enqueue_job(Job *j) {
    EnterCriticalSection(&g_q_cs);
    if (g_q_tail) g_q_tail->next = j; else g_q_head = j;
    g_q_tail = j;
    LeaveCriticalSection(&g_q_cs);
    SetEvent(g_q_event);
}
static Job *dequeue_job(void) {
    EnterCriticalSection(&g_q_cs);
    Job *j = g_q_head;
    if (j) { g_q_head = j->next; if (!g_q_head) g_q_tail = NULL; }
    LeaveCriticalSection(&g_q_cs);
    return j;
}
static void send_rsp(uint32_t seq, int32_t status, const Buf *resp) {
    Buf body = {0};
    put_i32(&body, status);
    if (resp && resp->len) buf_put(&body, resp->p, resp->len);
    send_frame(RPC_RSP, seq, body.p, body.len);
    buf_free(&body);
}

static MSABI void *reader_thread(void *arg) {
    (void)arg;
    uint8_t *buf = NULL;
    for (;;) {
        uint32_t len = 0;
        int got = 0;
        while (got < 4) {
            int r = recv(g_sock, (char *)&len + got, 4 - got, 0);
            if (r <= 0) goto done;
            got += r;
        }
        if (len < 5 || len > RPC_MAX_MSG) { logmsg("bad frame len=%u", len); break; }
        if (!buf) buf = (uint8_t *)malloc(RPC_MAX_MSG < len ? len : len);
        uint8_t *nb = (uint8_t *)realloc(buf, len);
        if (!nb) break;
        buf = nb;
        got = 0;
        while ((uint32_t)got < len) {
            int r = recv(g_sock, (char *)buf + got, (int)(len - got), 0);
            if (r <= 0) goto done;
            got += r;
        }
        uint8_t type = buf[0];
        uint32_t seq;
        memcpy(&seq, buf + 1, 4);
        if (type == RPC_RSP) {
            int32_t status;
            if (len < 9) continue;
            memcpy(&status, buf + 5, 4);
            EnterCriticalSection(&g_pend_cs);
            for (Pending *p = g_pend; p; p = p->next) {
                if (p->seq == seq) {
                    p->status = status;
                    if (len > 9) { p->resp.p = (uint8_t *)malloc(len - 9); memcpy(p->resp.p, buf + 9, len - 9); p->resp.len = p->resp.cap = len - 9; }
                    SetEvent(p->ev);
                    break;
                }
            }
            LeaveCriticalSection(&g_pend_cs);
        } else if (type == RPC_REQ) {
            if (len < 9) continue;
            Job *j = (Job *)calloc(1, sizeof *j);
            j->seq = seq;
            memcpy(&j->iface, buf + 5, 2);
            memcpy(&j->method, buf + 7, 2);
            if (len > 9) { j->args.p = (uint8_t *)malloc(len - 9); memcpy(j->args.p, buf + 9, len - 9); j->args.len = j->args.cap = len - 9; }
            enqueue_job(j);
        }
    }
done:
    free(buf);
    InterlockedExchange(&g_stop, 1);
    if (g_q_event) SetEvent(g_q_event);
    return NULL;
}

// ---------------------------------------------------------------------------
// PP_Var object table
#define MAX_VOBJ 8192
typedef struct VObj {
    int used;
    int refs;
    int type;             // PP_VarType for handles
    uint32_t len;
    char *str;            // string
    uint32_t count, cap;
    struct PP_Var *items; // array
    char **keys;          // dict keys (parallel to items)
    uint32_t *key_lens;
    uint8_t *bytes;       // array buffer
} VObj;
static VObj g_vobj[MAX_VOBJ];
static CRITICAL_SECTION g_var_cs;

static VObj *vobj_of(struct PP_Var v) {
    if (v.type < PP_VARTYPE_STRING) return NULL;
    int64_t id = v.value.as_id;
    if (id <= 0 || id > MAX_VOBJ) return NULL;
    VObj *o = &g_vobj[id - 1];
    return o->used ? o : NULL;
}
static struct PP_Var var_blank(int type) {
    struct PP_Var v; v.type = (PP_VarType)type; v.padding = 0; v.value.as_id = 0; return v;
}
static struct PP_Var var_int(int32_t i) { struct PP_Var v = var_blank(PP_VARTYPE_INT32); v.value.as_int = i; return v; }
static struct PP_Var var_bool(int b) { struct PP_Var v = var_blank(PP_VARTYPE_BOOL); v.value.as_bool = b ? PP_TRUE : PP_FALSE; return v; }
static struct PP_Var var_double(double d) { struct PP_Var v = var_blank(PP_VARTYPE_DOUBLE); v.value.as_double = d; return v; }
static struct PP_Var var_undefined(void) { return var_blank(PP_VARTYPE_UNDEFINED); }

static VObj *vobj_new(int type) {
    EnterCriticalSection(&g_var_cs);
    VObj *o = NULL;
    for (int i = 8000; i < MAX_VOBJ; i++) if (!g_vobj[i].used) { o = &g_vobj[i]; break; }
    if (!o) for (int i = 0; i < MAX_VOBJ; i++) if (!g_vobj[i].used) { o = &g_vobj[i]; break; }
    if (o) { memset(o, 0, sizeof *o); o->used = 1; o->refs = 1; o->type = type; }
    LeaveCriticalSection(&g_var_cs);
    return o;
}
static struct PP_Var vobj_var(VObj *o) {
    struct PP_Var v = var_blank(o->type);
    v.value.as_id = (int64_t)(o - g_vobj) + 1;
    return v;
}
static void var_addref(struct PP_Var v) {
    if (v.type < PP_VARTYPE_STRING || v.type == PP_VARTYPE_RESOURCE) return;
    EnterCriticalSection(&g_var_cs); VObj *o = vobj_of(v); if (o) o->refs++; LeaveCriticalSection(&g_var_cs);
}
static void var_release_one(struct PP_Var v, int depth);
static void vobj_free_children(VObj *o, int depth) {
    if (o->items) {
        for (uint32_t i = 0; i < o->count && depth < 32; i++) var_release_one(o->items[i], depth + 1);
        free(o->items);
    }
    if (o->keys) { for (uint32_t i = 0; i < o->count; i++) free(o->keys[i]); free(o->keys); }
    free(o->key_lens);
    free(o->str);
    free(o->bytes);
}
static void var_release_one(struct PP_Var v, int depth) {
    if (v.type < PP_VARTYPE_STRING || v.type == PP_VARTYPE_RESOURCE) return;
    EnterCriticalSection(&g_var_cs);
    VObj *o = vobj_of(v);
    if (o && --o->refs <= 0) {
        vobj_free_children(o, depth);
        memset(o, 0, sizeof *o);
    }
    LeaveCriticalSection(&g_var_cs);
}
static struct PP_Var make_string_var(const char *data, uint32_t len) {
    VObj *o = vobj_new(PP_VARTYPE_STRING);
    if (!o) return var_undefined();
    o->str = (char *)malloc(len + 1);
    if (o->str) { if (len) memcpy(o->str, data, len); o->str[len] = 0; }
    o->len = len;
    return vobj_var(o);
}

static int put_var(Buf *b, struct PP_Var v, int depth) {
    if (depth > 32) { put_u8(b, PP_VARTYPE_UNDEFINED); return 1; }
    uint8_t t = (uint8_t)v.type;
    put_u8(b, t);
    switch (v.type) {
    case PP_VARTYPE_BOOL: put_u8(b, v.value.as_bool ? 1 : 0); break;
    case PP_VARTYPE_INT32: put_i32(b, v.value.as_int); break;
    case PP_VARTYPE_DOUBLE: put_f64(b, v.value.as_double); break;
    case PP_VARTYPE_STRING: {
        VObj *o = vobj_of(v);
        put_str(b, o ? o->str : "", o ? o->len : 0);
        break;
    }
    case PP_VARTYPE_ARRAY: {
        VObj *o = vobj_of(v);
        put_u32(b, o ? o->count : 0);
        if (o) for (uint32_t i = 0; i < o->count; i++) put_var(b, o->items[i], depth + 1);
        break;
    }
    case PP_VARTYPE_DICTIONARY: {
        VObj *o = vobj_of(v);
        put_u32(b, o ? o->count : 0);
        if (o) for (uint32_t i = 0; i < o->count; i++) {
            put_str(b, o->keys[i], o->key_lens[i]);
            put_var(b, o->items[i], depth + 1);
        }
        break;
    }
    case PP_VARTYPE_ARRAY_BUFFER: {
        VObj *o = vobj_of(v);
        put_u32(b, o ? o->len : 0);
        if (o && o->len) buf_put(b, o->bytes, o->len);
        break;
    }
    case PP_VARTYPE_RESOURCE:
        put_u32(b, (uint32_t)v.value.as_id);
        break;
    default: break;
    }
    return 1;
}

static int get_var(Rdr *r, struct PP_Var *out, int depth) {
    *out = var_undefined();
    if (depth > 32) return 1;
    uint8_t t;
    if (!get_u8(r, &t)) return 0;
    switch (t) {
    case PP_VARTYPE_BOOL: { uint8_t b; if (!get_u8(r, &b)) return 0; *out = var_bool(b); break; }
    case PP_VARTYPE_INT32: { int32_t i; if (!get_i32(r, &i)) return 0; *out = var_int(i); break; }
    case PP_VARTYPE_DOUBLE: { double d; if (!get_f64(r, &d)) return 0; *out = var_double(d); break; }
    case PP_VARTYPE_STRING: {
        const char *s; uint32_t n;
        if (!get_str(r, &s, &n)) return 0;
        *out = make_string_var(s, n);
        break;
    }
    case PP_VARTYPE_ARRAY: {
        uint32_t count; if (!get_u32(r, &count) || count > 1000000) return 0;
        VObj *o = vobj_new(PP_VARTYPE_ARRAY);
        if (!o) return 0;
        if (count) { o->items = (struct PP_Var *)calloc(count, sizeof(struct PP_Var)); o->cap = count; }
        for (uint32_t i = 0; i < count; i++) {
            if (!get_var(r, &o->items[i], depth + 1)) return 0;
            o->count = i + 1;
        }
        *out = vobj_var(o);
        break;
    }
    case PP_VARTYPE_DICTIONARY: {
        uint32_t count; if (!get_u32(r, &count) || count > 1000000) return 0;
        VObj *o = vobj_new(PP_VARTYPE_DICTIONARY);
        if (!o) return 0;
        if (count) {
            o->items = (struct PP_Var *)calloc(count, sizeof(struct PP_Var));
            o->keys = (char **)calloc(count, sizeof(char *));
            o->key_lens = (uint32_t *)calloc(count, sizeof(uint32_t));
            o->cap = count;
        }
        for (uint32_t i = 0; i < count; i++) {
            const char *k; uint32_t kn;
            if (!get_str(r, &k, &kn)) return 0;
            o->keys[i] = (char *)malloc(kn + 1);
            if (o->keys[i]) { memcpy(o->keys[i], k, kn); o->keys[i][kn] = 0; }
            o->key_lens[i] = kn;
            if (!get_var(r, &o->items[i], depth + 1)) return 0;
            o->count = i + 1;
        }
        *out = vobj_var(o);
        break;
    }
    case PP_VARTYPE_ARRAY_BUFFER: {
        uint32_t len; if (!get_u32(r, &len) || !rd_avail(r, len)) return 0;
        VObj *o = vobj_new(PP_VARTYPE_ARRAY_BUFFER);
        if (!o) return 0;
        o->len = len;
        o->bytes = (uint8_t *)calloc(1, len ? len : 1);
        if (len) memcpy(o->bytes, r->p, len);
        r->p += len;
        *out = vobj_var(o);
        break;
    }
    case PP_VARTYPE_RESOURCE: {
        uint32_t res; if (!get_u32(r, &res)) return 0;
        *out = var_blank(PP_VARTYPE_RESOURCE); out->value.as_id = res; break;
    }
    default: *out = var_blank(t); break;
    }
    return 1;
}

// ---------------------------------------------------------------------------
// Helpers for PPB proxies
static int rpc_simple(uint16_t iface, uint16_t method, Buf *args, Buf *resp) {
    return rpc_call(iface, method, args, resp);
}
static Buf begin_args(void) { Buf b = {0}; return b; }

// Completion callback token table (Wine side).
static CRITICAL_SECTION g_cb_cs;
typedef struct CbEnt { uint32_t token; PP_CompletionCallback_Func func; void *user_data; int used; } CbEnt;
static CbEnt g_cbs[4096];
static uint32_t g_cb_next = 1;
static uint32_t alloc_cb(struct PP_CompletionCallback cb) {
    if (!cb.func) return 0;
    EnterCriticalSection(&g_cb_cs);
    uint32_t tok = 0;
    for (int i = 0; i < 4096; i++) {
        uint32_t t = g_cb_next++;
        if (!t) t = g_cb_next++;
        int idx = (int)(t % 4096);
        if (!g_cbs[idx].used) { g_cbs[idx].used = 1; g_cbs[idx].token = t; g_cbs[idx].func = cb.func; g_cbs[idx].user_data = cb.user_data; tok = t; break; }
    }
    LeaveCriticalSection(&g_cb_cs);
    return tok;
}
static void invoke_cb(uint32_t token, int32_t result) {
    PP_CompletionCallback_Func f = NULL; void *ud = NULL;
    EnterCriticalSection(&g_cb_cs);
    for (int i = 0; i < 4096; i++) if (g_cbs[i].used && g_cbs[i].token == token) { f = g_cbs[i].func; ud = g_cbs[i].user_data; g_cbs[i].used = 0; break; }
    LeaveCriticalSection(&g_cb_cs);
    if (f) ((CbFn)f)(ud, result);
}

// ---------------------------------------------------------------------------
// PPB_Core
static MSABI void core_AddRefResource(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res); rpc_simple(IF_CORE, CORE_AddRefResource, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI void core_ReleaseResource(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res); rpc_simple(IF_CORE, CORE_ReleaseResource, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI double core_GetTime(void) {
    FILETIME ft; GetSystemTimeAsFileTime(&ft);
    uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    return (double)(t - 116444736000000000ULL) / 1e7;
}
static MSABI double core_GetTimeTicks(void) {
    LARGE_INTEGER c, f; QueryPerformanceCounter(&c); QueryPerformanceFrequency(&f);
    return (double)c.QuadPart / (double)f.QuadPart;
}
static MSABI void core_CallOnMainThread(int32_t delay, struct PP_CompletionCallback cb, int32_t result) {
    uint32_t token = alloc_cb(cb);
    if (!token) return;
    Buf a = begin_args(), r = {0};
    put_i32(&a, delay); put_i32(&a, result); put_u32(&a, token);
    rpc_simple(IF_CORE, CORE_CallOnMainThread, &a, &r);
    buf_free(&a); buf_free(&r);
}
static MSABI PP_Bool core_IsMainThread(void) { return GetCurrentThreadId() == g_main_tid ? PP_TRUE : PP_FALSE; }

// ---------------------------------------------------------------------------
// PPB_Instance
static MSABI PP_Bool inst_BindGraphics(PP_Instance instance, PP_Resource device) {
    Buf a = begin_args(), r = {0}; put_u32(&a, instance); put_u32(&a, device);
    int st = rpc_simple(IF_INSTANCE, INSTANCE_BindGraphics, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_Bool inst_IsFullFrame(PP_Instance instance) {
    Buf a = begin_args(), r = {0}; put_u32(&a, instance);
    int st = rpc_simple(IF_INSTANCE, INSTANCE_IsFullFrame, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}

// ---------------------------------------------------------------------------
// PPB_Graphics2D
static MSABI PP_Resource g2d_Create(PP_Instance instance, const struct PP_Size *size, PP_Bool opaque) {
    Buf a = begin_args(), r = {0};
    put_u32(&a, instance); put_i32(&a, size ? size->width : 0); put_i32(&a, size ? size->height : 0); put_u8(&a, opaque ? 1 : 0);
    int st = rpc_simple(IF_GRAPHICS2D, G2D_Create, &a, &r);
    uint32_t res = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u32(&d, &res);
    buf_free(&a); buf_free(&r); return res;
}
static MSABI PP_Bool g2d_IsGraphics2D(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_GRAPHICS2D, G2D_IsGraphics2D, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_Bool g2d_Describe(PP_Resource res, struct PP_Size *size, PP_Bool *opaque) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_GRAPHICS2D, G2D_Describe, &a, &r);
    uint8_t ok = 0, op = 0; int32_t w = 0, h = 0; Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_u8(&d, &ok); get_i32(&d, &w); get_i32(&d, &h); get_u8(&d, &op); }
    if (size) { size->width = w; size->height = h; }
    if (opaque) *opaque = op ? PP_TRUE : PP_FALSE;
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI void g2d_PaintImageData(PP_Resource g, PP_Resource img, const struct PP_Point *tl, const struct PP_Rect *src) {
    Buf a = begin_args(), r = {0};
    put_u32(&a, g); put_u32(&a, img);
    put_i32(&a, tl ? tl->x : 0); put_i32(&a, tl ? tl->y : 0);
    put_u8(&a, src ? 1 : 0);
    put_i32(&a, src ? src->point.x : 0); put_i32(&a, src ? src->point.y : 0);
    put_i32(&a, src ? src->size.width : 0); put_i32(&a, src ? src->size.height : 0);
    rpc_simple(IF_GRAPHICS2D, G2D_PaintImageData, &a, &r);
    buf_free(&a); buf_free(&r);
}
static MSABI void g2d_Scroll(PP_Resource g, const struct PP_Rect *clip, const struct PP_Point *amount) {
    Buf a = begin_args(), r = {0};
    put_u32(&a, g);
    put_i32(&a, clip ? clip->point.x : 0); put_i32(&a, clip ? clip->point.y : 0);
    put_i32(&a, clip ? clip->size.width : 0); put_i32(&a, clip ? clip->size.height : 0);
    put_i32(&a, amount ? amount->x : 0); put_i32(&a, amount ? amount->y : 0);
    rpc_simple(IF_GRAPHICS2D, G2D_Scroll, &a, &r);
    buf_free(&a); buf_free(&r);
}
static MSABI void g2d_ReplaceContents(PP_Resource g, PP_Resource img) {
    Buf a = begin_args(), r = {0}; put_u32(&a, g); put_u32(&a, img);
    rpc_simple(IF_GRAPHICS2D, G2D_ReplaceContents, &a, &r);
    buf_free(&a); buf_free(&r);
}
static MSABI int32_t g2d_Flush(PP_Resource g, struct PP_CompletionCallback cb) {
    uint32_t token = alloc_cb(cb);
    Buf a = begin_args(), r = {0}; put_u32(&a, g); put_u32(&a, token);
    int st = rpc_simple(IF_GRAPHICS2D, G2D_Flush, &a, &r);
    int32_t ret = -1; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_i32(&d, &ret);
    buf_free(&a); buf_free(&r); return ret;
}
static MSABI PP_Bool g2d_SetScale(PP_Resource res, float scale) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res); put_f32(&a, scale);
    int st = rpc_simple(IF_GRAPHICS2D, G2D_SetScale, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI float g2d_GetScale(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_GRAPHICS2D, G2D_GetScale, &a, &r);
    float f = 1.0f; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_f32(&d, &f);
    buf_free(&a); buf_free(&r); return f;
}
static MSABI PP_Bool g2d_SetLayerTransform(PP_Resource res, float scale, const struct PP_Point *origin, const struct PP_Point *translate) {
    Buf a = begin_args(), r = {0};
    put_u32(&a, res); put_f32(&a, scale);
    put_i32(&a, origin ? origin->x : 0); put_i32(&a, origin ? origin->y : 0);
    put_i32(&a, translate ? translate->x : 0); put_i32(&a, translate ? translate->y : 0);
    int st = rpc_simple(IF_GRAPHICS2D, G2D_SetLayerTransform, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}

// ---------------------------------------------------------------------------
// PPB_ImageData shared mappings
#define MAX_IMAPS 128
typedef struct IMap {
    int used;
    PP_Resource res;
    HANDLE file, mapping;
    void *ptr;
    uint32_t size;
} IMap;
static IMap g_imaps[MAX_IMAPS];
static CRITICAL_SECTION g_imap_cs;

static MSABI PP_ImageDataFormat img_GetNativeImageDataFormat(void) {
    Buf r = {0}; int st = rpc_simple(IF_IMAGEDATA, IMG_GetNativeImageDataFormat, NULL, &r);
    int32_t f = 1; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_i32(&d, &f); buf_free(&r); return (PP_ImageDataFormat)f;
}
static MSABI PP_Bool img_IsImageDataFormatSupported(PP_ImageDataFormat fmt) {
    Buf a = begin_args(), r = {0}; put_i32(&a, (int32_t)fmt);
    int st = rpc_simple(IF_IMAGEDATA, IMG_IsImageDataFormatSupported, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_Resource img_Create(PP_Instance instance, PP_ImageDataFormat fmt, const struct PP_Size *size, PP_Bool init_zero) {
    Buf a = begin_args(), r = {0};
    put_u32(&a, instance); put_i32(&a, (int32_t)fmt);
    put_i32(&a, size ? size->width : 0); put_i32(&a, size ? size->height : 0); put_u8(&a, init_zero ? 1 : 0);
    int st = rpc_simple(IF_IMAGEDATA, IMG_Create, &a, &r);
    uint32_t res = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u32(&d, &res);
    buf_free(&a); buf_free(&r); return res;
}
static MSABI PP_Bool img_IsImageData(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_IMAGEDATA, IMG_IsImageData, &a, &r);
    uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_Bool img_Describe(PP_Resource res, struct PP_ImageDataDesc *desc) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_IMAGEDATA, IMG_Describe, &a, &r);
    uint8_t ok = 0; int32_t fmt = 0, w = 0, h = 0, stride = 0; Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_u8(&d, &ok); get_i32(&d, &fmt); get_i32(&d, &w); get_i32(&d, &h); get_i32(&d, &stride); }
    if (desc) { memset(desc, 0, sizeof *desc); desc->format = (PP_ImageDataFormat)fmt; desc->size.width = w; desc->size.height = h; desc->stride = stride; }
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI void *img_Map(PP_Resource res) {
    EnterCriticalSection(&g_imap_cs);
    for (int i = 0; i < MAX_IMAPS; i++) if (g_imaps[i].used && g_imaps[i].res == res) { void *p = g_imaps[i].ptr; LeaveCriticalSection(&g_imap_cs); return p; }
    LeaveCriticalSection(&g_imap_cs);
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_IMAGEDATA, IMG_Map, &a, &r);
    Buf ay = a; (void)ay;
    buf_free(&a);
    uint8_t ok = 0; uint32_t size = 0; const char *path = ""; uint32_t plen = 0;
    Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_u8(&d, &ok); get_u32(&d, &size); get_str(&d, &path, &plen); }
    if (!ok || !size || !plen) { logmsg("ImageData Map failed res=%u ok=%u size=%u", res, ok, size); buf_free(&r); return NULL; }
    char wpath[1024];
    if (plen + 3 >= sizeof wpath) { buf_free(&r); return NULL; }
    wpath[0] = 'Z'; wpath[1] = ':';
    for (uint32_t i = 0; i < plen; i++) wpath[2 + i] = path[i] == '/' ? '\\' : path[i];
    wpath[2 + plen] = 0;
    buf_free(&r);
    HANDLE f = CreateFileA(wpath, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (f == INVALID_HANDLE_VALUE) { logmsg("Map open %s failed err=%lu", wpath, GetLastError()); return NULL; }
    HANDLE m = CreateFileMappingA(f, NULL, PAGE_READWRITE, 0, size, NULL);
    if (!m) { logmsg("CreateFileMapping failed err=%lu", GetLastError()); CloseHandle(f); return NULL; }
    void *p = MapViewOfFile(m, FILE_MAP_ALL_ACCESS, 0, 0, size);
    if (!p) { logmsg("MapViewOfFile failed err=%lu", GetLastError()); CloseHandle(m); CloseHandle(f); return NULL; }
    EnterCriticalSection(&g_imap_cs);
    for (int i = 0; i < MAX_IMAPS; i++) if (!g_imaps[i].used) { g_imaps[i].used = 1; g_imaps[i].res = res; g_imaps[i].file = f; g_imaps[i].mapping = m; g_imaps[i].ptr = p; g_imaps[i].size = size; break; }
    LeaveCriticalSection(&g_imap_cs);
    return p;
}
static MSABI void img_Unmap(PP_Resource res) {
    EnterCriticalSection(&g_imap_cs);
    for (int i = 0; i < MAX_IMAPS; i++) if (g_imaps[i].used && g_imaps[i].res == res) {
        UnmapViewOfFile(g_imaps[i].ptr); CloseHandle(g_imaps[i].mapping); CloseHandle(g_imaps[i].file);
        memset(&g_imaps[i], 0, sizeof g_imaps[i]); break;
    }
    LeaveCriticalSection(&g_imap_cs);
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    rpc_simple(IF_IMAGEDATA, IMG_Unmap, &a, &r);
    buf_free(&a); buf_free(&r);
}

// ---------------------------------------------------------------------------
// PPB_Var
static MSABI void var_AddRef(struct PP_Var v) { var_addref(v); }
static MSABI void var_Release(struct PP_Var v) { var_release_one(v, 0); }
static MSABI void var_VarFromUtf8_ms(struct PP_Var *out, const char *data, uint32_t len) {
    *out = make_string_var(data ? data : "", len);
}
static MSABI const char *var_VarToUtf8(struct PP_Var v, uint32_t *len) {
    VObj *o = vobj_of(v);
    if (!o || v.type != PP_VARTYPE_STRING) { if (len) *len = 0; return NULL; }
    if (len) *len = o->len;
    return o->str ? o->str : "";
}
static MSABI PP_Resource var_VarToResource(struct PP_Var v) {
    return v.type == PP_VARTYPE_RESOURCE ? (PP_Resource)v.value.as_id : 0;
}
static MSABI void var_VarFromResource_ms(struct PP_Var *out, PP_Resource res) {
    *out = var_blank(PP_VARTYPE_RESOURCE); out->value.as_id = res;
}

// ---------------------------------------------------------------------------
// PPB_VarDictionary / VarArray / VarArrayBuffer (local)
static const char *var_key_str(struct PP_Var key, uint32_t *len) {
    VObj *o = vobj_of(key);
    if (!o || key.type != PP_VARTYPE_STRING) return NULL;
    if (len) *len = o->len;
    return o->str;
}
static MSABI void vdict_Create_ms(struct PP_Var *out) {
    VObj *o = vobj_new(PP_VARTYPE_DICTIONARY);
    *out = o ? vobj_var(o) : var_undefined();
}
static MSABI int vdict_index(VObj *o, const char *key, uint32_t klen) {
    for (uint32_t i = 0; i < o->count; i++) if (o->key_lens[i] == klen && !memcmp(o->keys[i], key, klen)) return (int)i;
    return -1;
}
static MSABI void vdict_Get_ms(struct PP_Var *out, struct PP_Var dict, struct PP_Var key) {
    *out = var_undefined();
    VObj *o = vobj_of(dict); uint32_t kl; const char *k = var_key_str(key, &kl);
    if (!o || dict.type != PP_VARTYPE_DICTIONARY || !k) return;
    EnterCriticalSection(&g_var_cs);
    int idx = vdict_index(o, k, kl);
    if (idx >= 0) { *out = o->items[idx]; var_addref(*out); }
    LeaveCriticalSection(&g_var_cs);
}
static MSABI PP_Bool vdict_Set(struct PP_Var dict, struct PP_Var key, struct PP_Var value) {
    VObj *o = vobj_of(dict); uint32_t kl; const char *k = var_key_str(key, &kl);
    if (!o || dict.type != PP_VARTYPE_DICTIONARY || !k) return PP_FALSE;
    EnterCriticalSection(&g_var_cs);
    int idx = vdict_index(o, k, kl);
    var_addref(value);
    if (idx >= 0) {
        var_release_one(o->items[idx], 1);
        o->items[idx] = value;
    } else {
        if (o->count == o->cap) {
            uint32_t nc = o->cap ? o->cap * 2 : 8;
            o->items = (struct PP_Var *)realloc(o->items, nc * sizeof(struct PP_Var));
            o->keys = (char **)realloc(o->keys, nc * sizeof(char *));
            o->key_lens = (uint32_t *)realloc(o->key_lens, nc * sizeof(uint32_t));
            o->cap = nc;
        }
        o->keys[o->count] = (char *)malloc(kl + 1);
        memcpy(o->keys[o->count], k, kl); o->keys[o->count][kl] = 0;
        o->key_lens[o->count] = kl;
        o->items[o->count] = value;
        o->count++;
    }
    LeaveCriticalSection(&g_var_cs);
    return PP_TRUE;
}
static MSABI void vdict_Delete(struct PP_Var dict, struct PP_Var key) {
    VObj *o = vobj_of(dict); uint32_t kl; const char *k = var_key_str(key, &kl);
    if (!o || dict.type != PP_VARTYPE_DICTIONARY || !k) return;
    EnterCriticalSection(&g_var_cs);
    int idx = vdict_index(o, k, kl);
    if (idx >= 0) {
        var_release_one(o->items[idx], 1);
        free(o->keys[idx]);
        for (uint32_t i = (uint32_t)idx + 1; i < o->count; i++) { o->items[i - 1] = o->items[i]; o->keys[i - 1] = o->keys[i]; o->key_lens[i - 1] = o->key_lens[i]; }
        o->count--;
    }
    LeaveCriticalSection(&g_var_cs);
}
static MSABI PP_Bool vdict_HasKey(struct PP_Var dict, struct PP_Var key) {
    VObj *o = vobj_of(dict); uint32_t kl; const char *k = var_key_str(key, &kl);
    if (!o || dict.type != PP_VARTYPE_DICTIONARY || !k) return PP_FALSE;
    EnterCriticalSection(&g_var_cs); int idx = vdict_index(o, k, kl); LeaveCriticalSection(&g_var_cs);
    return idx >= 0 ? PP_TRUE : PP_FALSE;
}
static MSABI void vdict_GetKeys_ms(struct PP_Var *out, struct PP_Var dict) {
    *out = var_undefined();
    VObj *o = vobj_of(dict);
    if (!o || dict.type != PP_VARTYPE_DICTIONARY) return;
    VObj *arr = vobj_new(PP_VARTYPE_ARRAY);
    if (!arr) return;
    EnterCriticalSection(&g_var_cs);
    arr->items = (struct PP_Var *)calloc(o->count ? o->count : 1, sizeof(struct PP_Var));
    arr->count = o->count; arr->cap = o->count;
    for (uint32_t i = 0; i < o->count; i++) arr->items[i] = make_string_var(o->keys[i], o->key_lens[i]);
    LeaveCriticalSection(&g_var_cs);
    *out = vobj_var(arr);
}

static MSABI void varr_Create_ms(struct PP_Var *out) {
    VObj *o = vobj_new(PP_VARTYPE_ARRAY);
    *out = o ? vobj_var(o) : var_undefined();
}
static MSABI void varr_Get_ms(struct PP_Var *out, struct PP_Var array, uint32_t index) {
    *out = var_undefined();
    VObj *o = vobj_of(array);
    if (!o || array.type != PP_VARTYPE_ARRAY) return;
    EnterCriticalSection(&g_var_cs);
    if (index < o->count) { *out = o->items[index]; var_addref(*out); }
    LeaveCriticalSection(&g_var_cs);
}
static MSABI PP_Bool varr_Set(struct PP_Var array, uint32_t index, struct PP_Var value) {
    VObj *o = vobj_of(array);
    if (!o || array.type != PP_VARTYPE_ARRAY || index > 1000000) return PP_FALSE;
    EnterCriticalSection(&g_var_cs);
    if (index >= o->count) {
        uint32_t nc = o->count ? o->count : 4;
        while (nc <= index) nc *= 2;
        o->items = (struct PP_Var *)realloc(o->items, nc * sizeof(struct PP_Var));
        for (uint32_t i = o->count; i < nc; i++) o->items[i] = var_undefined();
        o->cap = nc; o->count = index + 1;
    }
    var_release_one(o->items[index], 1);
    o->items[index] = value; var_addref(value);
    LeaveCriticalSection(&g_var_cs);
    return PP_TRUE;
}
static MSABI uint32_t varr_GetLength(struct PP_Var array) {
    VObj *o = vobj_of(array); return (o && array.type == PP_VARTYPE_ARRAY) ? o->count : 0;
}
static MSABI PP_Bool varr_SetLength(struct PP_Var array, uint32_t length) {
    VObj *o = vobj_of(array);
    if (!o || array.type != PP_VARTYPE_ARRAY || length > 1000000) return PP_FALSE;
    EnterCriticalSection(&g_var_cs);
    if (length < o->count) { for (uint32_t i = length; i < o->count; i++) var_release_one(o->items[i], 1); o->count = length; }
    else if (length > o->count) {
        if (length > o->cap) { o->items = (struct PP_Var *)realloc(o->items, length * sizeof(struct PP_Var)); o->cap = length; }
        for (uint32_t i = o->count; i < length; i++) o->items[i] = var_undefined();
        o->count = length;
    }
    LeaveCriticalSection(&g_var_cs);
    return PP_TRUE;
}
static MSABI void vab_Create_ms(struct PP_Var *out, uint32_t size) {
    VObj *o = vobj_new(PP_VARTYPE_ARRAY_BUFFER);
    if (!o) { *out = var_undefined(); return; }
    o->len = size; o->bytes = (uint8_t *)calloc(1, size ? size : 1);
    *out = vobj_var(o);
}
static MSABI PP_Bool vab_ByteLength(struct PP_Var array, uint32_t *len) {
    VObj *o = vobj_of(array);
    if (!o || array.type != PP_VARTYPE_ARRAY_BUFFER) return PP_FALSE;
    if (len) *len = o->len; return PP_TRUE;
}
static MSABI void *vab_Map(struct PP_Var array) {
    VObj *o = vobj_of(array); return (o && array.type == PP_VARTYPE_ARRAY_BUFFER) ? o->bytes : NULL;
}
static MSABI void vab_Unmap(struct PP_Var array) { (void)array; }

// ---------------------------------------------------------------------------
// PPB_View
static MSABI PP_Bool view_IsView(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_VIEW, VIEW_IsView, &a, &r); uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_Bool view_GetRect(PP_Resource res, struct PP_Rect *rect) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_VIEW, VIEW_GetRect, &a, &r);
    uint8_t ok = 0; int32_t x = 0, y = 0, w = 0, h = 0; Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_u8(&d, &ok); get_i32(&d, &x); get_i32(&d, &y); get_i32(&d, &w); get_i32(&d, &h); }
    if (rect) { rect->point.x = x; rect->point.y = y; rect->size.width = w; rect->size.height = h; }
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_Bool view_bool(PP_Resource res, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_VIEW, method, &a, &r); uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI float view_float(PP_Resource res, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_VIEW, method, &a, &r); float f = 1.0f; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_f32(&d, &f);
    buf_free(&a); buf_free(&r); return f;
}
static MSABI PP_Bool view_GetScrollOffset(PP_Resource res, struct PP_Point *off) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_VIEW, VIEW_GetScrollOffset, &a, &r);
    uint8_t ok = 0; int32_t x = 0, y = 0; Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_u8(&d, &ok); get_i32(&d, &x); get_i32(&d, &y); }
    if (off) { off->x = x; off->y = y; }
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}

// ---------------------------------------------------------------------------
// PPB_InputEvent family
static MSABI int32_t ie_req(PP_Instance inst, uint32_t classes, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst); put_u32(&a, classes);
    int st = rpc_simple(IF_INPUTEVENT, method, &a, &r); int32_t ret = -1; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_i32(&d, &ret);
    buf_free(&a); buf_free(&r); return ret;
}
static MSABI int32_t ie_RequestInputEvents(PP_Instance inst, uint32_t classes) { return ie_req(inst, classes, IE_RequestInputEvents); }
static MSABI int32_t ie_RequestFilteringInputEvents(PP_Instance inst, uint32_t classes) { return ie_req(inst, classes, IE_RequestFilteringInputEvents); }
static MSABI void ie_ClearInputEventRequest(PP_Instance inst, uint32_t classes) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst); put_u32(&a, classes);
    rpc_simple(IF_INPUTEVENT, IE_ClearInputEventRequest, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI PP_Bool ie_IsInputEvent(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_INPUTEVENT, IE_IsInputEvent, &a, &r); uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_InputEvent_Type ie_GetType(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_INPUTEVENT, IE_GetType, &a, &r); int32_t v = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_i32(&d, &v);
    buf_free(&a); buf_free(&r); return (PP_InputEvent_Type)v;
}
static MSABI PP_TimeTicks ie_GetTimeStamp(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_INPUTEVENT, IE_GetTimeStamp, &a, &r); double v = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_f64(&d, &v);
    buf_free(&a); buf_free(&r); return v;
}
static MSABI uint32_t ie_GetModifiers(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_INPUTEVENT, IE_GetModifiers, &a, &r); uint32_t v = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u32(&d, &v);
    buf_free(&a); buf_free(&r); return v;
}
static MSABI PP_Resource mie_Create(PP_Instance i, PP_InputEvent_Type t, PP_TimeTicks ts, uint32_t mod, PP_InputEvent_MouseButton b, const struct PP_Point *p, int32_t c, const struct PP_Point *m) { (void)i; (void)t; (void)ts; (void)mod; (void)b; (void)p; (void)c; (void)m; return 0; }
static MSABI PP_Bool mie_bool(PP_Resource res, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_MOUSEINPUT, method, &a, &r); uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI PP_InputEvent_MouseButton mie_GetButton(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_MOUSEINPUT, MIE_GetButton, &a, &r); int32_t v = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_i32(&d, &v);
    buf_free(&a); buf_free(&r); return (PP_InputEvent_MouseButton)v;
}
static MSABI struct PP_Point mie_point(PP_Resource res, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_MOUSEINPUT, method, &a, &r); int32_t x = 0, y = 0; Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_i32(&d, &x); get_i32(&d, &y); }
    buf_free(&a); buf_free(&r); struct PP_Point p = {x, y}; return p;
}
static MSABI struct PP_Point mie_GetPosition(PP_Resource res) { return mie_point(res, MIE_GetPosition); }
static MSABI int32_t mie_GetClickCount(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_MOUSEINPUT, MIE_GetClickCount, &a, &r); int32_t v = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_i32(&d, &v);
    buf_free(&a); buf_free(&r); return v;
}
static MSABI struct PP_Point mie_GetMovement(PP_Resource res) { return mie_point(res, MIE_GetMovement); }

static MSABI PP_Resource wie_Create(PP_Instance i, PP_TimeTicks ts, uint32_t mod, const struct PP_FloatPoint *d, const struct PP_FloatPoint *t, PP_Bool sbp) { (void)i; (void)ts; (void)mod; (void)d; (void)t; (void)sbp; return 0; }
static MSABI PP_Bool wie_bool(PP_Resource res, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_WHEELINPUT, method, &a, &r); uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI struct PP_FloatPoint wie_fp(PP_Resource res, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_WHEELINPUT, method, &a, &r); float x = 0, y = 0; Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_f32(&d, &x); get_f32(&d, &y); }
    buf_free(&a); buf_free(&r); struct PP_FloatPoint p = {x, y}; return p;
}
static MSABI struct PP_FloatPoint wie_GetDelta(PP_Resource res) { return wie_fp(res, WIE_GetDelta); }
static MSABI struct PP_FloatPoint wie_GetTicks(PP_Resource res) { return wie_fp(res, WIE_GetTicks); }
static MSABI PP_Bool wie_GetScrollByPage(PP_Resource res) { return wie_bool(res, WIE_GetScrollByPage); }

static MSABI PP_Resource kie_Create(PP_Instance i, PP_InputEvent_Type t, PP_TimeTicks ts, uint32_t mod, uint32_t kc, struct PP_Var ch, struct PP_Var code) { (void)i; (void)t; (void)ts; (void)mod; (void)kc; (void)ch; (void)code; return 0; }
static MSABI PP_Bool kie_bool(PP_Resource res, uint16_t method) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_KEYBOARDINPUT, method, &a, &r); uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI uint32_t kie_GetKeyCode(PP_Resource res) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_KEYBOARDINPUT, KIE_GetKeyCode, &a, &r); uint32_t v = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u32(&d, &v);
    buf_free(&a); buf_free(&r); return v;
}
static MSABI void kie_GetCharText_ms(struct PP_Var *out, PP_Resource res) {
    *out = var_undefined();
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_KEYBOARDINPUT, KIE_GetCharacterText, &a, &r);
    if (st == 0) { Rdr d = {r.p, r.p + r.len}; uint8_t ok = 0; if (get_u8(&d, &ok) && ok) get_var(&d, out, 0); }
    buf_free(&a); buf_free(&r);
}
static MSABI void kie_GetCode_ms(struct PP_Var *out, PP_Resource res) {
    *out = var_undefined();
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_KEYBOARDINPUT, KIE_GetCode, &a, &r);
    if (st == 0) { Rdr d = {r.p, r.p + r.len}; uint8_t ok = 0; if (get_u8(&d, &ok) && ok) get_var(&d, out, 0); }
    buf_free(&a); buf_free(&r);
}

// ---------------------------------------------------------------------------
// PPB_MouseCursor / TextInputController / Messaging
static MSABI PP_Bool mc_SetCursor(PP_Instance inst, enum PP_MouseCursor_Type type, PP_Resource image, const struct PP_Point *hot) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst); put_i32(&a, (int32_t)type); put_u32(&a, image);
    put_i32(&a, hot ? hot->x : 0); put_i32(&a, hot ? hot->y : 0);
    int st = rpc_simple(IF_MOUSECURSOR, MC_SetCursor, &a, &r); uint8_t ok = 0; Rdr d = {r.p, r.p + r.len}; if (st == 0) get_u8(&d, &ok);
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI void tic_SetTextInputType(PP_Instance inst, PP_TextInput_Type type) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst); put_i32(&a, (int32_t)type);
    rpc_simple(IF_TEXTINPUT, TIC_SetTextInputType, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI void tic_UpdateCaretPosition(PP_Instance inst, const struct PP_Rect *caret) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst);
    put_i32(&a, caret ? caret->point.x : 0); put_i32(&a, caret ? caret->point.y : 0);
    put_i32(&a, caret ? caret->size.width : 0); put_i32(&a, caret ? caret->size.height : 0);
    rpc_simple(IF_TEXTINPUT, TIC_UpdateCaretPosition, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI void tic_CancelCompositionText(PP_Instance inst) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst);
    rpc_simple(IF_TEXTINPUT, TIC_CancelCompositionText, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI void tic_UpdateSurroundingText(PP_Instance inst, struct PP_Var text, uint32_t caret, uint32_t anchor) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst); put_u32(&a, caret); put_u32(&a, anchor); put_var(&a, text, 0);
    rpc_simple(IF_TEXTINPUT, TIC_UpdateSurroundingText, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI void msg_PostMessage(PP_Instance inst, struct PP_Var message) {
    Buf a = begin_args(), r = {0}; put_u32(&a, inst); put_var(&a, message, 0);
    rpc_simple(IF_MESSAGING, MSG_PostMessage, &a, &r); buf_free(&a); buf_free(&r);
}
static MSABI int32_t msg_RegisterHandler(PP_Instance i, void *u, const struct PPP_MessageHandler_0_2 *h, PP_Resource m) { (void)i; (void)u; (void)h; (void)m; return -1; }
static MSABI void msg_UnregisterHandler(PP_Instance i) { (void)i; }

// Audio stubs: no sound, but tables exist.
static MSABI PP_Resource audio_Create(PP_Instance i, PP_Resource c, PPB_Audio_Callback cb, void *u) { (void)i; (void)c; (void)cb; (void)u; return 0; }
static MSABI PP_Bool audio_IsAudio(PP_Resource r) { (void)r; return PP_FALSE; }
static MSABI PP_Resource audio_GetCurrentConfig(PP_Resource r) { (void)r; return 0; }
static MSABI PP_Bool audio_StartPlayback(PP_Resource r) { (void)r; return PP_FALSE; }
static MSABI PP_Bool audio_StopPlayback(PP_Resource r) { (void)r; return PP_FALSE; }
static MSABI PP_Resource audcfg_CreateStereo16Bit(PP_Instance i, PP_AudioSampleRate sr, uint32_t n) { (void)i; (void)sr; (void)n; return 0; }
static MSABI uint32_t audcfg_Recommend(PP_Instance i, PP_AudioSampleRate sr, uint32_t n) { (void)i; (void)sr; return n; }
static MSABI PP_Bool audcfg_Is(PP_Resource r) { (void)r; return PP_FALSE; }
static MSABI PP_AudioSampleRate audcfg_GetSR(PP_Resource r) { (void)r; return PP_AUDIOSAMPLERATE_44100; }
static MSABI uint32_t audcfg_GetFrames(PP_Resource r) { (void)r; return 0; }
static MSABI PP_AudioSampleRate audcfg_RecommendSR(PP_Instance i) { (void)i; return PP_AUDIOSAMPLERATE_44100; }

// ---------------------------------------------------------------------------
// Tables
// Interface tables are plain pointer arrays so every entry can hold an ms_abi trampoline cleanly.
static void *core_if[6];
static void *instance_if[2];
static void *g2d_if[10];
static void *image_if[7];
static void *var_if[6];
static void *view_if[9];
static void *ie_if[7];
static void *mie_if[6];
static void *wie_if[5];
static void *kie_if[5];
static void *cursor_if[1];
static void *tic_if[4];
static void *vdict_if[6];
static void *varr_if[5];
static void *vab_if[4];
static void *messaging_if[3];
static void *audio_if[5];
static void *audcfg_if[6];

static MSABI const void *get_browser_interface(const char *name) {
    logmsg("get_browser_interface(%s)", name ? name : "(null)");
    if (!strcmp(name, "PPB_Core;1.0")) return core_if;
    if (!strcmp(name, "PPB_Instance;1.0")) return instance_if;
    if (!strcmp(name, "PPB_Graphics3D;1.0")) return NULL; // force Graphics2D path
    if (!strcmp(name, PPB_GRAPHICS_2D_INTERFACE_1_2)) return g2d_if;
    if (!strcmp(name, PPB_IMAGEDATA_INTERFACE_1_0)) return image_if;
    if (!strcmp(name, "PPB_Var;1.2")) return var_if;
    if (!strcmp(name, PPB_VIEW_INTERFACE_1_2)) return view_if;
    if (!strcmp(name, PPB_INPUT_EVENT_INTERFACE_1_0)) return ie_if;
    if (!strcmp(name, PPB_MOUSE_INPUT_EVENT_INTERFACE_1_1)) return mie_if;
    if (!strcmp(name, PPB_WHEEL_INPUT_EVENT_INTERFACE_1_0)) return wie_if;
    if (!strcmp(name, PPB_KEYBOARD_INPUT_EVENT_INTERFACE_1_2)) return kie_if;
    if (!strcmp(name, PPB_MOUSECURSOR_INTERFACE_1_0)) return cursor_if;
    if (!strcmp(name, PPB_TEXTINPUTCONTROLLER_INTERFACE_1_0)) return tic_if;
    if (!strcmp(name, "PPB_VarDictionary;1.0")) return vdict_if;
    if (!strcmp(name, "PPB_VarArray;1.0")) return varr_if;
    if (!strcmp(name, "PPB_VarArrayBuffer;1.0")) return vab_if;
    if (!strcmp(name, "PPB_Messaging;1.2")) return messaging_if;
    if (!strcmp(name, "PPB_Audio;1.1")) return audio_if;
    if (!strcmp(name, "PPB_AudioConfig;1.1")) return audcfg_if;
    logmsg("unknown browser interface requested: %s", name);
    return NULL;
}

// ---------------------------------------------------------------------------
// Loaded plugin
static HMODULE g_dll;
static const char *g_dll_arg;
static PPP_Instance *g_ppp_instance;
static PPP_Messaging *g_ppp_messaging;
static PPP_InputEvent *g_ppp_input;
typedef int32_t (__cdecl *PPP_InitFn)(PP_Module, PPB_GetInterface);
typedef const void *(__cdecl *PPP_GetIfFn)(const char *);
typedef void (__cdecl *PPP_ShutdownFn)(void);

static void handle_linux_request(Job *j) {
    Buf resp = {0};
    int32_t status = 0;
    Rdr r = {j->args.p, j->args.p + j->args.len};
    uint16_t iface = j->iface, method = j->method;
    if (iface == IF_LIFECYCLE) {
        if (method == LC_Init) {
            uint32_t module = 0; get_u32(&r, &module);
            if (!g_dll) {
                const char *path = (g_dll_arg && *g_dll_arg) ? g_dll_arg : getenv("QQ_REMOTE_ASSIST_DLL");
                if (!path || !*path) path = "qremoting_sdk.dll";
                g_dll = LoadLibraryA(path);
                logmsg("LoadLibrary(%s) = %p err=%lu", path, g_dll, g_dll ? 0 : GetLastError());
            }
            int32_t ret = -1;
            if (g_dll) {
                PPP_InitFn init = (PPP_InitFn)(void *)GetProcAddress(g_dll, "PPP_InitializeModule");
                PPP_GetIfFn gi = (PPP_GetIfFn)(void *)GetProcAddress(g_dll, "PPP_GetInterface");
                if (init && gi) {
                    logmsg("calling plugin init=%p gi=%p module=%u getif=%p", (void*)init, (void*)gi, module, (void*)get_browser_interface);
                    ret = init((PP_Module)module, (PPB_GetInterface)(void *)get_browser_interface);
                    logmsg("plugin PPP_InitializeModule returned %d", ret);
                    g_ppp_instance = (PPP_Instance *)gi("PPP_Instance;1.1");
                    g_ppp_messaging = (PPP_Messaging *)gi("PPP_Messaging;1.0");
                    g_ppp_input = (PPP_InputEvent *)gi("PPP_InputEvent;0.1");
                    logmsg("plugin init=%d instance=%p messaging=%p input=%p", ret, g_ppp_instance, g_ppp_messaging, g_ppp_input);
                }
            }
            put_i32(&resp, ret);
        } else if (method == LC_Shutdown) {
            if (g_dll) {
                PPP_ShutdownFn sd = (PPP_ShutdownFn)(void *)GetProcAddress(g_dll, "PPP_ShutdownModule");
                if (sd) ((ShutdownFn)sd)();
            }
        }
    } else if (iface == IF_INSTANCE_PPP) {
        if (method == PPPI_DidCreate) {
            PP_Instance inst = 0; uint32_t argc = 0;
            get_u32(&r, &inst); get_u32(&r, &argc);
            const char **argn = NULL, **argv = NULL;
            uint32_t n = argc < 64 ? argc : 64;
            argn = (const char **)calloc(n ? n : 1, sizeof(char *));
            argv = (const char **)calloc(n ? n : 1, sizeof(char *));
            for (uint32_t i = 0; i < n; i++) {
                const char *s; uint32_t sl;
                if (!get_str(&r, &s, &sl)) break;
                char *b = (char *)malloc(sl + 1); memcpy(b, s, sl); b[sl] = 0; argn[i] = b;
                if (!get_str(&r, &s, &sl)) break;
                b = (char *)malloc(sl + 1); memcpy(b, s, sl); b[sl] = 0; argv[i] = b;
            }
            PP_Bool ok = PP_FALSE;
            if (g_ppp_instance) ok = ((DidCreateFn)g_ppp_instance->DidCreate)(inst, n, argn, argv);
            logmsg("DidCreate inst=%u ok=%d", inst, ok);
            for (uint32_t i = 0; i < n; i++) { free(argn ? (void *)argn[i] : NULL); free(argv ? (void *)argv[i] : NULL); }
            free(argn); free(argv);
            put_u8(&resp, ok ? 1 : 0);
        } else if (method == PPPI_DidDestroy) {
            uint32_t inst = 0; get_u32(&r, &inst);
            if (g_ppp_instance) ((DidDestroyFn)g_ppp_instance->DidDestroy)(inst);
        } else if (method == PPPI_DidChangeView) {
            uint32_t inst = 0, view = 0; get_u32(&r, &inst); get_u32(&r, &view);
            if (g_ppp_instance) ((DidChangeViewFn)g_ppp_instance->DidChangeView)(inst, view);
        } else if (method == PPPI_DidChangeFocus) {
            uint32_t inst = 0; uint8_t focus = 0; get_u32(&r, &inst); get_u8(&r, &focus);
            if (g_ppp_instance) ((DidChangeFocusFn)g_ppp_instance->DidChangeFocus)(inst, focus ? PP_TRUE : PP_FALSE);
        } else if (method == PPPI_HandleDocumentLoad) {
            uint32_t inst = 0, loader = 0; get_u32(&r, &inst); get_u32(&r, &loader);
            PP_Bool ok = g_ppp_instance ? ((HandleDocLoadFn)g_ppp_instance->HandleDocumentLoad)(inst, loader) : PP_FALSE;
            put_u8(&resp, ok ? 1 : 0);
        }
    } else if (iface == IF_MESSAGING_PPP) {
        if (method == PPPM_HandleMessage) {
            uint32_t inst = 0; get_u32(&r, &inst);
            struct PP_Var msg; if (!get_var(&r, &msg, 0)) msg = var_undefined();
            logmsg("HandleMessage inst=%u type=%d", inst, msg.type);
            if (g_ppp_messaging) ((HandleMessageFn)g_ppp_messaging->HandleMessage)(inst, msg);
        }
    } else if (iface == IF_INPUTEVENT_PPP) {
        if (method == PPPIE_HandleInputEvent) {
            uint32_t inst = 0, ev = 0; get_u32(&r, &inst); get_u32(&r, &ev);
            PP_Bool handled = g_ppp_input ? ((HandleInputFn)g_ppp_input->HandleInputEvent)(inst, ev) : PP_FALSE;
            put_u8(&resp, handled ? 1 : 0);
        }
    } else if (iface == IF_CALLBACK) {
        if (method == CB_Invoke) {
            uint32_t token = 0; int32_t result = 0; get_u32(&r, &token); get_i32(&r, &result);
            invoke_cb(token, result);
        }
    } else {
        logmsg("unhandled linux request iface=%u method=%u", iface, method);
    }
    send_rsp(j->seq, status, &resp);
    if (iface == IF_LIFECYCLE && method == LC_Shutdown) InterlockedExchange(&g_stop, 1);
    buf_free(&resp);
    buf_free(&j->args);
    free(j);
}

// Missing wrappers for View bool methods, Mouse/Wheel/Keyboard Is* methods.
static MSABI PP_Bool view_IsFullscreen(PP_Resource res) { return view_bool(res, VIEW_IsFullscreen); }
static MSABI PP_Bool view_IsVisible(PP_Resource res) { return view_bool(res, VIEW_IsVisible); }
static MSABI PP_Bool view_IsPageVisible(PP_Resource res) { return view_bool(res, VIEW_IsPageVisible); }
static MSABI PP_Bool view_GetClipRect(PP_Resource res, struct PP_Rect *out) {
    Buf a = begin_args(), r = {0}; put_u32(&a, res);
    int st = rpc_simple(IF_VIEW, VIEW_GetClipRect, &a, &r);
    uint8_t ok = 0; int32_t x = 0, y = 0, w = 0, h = 0; Rdr d = {r.p, r.p + r.len};
    if (st == 0) { get_u8(&d, &ok); get_i32(&d, &x); get_i32(&d, &y); get_i32(&d, &w); get_i32(&d, &h); }
    if (out) { out->point.x = x; out->point.y = y; out->size.width = w; out->size.height = h; }
    buf_free(&a); buf_free(&r); return ok ? PP_TRUE : PP_FALSE;
}
static MSABI float view_GetDeviceScale(PP_Resource res) { return view_float(res, VIEW_GetDeviceScale); }
static MSABI float view_GetCSSScale(PP_Resource res) { return view_float(res, VIEW_GetCSSScale); }
static MSABI PP_Bool mie_IsMouseInputEvent(PP_Resource res) { return mie_bool(res, MIE_IsMouseInputEvent); }
static MSABI PP_Bool wie_IsWheelInputEvent(PP_Resource res) { return wie_bool(res, WIE_IsWheelInputEvent); }
static MSABI PP_Bool kie_IsKeyboardInputEvent(PP_Resource res) { return kie_bool(res, KIE_IsKeyboardInputEvent); }

static void setup_tables(void) {
    core_if[0] = (void *)core_AddRefResource; core_if[1] = (void *)core_ReleaseResource;
    core_if[2] = (void *)core_GetTime; core_if[3] = (void *)core_GetTimeTicks;
    core_if[4] = (void *)core_CallOnMainThread; core_if[5] = (void *)core_IsMainThread;
    instance_if[0] = (void *)inst_BindGraphics; instance_if[1] = (void *)inst_IsFullFrame;
    g2d_if[0] = (void *)g2d_Create; g2d_if[1] = (void *)g2d_IsGraphics2D; g2d_if[2] = (void *)g2d_Describe;
    g2d_if[3] = (void *)g2d_PaintImageData; g2d_if[4] = (void *)g2d_Scroll; g2d_if[5] = (void *)g2d_ReplaceContents;
    g2d_if[6] = (void *)g2d_Flush; g2d_if[7] = (void *)g2d_SetScale; g2d_if[8] = (void *)g2d_GetScale; g2d_if[9] = (void *)g2d_SetLayerTransform;
    image_if[0] = (void *)img_GetNativeImageDataFormat; image_if[1] = (void *)img_IsImageDataFormatSupported;
    image_if[2] = (void *)img_Create; image_if[3] = (void *)img_IsImageData; image_if[4] = (void *)img_Describe;
    image_if[5] = (void *)img_Map; image_if[6] = (void *)img_Unmap;
    var_if[0] = (void *)var_AddRef; var_if[1] = (void *)var_Release; var_if[2] = (void *)var_VarFromUtf8_ms;
    var_if[3] = (void *)var_VarToUtf8; var_if[4] = (void *)var_VarToResource; var_if[5] = (void *)var_VarFromResource_ms;
    view_if[0] = (void *)view_IsView; view_if[1] = (void *)view_GetRect; view_if[2] = (void *)view_IsFullscreen;
    view_if[3] = (void *)view_IsVisible; view_if[4] = (void *)view_IsPageVisible; view_if[5] = (void *)view_GetClipRect;
    view_if[6] = (void *)view_GetDeviceScale; view_if[7] = (void *)view_GetCSSScale; view_if[8] = (void *)view_GetScrollOffset;
    ie_if[0] = (void *)ie_RequestInputEvents; ie_if[1] = (void *)ie_RequestFilteringInputEvents;
    ie_if[2] = (void *)ie_ClearInputEventRequest; ie_if[3] = (void *)ie_IsInputEvent;
    ie_if[4] = (void *)ie_GetType; ie_if[5] = (void *)ie_GetTimeStamp; ie_if[6] = (void *)ie_GetModifiers;
    mie_if[0] = (void *)mie_Create; mie_if[1] = (void *)mie_IsMouseInputEvent; mie_if[2] = (void *)mie_GetButton;
    mie_if[3] = (void *)mie_GetPosition; mie_if[4] = (void *)mie_GetClickCount; mie_if[5] = (void *)mie_GetMovement;
    wie_if[0] = (void *)wie_Create; wie_if[1] = (void *)wie_IsWheelInputEvent; wie_if[2] = (void *)wie_GetDelta;
    wie_if[3] = (void *)wie_GetTicks; wie_if[4] = (void *)wie_GetScrollByPage;
    kie_if[0] = (void *)kie_Create; kie_if[1] = (void *)kie_IsKeyboardInputEvent; kie_if[2] = (void *)kie_GetKeyCode;
    kie_if[3] = (void *)kie_GetCharText_ms; kie_if[4] = (void *)kie_GetCode_ms;
    cursor_if[0] = (void *)mc_SetCursor;
    tic_if[0] = (void *)tic_SetTextInputType; tic_if[1] = (void *)tic_UpdateCaretPosition;
    tic_if[2] = (void *)tic_CancelCompositionText; tic_if[3] = (void *)tic_UpdateSurroundingText;
    vdict_if[0] = (void *)vdict_Create_ms; vdict_if[1] = (void *)vdict_Get_ms; vdict_if[2] = (void *)vdict_Set;
    vdict_if[3] = (void *)vdict_Delete; vdict_if[4] = (void *)vdict_HasKey; vdict_if[5] = (void *)vdict_GetKeys_ms;
    varr_if[0] = (void *)varr_Create_ms; varr_if[1] = (void *)varr_Get_ms; varr_if[2] = (void *)varr_Set;
    varr_if[3] = (void *)varr_GetLength; varr_if[4] = (void *)varr_SetLength;
    vab_if[0] = (void *)vab_Create_ms; vab_if[1] = (void *)vab_ByteLength; vab_if[2] = (void *)vab_Map; vab_if[3] = (void *)vab_Unmap;
    messaging_if[0] = (void *)msg_PostMessage; messaging_if[1] = (void *)msg_RegisterHandler; messaging_if[2] = (void *)msg_UnregisterHandler;
    audio_if[0] = (void *)audio_Create; audio_if[1] = (void *)audio_IsAudio; audio_if[2] = (void *)audio_GetCurrentConfig;
    audio_if[3] = (void *)audio_StartPlayback; audio_if[4] = (void *)audio_StopPlayback;
    audcfg_if[0] = (void *)audcfg_CreateStereo16Bit; audcfg_if[1] = (void *)audcfg_Recommend; audcfg_if[2] = (void *)audcfg_Is;
    audcfg_if[3] = (void *)audcfg_GetSR; audcfg_if[4] = (void *)audcfg_GetFrames; audcfg_if[5] = (void *)audcfg_RecommendSR;
}

int main(int argc, char **argv) {
    if (argc < 4) { fprintf(stderr, "usage: host.exe <port> <token> <dllpath>\n"); return 2; }
    InitializeCriticalSection(&g_log_cs); InitializeCriticalSection(&g_send_cs);
    InitializeCriticalSection(&g_pend_cs); InitializeCriticalSection(&g_q_cs);
    InitializeCriticalSection(&g_var_cs); InitializeCriticalSection(&g_cb_cs);
    InitializeCriticalSection(&g_imap_cs);
    const char *logp = getenv("QQ_REMOTE_ASSIST_LOG");
    if (logp && *logp) g_log = fopen(logp, "a");
    SetUnhandledExceptionFilter(crash_filter);
    logmsg("main start");
    g_main_tid = GetCurrentThreadId();
    g_dll_arg = argc > 3 ? argv[3] : NULL;
    setup_tables();
    logmsg("tables ready");

    logmsg("wsa start");
    WSADATA wsa; int wr = WSAStartup(MAKEWORD(2, 2), &wsa);
    logmsg("wsa started %d", wr);
    g_sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    logmsg("socket %lld", (long long)g_sock);
    if (g_sock == INVALID_SOCKET) return 3;
    struct sockaddr_in sa; memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET; sa.sin_port = htons((unsigned short)atoi(argv[1]));
    logmsg("port %u", (unsigned)sa.sin_port);
    inet_pton(AF_INET, "127.0.0.1", &sa.sin_addr);
    logmsg("connecting");
    int cr = connect(g_sock, (struct sockaddr *)&sa, sizeof sa);
    logmsg("connect rc=%d err=%d", cr, WSAGetLastError());
    if (cr != 0) { return 4; }
    uint32_t token = (uint32_t)strtoul(argv[2], NULL, 0);
    Buf hb = {0}; put_u32(&hb, token);
    send_frame(RPC_HELLO, token, NULL, 0);
    buf_free(&hb);
    g_q_event = CreateEventA(NULL, FALSE, FALSE, NULL);
    CreateThread(NULL, 0, (LPTHREAD_START_ROUTINE)reader_thread, NULL, 0, NULL);
    logmsg("connected port=%s pid=%lu", argv[1], GetCurrentProcessId());
    while (!InterlockedCompareExchange(&g_stop, 0, 0)) {
        WaitForSingleObject(g_q_event, 100);
        for (;;) {
            Job *j = dequeue_job();
            if (!j) break;
            handle_linux_request(j);
            if (InterlockedCompareExchange(&g_stop, 0, 0)) break;
        }
    }
    logmsg("host exiting");
    return 0;
}
