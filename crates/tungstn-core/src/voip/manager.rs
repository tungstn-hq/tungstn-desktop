//! VoIP session manager: enforces one active session at a time.
//!
//! `join_room_voice` atomically establishes MatrixRTC membership and the Rust-owned
//! native LiveKit session. Electron receives only non-secret projected state.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::error::{CoreError, Result};
use anyhow::Context;
use matrix_sdk::Client as MatrixClient;
use matrix_sdk::ruma::events::StateEventType;
use parking_lot::RwLock;
use tungstn_ipc_types::{
    RoomListStatus, VoipAudioDeviceInfo, VoipAudioProcessingConfig, VoipAudioSessionConfig,
    VoipE2eeStatus, VoipFocusResolution, VoipJoinResult, VoipScreenShareCapabilities,
    VoipScreenShareConfig, VoipVideoStreamStats, VoipVoiceConnectionStats,
};

use crate::client::ClientManager;
use crate::event_bus::EventBus;
use crate::voip::focus::{
    resolve_authorized_primary_focus, resolve_focus_plan, warm_own_homeserver_focus,
};
use crate::voip::media_ipc::{project_audio_inventory, project_screen_share_capabilities};
use crate::voip::media_session::MediaSessionHandle;
use crate::voip::membership::{
    PendingDelayedLeaveMap, cancel_pending_delayed_leaves, clear_client_pending_delayed_leaves,
    clear_stale_memberships, membership_state_key, new_pending_delayed_leave_map,
};
use crate::voip::room_session::RoomVoiceSession;
use crate::voip::screen_share::probe_native_screen_share_capabilities;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct ClientMaintenanceKey {
    client_id: String,
    user_id: String,
    device_id: String,
}

pub struct VoipManager {
    sessions: RwLock<HashMap<String, Arc<RoomVoiceSession>>>,
    cleanup_completed: RwLock<HashSet<ClientMaintenanceKey>>,
    pending_delayed_leaves: PendingDelayedLeaveMap,
    join_gate: tokio::sync::Mutex<()>,
    events: Arc<EventBus>,
}

async fn ensure_user_can_join_voice(
    room: &matrix_sdk::Room,
    user_id: &matrix_sdk::ruma::UserId,
) -> Result<()> {
    let power_levels = room.power_levels_or_default().await;
    if !power_levels.user_can_send_state(user_id, StateEventType::CallMember) {
        return Err(CoreError::VoipJoinPermissionDenied);
    }
    Ok(())
}

impl VoipManager {
    pub fn new(events: Arc<EventBus>) -> Arc<Self> {
        Arc::new(Self {
            sessions: RwLock::new(HashMap::new()),
            cleanup_completed: RwLock::new(HashSet::new()),
            pending_delayed_leaves: new_pending_delayed_leave_map(),
            join_gate: tokio::sync::Mutex::new(()),
            events,
        })
    }

    /// Run best-effort voice maintenance after the client's room list has
    /// loaded. It shares the join gate so cleanup can never race a new
    /// MatrixRTC membership write.
    pub async fn prepare_client_voice(
        &self,
        clients: &ClientManager,
        client_id: &str,
    ) -> Result<()> {
        let started = std::time::Instant::now();
        let gate_started = std::time::Instant::now();
        let _join_guard = self.join_gate.lock().await;
        tracing::info!(
            client_id,
            elapsed_ms = gate_started.elapsed().as_millis() as u64,
            "voice maintenance serialization gate acquired"
        );

        if !room_list_is_loaded(clients, client_id) {
            tracing::debug!(
                client_id,
                "voice maintenance deferred until room list is loaded"
            );
            return Ok(());
        }

        let client_session = clients.get_client(client_id).context("client not found")?;
        let has_active_session = self
            .sessions
            .read()
            .values()
            .any(|session| session.client_id == client_id);

        if has_active_session {
            tracing::info!(
                client_id,
                "voice maintenance skipped stale membership cleanup for active session"
            );
        } else {
            self.ensure_stale_memberships_cleared(client_id, &client_session.client, true)
                .await?;
        }

        warm_own_homeserver_focus(&client_session.client).await;
        tracing::info!(
            client_id,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "voice maintenance completed"
        );
        Ok(())
    }

