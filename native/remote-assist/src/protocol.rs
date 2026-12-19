//! Renderer <-> plugin message protocol for QQ remote assistance.
//!
//! Evidence:
//! - Incoming messages: `qremoting_sdk.dll` `PPP_Messaging::HandleMessage`
//!   at 0x18032b640 reads dictionary keys `cmd`, `id`, `param` and dispatches
//!   through table 0x180f1b070 (12 commands, 0..=11).
//! - Outgoing messages: builder 0x18032c2b0 writes `cmd`, `id`, `value` and
//!   posts through `PPB_Messaging::PostMessage`.
//! - Key strings are created in 0x18032bff0 (cmd/id/param/value).

use std::collections::BTreeMap;

/// Approximation of a PP_Var tree restricted to what the plugin exchanges.
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Int(i32),
    Double(f64),
    String(String),
    Array(Vec<Value>),
    Dict(BTreeMap<String, Value>),
    ArrayBuffer(Vec<u8>),
}

impl Value {
    pub fn as_i32(&self) -> Option<i32> {
        match self {
            Value::Int(v) => Some(*v),
            // QQ's VarFromUtf8/Convert may deliver integer-like numbers as double.
            Value::Double(v) if v.fract() == 0.0 && *v >= i32::MIN as f64 && *v <= i32::MAX as f64 => {
                Some(*v as i32)
            }
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(s) => Some(s),
            _ => None,
        }
    }
}

/// Commands sent from the QQ renderer to the plugin (`cmd` field, 0..=11).
#[derive(Debug, Clone, PartialEq)]
pub enum PluginCommand {
    Noop,
    /// cmd 1: starts an IT2ME/clipboard remote assist session.
    StartRemoting {
        self_uin: String,
        sdk_version: String,
        user_path: String,
    },
    /// cmd 2: logs `SetDebugInfo(...)` from remoting_control_mgr.cc.
    SetDebugInfo(String),
    /// cmd 3: `StartRemotingClient(peer_uin)` allocates the client controller.
    StartRemotingClient { peer_uin: String },
    /// cmd 4: `StartRemotingHost(peer_uin)` allocates the host controller.
    StartRemotingHost { peer_uin: String },
    /// cmd 5: stops the active remoting session.
    StopRemoting,
    /// cmd 6: forwards a buffer/action coming from QQ's NT kernel.
    IncomingBufferFromNt {
        id: i32,
        action_type: i32,
        action: i32,
        payload: String,
    },
    /// cmd 7/8: `ControlAudioSteam(is_input, pause)`.
    ControlAudio { input: bool, paused: bool },
    /// cmd 9: `SelectScreen(display_id)`.
    SelectScreen { display_id: String },
    /// cmd 10: `SetVideoModel(mode)`.
    SetVideoMode { mode: i32 },
    /// cmd 11: `SetHostTargetBitrateOverride(kbps)`.
    SetHostTargetBitrateOverride { kbps: i32 },
}

impl PluginCommand {
    pub fn id(&self) -> i32 {
        match self {
            PluginCommand::Noop => 0,
            PluginCommand::StartRemoting { .. } => 1,
            PluginCommand::SetDebugInfo(_) => 2,
            PluginCommand::StartRemotingClient { .. } => 3,
            PluginCommand::StartRemotingHost { .. } => 4,
            PluginCommand::StopRemoting => 5,
            PluginCommand::IncomingBufferFromNt { .. } => 6,
            PluginCommand::ControlAudio { input: true, .. } => 7,
            PluginCommand::ControlAudio { input: false, .. } => 8,
            PluginCommand::SelectScreen { .. } => 9,
            PluginCommand::SetVideoMode { .. } => 10,
            PluginCommand::SetHostTargetBitrateOverride { .. } => 11,
        }
    }

