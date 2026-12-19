//! Decodes complete VP8/VP9 frames delivered by the session's media receiver.

use gst::prelude::*;
use gst_app::{AppSink, AppSinkCallbacks, AppSrc};
use gst_video::prelude::*;

use crate::ppapi::{BgraFrame, VideoOutput};

const MAX_QUEUED_BYTES: u64 = 16 * 1024 * 1024;
const MAX_QUEUED_FRAMES: u64 = 8;

/// Use the codec selected by the QQ media negotiation.
#[derive(Clone, Copy)]
pub enum VpxCodec {
    Vp8,
    Vp9,
}

pub struct VpxDecoder {
    pipeline: gst::Pipeline,
    input: AppSrc,
}

impl VpxDecoder {
    pub fn new(codec: VpxCodec, output: VideoOutput) -> Result<Self, String> {
        gst::init().map_err(|error| error.to_string())?;
        let (media_type, decoder_element) = match codec {
            VpxCodec::Vp8 => ("video/x-vp8", "vp8dec"),
            VpxCodec::Vp9 => ("video/x-vp9", "vp9dec"),
        };
        let encoded_caps = gst::Caps::builder(media_type).build();
        let raw_caps = gst::Caps::builder("video/x-raw")
            .field("format", "BGRA")
            .build();
        let input = AppSrc::builder()
            .caps(&encoded_caps)
            .is_live(true)
            .format(gst::Format::Time)
            .do_timestamp(true)
            .max_bytes(MAX_QUEUED_BYTES)
            .max_buffers(MAX_QUEUED_FRAMES)
            .build();
        let sink = AppSink::builder()
            .caps(&raw_caps)
            .sync(false)
            .max_buffers(1)
            .build();
        sink.set_callbacks(
            AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    let frame = read_frame(&sample).ok_or(gst::FlowError::Error)?;
                    if !output.submit(frame) {
                        return Err(gst::FlowError::Flushing);
                    }
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        let decoder = gst::ElementFactory::make(decoder_element)
            .build()
            .map_err(|error| error.to_string())?;
        let convert = gst::ElementFactory::make("videoconvert")
            .build()
            .map_err(|error| error.to_string())?;
        let pipeline = gst::Pipeline::new();
        let elements = [input.upcast_ref(), &decoder, &convert, sink.upcast_ref()];
        pipeline
            .add_many(elements)
            .map_err(|error| error.to_string())?;
        gst::Element::link_many(elements).map_err(|error| error.to_string())?;
        let receiver = Self { pipeline, input };
        receiver
            .pipeline
            .set_state(gst::State::Playing)
            .map_err(|error| error.to_string())?;
        Ok(receiver)
    }

    /// Queues one complete compressed frame. When the queue is full, returns
    /// `Ok(false)` so the receiver can retry without discarding a reference frame.
    pub fn push_frame(&mut self, compressed: &[u8]) -> Result<bool, String> {
        if let Some(bus) = self.pipeline.bus() {
            if let Some(message) = bus.pop_filtered(&[gst::MessageType::Error]) {
                if let gst::MessageView::Error(error) = message.view() {
                    return Err(error.error().to_string());
                }
            }
        }
        let size = compressed.len() as u64;
        if size == 0 || size > MAX_QUEUED_BYTES {
            return Err("Invalid encoded video frame size".into());
        }
        if self.input.current_level_buffers() >= MAX_QUEUED_FRAMES
            || self.input.current_level_bytes() > MAX_QUEUED_BYTES - size
        {
            return Ok(false);
        }
        self.input
            .push_buffer(gst::Buffer::from_slice(compressed.to_vec()))
            .map_err(|error| error.to_string())?;
        Ok(true)
    }
}

impl Drop for VpxDecoder {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

fn read_frame(sample: &gst::Sample) -> Option<BgraFrame> {
    let info = gst_video::VideoInfo::from_caps(sample.caps()?).ok()?;
    let frame = gst_video::VideoFrameRef::from_buffer_ref_readable(sample.buffer()?, &info).ok()?;
    let stride = usize::try_from(frame.plane_stride()[0]).ok()?;
    let pixels = frame.plane_data(0).ok()?;
    BgraFrame::new(info.width(), info.height(), stride, pixels)
}
