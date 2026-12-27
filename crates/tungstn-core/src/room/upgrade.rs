//! Post-upgrade parent space child migration.
//!
//! When a joined room is upgraded (including to a domainless Matrix v12 room ID),
//! any joined parent spaces where the upgrading user can send `m.space.child` state
//! events are updated best-effort so other space members immediately discover the
//! replacement room instead of landing on the tombstoned predecessor.

use matrix_sdk::{
    Client,
    deserialized_responses::SyncOrStrippedState,
    ruma::{
        OwnedServerName, RoomId, ServerName,
        events::{StateEventType, SyncStateEvent, space::child::SpaceChildEventContent},
    },
};
use serde_json::json;

const SPACE_CHILD_EVENT_TYPE: &str = "m.space.child";

fn push_unique_server(via: &mut Vec<OwnedServerName>, server: OwnedServerName) {
    if !via.iter().any(|existing| existing == &server) {
        via.push(server);
    }
}

pub(crate) fn build_replacement_via(
    own_server: &ServerName,
    replacement_room_id: &RoomId,
    existing_via: &[OwnedServerName],
) -> Vec<OwnedServerName> {
    let mut via = Vec::with_capacity(existing_via.len() + 2);
    push_unique_server(&mut via, own_server.to_owned());
    if let Some(replacement_server) = replacement_room_id.server_name() {
        push_unique_server(&mut via, replacement_server.to_owned());
    }
    for server in existing_via {
        push_unique_server(&mut via, server.clone());
    }
    via
}

pub(crate) fn build_replacement_child_content(
    existing: &SpaceChildEventContent,
    own_server: &ServerName,
    replacement_room_id: &RoomId,
) -> SpaceChildEventContent {
    let mut next = SpaceChildEventContent::new(build_replacement_via(
        own_server,
        replacement_room_id,
        &existing.via,
    ));
    next.order.clone_from(&existing.order);
    next.suggested = existing.suggested;
    next
}

