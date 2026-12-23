use crate::{
    error::Result,
    room::{Timeline, members},
    timeline::{TimelineEventData, convert_timeline_event},
};

/// Hydrate sparse search hits through the SDK's cache-first room event lookup.
pub async fn hydrate_search_results(
    timeline: &Timeline,
    event_ids: Vec<String>,
) -> Result<Vec<TimelineEventData>> {
    let mut events = Vec::with_capacity(event_ids.len());
    for id_str in &event_ids {
        let event_id: matrix_sdk::ruma::OwnedEventId = match id_str.parse() {
            Ok(event_id) => event_id,
            Err(error) => {
                tracing::warn!("Invalid event id {id_str}: {error}");
                continue;
            }
        };
        match timeline.room.load_or_fetch_event(&event_id, None).await {
            Ok(event) => {
                if let Some(data) = convert_timeline_event(&event) {
                    events.push(data);
                }
            }
            Err(error) => {
                tracing::warn!("Failed to fetch event {id_str}: {error:#}");
            }
        }
    }

    if !events.is_empty() {
        let member_map = members::build_member_map_for_room(&timeline.room).await;
        super::indexing::enrich_search_events_with_members(&mut events, &member_map);
    }

    Ok(events)
}

#[cfg(test)]
mod hydration_tests;