    /// Close native media and release the retired account before its store is removed.
    pub async fn retire_client(&self, client_id: &str) {
        let _join_guard = self.join_gate.lock().await;
        let sessions: Vec<_> = self
            .sessions
            .write()
            .extract_if(|_, session| session.client_id == client_id)
            .map(|(_, session)| session)
            .collect();
        for session in sessions {
            session.leave().await;
        }
        self.cleanup_completed
            .write()
            .retain(|key| key.client_id != client_id);
        clear_client_pending_delayed_leaves(&self.pending_delayed_leaves, client_id);
    }

    /// Inspect the LiveKit focus that will be used to join a room voice call
    /// without minting an OpenID token or disturbing any active call.
    pub async fn resolve_room_voice_focus(
        &self,
        clients: &ClientManager,
        client_id: &str,
        room_id: &str,
    ) -> Result<VoipFocusResolution> {
        let client_session = clients.get_client(client_id).context("client not found")?;
        let ruma_room_id = matrix_sdk::ruma::RoomId::parse(room_id).context("invalid room_id")?;
        let room = client_session
            .client
            .get_room(&ruma_room_id)
            .context("room not found")?;
        let user_id = client_session
            .client
            .user_id()
            .context("not logged in")?
            .to_owned();
        let device_id = client_session
            .client
            .device_id()
            .context("no device_id")?
            .to_string();

        ensure_user_can_join_voice(&room, user_id.as_ref()).await?;

        resolve_focus_plan(&client_session.client, &room, user_id.as_ref(), &device_id).await
    }