    /// Builds the exact `{cmd, id, param}` dictionary the Windows plugin expects.
    pub fn encode(&self, message_id: i32) -> Value {
        let (cmd, args) = match self {
            PluginCommand::Noop => (0, vec![]),
            PluginCommand::StartRemoting { self_uin, sdk_version, user_path } => (
                1,
                vec![
                    Value::String(self_uin.clone()),
                    Value::String(sdk_version.clone()),
                    Value::String(user_path.clone()),
                ],
            ),
            PluginCommand::SetDebugInfo(text) => (2, vec![Value::String(text.clone())]),
            PluginCommand::StartRemotingClient { peer_uin } => (3, vec![Value::String(peer_uin.clone())]),
            PluginCommand::StartRemotingHost { peer_uin } => (4, vec![Value::String(peer_uin.clone())]),
            PluginCommand::StopRemoting => (5, vec![]),
            PluginCommand::IncomingBufferFromNt { id, action_type, action, payload } => (
                6,
                vec![
                    Value::Int(*id),
                    Value::Int(*action_type),
                    Value::Int(*action),
                    Value::String(payload.clone()),
                ],
            ),
            PluginCommand::ControlAudio { input, paused } => (
                if *input { 7 } else { 8 },
                vec![Value::Int(if *paused { 0 } else { 1 })],
            ),
            PluginCommand::SelectScreen { display_id } => (9, vec![Value::String(display_id.clone())]),
            PluginCommand::SetVideoMode { mode } => (10, vec![Value::Int(*mode)]),
            PluginCommand::SetHostTargetBitrateOverride { kbps } => (11, vec![Value::Int(*kbps)]),
        };
        let mut dict = BTreeMap::new();
        dict.insert("cmd".into(), Value::Int(cmd));
        dict.insert("id".into(), Value::Int(message_id));
        dict.insert("param".into(), Value::Array(args));
        Value::Dict(dict)
    }

    pub fn decode(message: &Value) -> Result<Self, String> {
        let Value::Dict(dict) = message else {
            return Err("remote-assist message is not a dictionary".into());
        };
        let cmd = dict
            .get("cmd")
            .and_then(Value::as_i32)
            .ok_or_else(|| "missing or non-integer cmd".to_string())?;
        let args = match dict.get("param") {
            Some(Value::Array(items)) => items.as_slice(),
            _ => &[],
        };
        let str_arg = |i: usize| -> Result<String, String> {
            args.get(i)
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| format!("cmd {cmd}: missing string param[{i}]"))
        };
        let int_arg = |i: usize| -> Result<i32, String> {
            args.get(i)
                .and_then(Value::as_i32)
                .ok_or_else(|| format!("cmd {cmd}: missing integer param[{i}]"))
        };
        match cmd {
            0 => Ok(PluginCommand::Noop),
            1 => Ok(PluginCommand::StartRemoting {
                self_uin: str_arg(0)?,
                sdk_version: str_arg(1)?,
                user_path: str_arg(2)?,
            }),
            2 => Ok(PluginCommand::SetDebugInfo(str_arg(0)?)),
            3 => Ok(PluginCommand::StartRemotingClient { peer_uin: str_arg(0)? }),
            4 => Ok(PluginCommand::StartRemotingHost { peer_uin: str_arg(0)? }),
            5 => Ok(PluginCommand::StopRemoting),
            6 => Ok(PluginCommand::IncomingBufferFromNt {
                id: int_arg(0)?,
                action_type: int_arg(1)?,
                action: int_arg(2)?,
                payload: str_arg(3)?,
            }),
            7 => Ok(PluginCommand::ControlAudio { input: true, paused: int_arg(0)? == 0 }),
            8 => Ok(PluginCommand::ControlAudio { input: false, paused: int_arg(0)? == 0 }),
            9 => Ok(PluginCommand::SelectScreen { display_id: str_arg(0)? }),
            10 => Ok(PluginCommand::SetVideoMode { mode: int_arg(0)? }),
            11 => Ok(PluginCommand::SetHostTargetBitrateOverride { kbps: int_arg(0)? }),
            other => Err(format!("unknown remote-assist cmd {other}")),
        }
    }
}

/// Screen descriptor field names confirmed by 0x180330c50 (`notify ClientScreenInfos`).
#[derive(Debug, Clone, PartialEq)]
pub struct ScreenInfo {
    pub screen_id: i32,
    pub width: i32,
    pub height: i32,
    pub x_dpi: i32,
    pub y_dpi: i32,
}

