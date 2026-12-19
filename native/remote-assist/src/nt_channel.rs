//! Routes QQ NT's named long connections for one accepted remote-assist session.
//!
//! The control buffers are opaque here. Media signaling runs above this layer,
//! and QQ continues to own the connection to the other account.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::protocol::{
    outgoing_nt_buffer_event, outgoing_nt_open_channel_event, NtAction, RendererEvent, MAX_NT_PAYLOAD,
};

const MAX_CHANNELS: usize = 32;
const CONNECTION_ESTABLISHED: u32 = 1;
const CONNECTION_BROKE: u32 = 4;
static NEXT_ATTEMPT: AtomicU64 = AtomicU64::new(1);

/// Identifies a channel within one attempt, even if QQ reuses a session number.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Channel {
    attempt: u64,
    session_id: u32,
    name: String,
}

impl Channel {
    pub fn session_id(&self) -> u32 {
        self.session_id
    }

    pub fn name(&self) -> &str {
        &self.name
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ChannelEvent {
    Bound { channel: Channel, ready: bool },
    Ready(Channel),
    Packet { channel: Channel, bytes: Vec<u8> },
    Disconnected(Channel),
}

struct Route {
    channel: Channel,
    ready: bool,
}

#[derive(Default)]
pub struct NtChannels {
    attempt: u64,
    peer: Option<u64>,
    routes: BTreeMap<u32, Route>,
    // The connection notification may reach the renderer before the backfill.
    pending_ready: BTreeMap<u32, u64>,
}

impl NtChannels {
    pub fn set_peer(&mut self, peer: Option<u64>) {
        self.attempt = NEXT_ATTEMPT.fetch_add(1, Ordering::Relaxed);
        self.peer = peer.filter(|peer| *peer != 0);
        self.routes.clear();
        self.pending_ready.clear();
    }

    /// Creates QQ's renderer request for the channel name chosen by the transport.
    pub fn request_channel(
        &self,
        self_uin: u64,
        name: &str,
    ) -> Result<RendererEvent, &'static str> {
        let peer = self.peer.ok_or("No peer has been selected for the session")?;
        // Reserve space for the protobuf tags, both UINs and the name length.
        if self_uin == 0 || name.is_empty() || name.len() > (MAX_NT_PAYLOAD / 4) * 3 - 40 {
            return Err("Invalid QQ channel request");
        }
        Ok(outgoing_nt_open_channel_event(self_uin, peer, name))
    }

    pub fn receive(&mut self, action: NtAction) -> Option<ChannelEvent> {
        let peer = self.peer?;
        match action {
            NtAction::SessionIdBackfill { peer_uin, session_id, channel_name }
                if peer_uin == peer => self.bind(session_id, channel_name, peer),
            NtAction::LongCnnEvent { session_id, event_code, peer_uin }
                if peer_uin == 0 || peer_uin == peer => {
                self.connection_event(session_id, event_code, peer_uin)
            }
            NtAction::Base64Buffer { session_id, bytes } => {
                // QQ's native SDK routes this by the backfill mapping. The
                // connected notification is separate from control signaling.
                let route = self.routes.get(&session_id)?;
                Some(ChannelEvent::Packet { channel: route.channel.clone(), bytes })
            }
            _ => None,
        }
    }

    fn bind(&mut self, id: u32, name: String, peer: u64) -> Option<ChannelEvent> {
        if id == 0 || name.is_empty() || self.routes.len() >= MAX_CHANNELS ||
            self.routes.contains_key(&id) || self.routes.values().any(|route| route.channel.name == name) {
            return None;
        }
        let channel = Channel { attempt: self.attempt, session_id: id, name };
        let ready = self.pending_ready.remove(&id).is_some_and(|uin| uin == 0 || uin == peer);
        self.routes.insert(id, Route { channel: channel.clone(), ready });
        Some(ChannelEvent::Bound { channel, ready })
    }

    fn connection_event(&mut self, id: u32, code: u32, peer: u64) -> Option<ChannelEvent> {
        match code {
            CONNECTION_ESTABLISHED => {
                if let Some(route) = self.routes.get_mut(&id) {
                    if !std::mem::replace(&mut route.ready, true) {
                        return Some(ChannelEvent::Ready(route.channel.clone()));
                    }
                } else if id != 0 && self.pending_ready.len() < MAX_CHANNELS {
                    self.pending_ready.insert(id, peer);
                }
                None
            }
            CONNECTION_BROKE => {
                self.pending_ready.remove(&id);
                let removed = self.routes.remove(&id)?;
                Some(ChannelEvent::Disconnected(removed.channel))
            }
            _ => None,
        }
    }

    /// Produces the renderer message that QQ forwards to NT for this channel.
    /// A worker cannot reuse an endpoint after the session has been replaced.
    pub fn send(&self, channel: &Channel, bytes: &[u8]) -> Result<RendererEvent, &'static str> {
        let route = self.routes.get(&channel.session_id)
            .filter(|route| route.channel == *channel)
            .ok_or("QQ control channel is closed or belongs to a different session")?;
        if bytes.len() > (MAX_NT_PAYLOAD / 4) * 3 {
            return Err("QQ control packet exceeds the size limit");
        }
        Ok(outgoing_nt_buffer_event(route.channel.session_id as i32, bytes))
    }
}