    /// Join a VoipRoom voice channel.
    ///
    /// Resolves and authorizes the LiveKit focus before leaving any existing
    /// session or minting an OpenID token, then performs the Matrix/SFU
    /// handshake and connects the native LiveKit actor before publishing the
    /// local MatrixRTC membership.
    #[allow(
        clippy::too_many_arguments,
        reason = "mirrors the typed join_room_voice IPC parameters including explicit focus origin approval and local mutes"
    )]
    pub async fn join_room_voice(
        self: &Arc<Self>,
        clients: &ClientManager,
        client_id: &str,
        room_id: &str,
        audio: VoipAudioSessionConfig,
        microphone_transmission_enabled: bool,
        microphone_transmission_revision: u64,
        approved_focus_origin: Option<String>,
        muted_remote_user_ids: Vec<String>,
        muted_remote_capture_audio_user_ids: Vec<String>,
        call_intent: tungstn_ipc_types::RtcCallIntent,
    ) -> Result<VoipJoinResult> {
        let join_started = std::time::Instant::now();
        let gate_started = std::time::Instant::now();
        let _join_guard = self.join_gate.lock().await;
        tracing::info!(
            client_id,
            room_id,
            elapsed_ms = gate_started.elapsed().as_millis() as u64,
            "voice join serialization gate acquired"
        );

        let client_session = clients.get_client(client_id).context("client not found")?;
        let ruma_room_id = matrix_sdk::ruma::RoomId::parse(room_id).context("invalid room_id")?;
        let room = client_session
            .client
            .get_room(&ruma_room_id)
            .context("room not found")?;
        let user_id = client_session
            .client
            .user_id()
            .context("not logged in")?
            .to_owned();
        let device_id = client_session
            .client
            .device_id()
            .context("no device_id")?
            .to_string();

        ensure_user_can_join_voice(&room, user_id.as_ref()).await?;

        let focus_started = std::time::Instant::now();
        let primary_focus = resolve_authorized_primary_focus(
            &client_session.client,
            &room,
            user_id.as_ref(),
            &device_id,
            approved_focus_origin.as_deref(),
        )
        .await?;
        tracing::info!(
            client_id,
            room_id,
            elapsed_ms = focus_started.elapsed().as_millis() as u64,
            "voice join focus authorization completed"
        );

        let leave_started = std::time::Instant::now();
        self.leave_all_sessions().await;
        tracing::info!(
            client_id,
            room_id,
            elapsed_ms = leave_started.elapsed().as_millis() as u64,
            "voice join previous session teardown completed"
        );

        self.ensure_stale_memberships_cleared(
            client_id,
            &client_session.client,
            room_list_is_loaded(clients, client_id),
        )
        .await?;

        let state_key = membership_state_key(user_id.as_ref(), &device_id);
        cancel_pending_delayed_leaves(
            &self.pending_delayed_leaves,
            &client_session.client,
            client_id,
            room_id,
            &state_key,
        )
        .await;

        let client_runtime = clients.runtimes.read().get(client_id).cloned();
        let (session, result) = RoomVoiceSession::connect(
            client_id.to_string(),
            room_id.to_string(),
            client_session.client.clone(),
            client_runtime,
            self.events.clone(),
            audio,
            microphone_transmission_enabled,
            microphone_transmission_revision,
            primary_focus,
            muted_remote_user_ids,
            muted_remote_capture_audio_user_ids,
            call_intent,
            Some(Arc::clone(&self.pending_delayed_leaves)),
        )
        .await?;

        self.register_session(session);
        tracing::info!(
            client_id,
            room_id,
            session_id = %result.session_id,
            elapsed_ms = join_started.elapsed().as_millis() as u64,
            "voice join command completed"
        );
        Ok(result)
    }

    async fn ensure_stale_memberships_cleared(
        &self,
        client_id: &str,
        client: &MatrixClient,
        record_completion: bool,
    ) -> Result<()> {
        let (user_id, device_id) = client_identity(client)?;
        let key = ClientMaintenanceKey {
            client_id: client_id.to_owned(),
            user_id: user_id.clone(),
            device_id: device_id.clone(),
        };
        if self.cleanup_completed.read().contains(&key) {
            tracing::info!(client_id, "voice join stale membership cleanup cache hit");
            return Ok(());
        }

        let cleanup_started = std::time::Instant::now();
        let cleanup_complete =
            clear_stale_memberships(client, &membership_state_key(&user_id, &device_id)).await;
        if cleanup_complete && record_completion {
            self.cleanup_completed.write().insert(key);
        }
        tracing::info!(
            client_id,
            elapsed_ms = cleanup_started.elapsed().as_millis() as u64,
            cleanup_complete,
            completion_recorded = cleanup_complete && record_completion,
            "voice join stale membership cleanup completed"
        );
        Ok(())
    }

    /// Approve an external LiveKit SFU origin for subscribe-only multi-SFU connections
    /// within an active voice session.
    pub async fn approve_room_voice_subscriber_focus(
        &self,
        session_id: &str,
        approved_focus_origin: &str,
    ) -> Result<()> {
        let session = self.session(session_id)?;
        session
            .approve_subscriber_focus_origin(approved_focus_origin)
            .await
    }

    /// Tear down both native media and MatrixRTC membership for a session.
    pub async fn leave_call(&self, session_id: &str) -> Result<()> {
        let _join_guard = self.join_gate.lock().await;
        let session = self
            .sessions
            .write()
            .remove(session_id)
            .context("session not found")?;
        session.leave().await;
        Ok(())
    }

    pub fn get_room_voice_e2ee_status(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<VoipE2eeStatus> {
        let sessions = self.sessions.read();
        sessions
            .values()
            .find(|session| session.client_id == client_id && session.room_id == room_id)
            .map(|session| session.e2ee_status())
            .context("session not found")
            .map_err(Into::into)
    }

    fn session_for_room(&self, client_id: &str, room_id: &str) -> Result<Arc<RoomVoiceSession>> {
        let sessions = self.sessions.read();
        sessions
            .values()
            .find(|session| session.client_id == client_id && session.room_id == room_id)
            .cloned()
            .ok_or_else(|| crate::error::CoreError::msg("No active voice session for this room"))
    }

    /// Publish an MSC4577 soundboard play trigger on the active room voice session.
    pub async fn trigger_room_voice_soundboard(
        &self,
        clients: &ClientManager,
        client_id: &str,
        room_id: &str,
        request: tungstn_ipc_types::SoundboardTriggerRequest,
    ) -> Result<tungstn_ipc_types::SoundboardTriggerResult> {
        let session = self.session_for_room(client_id, room_id)?;
        session
            .trigger_soundboard_with_builtin_resolver(request, |builtin_mxc| async move {
                clients
                    .resolve_or_upload_builtin_soundboard_mxc(client_id, &builtin_mxc)
                    .await
            })
            .await
    }

    /// Publish a Tungstn soundboard stop signal on the active room voice session.
    pub async fn stop_room_voice_soundboard(
        &self,
        client_id: &str,
        room_id: &str,
        play_id: Option<String>,
        all: bool,
    ) -> Result<tungstn_ipc_types::SoundboardStopResult> {
        let session = self.session_for_room(client_id, room_id)?;
        session.stop_soundboard(play_id, all).await
    }

    pub fn native_voice_audio_devices(&self) -> Result<Vec<VoipAudioDeviceInfo>> {
        let inventory = MediaSessionHandle::audio_devices().map_err(|error| {
            crate::error::CoreError::msg(format!("native audio enumeration failed: {error}"))
        })?;
        Ok(project_audio_inventory(&inventory))
    }

    pub async fn set_room_voice_microphone_muted(
        &self,
        session_id: &str,
        muted: bool,
    ) -> Result<()> {
        self.session(session_id)?.set_microphone_muted(muted).await
    }

    pub async fn set_room_voice_microphone_transmission_enabled(
        &self,
        session_id: &str,
        enabled: bool,
        revision: u64,
    ) -> Result<()> {
        self.session(session_id)?
            .set_microphone_transmission_enabled(enabled, revision)
            .await
    }

    pub async fn set_room_voice_deafened(&self, session_id: &str, deafened: bool) -> Result<()> {
        self.session(session_id)?.set_deafened(deafened).await
    }

    pub async fn set_room_voice_remote_participant_muted(
        &self,
        session_id: &str,
        user_id: String,
        muted: bool,
    ) -> Result<()> {
        self.session(session_id)?
            .set_remote_participant_muted(user_id, muted)
            .await
    }

    pub async fn set_room_voice_remote_capture_audio_muted(
        &self,
        session_id: &str,
        user_id: String,
        muted: bool,
    ) -> Result<()> {
        self.session(session_id)?
            .set_remote_capture_audio_muted(user_id, muted)
            .await
    }

    pub async fn set_room_voice_remote_video_watched(
        &self,
        session_id: &str,
        participant_identity: String,
        track_sid: String,
        watched: bool,
    ) -> Result<()> {
        self.session(session_id)?
            .set_remote_video_watched(participant_identity, track_sid, watched)
            .await
    }

    pub async fn room_voice_video_stats(
        &self,
        session_id: &str,
        participant_identity: String,
        track_sid: String,
    ) -> Result<Option<VoipVideoStreamStats>> {
        self.session(session_id)?
            .video_stats(participant_identity, track_sid)
            .await
    }

    pub async fn room_voice_connection_stats(
        &self,
        session_id: &str,
    ) -> Result<VoipVoiceConnectionStats> {
        self.session(session_id)?.connection_stats().await
    }

    pub async fn switch_room_voice_input_device(
        &self,
        session_id: &str,
        device_id: Option<&str>,
    ) -> Result<()> {
        self.session(session_id)?
            .switch_input_device(device_id)
            .await
    }

    pub async fn switch_room_voice_output_device(
        &self,
        session_id: &str,
        device_id: Option<&str>,
    ) -> Result<()> {
        self.session(session_id)?
            .switch_output_device(device_id)
            .await
    }

    pub async fn set_room_voice_audio_processing(
        &self,
        session_id: &str,
        config: VoipAudioProcessingConfig,
    ) -> Result<()> {
        self.session(session_id)?.set_audio_processing(config).await
    }

    pub async fn start_room_voice_screen_share(
        &self,
        session_id: &str,
        config: VoipScreenShareConfig,
    ) -> Result<()> {
        self.session(session_id)?.start_screen_share(config).await
    }

    pub async fn native_screen_audio_candidates(
        &self,
        session_id: &str,
    ) -> Result<Vec<tungstn_ipc_types::VoipScreenAudioCandidate>> {
        self.session(session_id)?.screen_audio_candidates().await
    }

    pub async fn native_screen_share_capabilities(&self) -> Result<VoipScreenShareCapabilities> {
        probe_native_screen_share_capabilities()
            .await
            .map(project_screen_share_capabilities)
            .map_err(|error| CoreError::msg(error.to_string()))
    }

    pub async fn stop_room_voice_screen_share(&self, session_id: &str) -> Result<()> {
        self.session(session_id)?.stop_screen_share().await
    }

    pub async fn set_room_voice_screen_share_preview_enabled(
        &self,
        session_id: &str,
        enabled: bool,
    ) -> Result<()> {
        self.session(session_id)?
            .set_screen_share_preview_enabled(enabled)
            .await
    }

    fn session(&self, session_id: &str) -> Result<Arc<RoomVoiceSession>> {
        self.sessions
            .read()
            .get(session_id)
            .cloned()
            .context("session not found")
            .map_err(Into::into)
    }

    fn register_session(self: &Arc<Self>, session: Arc<RoomVoiceSession>) {
        self.sessions
            .write()
            .insert(session.session_id.clone(), session.clone());

        // Rust owns the call lifetime, including when no renderer is listening.
        // Reuse the serialized leave path so an old connection ending cannot
        // clear the membership of a replacement call.
        let manager = Arc::downgrade(self);
        tokio::spawn(async move {
            session.wait_for_media_end().await;
            let session_id = session.session_id.clone();
            drop(session);
            if let Some(manager) = manager.upgrade() {
                // An explicit leave or a new join may already have removed it.
                let _ = manager.leave_call(&session_id).await;
            }
        });
    }

    async fn leave_all_sessions(&self) {
        let started = std::time::Instant::now();
        let sessions: Vec<Arc<RoomVoiceSession>> =
            self.sessions.write().drain().map(|(_, v)| v).collect();
        let session_count = sessions.len();
        for s in sessions {
            s.leave().await;
        }
        tracing::info!(
            session_count,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "voice join leave-all-sessions completed"
        );
    }
}

