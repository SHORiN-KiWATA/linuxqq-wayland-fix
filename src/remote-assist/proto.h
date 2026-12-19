// Wire protocol shared by the Linux PPAPI shim and the Wine PPAPI host.
#ifndef QQ_REMOTE_ASSIST_PROTO_H
#define QQ_REMOTE_ASSIST_PROTO_H

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#define RPC_MAX_MSG (64u * 1024u * 1024u)

// Request types
enum {
    RPC_REQ = 1,
    RPC_RSP = 2,
    RPC_HELLO = 3,
};

// Interface ids used in RPC_REQ.
// 1..99: PPB calls from the Windows plugin (Wine) to the Linux shim.
enum {
    IF_CORE = 1,
    IF_INSTANCE,
    IF_GRAPHICS2D,
    IF_IMAGEDATA,
    IF_VAR,
    IF_VIEW,
    IF_INPUTEVENT,
    IF_MOUSEINPUT,
    IF_WHEELINPUT,
    IF_KEYBOARDINPUT,
    IF_MOUSECURSOR,
    IF_TEXTINPUT,
    IF_MESSAGING,
};

// 100..: PPP calls / lifecycle from the Linux shim to the Wine plugin host.
enum {
    IF_INSTANCE_PPP = 100,
    IF_MESSAGING_PPP,
    IF_INPUTEVENT_PPP,
    IF_LIFECYCLE = 110,  // 0 init(module) 1 shutdown
    IF_CALLBACK = 111,   // 0 invoke(token,result)
};

// PPB method ids (order of fields in the PPAPI C structs).
enum {
    CORE_AddRefResource = 0,
    CORE_ReleaseResource,
    CORE_GetTime,
    CORE_GetTimeTicks,
    CORE_CallOnMainThread,
    CORE_IsMainThread,
};
enum { INSTANCE_BindGraphics = 0, INSTANCE_IsFullFrame };
enum {
    G2D_Create = 0,
    G2D_IsGraphics2D,
    G2D_Describe,
    G2D_PaintImageData,
    G2D_Scroll,
    G2D_ReplaceContents,
    G2D_Flush,
    G2D_SetScale,
    G2D_GetScale,
    G2D_SetLayerTransform,
};
enum {
    IMG_GetNativeImageDataFormat = 0,
    IMG_IsImageDataFormatSupported,
    IMG_Create,
    IMG_IsImageData,
    IMG_Describe,
    IMG_Map,
    IMG_Unmap,
};
enum {
    VAR_AddRef = 0,
    VAR_Release,
    VAR_VarFromUtf8,
    VAR_VarToUtf8,
    VAR_VarToResource,
    VAR_VarFromResource,
};
enum {
    VIEW_IsView = 0,
    VIEW_GetRect,
    VIEW_IsFullscreen,
    VIEW_IsVisible,
    VIEW_IsPageVisible,
    VIEW_GetClipRect,
    VIEW_GetDeviceScale,
    VIEW_GetCSSScale,
    VIEW_GetScrollOffset,
};
enum {
    IE_RequestInputEvents = 0,
    IE_RequestFilteringInputEvents,
    IE_ClearInputEventRequest,
    IE_IsInputEvent,
    IE_GetType,
    IE_GetTimeStamp,
    IE_GetModifiers,
};
enum {
    MIE_Create = 0,
    MIE_IsMouseInputEvent,
    MIE_GetButton,
    MIE_GetPosition,
    MIE_GetClickCount,
    MIE_GetMovement,
};
enum {
    WIE_Create = 0,
    WIE_IsWheelInputEvent,
    WIE_GetDelta,
    WIE_GetTicks,
    WIE_GetScrollByPage,
};
enum {
    KIE_Create = 0,
    KIE_IsKeyboardInputEvent,
    KIE_GetKeyCode,
    KIE_GetCharacterText,
    KIE_GetCode,
};
enum { MC_SetCursor = 0 };
enum {
    TIC_SetTextInputType = 0,
    TIC_UpdateCaretPosition,
    TIC_CancelCompositionText,
    TIC_UpdateSurroundingText,
};
enum { MSG_PostMessage = 0, MSG_RegisterMessageHandler, MSG_UnregisterMessageHandler };

