//! Presents decoded desktop frames on the Pepper main thread.

use std::ffi::c_void;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::{
    browser, log, post_event, Browser, CallOnMainThread, PP_CompletionCallback, PP_ImageDataDesc,
    PP_Instance, PP_Point, PP_Resource, PP_Size, INSTANCES, PP_TRUE,
};
use crate::protocol::RendererEvent;

const MAX_DIMENSION: u32 = 8192;
const MAX_FRAME_BYTES: usize = 128 * 1024 * 1024;
const BGRA_PREMUL: i32 = 0;
const PP_OK: i32 = 0;
const PP_OK_COMPLETIONPENDING: i32 = -1;
const PP_COMPLETIONCALLBACK_FLAG_OPTIONAL: i32 = 1;

/// An opaque decoded BGRA frame, with optional padding between scanlines.
pub struct BgraFrame {
    size: PP_Size,
    stride: usize,
    pixels: Vec<u8>,
}

impl BgraFrame {
    pub fn new(width: u32, height: u32, stride: usize, pixels: &[u8]) -> Option<Self> {
        if !(1..=MAX_DIMENSION).contains(&width) || !(1..=MAX_DIMENSION).contains(&height) {
            return None;
        }
        let row_bytes = width as usize * 4;
        let required = stride
            .checked_mul(height as usize - 1)?
            .checked_add(row_bytes)?;
        if stride < row_bytes || required > MAX_FRAME_BYTES {
            return None;
        }
        Some(Self {
            size: PP_Size {
                width: width as i32,
                height: height as i32,
            },
            stride,
            pixels: pixels.get(..required)?.to_vec(),
        })
    }
}

/// A decoder's handle for a single QQ viewer session.
#[derive(Clone)]
pub struct VideoOutput {
    instance: PP_Instance,
    token: usize,
}

/// Opens the frame sink for the current viewer. Acquire this once per session
/// so late frames from a previous peer cannot reach the new viewer.
pub fn video_output(instance: PP_Instance) -> Option<VideoOutput> {
    let instances = INSTANCES.lock().unwrap_or_else(|error| error.into_inner());
    let video = instances.get(&instance)?.video.as_ref()?;
    (!video.preview).then(|| video.output())
}

impl VideoOutput {
    /// Can be called by a decoder thread. Only the latest pending frame is kept.
    /// Returns false once the viewer session has ended.
    pub fn submit(&self, frame: BgraFrame) -> bool {
        let mut instances = INSTANCES.lock().unwrap_or_else(|error| error.into_inner());
        let Some(state) = instances.get_mut(&self.instance) else {
            return false;
        };
        let Some(video) = state
            .video
            .as_mut()
            .filter(|video| video.token == self.token)
        else {
            return false;
        };
        video.pending = Some(frame);
        video.schedule(state.view_size);
        true
    }
}

struct Resource {
    id: PP_Resource,
    release: unsafe extern "C" fn(PP_Resource),
}

impl Resource {
    unsafe fn new(browser: Browser, id: PP_Resource) -> Option<Self> {
        if id == 0 {
            return None;
        }
        Some(Self {
            id,
            release: (*browser.core).release_resource,
        })
    }
}

impl Drop for Resource {
    fn drop(&mut self) {
        unsafe { (self.release)(self.id) }
    }
}

struct Surface {
    graphics: Resource,
    frame_size: PP_Size,
    view_size: PP_Size,
}

#[derive(PartialEq, Eq)]
enum Work {
    Idle,
    Scheduled,
    Flushing,
}

pub(super) struct Presentation {
    instance: PP_Instance,
    token: usize,
    preview: bool,
    call_on_main_thread: CallOnMainThread,
    pending: Option<BgraFrame>,
    surface: Option<Surface>,
    last_reported_size: Option<PP_Size>,
    work: Work,
}

static NEXT_TOKEN: AtomicUsize = AtomicUsize::new(1);

impl Presentation {
    pub(super) unsafe fn new(instance: PP_Instance, browser: Browser, preview: bool) -> Self {
        Self {
            instance,
            token: NEXT_TOKEN.fetch_add(1, Ordering::Relaxed),
            preview,
            call_on_main_thread: (*browser.core).call_on_main_thread,
            pending: None,
            surface: None,
            last_reported_size: None,
            work: Work::Idle,
        }
    }

    pub(super) fn output(&self) -> VideoOutput {
        VideoOutput {
            instance: self.instance,
            token: self.token,
        }
    }

    pub(super) fn schedule(&mut self, view_size: PP_Size) {
        if self.work != Work::Idle {
            return;
        }
        let needs_resize = self
            .surface
            .as_ref()
            .is_some_and(|s| s.view_size != view_size);
        let can_paint = view_size.width > 0 && view_size.height > 0;
        if self.changed_frame_size().is_none()
            && !(can_paint && (self.pending.is_some() || needs_resize))
        {
            return;
        }
        self.work = Work::Scheduled;
        // Pepper guarantees this callback is asynchronous, including on its main thread.
        unsafe { (self.call_on_main_thread)(0, callback(present, self.token, 0), PP_OK) }
    }

    fn changed_frame_size(&self) -> Option<PP_Size> {
        let size = self.pending.as_ref()?.size;
        (!self.preview && self.last_reported_size != Some(size)).then_some(size)
    }

    pub(super) unsafe fn detach(self) {
        if self.surface.is_some() {
            if let Some(b) = browser() {
                ((*b.instance).bind_graphics)(self.instance, 0);
            }
        }
    }