impl ScreenInfo {
    pub fn to_value(&self) -> Value {
        let mut d = BTreeMap::new();
        d.insert("screen_id".into(), Value::Int(self.screen_id));
        d.insert("width".into(), Value::Int(self.width));
        d.insert("height".into(), Value::Int(self.height));
        d.insert("x_dpi".into(), Value::Int(self.x_dpi));
        d.insert("y_dpi".into(), Value::Int(self.y_dpi));
        Value::Dict(d)
    }
}

/// `Status.code` values observed in outgoing cmd 10003.
pub const NOTIFY_NT_BUFFER: i32 = 2;
pub const NOTIFY_OPEN_NT_CHANNEL: i32 = 6;

/// Commands/events emitted by the plugin to the renderer through `PostMessage`.
/// Numeric ids come from the five call sites of 0x18032c2b0.
#[derive(Debug, Clone, PartialEq)]
pub enum RendererEvent {
    /// cmd 10002 (0x2712): textual error/fatal notification.
    Error(String),
    /// cmd 10003 (0x2713): session event `(code, session_id, text)`.
    /// Callers: 0x180331e70 (`code=2`, session id) and 0x1803322f0
    /// (`code=6`, base64-encoded named channel creation request).
    Status { code: i32, session_id: i32, text: String },
    /// cmd 10004 (0x2714): `notify ClientScreenInfos`.
    ClientScreenInfos(Vec<ScreenInfo>),
    /// cmd 10005 (0x2715): `NotifyOnFrameSizeChanged(width, height)`.
    FrameSizeChanged { width: i32, height: i32 },
    /// cmd 10006 (0x2716): single numeric notification (caller 0x180335900).
    NumberNotification(Value),
}

impl RendererEvent {
    pub fn command_id(&self) -> i32 {
        match self {
            RendererEvent::Error(_) => 10002,
            RendererEvent::Status { .. } => 10003,
            RendererEvent::ClientScreenInfos(_) => 10004,
            RendererEvent::FrameSizeChanged { .. } => 10005,
            RendererEvent::NumberNotification(_) => 10006,
        }
    }

    pub fn to_message(&self, id: i32) -> Value {
        let mut dict = BTreeMap::new();
        dict.insert("cmd".into(), Value::Int(self.command_id()));
        dict.insert("id".into(), Value::Int(id));
        let value = match self {
            RendererEvent::Error(s) => vec![Value::String(s.clone())],
            RendererEvent::Status { code, session_id, text } => vec![
                Value::Int(*code),
                Value::Int(*session_id),
                Value::String(text.clone()),
            ],
            RendererEvent::ClientScreenInfos(screens) => {
                vec![Value::Array(screens.iter().map(ScreenInfo::to_value).collect())]
            }
            RendererEvent::FrameSizeChanged { width, height } => {
                vec![Value::Int(*width), Value::Int(*height)]
            }
            RendererEvent::NumberNotification(v) => vec![v.clone()],
        };
        dict.insert("value".into(), Value::Array(value));
        Value::Dict(dict)
    }
}

/// Builds the outgoing cmd 10003 event that carries a base64 control buffer to QQ NT.
/// Evidence: 0x180331e70 calls 0x180331570(this, code=2, session_id, base64_string);
/// 0x180331570 then calls 0x18032c2b0(0x2713, 0, ...) (outgoing cmd 10003).
pub fn outgoing_nt_buffer_event(session_id: i32, bytes: &[u8]) -> RendererEvent {
    RendererEvent::Status {
        code: NOTIFY_NT_BUFFER,
        session_id,
        text: b64_encode(bytes),
    }
}