// PPP method ids.
enum {
    PPPI_DidCreate = 0,
    PPPI_DidDestroy,
    PPPI_DidChangeView,
    PPPI_DidChangeFocus,
    PPPI_HandleDocumentLoad,
};
enum { PPPM_HandleMessage = 0 };
enum { PPPIE_HandleInputEvent = 0 };
enum { LC_Init = 0, LC_Shutdown };
enum { CB_Invoke = 0 };

// A tiny growable byte buffer.
typedef struct Buf {
    uint8_t *p;
    size_t len;
    size_t cap;
} Buf;

static inline void buf_free(Buf *b) { free(b->p); b->p = NULL; b->len = b->cap = 0; }
static inline int buf_reserve(Buf *b, size_t n) {
    if (b->len + n <= b->cap) return 1;
    size_t c = b->cap ? b->cap * 2 : 256;
    while (c < b->len + n) c *= 2;
    uint8_t *np = (uint8_t *)realloc(b->p, c);
    if (!np) return 0;
    b->p = np; b->cap = c;
    return 1;
}
static inline int buf_put(Buf *b, const void *d, size_t n) {
    if (!buf_reserve(b, n)) return 0;
    if (n) memcpy(b->p + b->len, d, n);
    b->len += n;
    return 1;
}
static inline int put_u8(Buf *b, uint8_t v) { return buf_put(b, &v, 1); }
static inline int put_i32(Buf *b, int32_t v) { return buf_put(b, &v, 4); }
static inline int put_u32(Buf *b, uint32_t v) { return buf_put(b, &v, 4); }
static inline int put_i64(Buf *b, int64_t v) { return buf_put(b, &v, 8); }
static inline int put_u64(Buf *b, uint64_t v) { return buf_put(b, &v, 8); }
static inline int put_f32(Buf *b, float v) { return buf_put(b, &v, 4); }
static inline int put_f64(Buf *b, double v) { return buf_put(b, &v, 8); }
static inline int put_str(Buf *b, const char *s, uint32_t n) {
    if (!put_u32(b, n)) return 0;
    return buf_put(b, s, n);
}

typedef struct Rdr {
    const uint8_t *p;
    const uint8_t *end;
} Rdr;

static inline int rd_avail(Rdr *r, size_t n) { return (size_t)(r->end - r->p) >= n; }
static inline int get_u8(Rdr *r, uint8_t *v) {
    if (!rd_avail(r, 1)) return 0;
    *v = *r->p++;
    return 1;
}
static inline int get_i32(Rdr *r, int32_t *v) {
    if (!rd_avail(r, 4)) return 0;
    memcpy(v, r->p, 4);
    r->p += 4;
    return 1;
}
static inline int get_u32(Rdr *r, uint32_t *v) {
    if (!rd_avail(r, 4)) return 0;
    memcpy(v, r->p, 4);
    r->p += 4;
    return 1;
}
static inline int get_i64(Rdr *r, int64_t *v) {
    if (!rd_avail(r, 8)) return 0;
    memcpy(v, r->p, 8);
    r->p += 8;
    return 1;
}
static inline int get_u64(Rdr *r, uint64_t *v) {
    if (!rd_avail(r, 8)) return 0;
    memcpy(v, r->p, 8);
    r->p += 8;
    return 1;
}
static inline int get_f32(Rdr *r, float *v) {
    if (!rd_avail(r, 4)) return 0;
    memcpy(v, r->p, 4);
    r->p += 4;
    return 1;
}
static inline int get_f64(Rdr *r, double *v) {
    if (!rd_avail(r, 8)) return 0;
    memcpy(v, r->p, 8);
    r->p += 8;
    return 1;
}
static inline int get_str(Rdr *r, const char **s, uint32_t *n) {
    uint32_t l;
    if (!get_u32(r, &l) || !rd_avail(r, l)) return 0;
    *s = (const char *)r->p;
    *n = l;
    r->p += l;
    return 1;
}

#endif
