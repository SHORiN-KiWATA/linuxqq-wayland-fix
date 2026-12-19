//! Minimal Linux PPAPI plugin shell for the native Rust remote-assist port.
//!
//! The ABI follows Chromium's ppapi/c C structs. We only bind the interfaces
//! needed for the first native milestone: lifecycle, Messaging, Var and the
//! Var container dictionaries used by QQ's `{cmd,id,param}` messages.

#![allow(non_camel_case_types)]

use std::collections::BTreeMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::io::Write;
use std::sync::Mutex;

use crate::nt_channel::ChannelEvent;
use crate::protocol::{PluginCommand, RendererEvent, Value};
use crate::session::{Mode, SessionState};

mod video;
pub use video::{video_output, BgraFrame, VideoOutput};

pub type PP_Bool = i32;
pub type PP_Instance = i32;
pub type PP_Module = i32;
pub type PP_Resource = i32;
pub const PP_TRUE: PP_Bool = 1;
pub const PP_FALSE: PP_Bool = 0;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct PP_Var {
    pub type_: i32,
    pub padding: i32,
    pub value: u64,
}

pub const PP_VARTYPE_UNDEFINED: i32 = 0;
pub const PP_VARTYPE_NULL: i32 = 1;
pub const PP_VARTYPE_BOOL: i32 = 2;
pub const PP_VARTYPE_INT32: i32 = 3;
pub const PP_VARTYPE_DOUBLE: i32 = 4;
pub const PP_VARTYPE_STRING: i32 = 5;
pub const PP_VARTYPE_OBJECT: i32 = 6;
pub const PP_VARTYPE_ARRAY: i32 = 7;
pub const PP_VARTYPE_DICTIONARY: i32 = 8;
pub const PP_VARTYPE_ARRAY_BUFFER: i32 = 9;
pub const PP_VARTYPE_RESOURCE: i32 = 10;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_Var {
    pub add_ref: unsafe extern "C" fn(PP_Var),
    pub release: unsafe extern "C" fn(PP_Var),
    pub var_from_utf8: unsafe extern "C" fn(*const c_char, u32) -> PP_Var,
    pub var_to_utf8: unsafe extern "C" fn(PP_Var, *mut u32) -> *const c_char,
    pub var_to_resource: unsafe extern "C" fn(PP_Var) -> PP_Resource,
    pub var_from_resource: unsafe extern "C" fn(PP_Resource) -> PP_Var,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_VarDictionary {
    pub create: unsafe extern "C" fn() -> PP_Var,
    pub get: unsafe extern "C" fn(PP_Var, PP_Var) -> PP_Var,
    pub set: unsafe extern "C" fn(PP_Var, PP_Var, PP_Var) -> PP_Bool,
    pub delete: unsafe extern "C" fn(PP_Var, PP_Var),
    pub has_key: unsafe extern "C" fn(PP_Var, PP_Var) -> PP_Bool,
    pub get_keys: unsafe extern "C" fn(PP_Var) -> PP_Var,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_VarArray {
    pub create: unsafe extern "C" fn() -> PP_Var,
    pub get: unsafe extern "C" fn(PP_Var, u32) -> PP_Var,
    pub set: unsafe extern "C" fn(PP_Var, u32, PP_Var) -> PP_Bool,
    pub get_length: unsafe extern "C" fn(PP_Var) -> u32,
    pub set_length: unsafe extern "C" fn(PP_Var, u32) -> PP_Bool,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct PP_Point {
    pub x: i32,
    pub y: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct PP_Size {
    pub width: i32,
    pub height: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct PP_Rect {
    pub point: PP_Point,
    pub size: PP_Size,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct PP_FloatPoint {
    pub x: f32,
    pub y: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_InputEvent {
    pub request_input_events: unsafe extern "C" fn(PP_Instance, u32) -> i32,
    pub request_filtering_input_events: *const c_void,
    pub clear_input_event_request: *const c_void,
    pub is_input_event: *const c_void,
    pub get_type: unsafe extern "C" fn(PP_Resource) -> i32,
    pub get_time_stamp: *const c_void,
    pub get_modifiers: unsafe extern "C" fn(PP_Resource) -> u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_MouseInputEvent {
    pub create: *const c_void,
    pub is_mouse_input_event: *const c_void,
    pub get_button: unsafe extern "C" fn(PP_Resource) -> i32,
    pub get_position: unsafe extern "C" fn(PP_Resource) -> PP_Point,
    pub get_click_count: unsafe extern "C" fn(PP_Resource) -> i32,
    pub get_movement: unsafe extern "C" fn(PP_Resource) -> PP_Point,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_WheelInputEvent {
    pub create: *const c_void,
    pub is_wheel_input_event: *const c_void,
    pub get_delta: unsafe extern "C" fn(PP_Resource) -> PP_FloatPoint,
    pub get_ticks: unsafe extern "C" fn(PP_Resource) -> PP_FloatPoint,
    pub get_scroll_by_page: unsafe extern "C" fn(PP_Resource) -> PP_Bool,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_KeyboardInputEvent {
    pub create: *const c_void,
    pub is_keyboard_input_event: *const c_void,
    pub get_key_code: unsafe extern "C" fn(PP_Resource) -> u32,
    pub get_character_text: *const c_void,
    pub get_code: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_Instance {
    pub bind_graphics: unsafe extern "C" fn(PP_Instance, PP_Resource) -> PP_Bool,
    pub is_full_frame: unsafe extern "C" fn(PP_Instance) -> PP_Bool,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PP_CompletionCallback {
    pub func: Option<unsafe extern "C" fn(*mut c_void, i32)>,
    pub user_data: *mut c_void,
    pub flags: i32,
}

type CallOnMainThread = unsafe extern "C" fn(i32, PP_CompletionCallback, i32);

#[repr(C)]
struct PPB_Core {
    add_ref_resource: unsafe extern "C" fn(PP_Resource),
    release_resource: unsafe extern "C" fn(PP_Resource),
    get_time: unsafe extern "C" fn() -> f64,
    get_time_ticks: unsafe extern "C" fn() -> f64,
    call_on_main_thread: CallOnMainThread,
    is_main_thread: unsafe extern "C" fn() -> PP_Bool,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_Graphics2D {
    pub create: unsafe extern "C" fn(PP_Instance, *const PP_Size, PP_Bool) -> PP_Resource,
    pub is_graphics2d: *const c_void,
    pub describe: *const c_void,
    pub paint_image_data: unsafe extern "C" fn(PP_Resource, PP_Resource, *const PP_Point, *const PP_Rect),
    pub scroll: *const c_void,
    pub replace_contents: unsafe extern "C" fn(PP_Resource, PP_Resource),
    pub flush: unsafe extern "C" fn(PP_Resource, PP_CompletionCallback) -> i32,
    pub set_scale: *const c_void,
    pub get_scale: *const c_void,
    pub set_layer_transform: unsafe extern "C" fn(PP_Resource, f32, *const PP_Point, *const PP_Point) -> PP_Bool,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct PP_ImageDataDesc {
    pub format: i32,
    pub size: PP_Size,
    pub stride: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_ImageData {
    pub get_native_image_data_format: unsafe extern "C" fn() -> i32,
    pub is_image_data_format_supported: *const c_void,
    pub create: unsafe extern "C" fn(PP_Instance, i32, *const PP_Size, PP_Bool) -> PP_Resource,
    pub is_image_data: *const c_void,
    pub describe: unsafe extern "C" fn(PP_Resource, *mut PP_ImageDataDesc) -> PP_Bool,
    pub map: unsafe extern "C" fn(PP_Resource) -> *mut c_void,
    pub unmap: unsafe extern "C" fn(PP_Resource),
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_View {
    pub is_view: *const c_void,
    pub get_rect: unsafe extern "C" fn(PP_Resource, *mut PP_Rect) -> PP_Bool,
    pub is_fullscreen: *const c_void,
    pub is_visible: *const c_void,
    pub is_page_visible: *const c_void,
    pub get_clip_rect: *const c_void,
    pub get_device_scale: unsafe extern "C" fn(PP_Resource) -> f32,
    pub get_css_scale: *const c_void,
    pub get_scroll_offset: *const c_void,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PPB_Messaging {
    pub post_message: unsafe extern "C" fn(PP_Instance, PP_Var),
    // Remaining methods are unused by this milestone; keep layout opaque.
    pub register_message_handler: *const c_void,
    pub unregister_message_handler: *const c_void,
}

#[derive(Clone, Copy)]
struct Browser {
    core: *const PPB_Core,
    var: *const PPB_Var,
    dict: *const PPB_VarDictionary,
    array: *const PPB_VarArray,
    messaging: *const PPB_Messaging,
    view: *const PPB_View,
    instance: *const PPB_Instance,
    g2d: *const PPB_Graphics2D,
    image: *const PPB_ImageData,
    ie: *const PPB_InputEvent,
    mie: *const PPB_MouseInputEvent,
    wie: *const PPB_WheelInputEvent,
    kie: *const PPB_KeyboardInputEvent,
}

static mut BROWSER: Option<Browser> = None;
#[derive(Default)]
struct InstanceState {
    session: SessionState,
    view_size: PP_Size,
    video: Option<video::Presentation>,
    preview_started: bool,
}

static INSTANCES: Mutex<BTreeMap<PP_Instance, InstanceState>> = Mutex::new(BTreeMap::new());

fn testing_embed() -> bool {
    std::env::var_os("QQ_REMOTE_ASSIST_TEST_EMBED").is_some_and(|flag| flag == "1")
}

type GetBrowserInterface = unsafe extern "C" fn(*const c_char) -> *const c_void;

fn log(msg: &str) {
    if let Ok(path) = std::env::var("QQ_REMOTE_ASSIST_LOG") {
        if !path.is_empty() {
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(f, "[native-rust] {msg}");
            }
            return;
        }
    }
    eprintln!("[qq-remote-assist-native] {msg}");
}

unsafe fn browser() -> Option<Browser> {
    BROWSER
}


unsafe fn var_to_value(v: PP_Var, depth: u32) -> Value {
    if depth > 16 {
        return Value::Undefined;
    }
    let Some(b) = browser() else { return Value::Undefined };
    match v.type_ {
        PP_VARTYPE_UNDEFINED => Value::Undefined,
        PP_VARTYPE_NULL => Value::Null,
        PP_VARTYPE_BOOL => Value::Bool((v.value & 0xffff_ffff) != 0),
        PP_VARTYPE_INT32 => Value::Int(v.value as i32),
        PP_VARTYPE_DOUBLE => Value::Double(f64::from_bits(v.value)),
        PP_VARTYPE_STRING => {
            let mut len = 0u32;
            let ptr = ((&*b.var).var_to_utf8)(v, &mut len);
            if ptr.is_null() {
                Value::String(String::new())
            } else {
                let bytes = std::slice::from_raw_parts(ptr as *const u8, len as usize);
                Value::String(String::from_utf8_lossy(bytes).into_owned())
            }
        }
        PP_VARTYPE_ARRAY => {
            let arr = &*b.array;
            let n = (arr.get_length)(v);
            let mut items = Vec::with_capacity(n.min(1024) as usize);
            for i in 0..n.min(1024) {
                let item = (arr.get)(v, i);
                items.push(var_to_value(item, depth + 1));
                ((&*b.var).release)(item);
            }
            Value::Array(items)
        }
        PP_VARTYPE_DICTIONARY => {
            let dict = &*b.dict;
            let var = &*b.var;
            let keys_var = (dict.get_keys)(v);
            let array = &*b.array;
            let n = (array.get_length)(keys_var);
            let mut map = std::collections::BTreeMap::new();
            for i in 0..n.min(1024) {
                let key = (array.get)(keys_var, i);
                let mut len = 0u32;
                let ptr = (var.var_to_utf8)(key, &mut len);
                if !ptr.is_null() {
                    let bytes = std::slice::from_raw_parts(ptr as *const u8, len as usize);
                    let key_str = String::from_utf8_lossy(bytes).into_owned();
                    let val = (dict.get)(v, key);
                    map.insert(key_str, var_to_value(val, depth + 1));
                    (var.release)(val);
                }
                (var.release)(key);
            }
            (var.release)(keys_var);
            Value::Dict(map)
        }
        _ => Value::Undefined,
    }
}

unsafe fn value_to_var(v: &Value, depth: u32) -> PP_Var {
    let none = PP_Var { type_: PP_VARTYPE_UNDEFINED, padding: 0, value: 0 };
    let Some(b) = browser() else { return none };
    if depth > 16 {
        return none;
    }
    let var = &*b.var;
    match v {
        Value::Undefined => none,
        Value::Null => PP_Var { type_: PP_VARTYPE_NULL, padding: 0, value: 0 },
        Value::Bool(x) => PP_Var { type_: PP_VARTYPE_BOOL, padding: 0, value: *x as u64 },
        Value::Int(x) => PP_Var { type_: PP_VARTYPE_INT32, padding: 0, value: *x as u32 as u64 },
        Value::Double(x) => PP_Var { type_: PP_VARTYPE_DOUBLE, padding: 0, value: x.to_bits() },
        Value::String(text) => (var.var_from_utf8)(text.as_ptr() as *const c_char, text.len() as u32),
        Value::Array(items) => {
            let arr = &*b.array;
            let root = (arr.create)();
            for (i, item) in items.iter().enumerate() {
                let iv = value_to_var(item, depth + 1);
                (arr.set)(root, i as u32, iv);
                (var.release)(iv);
            }
            root
        }
        Value::Dict(map) => {
            let dict = &*b.dict;
            let root = (dict.create)();
            for (k, val) in map {
                let key = (var.var_from_utf8)(k.as_ptr() as *const c_char, k.len() as u32);
                let vv = value_to_var(val, depth + 1);
                (dict.set)(root, key, vv);
                (var.release)(vv);
                (var.release)(key);
            }
            root
        }
        Value::ArrayBuffer(_) => none,
    }
}

unsafe fn post_event(instance: PP_Instance, event: &RendererEvent, id: i32) {
    let Some(b) = browser() else {
        log("post_event: no browser");
        return;
    };
    let msg = value_to_var(&event.to_message(id), 0);
    log(&format!(
        "post_event cmd={} instance={instance} var_type={} dict_ptr={:p}",
        event.command_id(),
        msg.type_,
        b.messaging
    ));
    ((&*b.messaging).post_message)(instance, msg);
    log("post_event sent");
    ((&*b.var).release)(msg);
}

// ---------------------------------------------------------------------------
// PPP callbacks

unsafe extern "C" fn did_create(
    instance: PP_Instance,
    _argc: u32,
    _argn: *const *const c_char,
    _argv: *const *const c_char,
) -> PP_Bool {
    INSTANCES.lock().unwrap_or_else(|error| error.into_inner())
        .insert(instance, InstanceState::default());
    log(&format!("Instance_DidCreate instance={instance}"));
    if let Some(b) = browser().filter(|_| testing_embed()) {
        if !b.ie.is_null() {
            let classes = 1u32 | 2u32 | 4u32; // MOUSE | KEYBOARD | WHEEL
            let ret = ((&*b.ie).request_input_events)(instance, classes);
            log(&format!("PPB_InputEvent::RequestInputEvents classes={classes} ret={ret}"));
        }
    }
    PP_TRUE
}

unsafe extern "C" fn did_destroy(instance: PP_Instance) {
    let state = INSTANCES.lock().unwrap_or_else(|error| error.into_inner()).remove(&instance);
    drop(state);
    log(&format!("Instance_DidDestroy instance={instance}"));
}

unsafe extern "C" fn did_change_view(instance: PP_Instance, view: PP_Resource) {
    let Some(b) = browser() else { return };
    let mut rect = PP_Rect::default();
    if ((&*b.view).get_rect)(view, &mut rect) != PP_TRUE {
        return;
    }
    let preview = {
        let mut instances = INSTANCES.lock().unwrap_or_else(|error| error.into_inner());
        let Some(state) = instances.get_mut(&instance) else { return };
        state.view_size = rect.size;
        if let Some(video) = &mut state.video {
            video.schedule(rect.size);
        }
        if !testing_embed() || state.preview_started || state.session.generation != 0
            || rect.size.width <= 0 || rect.size.height <= 0
        {
            return;
        }
        let video = video::Presentation::new(instance, b, true);
        let output = video.output();
        state.video = Some(video);
        state.preview_started = true;
        output
    };
    log(&format!("Instance_DidChangeView instance={instance} rect={}x{}", rect.size.width, rect.size.height));
    if let Some(frame) = BgraFrame::new(2, 2, 8, &[
        0x80, 0, 0, 0xff, 0x80, 0, 0xff, 0xff,
        0x80, 0xff, 0, 0xff, 0x80, 0xff, 0xff, 0xff,
    ]) {
        preview.submit(frame);
    }
}

unsafe extern "C" fn did_change_focus(instance: PP_Instance, focus: PP_Bool) {
    log(&format!(
        "Instance_DidChangeFocus instance={instance} focus={focus}"
    ));
}

unsafe extern "C" fn handle_document_load(_instance: PP_Instance, _loader: PP_Resource) -> PP_Bool {
    PP_FALSE
}

static PPP_INSTANCE: PppInstance = PppInstance {
    did_create,
    did_destroy,
    did_change_view,
    did_change_focus,
    handle_document_load,
};

#[repr(C)]
pub struct PppInstance {
    pub did_create: unsafe extern "C" fn(PP_Instance, u32, *const *const c_char, *const *const c_char) -> PP_Bool,
    pub did_destroy: unsafe extern "C" fn(PP_Instance),
    pub did_change_view: unsafe extern "C" fn(PP_Instance, PP_Resource),
    pub did_change_focus: unsafe extern "C" fn(PP_Instance, PP_Bool),
    pub handle_document_load: unsafe extern "C" fn(PP_Instance, PP_Resource) -> PP_Bool,
}

unsafe extern "C" fn handle_message(instance: PP_Instance, message: PP_Var) {
    if message.type_ != PP_VARTYPE_DICTIONARY {
        log(&format!(
            "HandleMessage instance={instance} non-dict var type={}",
            message.type_
        ));
        return;
    }
    let value = var_to_value(message, 0);
    let cmd = value
        .as_dict_get("cmd")
        .and_then(Value::as_i32)
        .unwrap_or(-1);
    match PluginCommand::decode(&value) {
        Ok(command) => {
            log(&format!("HandleMessage instance={instance} cmd={}", command.id()));
            let (update, previous_video) = {
                let mut instances = INSTANCES.lock().unwrap_or_else(|error| error.into_inner());
                let Some(state) = instances.get_mut(&instance) else { return };
                let generation = state.session.generation;
                let update = state.session.handle(command);
                let previous_video = if state.session.generation != generation {
                    let previous = state.video.take();
                    if state.session.mode == Some(Mode::Client) {
                        state.video = browser().map(|b| video::Presentation::new(instance, b, false));
                    }
                    previous
                } else {
                    None
                };
                (update, previous_video)
            };
            if let Some(video) = previous_video {
                video.detach();
            }
            // Until a media worker is connected, record only event metadata.
            // Control buffers can contain private session data.
            match update.channel {
                Some(ChannelEvent::Bound { channel, ready }) => log(&format!(
                    "NT channel bound instance={instance} session={} ready={ready}",
                    channel.session_id()
                )),
                Some(ChannelEvent::Ready(channel)) => log(&format!(
                    "NT channel ready instance={instance} session={}", channel.session_id()
                )),
                Some(ChannelEvent::Packet { channel, bytes }) => log(&format!(
                    "NT control packet instance={instance} session={} bytes={}",
                    channel.session_id(), bytes.len()
                )),
                Some(ChannelEvent::Disconnected(channel)) => log(&format!(
                    "NT channel closed instance={instance} session={}", channel.session_id()
                )),
                None => {}
            }
            for event in update.renderer {
                post_event(instance, &event, 0);
            }
        }
        Err(err) => log(&format!(
            "HandleMessage instance={instance} parse error: {err} (cmd={cmd})"
        )),
    }
}

#[repr(C)]
pub struct PppMessaging {
    pub handle_message: unsafe extern "C" fn(PP_Instance, PP_Var),
}

static PPP_MESSAGING: PppMessaging = PppMessaging { handle_message };

unsafe extern "C" fn handle_input_event(instance: PP_Instance, event: PP_Resource) -> PP_Bool {
    let Some(b) = browser() else { return PP_FALSE };
    if b.ie.is_null() || event == 0 {
        return PP_FALSE;
    }
    let etype = ((&*b.ie).get_type)(event);
    let mods = ((&*b.ie).get_modifiers)(event);
    match etype {
        0 | 1 | 2 | 3 | 4 => {
            if !b.mie.is_null() {
                let pos = ((&*b.mie).get_position)(event);
                let btn = ((&*b.mie).get_button)(event);
                log(&format!(
                    "HandleInputEvent instance={instance} mouse type={etype} btn={btn} pos={},{} mods={mods:#x}",
                    pos.x, pos.y
                ));
            }
        }
        5 => {
            if !b.wie.is_null() {
                let d = ((&*b.wie).get_delta)(event);
                let t = ((&*b.wie).get_ticks)(event);
                let page = ((&*b.wie).get_scroll_by_page)(event);
                log(&format!(
                    "HandleInputEvent instance={instance} wheel delta={},{} ticks={},{} page={page} mods={mods:#x}",
                    d.x, d.y, t.x, t.y
                ));
            }
        }
        6 | 7 | 8 | 9 => {
            if !b.kie.is_null() {
                let key = ((&*b.kie).get_key_code)(event);
                log(&format!(
                    "HandleInputEvent instance={instance} key type={etype} code_available={}",
                    key != 0
                ));
            }
        }
        _ => log(&format!("HandleInputEvent instance={instance} type={etype} mods={mods:#x}")),
    }
    PP_FALSE
}

#[repr(C)]
pub struct PppInputEvent {
    pub handle_input_event: unsafe extern "C" fn(PP_Instance, PP_Resource) -> PP_Bool,
}

static PPP_INPUT_EVENT: PppInputEvent = PppInputEvent { handle_input_event };

// ---------------------------------------------------------------------------
// Exported PPAPI plugin entry points

#[no_mangle]
pub unsafe extern "C" fn PPP_InitializeModule(
    _module: PP_Module,
    get_browser_interface: Option<GetBrowserInterface>,
) -> i32 {
    let Some(get) = get_browser_interface else {
        return -1;
    };
    unsafe fn get_iface<T>(get: GetBrowserInterface, name: &str) -> *const T {
        let cname = CString::new(name).expect("interface name has no NUL");
        get(cname.as_ptr()) as *const T
    }
    let core = get_iface::<PPB_Core>(get, "PPB_Core;1.0");
    let var = get_iface::<PPB_Var>(get, "PPB_Var;1.2");
    let dict = get_iface::<PPB_VarDictionary>(get, "PPB_VarDictionary;1.0");
    let array = get_iface::<PPB_VarArray>(get, "PPB_VarArray;1.0");
    let messaging = get_iface::<PPB_Messaging>(get, "PPB_Messaging;1.2");
    let view = get_iface::<PPB_View>(get, "PPB_View;1.2");
    let instance = get_iface::<PPB_Instance>(get, "PPB_Instance;1.0");
    let g2d = get_iface::<PPB_Graphics2D>(get, "PPB_Graphics2D;1.2");
    let image = get_iface::<PPB_ImageData>(get, "PPB_ImageData;1.0");
    let ie = get_iface::<PPB_InputEvent>(get, "PPB_InputEvent;1.0");
    let mie = get_iface::<PPB_MouseInputEvent>(get, "PPB_MouseInputEvent;1.1");
    let wie = get_iface::<PPB_WheelInputEvent>(get, "PPB_WheelInputEvent;1.0");
    let kie = get_iface::<PPB_KeyboardInputEvent>(get, "PPB_KeyboardInputEvent;1.2");
    if core.is_null() || var.is_null() || dict.is_null() || array.is_null() || messaging.is_null() || view.is_null()
        || instance.is_null() || g2d.is_null() || image.is_null() {
        log("PPP_InitializeModule missing required PPB interface");
        return -1;
    }
    BROWSER = Some(Browser { core, var, dict, array, messaging, view, instance, g2d, image, ie, mie, wie, kie });
    log(&format!(
        "PPP_InitializeModule ok module={} var={:p} dict={:p} array={:p} messaging={:p}",
        _module, var, dict, array, messaging
    ));
    0
}

#[no_mangle]
pub unsafe extern "C" fn PPP_GetInterface(name: *const c_char) -> *const c_void {
    if name.is_null() {
        return std::ptr::null();
    }
    let Ok(name) = CStr::from_ptr(name).to_str() else {
        return std::ptr::null();
    };
    match name {
        "PPP_Instance;1.1" => &PPP_INSTANCE as *const _ as *const c_void,
        "PPP_Messaging;1.0" => &PPP_MESSAGING as *const _ as *const c_void,
        "PPP_InputEvent;0.1" | "PPB_MouseInputEvent;1.1" => {
            &PPP_INPUT_EVENT as *const _ as *const c_void
        }
        _ => std::ptr::null(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn PPP_ShutdownModule() {
    log("PPP_ShutdownModule");
    let instances = std::mem::take(&mut *INSTANCES.lock().unwrap_or_else(|error| error.into_inner()));
    drop(instances);
    BROWSER = None;
}

trait DictLookup {
    fn as_dict_get(&self, key: &str) -> Option<&Value>;
}

impl DictLookup for Value {
    fn as_dict_get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Dict(map) => map.get(key),
            _ => None,
        }
    }
}