fn client_identity(client: &MatrixClient) -> Result<(String, String)> {
    let user_id = client.user_id().context("not logged in")?.to_string();
    let device_id = client.device_id().context("no device_id")?.to_string();
    Ok((user_id, device_id))
}

fn room_list_is_loaded(clients: &ClientManager, client_id: &str) -> bool {
    clients
        .client_sync_status(client_id)
        .map(|status| matches!(status.room_list, RoomListStatus::Loaded { .. }))
        .unwrap_or(false)
}

#[cfg(test)]
#[path = "session_lifecycle_tests.rs"]
mod session_lifecycle_tests;

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use super::{ClientMaintenanceKey, VoipManager};
    use crate::event_bus::EventBus;

    #[test]
    fn maintenance_completion_is_scoped_to_client_user_and_device() {
        let first = ClientMaintenanceKey {
            client_id: "client".to_owned(),
            user_id: "@alice:example.org".to_owned(),
            device_id: "A".to_owned(),
        };
        let different_device = ClientMaintenanceKey {
            device_id: "B".to_owned(),
            ..first.clone()
        };

        assert_ne!(first, different_device);
    }

    #[tokio::test]
    async fn voice_maintenance_and_joins_share_one_serialization_gate() {
        let manager = VoipManager::new(Arc::new(EventBus::new()));
        let guard = manager.join_gate.lock().await;
        let waiting_manager = manager.clone();
        let waiter = tokio::spawn(async move {
            let _guard = waiting_manager.join_gate.lock().await;
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!waiter.is_finished());
        drop(guard);

        tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("serialization gate is released")
            .expect("gate waiter does not panic");
    }

    #[tokio::test]
    async fn explicit_leave_uses_the_session_serialization_gate() {
        let manager = VoipManager::new(Arc::new(EventBus::new()));
        let guard = manager.join_gate.lock().await;
        let leaving_manager = manager.clone();
        let leave = tokio::spawn(async move { leaving_manager.leave_call("missing").await });

        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!leave.is_finished());
        drop(guard);

        let result = tokio::time::timeout(Duration::from_secs(1), leave)
            .await
            .expect("leave acquires the released serialization gate")
            .expect("leave task does not panic");
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn logout_invalidation_forgets_only_the_target_client() {
        use crate::voip::membership::{
            DelayedEventProtocol, ScheduledDelayedLeave, record_pending_delayed_leave,
        };

        let manager = VoipManager::new(Arc::new(EventBus::new()));
        for client_id in ["target", "other"] {
            manager
                .cleanup_completed
                .write()
                .insert(ClientMaintenanceKey {
                    client_id: client_id.to_owned(),
                    user_id: "@alice:example.org".to_owned(),
                    device_id: "DEVICE".to_owned(),
                });
            record_pending_delayed_leave(
                &manager.pending_delayed_leaves,
                client_id,
                "!room:example.org",
                "_@alice:example.org_DEVICE_m.call",
                ScheduledDelayedLeave {
                    delay_id: format!("delay-{client_id}"),
                    protocol: DelayedEventProtocol::V2,
                },
            );
        }

        manager.retire_client("target").await;

        let completed = manager.cleanup_completed.read();
        assert!(!completed.iter().any(|key| key.client_id == "target"));
        assert!(completed.iter().any(|key| key.client_id == "other"));

        let pending = manager.pending_delayed_leaves.read();
        assert!(!pending.keys().any(|(cid, _, _)| cid == "target"));
        assert!(pending.keys().any(|(cid, _, _)| cid == "other"));
    }
}
