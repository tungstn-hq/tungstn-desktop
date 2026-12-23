use std::time::Instant;

use matrix_sdk::{
    Client as MatrixClient,
    ruma::{
        OwnedRoomId, UInt,
        api::client::{filter::RoomEventFilter, search::search_events::v3 as search_events},
        events::room::message::Relation,
        events::{AnyMessageLikeEvent, AnyTimelineEvent},
        uint,
    },
};

use super::{
    SearchContextEvent, SearchResult, SearchResultSource,
    logging::{core_error_class, core_error_code, core_error_kind, elapsed_ms, preview_body},
    message_content::searchable_message_body,
};
use crate::error::{CoreError, Result};

pub(super) struct ServerSearchPageRequest<'a> {
    pub(super) query: &'a str,
    pub(super) rooms: &'a [String],
    pub(super) limit: usize,
    pub(super) next_batch: Option<String>,
}

#[derive(Debug)]
pub(super) struct ServerSearchPage {
    pub(super) results: Vec<SearchResult>,
    pub(super) next_batch: Option<String>,
    pub(super) estimated_total: Option<u64>,
}

pub(super) async fn query_server_page(
    matrix_client: MatrixClient,
    request: ServerSearchPageRequest<'_>,
) -> Result<ServerSearchPage> {
    let ServerSearchPageRequest {
        query,
        rooms,
        limit,
        next_batch,
    } = request;
    let started = Instant::now();
    let is_continuation = next_batch.is_some();
    if rooms.is_empty() {
        let page = ServerSearchPage {
            results: Vec::new(),
            next_batch: None,
            estimated_total: Some(0),
        };
        tracing::debug!(
            route = "server",
            room_count = 0,
            query_len = query.chars().count(),
            limit,
            is_continuation,
            result_count = 0,
            has_more = false,
            estimated_total = ?page.estimated_total,
            duration_ms = elapsed_ms(started),
            "Server search page skipped"
        );
        return Ok(page);
    }

    let mut criteria = search_events::Criteria::new(query.to_owned());
    criteria.keys = Some(vec![search_events::SearchKeys::ContentBody]);
    criteria.order_by = Some(search_events::OrderBy::Recent);
    let mut event_context = search_events::EventContext::new();
    event_context.before_limit = uint!(1);
    event_context.after_limit = uint!(1);
    event_context.include_profile = true;
    criteria.event_context = event_context;

    let mut filter = RoomEventFilter::default();
    filter.limit = Some(uint_from_usize(limit));
    filter.rooms = Some(parse_room_ids(rooms)?);
    filter.types = Some(vec!["m.room.message".to_owned()]);
    criteria.filter = filter;

    let mut categories = search_events::Categories::new();
    categories.room_events = Some(criteria);
    let mut request = search_events::Request::new(categories);
    request.next_batch = next_batch;

    let response = match matrix_client.send(request).await {
        Ok(response) => response,
        Err(error) => {
            let error = CoreError::from(error);
            tracing::warn!(
                route = "server",
                room_count = rooms.len(),
                query_len = query.chars().count(),
                limit,
                is_continuation,
                duration_ms = elapsed_ms(started),
                error_class = core_error_class(&error),
                error_kind = core_error_kind(&error),
                error_code = core_error_code(&error),
                "Server search page failed"
            );
            return Err(error);
        }
    };
    let room_events = response.search_categories.room_events;
    let results = room_events
        .results
        .iter()
        .filter_map(server_search_result)
        .collect();

    let page = ServerSearchPage {
        results,
        next_batch: room_events.next_batch,
        estimated_total: room_events.count.map(u64::from),
    };
    tracing::debug!(
        route = "server",
        room_count = rooms.len(),
        query_len = query.chars().count(),
        limit,
        is_continuation,
        result_count = page.results.len(),
        has_more = page.next_batch.is_some(),
        estimated_total = ?page.estimated_total,
        duration_ms = elapsed_ms(started),
        "Server search page completed"
    );
    Ok(page)
}

fn parse_room_ids(room_ids: &[String]) -> Result<Vec<OwnedRoomId>> {
    room_ids
        .iter()
        .map(|room_id| Ok(room_id.parse::<OwnedRoomId>()?))
        .collect()
}

fn uint_from_usize(value: usize) -> UInt {
    UInt::new(value as u64).unwrap_or(UInt::MAX)
}

fn server_search_result(result: &search_events::SearchResult) -> Option<SearchResult> {
    let event = result.result.as_ref()?.deserialize().ok()?;
    let (body, _) = searchable_timeline_event_body(&event)?;
    let profile = result.context.profile_info.get(event.sender());

    Some(SearchResult {
        event_id: event.event_id().to_string(),
        room_id: event.room_id().to_string(),
        sender_id: event.sender().to_string(),
        sender_display_name: profile.and_then(|profile| profile.displayname.clone()),
        sender_avatar_url: profile
            .and_then(|profile| profile.avatar_url.as_ref())
            .map(ToString::to_string),
        timestamp: event.origin_server_ts().0.into(),
        body_preview: preview_body(&body),
        rank: result.rank,
        source: SearchResultSource::Server,
        context_before: result
            .context
            .events_before
            .iter()
            .filter_map(server_context_event)
            .collect(),
        context_after: result
            .context
            .events_after
            .iter()
            .filter_map(server_context_event)
            .collect(),
        context_partial: false,
    })
}

fn server_context_event(
    raw_event: &matrix_sdk::ruma::serde::Raw<AnyTimelineEvent>,
) -> Option<SearchContextEvent> {
    let event = raw_event.deserialize().ok()?;
    let (body, _) = searchable_timeline_event_body(&event)?;
    Some(SearchContextEvent {
        event_id: event.event_id().to_string(),
        sender_id: event.sender().to_string(),
        timestamp: event.origin_server_ts().0.into(),
        body_preview: preview_body(&body),
    })
}

fn searchable_timeline_event_body(event: &AnyTimelineEvent) -> Option<(String, String)> {
    match event {
        AnyTimelineEvent::MessageLike(AnyMessageLikeEvent::RoomMessage(message)) => {
            let original = message.as_original()?;
            if matches!(original.content.relates_to, Some(Relation::Replacement(_))) {
                return None;
            }
            searchable_message_body(&original.content.msgtype)
        }
        _ => None,
    }
}

#[cfg(test)]
mod server_tests;
