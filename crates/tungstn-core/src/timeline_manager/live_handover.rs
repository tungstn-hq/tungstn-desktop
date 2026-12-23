//! Prepare the live replacement before transferring generation authority.
use matrix_sdk::ruma::OwnedEventId;
use matrix_sdk_ui::timeline::Timeline;

use super::{generation_registry::TimelineGenerationReservation, session::TimelineSession};
use crate::error::{CoreError, Result};

pub(super) async fn prepare_live_anchor(
    timeline: &Timeline,
    anchor: &str,
    reservation: &TimelineGenerationReservation<TimelineSession>,
) -> Result<()> {
    let anchor: OwnedEventId = anchor.parse()?;
    let mut hit_start = false;
    loop {
        if !reservation.is_current() {
            return Err(CoreError::msg("Timeline open was superseded"));
        }
        // `item_by_event_id` searches the full SDK cache, while `subscribe`
        // exposes a lazily paginated window (initially only the recent tail).
        // A cached anchor must be revealed through SDK pagination before this
        // candidate can replace the installed history subscription.
        let (items, _stream) = timeline.subscribe().await;
        if items.iter().any(|item| {
            item.as_event()
                .and_then(|event| event.event_id())
                .is_some_and(|event_id| event_id == anchor)
        }) {
            return Ok(());
        }
        if hit_start {
            return Err(CoreError::msg(
                "Reading window is unavailable in the live timeline",
            ));
        }
        // Live pagination in the pinned SDK acknowledges projection completion
        // (unlike focused pagination). These snapshots belong only to a pending
        // candidate; the installed mirror keeps its exact subscription stream.
        hit_start = timeline.paginate_backwards(100).await?;
    }
}