/// The QQ renderer uses this event to create a named channel.
/// 0x18032e8e0 writes two varints and the name, then base64-encodes the message.
pub(crate) fn outgoing_nt_open_channel_event(
    self_uin: u64,
    peer_uin: u64,
    channel_name: &str,
) -> RendererEvent {
    use nt_field::{CHANNEL_NAME, PEER_UIN, SELF_UIN};

    let mut payload = Vec::new();
    for (field, value) in [(SELF_UIN, self_uin), (PEER_UIN, peer_uin)] {
        write_varint(&mut payload, u64::from(field) << 3);
        write_varint(&mut payload, value);
    }
    write_varint(&mut payload, (u64::from(CHANNEL_NAME) << 3) | 2);
    write_varint(&mut payload, channel_name.len() as u64);
    payload.extend_from_slice(channel_name.as_bytes());

    RendererEvent::Status {
        code: NOTIFY_OPEN_NT_CHANNEL,
        session_id: 0,
        text: b64_encode(&payload),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_client_roundtrip() {
        let cmd = PluginCommand::StartRemotingClient { peer_uin: "123456".into() };
        let msg = cmd.encode(7);
        let Value::Dict(d) = &msg else { panic!() };
        assert_eq!(d.get("cmd"), Some(&Value::Int(3)));
        assert_eq!(d.get("id"), Some(&Value::Int(7)));
        assert_eq!(PluginCommand::decode(&msg), Ok(cmd));
    }

    #[test]
    fn audio_and_screen_commands() {
        assert_eq!(PluginCommand::ControlAudio { input: true, paused: true }.id(), 7);
        assert_eq!(PluginCommand::ControlAudio { input: false, paused: false }.id(), 8);
        let screen = PluginCommand::SelectScreen { display_id: "0".into() };
        assert_eq!(PluginCommand::decode(&screen.encode(1)), Ok(screen));
        let mode = PluginCommand::SetVideoMode { mode: 2 };
        assert_eq!(PluginCommand::decode(&mode.encode(1)), Ok(mode));
        let bitrate = PluginCommand::SetHostTargetBitrateOverride { kbps: 4000 };
        assert_eq!(PluginCommand::decode(&bitrate.encode(1)), Ok(bitrate));
    }

    #[test]
    fn incoming_nt_buffer_layout() {
        let cmd = PluginCommand::IncomingBufferFromNt {
            id: 42,
            action_type: 2,
            action: 0,
            payload: "aGVsbG8=".into(),
        };
        let encoded = cmd.encode(9);
        assert_eq!(PluginCommand::decode(&encoded), Ok(cmd));
    }

    #[test]
    fn outgoing_screen_infos() {
        let ev = RendererEvent::ClientScreenInfos(vec![ScreenInfo {
            screen_id: 0, width: 1920, height: 1080, x_dpi: 96, y_dpi: 96,
        }]);
        let msg = ev.to_message(3);
        let Value::Dict(d) = &msg else { panic!() };
        assert_eq!(d.get("cmd"), Some(&Value::Int(10004)));
        let Some(Value::Array(vals)) = d.get("value") else { panic!() };
        assert_eq!(vals.len(), 1);
    }

    #[test]
    fn outgoing_nt_buffer_base64() {
        let ev = outgoing_nt_buffer_event(42, b"hello");
        let msg = ev.to_message(1);
        let Value::Dict(d) = msg else { panic!() };
        assert_eq!(d.get("cmd"), Some(&Value::Int(10003)));
        let Some(Value::Array(vals)) = d.get("value") else { panic!() };
        assert_eq!(vals, &vec![Value::Int(2), Value::Int(42), Value::String("aGVsbG8=".into())]);
    }

    #[test]
    fn unknown_cmd_rejected() {
        let mut d = BTreeMap::new();
        d.insert("cmd".into(), Value::Int(99));
        assert!(PluginCommand::decode(&Value::Dict(d)).is_err());
    }
}

/// Wire-level field parsed from an NT remoting buffer (protobuf-style).
#[derive(Debug, Clone, PartialEq)]
pub enum NtField {
    Varint(u64),
    Fixed64(u64),
    Bytes(Vec<u8>),
    Fixed32(u32),
}

/// Field numbers observed in `qremoting_sdk.dll` protobuf readers.
pub mod nt_field {
    /// Read by 0x18051c0a0: action_type=3 session id, action_type=7 session id.
    pub const SESSION_ID: u32 = 0x2713; // 10003
    /// Read by 0x18051c0a0: action_type=3 event code.
    pub const EVENT_CODE: u32 = 0x2714; // 10004
    /// Written by 0x18032e8e0: local QQ account for the channel request.
    pub const SELF_UIN: u32 = 0x2716; // 10006
    /// Read by 0x18051c230: peer uin / 64-bit id.
    pub const PEER_UIN: u32 = 0x2717; // 10007
    /// Read by 0x18051c790: BACKFILL channel_name (bytes/string).
    pub const CHANNEL_NAME: u32 = 0x2719; // 10009
}

/// Decodes protobuf-style varints and length-delimited fields from an NT buffer.
///
/// The reader functions at 0x18051c0a0 / 0x18051c230 / 0x18051c790 are called
/// with field ids 0x2713/0x2714/0x2717/0x2719 respectively. The exact wire
/// layout is inferred from those call sites; a runtime capture is still needed
/// to confirm it against bytes observed in the wild.
pub fn parse_nt_fields(mut bytes: &[u8]) -> Result<BTreeMap<u32, NtField>, String> {
    let mut out = BTreeMap::new();
    while !bytes.is_empty() {
        let (tag, rest) = read_varint(bytes)?;
        bytes = rest;
        let field = tag >> 3;
        if field == 0 || field > 0x1fff_ffff {
            return Err("invalid NT protobuf field number".into());
        }
        let field = field as u32;
        let wire = (tag & 7) as u8;
        match wire {
            0 => {
                let (v, rest) = read_varint(bytes)?;
                bytes = rest;
                out.insert(field, NtField::Varint(v));
            }
            1 => {
                if bytes.len() < 8 {
                    return Err("truncated fixed64".into());
                }
                let mut a = [0u8; 8];
                a.copy_from_slice(&bytes[..8]);
                bytes = &bytes[8..];
                out.insert(field, NtField::Fixed64(u64::from_le_bytes(a)));
            }
            2 => {
                let (len, rest) = read_varint(bytes)?;
                bytes = rest;
                let len = usize::try_from(len).map_err(|_| "length overflow".to_string())?;
                if bytes.len() < len {
                    return Err("truncated bytes field".into());
                }
                let v = bytes[..len].to_vec();
                bytes = &bytes[len..];
                out.insert(field, NtField::Bytes(v));
            }
            5 => {
                if bytes.len() < 4 {
                    return Err("truncated fixed32".into());
                }
                let mut a = [0u8; 4];
                a.copy_from_slice(&bytes[..4]);
                bytes = &bytes[4..];
                out.insert(field, NtField::Fixed32(u32::from_le_bytes(a)));
            }
            other => return Err(format!("unsupported wire type {other}")),
        }
    }
    Ok(out)
}

fn read_varint(mut bytes: &[u8]) -> Result<(u64, &[u8]), String> {
    let mut value = 0u64;
    for shift in (0..64).step_by(7) {
        let Some((&b, rest)) = bytes.split_first() else {
            return Err("truncated varint".into());
        };
        if shift == 63 && b > 1 {
            return Err("varint overflow".into());
        }
        value |= ((b & 0x7f) as u64) << shift;
        bytes = rest;
        if b & 0x80 == 0 {
            return Ok((value, bytes));
        }
    }
    Err("varint too long".into())
}

fn write_varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// Decoded payloads for command 6 `OnIncomingBufferFromNt`.
#[derive(Debug, Clone, PartialEq)]
pub enum NtAction {
    /// action_type=3: long-connection event (0x180330430).
    LongCnnEvent {
        session_id: u32,
        event_code: u32,
        peer_uin: u64,
    },
    /// action_type=7: ACTION_SESSIONID_BACKFILL (0x18032e720/0x1803305b0).
    SessionIdBackfill {
        peer_uin: u64,
        session_id: u32,
        channel_name: String,
    },
    /// action_type=2: base64-decoded opaque buffer routed by session id.
    Base64Buffer { session_id: u32, bytes: Vec<u8> },
}

/// Maximum size of a base64 control message handed to the plugin.
pub(crate) const MAX_NT_PAYLOAD: usize = 1024 * 1024;

/// Parses one control message from QQ's NT layer.
pub fn parse_nt_action(action_type: i32, action: i32, payload: &str) -> Result<NtAction, String> {
    // Payloads are wrapped by QQ NT and dispatched to the associated transport.
    if payload.len() > MAX_NT_PAYLOAD {
        return Err("NT control buffer exceeds the size limit".into());
    }
    match action_type {
        3 | 7 => {
            let decoded = decode_base64(payload)?;
            let fields = parse_nt_fields(&decoded)?;
            let get_u64 = |k: u32| match fields.get(&k) {
                Some(NtField::Varint(v)) | Some(NtField::Fixed64(v)) => Some(*v),
                _ => None,
            };
            let get_u32 = |field| {
                get_u64(field)
                    .and_then(|value| u32::try_from(value).ok())
                    .filter(|value| *value != 0)
                    .ok_or_else(|| format!("missing or invalid NT field {field}"))
            };
            match action_type {
                3 => Ok(NtAction::LongCnnEvent {
                    session_id: get_u32(nt_field::SESSION_ID)?,
                    event_code: get_u32(nt_field::EVENT_CODE)?,
                    peer_uin: get_u64(nt_field::PEER_UIN).unwrap_or(0),
                }),
                7 => {
                    let channel_name = match fields.get(&nt_field::CHANNEL_NAME) {
                        Some(NtField::Bytes(b)) if !b.is_empty() => {
                            String::from_utf8(b.clone()).map_err(|_| "invalid NT channel name")?
                        }
                        Some(NtField::Bytes(_)) | None => "mux".into(),
                        _ => return Err("invalid NT channel name field".into()),
                    };
                    Ok(NtAction::SessionIdBackfill {
                        peer_uin: get_u64(nt_field::PEER_UIN).filter(|id| *id != 0)
                            .ok_or("missing NT session peer")?,
                        session_id: get_u32(nt_field::SESSION_ID)?,
                        channel_name,
                    })
                }
                _ => unreachable!(),
            }
        }
        2 => {
            if action == 0 {
                return Err("missing NT session id for control buffer".into());
            }
            let bytes = decode_base64(payload)?;
            Ok(NtAction::Base64Buffer { session_id: action as u32, bytes })
        }
        other => Err(format!("unsupported NT action_type {other}")),
    }
}

/// Standard base64 encoder used by the QQ control-buffer channel.
pub fn b64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let a = chunk[0] as u32;
        let b = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let c = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (a << 16) | (b << 8) | c;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let table = |c: u8| -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &c in input.as_bytes() {
        if c == b'=' || c.is_ascii_whitespace() {
            continue;
        }
        let v = table(c).ok_or_else(|| "invalid base64 character".to_string())? as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

#[cfg(test)]
fn put_varint(mut v: u64, out: &mut Vec<u8>) {
    while v >= 0x80 {
        out.push((v as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

#[cfg(test)]
mod nt_tests {
    use super::*;

    fn field_varint(field: u32, value: u64, out: &mut Vec<u8>) {
        put_varint(((field as u64) << 3) | 0, out);
        put_varint(value, out);
    }
    fn field_bytes(field: u32, value: &[u8], out: &mut Vec<u8>) {
        put_varint(((field as u64) << 3) | 2, out);
        put_varint(value.len() as u64, out);
        out.extend_from_slice(value);
    }


    #[test]
    fn parse_long_cnn_event() {
        let mut b = Vec::new();
        field_varint(nt_field::SESSION_ID, 42, &mut b);
        field_varint(nt_field::EVENT_CODE, 1, &mut b);
        field_varint(nt_field::PEER_UIN, 10001, &mut b);
        let payload = b64_encode(&b);
        let parsed = parse_nt_action(3, 0, &payload).unwrap();
        assert_eq!(parsed, NtAction::LongCnnEvent { session_id: 42, event_code: 1, peer_uin: 10001 });
    }

    #[test]
    fn parse_session_backfill() {
        let mut b = Vec::new();
        field_varint(nt_field::SESSION_ID, 7, &mut b);
        field_varint(nt_field::PEER_UIN, 123456, &mut b);
        field_bytes(nt_field::CHANNEL_NAME, b"mux", &mut b);
        let payload = b64_encode(&b);
        let parsed = parse_nt_action(7, 0, &payload).unwrap();
        assert_eq!(parsed, NtAction::SessionIdBackfill { peer_uin: 123456, session_id: 7, channel_name: "mux".into() });
    }

    #[test]
    fn parse_base64_buffer() {
        let parsed = parse_nt_action(2, 99, "aGVsbG8=").unwrap();
        assert_eq!(parsed, NtAction::Base64Buffer { session_id: 99, bytes: b"hello".to_vec() });
    }
}
