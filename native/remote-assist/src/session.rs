//! Native remote-assist command state machine.
//!
//! The real media transport is still to be implemented. This module already
//! owns the protocol state derived from JS commands so the PPAPI shell and the
//! future UDP/WebRTC transport share one tested state machine.

use crate::nt_channel::{ChannelEvent, NtChannels};
use crate::protocol::{parse_nt_action, PluginCommand, RendererEvent};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Client,
    Host,
}

#[derive(Default)]
pub struct SessionState {
    pub(crate) generation: u64,
    pub mode: Option<Mode>,
    pub self_uin: Option<String>,
    pub peer_uin: Option<String>,
    pub sdk_version: Option<String>,
    pub user_path: Option<String>,
    pub channels: NtChannels,
    pub screen_id: Option<String>,
    pub video_mode: Option<i32>,
    pub bitrate_kbps: Option<i32>,
    pub audio_input_paused: bool,
    pub audio_output_paused: bool,
}

pub struct SessionUpdate {
    pub renderer: Vec<RendererEvent>,
    pub channel: Option<ChannelEvent>,
}

impl SessionState {
    pub fn clear_session(&mut self) {
        let self_uin = self.self_uin.clone();
        let sdk_version = self.sdk_version.clone();
        let user_path = self.user_path.clone();
        let generation = self.generation.wrapping_add(1);
        *self = Self { generation, self_uin, sdk_version, user_path, ..Self::default() };
    }

    /// Applies one command and returns any outgoing renderer events.
    ///
    /// The initial setup stores local identity. Until the transport exists,
    /// attempts to start the client or host still return a clear error.
    pub fn handle(&mut self, cmd: PluginCommand) -> SessionUpdate {
        let mut channel = None;
        let renderer = match cmd {
            PluginCommand::Noop => vec![],
            PluginCommand::StartRemoting { self_uin, sdk_version, user_path } => {
                if self.self_uin.as_deref() != Some(self_uin.as_str()) {
                    self.clear_session();
                }
                self.self_uin = Some(self_uin);
                self.sdk_version = Some(sdk_version);
                self.user_path = Some(user_path);
                vec![]
            }
            PluginCommand::SetDebugInfo(text) => {
                let _ = text;
                vec![]
            }
            PluginCommand::StartRemotingClient { peer_uin } => {
                self.clear_session();
                self.channels.set_peer(peer_uin.parse().ok());
                self.mode = Some(Mode::Client);
                self.peer_uin = Some(peer_uin);
                vec![RendererEvent::Error(
                    "native Rust prototype: remote transport not implemented yet".into(),
                )]
            }
            PluginCommand::StartRemotingHost { peer_uin } => {
                self.clear_session();
                self.channels.set_peer(peer_uin.parse().ok());
                self.mode = Some(Mode::Host);
                self.peer_uin = Some(peer_uin);
                vec![RendererEvent::Error(
                    "native Rust prototype: remote transport not implemented yet".into(),
                )]
            }
            PluginCommand::StopRemoting => {
                self.clear_session();
                vec![]
            }
            PluginCommand::IncomingBufferFromNt { action_type, action, payload, .. } => {
                if let Ok(action) = parse_nt_action(action_type, action, &payload) {
                    channel = self.channels.receive(action);
                    if matches!(channel.as_ref(), Some(ChannelEvent::Disconnected(_))) {
                        self.clear_session();
                    }
                }
                vec![]
            }
            PluginCommand::ControlAudio { input, paused } => {
                if input { self.audio_input_paused = paused; } else { self.audio_output_paused = paused; }
                vec![]
            }
            PluginCommand::SelectScreen { display_id } => {
                self.screen_id = Some(display_id);
                vec![]
            }
            PluginCommand::SetVideoMode { mode } => {
                self.video_mode = Some(mode);
                vec![]
            }
            PluginCommand::SetHostTargetBitrateOverride { kbps } => {
                self.bitrate_kbps = Some(kbps);
                vec![]
            }
        };
        SessionUpdate { renderer, channel }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_client_sets_mode_and_peer() {
        let mut s = SessionState::default();
        let ev = s.handle(PluginCommand::StartRemotingClient { peer_uin: "123".into() });
        assert_eq!(s.mode, Some(Mode::Client));
        assert_eq!(s.peer_uin.as_deref(), Some("123"));
        assert_eq!(ev.renderer.len(), 1);
        assert!(matches!(ev.renderer[0], RendererEvent::Error(_)));
    }

    #[test]
    fn stop_clears_peer_but_keeps_self_info() {
        let mut s = SessionState::default();
        s.handle(PluginCommand::StartRemoting {
            self_uin: "10001".into(),
            sdk_version: "9.9.38".into(),
            user_path: "C:/x".into(),
        });
        s.handle(PluginCommand::StartRemotingHost { peer_uin: "20002".into() });
        assert_eq!(s.mode, Some(Mode::Host));
        s.handle(PluginCommand::StopRemoting);
        assert_eq!(s.mode, None);
        assert_eq!(s.peer_uin, None);
        assert_eq!(s.self_uin.as_deref(), Some("10001"));
    }

    #[test]
    fn settings_update() {
        let mut s = SessionState::default();
        s.handle(PluginCommand::ControlAudio { input: true, paused: true });
        s.handle(PluginCommand::ControlAudio { input: false, paused: false });
        s.handle(PluginCommand::SelectScreen { display_id: "0".into() });
        s.handle(PluginCommand::SetVideoMode { mode: 2 });
        s.handle(PluginCommand::SetHostTargetBitrateOverride { kbps: 4000 });
        assert!(s.audio_input_paused);
        assert!(!s.audio_output_paused);
        assert_eq!(s.screen_id.as_deref(), Some("0"));
        assert_eq!(s.video_mode, Some(2));
        assert_eq!(s.bitrate_kbps, Some(4000));
    }
}
