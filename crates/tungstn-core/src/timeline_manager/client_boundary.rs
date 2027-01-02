use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::WarmRoomIntentResult;

use crate::{error::Result, room::RoomHandle};

use super::{TimelineManager, TimelineOpen, TimelineOpenReservation, TimelineOpenWarmContext};

impl TimelineOpenReservation {
    fn validate_account(&self, room: &RoomHandle) -> Result<()> {
        if self.inner.key().client_id() != room.client_id.as_str() {
            return Err(crate::error::CoreError::msg(
                "Timeline reservation does not match the requested account",
            ));
        }
        Ok(())
    }
}

impl TimelineManager {
    /// Open a live timeline from a previously allocated reservation.
    pub async fn open_reserved_timeline(
        &self,
        reservation: TimelineOpenReservation,
        room: RoomHandle,
    ) -> Result<TimelineOpen> {
        self.open_reserved_timeline_with_options(reservation, room, false)
            .await
    }

    /// Open a live timeline from a previously allocated reservation, optionally
    /// bypassing and evicting any warm detached timeline handle.
    pub async fn open_reserved_timeline_with_options(
        &self,
        reservation: TimelineOpenReservation,
        room: RoomHandle,
        force_refresh: bool,
    ) -> Result<TimelineOpen> {
        self.open_reserved_timeline_with_options_and_events(reservation, room, force_refresh, true)
            .await
    }

    /// Open a live timeline from a previously allocated reservation, optionally
    /// bypassing warm-pool reuse and omitting `TimelineOpen::initial_events`
    /// when the caller only consumes `initial_items`.
    pub async fn open_reserved_timeline_with_options_and_events(
        &self,
        reservation: TimelineOpenReservation,
        room: RoomHandle,
        force_refresh: bool,
        include_events: bool,
    ) -> Result<TimelineOpen> {
        self.open_reserved_timeline_with_warm_context(
            reservation,
            room,
            force_refresh,
            include_events,
            TimelineOpenWarmContext::default(),
        )
        .await
    }

    /// Open a live timeline from a previously allocated reservation with
    /// explicit pre-open warming context for structured `warm_hit_tier`
    /// telemetry and space-warming visit accounting.
    pub async fn open_reserved_timeline_with_warm_context(
        &self,
        reservation: TimelineOpenReservation,
        room: RoomHandle,
        force_refresh: bool,
        include_events: bool,
        warm_context: TimelineOpenWarmContext,
    ) -> Result<TimelineOpen> {
        reservation.validate_account(&room)?;
        let own_user_id = room.own_user_id();
        let room = room.matrix_room();
        self.open_reserved_matrix_timeline_with_events(
            reservation,
            room,
            own_user_id,
            force_refresh,
            include_events,
            warm_context,
        )
        .await
    }

    /// Prepare a contiguous live timeline through the retained reading window.
    /// The installed subscription stays authoritative until preparation succeeds.
    pub async fn open_reserved_live_timeline_at(
        &self,
        reservation: TimelineOpenReservation,
        room: RoomHandle,
        anchor_event_id: &str,
    ) -> Result<TimelineOpen> {
        reservation.validate_account(&room)?;
        let own_user_id = room.own_user_id();
        self.open_timeline_with_focus(
            reservation,
            room.matrix_room(),
            own_user_id,
            matrix_sdk_ui::timeline::TimelineFocus::Live {
                hide_threaded_events: true,
            },
            Some(anchor_event_id),
            false,
        )
        .await
    }

    /// Open an event-focused timeline from a previously allocated reservation.
    pub async fn open_reserved_timeline_around_event(
        &self,
        reservation: TimelineOpenReservation,
        room: RoomHandle,
        event_id: &str,
        num_context_events: u16,
    ) -> Result<TimelineOpen> {
        reservation.validate_account(&room)?;
        let own_user_id = room.own_user_id();
        let room = room.matrix_room();
        self.open_reserved_matrix_timeline_around_event(
            reservation,
            room,
            own_user_id,
            event_id,
            num_context_events,
        )
        .await
    }

    /// Best-effort, purely local single-room intent warming for pointer hover/press.
    ///
    /// Never touches `TimelineGenerationRegistry` and performs zero network requests.
    pub async fn warm_room_intent(
        &self,
        client_id: &str,
        room: RoomHandle,
    ) -> WarmRoomIntentResult {
        if room.client_id != client_id {
            return WarmRoomIntentResult::skipped();
        }
        self.warm_matrix_room_intent(client_id, room.matrix_room())
            .await
    }

    /// Proactively pre-build a detached live `Timeline` for space-context Tier 2
    /// warming into the Space-Predictive lane without touching
    /// `TimelineGenerationRegistry`.
    pub async fn prewarm_live_timeline(
        &self,
        client_id: &str,
        room: RoomHandle,
        cancel: CancellationToken,
    ) -> bool {
        if room.client_id != client_id {
            return false;
        }
        self.prewarm_matrix_live_timeline(client_id, room.matrix_room(), cancel)
            .await
    }
}