/// Best-effort migration of `m.space.child` pointers across joined parent spaces.
///
/// Errors are logged and never propagated because the Matrix room upgrade itself
/// has already succeeded on the homeserver.
pub(crate) async fn migrate_parent_space_children(
    client: &Client,
    old_room_id: &RoomId,
    replacement_room_id: &RoomId,
) {
    if old_room_id == replacement_room_id {
        return;
    }

    for space in client.joined_rooms() {
        if !space.is_space()
            || space.room_id() == old_room_id
            || space.room_id() == replacement_room_id
            || space.successor_room().is_some()
        {
            continue;
        }

        let events = match space
            .get_state_events_static::<SpaceChildEventContent>()
            .await
        {
            Ok(events) => events,
            Err(error) => {
                tracing::warn!(
                    space_id = %space.room_id(),
                    old_room_id = %old_room_id,
                    %error,
                    "Failed to read space children while migrating upgraded room"
                );
                continue;
            }
        };

        let mut old_child_content: Option<SpaceChildEventContent> = None;
        let mut replacement_already_active = false;

        for raw in events {
            let Ok(SyncOrStrippedState::Sync(SyncStateEvent::Original(event))) = raw.deserialize()
            else {
                continue;
            };
            if event.content.via.is_empty() {
                continue;
            }
            if event.state_key == old_room_id {
                old_child_content = Some(event.content);
            } else if event.state_key == replacement_room_id {
                replacement_already_active = true;
            }
        }

        let Some(existing_old_content) = old_child_content else {
            continue;
        };

        let power_levels = space.power_levels_or_default().await;
        if !power_levels.user_can_send_state(space.own_user_id(), StateEventType::SpaceChild) {
            tracing::debug!(
                space_id = %space.room_id(),
                old_room_id = %old_room_id,
                replacement_room_id = %replacement_room_id,
                "Skipping parent space child migration due to insufficient power level"
            );
            continue;
        }

        if !replacement_already_active {
            let next_content = build_replacement_child_content(
                &existing_old_content,
                space.own_user_id().server_name(),
                replacement_room_id,
            );
            if let Err(error) = space
                .send_state_event_for_key(replacement_room_id, next_content)
                .await
            {
                tracing::warn!(
                    space_id = %space.room_id(),
                    old_room_id = %old_room_id,
                    replacement_room_id = %replacement_room_id,
                    %error,
                    "Failed to add upgraded room to parent space; keeping existing space child"
                );
                continue;
            }
        }

        if let Err(error) = space
            .send_state_event_raw(SPACE_CHILD_EVENT_TYPE, old_room_id.as_str(), json!({}))
            .await
        {
            tracing::warn!(
                space_id = %space.room_id(),
                old_room_id = %old_room_id,
                replacement_room_id = %replacement_room_id,
                %error,
                "Added upgraded room to parent space, but failed to clear old space child"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use matrix_sdk::ruma::{
        OwnedSpaceChildOrder, RoomVersionId,
        events::{
            AnySyncStateEvent, StateEventType,
            room::{
                power_levels::RoomPowerLevelsEventContent, tombstone::RoomTombstoneEventContent,
            },
            space::child::SpaceChildEventContent,
        },
        owned_server_name, room_id,
        room_version_rules::AuthorizationRules,
        serde::Raw,
        server_name, user_id,
    };
    use matrix_sdk::test_utils::mocks::MatrixMockServer;
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use wiremock::{
        Mock, Request, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use super::{
        build_replacement_child_content, build_replacement_via, migrate_parent_space_children,
    };

    #[test]
    fn build_replacement_via_prioritizes_own_server_for_v12_and_deduplicates() {
        let v12_id = room_id!("!NFPL0mVlCq5Y96yONCwKEkV2FjX1S9oJblKhWLEvGc4");
        let existing = vec![
            owned_server_name!("remote.org"),
            owned_server_name!("matrix.tungstn.io"),
            owned_server_name!("remote.org"),
        ];
        let v12_via = build_replacement_via(server_name!("matrix.tungstn.io"), v12_id, &existing);
        assert_eq!(
            v12_via,
            vec![
                owned_server_name!("matrix.tungstn.io"),
                owned_server_name!("remote.org"),
            ]
        );

        let v10_id = room_id!("!replacement:other.org");
        let v10_via = build_replacement_via(server_name!("matrix.tungstn.io"), v10_id, &existing);
        assert_eq!(
            v10_via,
            vec![
                owned_server_name!("matrix.tungstn.io"),
                owned_server_name!("other.org"),
                owned_server_name!("remote.org"),
            ]
        );
    }

    #[test]
    fn build_replacement_child_content_preserves_order_and_suggested() {
        let mut existing = SpaceChildEventContent::new(vec![owned_server_name!("remote.org")]);
        existing.order = Some(OwnedSpaceChildOrder::try_from("001").expect("valid order"));
        existing.suggested = true;

        let replacement = room_id!("!NFPL0mVlCq5Y96yONCwKEkV2FjX1S9oJblKhWLEvGc4");
        let migrated = build_replacement_child_content(
            &existing,
            server_name!("matrix.tungstn.io"),
            replacement,
        );

        assert_eq!(migrated.order, existing.order);
        assert!(migrated.suggested);
        assert_eq!(
            migrated.via,
            vec![
                owned_server_name!("matrix.tungstn.io"),
                owned_server_name!("remote.org"),
            ]
        );
    }

    #[tokio::test]
    async fn migrate_parent_space_children_migrates_v12_child_and_skips_ineligible_spaces() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("mock user").to_owned();
        let events = EventFactory::new().sender(&user_id);

        let old_room = room_id!("!old-voice:example.org");
        let new_v12_room = room_id!("!NFPL0mVlCq5Y96yONCwKEkV2FjX1S9oJblKhWLEvGc4");
        let eligible_space = room_id!("!eligible-space:example.org");
        let unauthorized_space = room_id!("!unauth-space:example.org");
        let tombstoned_space = room_id!("!tombstoned-space:example.org");
        let removed_child_space = room_id!("!removed-child-space:example.org");

        let mut active_child = SpaceChildEventContent::new(vec![owned_server_name!("remote.org")]);
        active_child.order = Some(OwnedSpaceChildOrder::try_from("002").expect("valid order"));
        active_child.suggested = true;

        // Eligible space: user is creator (PL 100), active m.space.child for old_room.
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(eligible_space)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(
                        events
                            .event(active_child.clone())
                            .state_key(old_room.as_str()),
                    ),
            )
            .await;

        // Unauthorized space: another user is creator, state_default = 50, our user has PL 0.
        let other_admin = user_id!("@admin:example.org");
        let other_events = EventFactory::new().sender(other_admin);
        let pl_content = RoomPowerLevelsEventContent::new(&AuthorizationRules::V11);
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(unauthorized_space)
                    .add_state_event(
                        other_events
                            .create(other_admin, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(other_events.event(pl_content).state_key(""))
                    .add_state_event(
                        other_events
                            .event(active_child.clone())
                            .state_key(old_room.as_str()),
                    ),
            )
            .await;

        // Tombstoned parent space: has successor_room, must be skipped.
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(tombstoned_space)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(
                        events
                            .event(RoomTombstoneEventContent::new(
                                "Replaced".to_owned(),
                                room_id!("!new-space:example.org").to_owned(),
                            ))
                            .state_key(""),
                    )
                    .add_state_event(
                        events
                            .event(active_child.clone())
                            .state_key(old_room.as_str()),
                    ),
            )
            .await;

        assert!(
            !client
                .get_room(unauthorized_space)
                .expect("unauthorized space synced")
                .power_levels_or_default()
                .await
                .user_can_send_state(&user_id, StateEventType::SpaceChild),
            "test fixture must deny SpaceChild permission in unauthorized_space"
        );
        assert!(
            client
                .get_room(tombstoned_space)
                .expect("tombstoned space synced")
                .successor_room()
                .is_some(),
            "test fixture must populate successor_room on tombstoned_space"
        );

        // Space where old_room child was already removed ({}): must be skipped.
        let empty_child: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
            "type": "m.space.child",
            "state_key": old_room,
            "sender": user_id,
            "event_id": "$empty-child",
            "origin_server_ts": 100,
            "content": {},
        }))
        .expect("empty child event");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(removed_child_space)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(empty_child),
            )
            .await;

        let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&calls);

        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/.*/state/m\.space\.child/.*",
            ))
            .respond_with(move |req: &Request| {
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
                recorded.lock().push((req.url.path().to_owned(), body));
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$ok" }))
            })
            .mount(server.server())
            .await;

        migrate_parent_space_children(&client, old_room, new_v12_room).await;

        let captured = calls.lock().clone();
        assert_eq!(
            captured.len(),
            2,
            "only the eligible parent space should receive add + remove PUTs, got: {captured:?}"
        );
        assert!(
            captured[0].0.contains("eligible-space")
                && captured[0].0.ends_with(new_v12_room.as_str()),
            "first PUT must add the replacement child, got: {}",
            captured[0].0
        );
        assert_eq!(captured[0].1["order"], json!("002"));
        assert_eq!(captured[0].1["suggested"], json!(true));
        assert_eq!(
            captured[0].1["via"],
            json!([user_id.server_name().as_str(), "remote.org"])
        );

        assert!(
            captured[1].0.contains("eligible-space")
                && (captured[1].0.ends_with(old_room.as_str())
                    || captured[1].0.ends_with("!old-voice%3Aexample.org")),
            "second PUT must clear the old child, got: {}",
            captured[1].0
        );
        assert_eq!(captured[1].1, json!({}));
    }

    #[tokio::test]
    async fn migrate_parent_space_children_keeps_old_child_when_adding_replacement_fails() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("mock user").to_owned();
        let events = EventFactory::new().sender(&user_id);

        let old_room = room_id!("!old-voice:example.org");
        let new_v12_room = room_id!("!NFPL0mVlCq5Y96yONCwKEkV2FjX1S9oJblKhWLEvGc4");
        let space = room_id!("!space:example.org");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(
                        events
                            .event(SpaceChildEventContent::new(vec![owned_server_name!(
                                "example.org"
                            )]))
                            .state_key(old_room.as_str()),
                    ),
            )
            .await;

        let calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&calls);

        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/.*/state/m\.space\.child/.*",
            ))
            .respond_with(move |req: &Request| {
                recorded.lock().push(req.url.path().to_owned());
                ResponseTemplate::new(500).set_body_json(json!({
                    "errcode": "M_UNKNOWN",
                    "error": "transient failure",
                }))
            })
            .mount(server.server())
            .await;

        migrate_parent_space_children(&client, old_room, new_v12_room).await;

        let captured = calls.lock().clone();
        assert_eq!(
            captured.len(),
            1,
            "old space child must not be cleared if adding the replacement failed: {captured:?}"
        );
        assert!(captured[0].ends_with(new_v12_room.as_str()));
    }
}
