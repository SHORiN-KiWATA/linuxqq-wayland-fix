//! Native Linux QQ remote-assist protocol layer.
//!
//! Reverse-engineered from Windows QQ `qremoting_sdk.dll` (9.9.38-55173).
//! The first milestone models the dictionary protocol between QQ's renderer
//! (JavaScript) and the `application/x-ppapi-remoteSDK` plugin.

pub mod protocol;

pub mod nt_channel;
pub mod ppapi;
pub mod session;
pub mod video_decode;