    unsafe fn paint(&mut self, b: Browser, view_size: PP_Size) -> Option<i32> {
        let surface = if let Some(frame) = self.pending.take() {
            let Some(image) = copy_image(b, self.instance, &frame) else {
                log("Could not upload the decoded video frame");
                return None;
            };
            if self
                .surface
                .as_ref()
                .is_none_or(|s| s.frame_size != frame.size)
            {
                let resource = ((*b.g2d).create)(self.instance, &frame.size, PP_TRUE);
                let Some(graphics) = Resource::new(b, resource) else {
                    log("Could not create the video graphics context");
                    return None;
                };
                if ((*b.instance).bind_graphics)(self.instance, graphics.id) != PP_TRUE {
                    log("Could not bind the video graphics context");
                    return None;
                }
                self.surface = Some(Surface {
                    graphics,
                    frame_size: frame.size,
                    view_size: PP_Size::default(),
                });
            }
            let surface = self.surface.as_mut()?;
            ((*b.g2d).replace_contents)(surface.graphics.id, image.id);
            surface
        } else {
            self.surface.as_mut()?
        };

        if surface.view_size != view_size {
            let frame_size = surface.frame_size;
            let scale = (view_size.width as f32 / frame_size.width as f32)
                .min(view_size.height as f32 / frame_size.height as f32);
            let origin = PP_Point::default();
            let translate = PP_Point {
                x: ((view_size.width as f32 - frame_size.width as f32 * scale) / 2.0).round()
                    as i32,
                y: ((view_size.height as f32 - frame_size.height as f32 * scale) / 2.0).round()
                    as i32,
            };
            ((*b.g2d).set_layer_transform)(surface.graphics.id, scale, &origin, &translate);
            surface.view_size = view_size;
        }
        Some(((*b.g2d).flush)(
            surface.graphics.id,
            callback(flushed, self.token, PP_COMPLETIONCALLBACK_FLAG_OPTIONAL),
        ))
    }

    unsafe fn flush_finished(&mut self, view_size: PP_Size, result: i32) {
        self.work = Work::Idle;
        if result != PP_OK {
            log(&format!("Video Graphics2D::Flush failed with {result}"));
            if let Some(b) = browser().filter(|_| self.surface.is_some()) {
                ((*b.instance).bind_graphics)(self.instance, 0);
            }
            self.surface = None;
        } else if self.preview {
            log("Native graphics preview presented 2x2");
        }
        self.schedule(view_size);
    }
}

unsafe fn copy_image(b: Browser, instance: PP_Instance, frame: &BgraFrame) -> Option<Resource> {
    let browser_image = &*b.image;
    let id = (browser_image.create)(instance, BGRA_PREMUL, &frame.size, 0);
    let image = Resource::new(b, id)?;
    let mut desc = PP_ImageDataDesc::default();
    if (browser_image.describe)(image.id, &mut desc) != PP_TRUE
        || desc.size != frame.size
        || desc.format != BGRA_PREMUL
    {
        return None;
    }
    let row_bytes = frame.size.width as usize * 4;
    let stride = usize::try_from(desc.stride).ok()?;
    if stride < row_bytes || stride.checked_mul(frame.size.height as usize)? > MAX_FRAME_BYTES {
        return None;
    }
    let mapped = (browser_image.map)(image.id).cast::<u8>();
    if mapped.is_null() {
        return None;
    }
    for row in 0..frame.size.height as usize {
        std::ptr::copy_nonoverlapping(
            frame.pixels.as_ptr().add(row * frame.stride),
            mapped.add(row * stride),
            row_bytes,
        );
    }
    (browser_image.unmap)(image.id);
    Some(image)
}

fn callback(
    func: unsafe extern "C" fn(*mut c_void, i32),
    token: usize,
    flags: i32,
) -> PP_CompletionCallback {
    // The integer is only an identifier. Pepper returns it without dereferencing it,
    // so dropping a callback during instance destruction requires no allocation cleanup.
    PP_CompletionCallback {
        func: Some(func),
        user_data: token as *mut c_void,
        flags,
    }
}

unsafe extern "C" fn present(token: *mut c_void, _result: i32) {
    let Some(b) = browser() else { return };
    update_presentation(token, Work::Scheduled, |video, view_size| {
        video.work = Work::Idle;
        // The QQ renderer can use the first dimensions to size the embed.
        let changed_size = video.changed_frame_size();
        if let Some(size) = changed_size {
            video.last_reported_size = Some(size);
        }
        if view_size.width > 0 && view_size.height > 0 {
            match video.paint(b, view_size) {
                Some(PP_OK_COMPLETIONPENDING) => video.work = Work::Flushing,
                Some(result) => video.flush_finished(view_size, result),
                None => {}
            }
        }
        changed_size
    });
}

unsafe extern "C" fn flushed(token: *mut c_void, result: i32) {
    update_presentation(token, Work::Flushing, |video, view_size| {
        video.flush_finished(view_size, result);
        None
    });
}

unsafe fn update_presentation(
    token: *mut c_void,
    work: Work,
    update: impl FnOnce(&mut Presentation, PP_Size) -> Option<PP_Size>,
) {
    let event = {
        let mut instances = INSTANCES.lock().unwrap_or_else(|error| error.into_inner());
        let Some((video, view_size)) = instances.values_mut().find_map(|state| {
            let video = state.video.as_mut()?;
            (video.token == token as usize && video.work == work)
                .then_some((video, state.view_size))
        }) else {
            return;
        };
        update(video, view_size).map(|size| (video.instance, size))
    };
    if let Some((instance, size)) = event {
        post_event(
            instance,
            &RendererEvent::FrameSizeChanged {
                width: size.width,
                height: size.height,
            },
            0,
        );
    }
}
