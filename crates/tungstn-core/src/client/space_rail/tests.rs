use matrix_sdk::ruma::RoomId;
use tungstn_ipc_types::{
    PushRule, RailUnreadCounts, RoomMembership, SpaceNotificationMode, SpaceNotificationSummary,
    SpaceRoomFilter, SpaceSummary,
};

use super::notifications::effective_rail_counts;
use super::projection::{BadgeRoom, RailState, Rooms};
use super::{
    filters::Filters,
    links::{Links, ParentLinks},
};
use crate::event_bus::{AppEvent, EventBus};

fn space(id: &str) -> SpaceSummary {
    SpaceSummary {
        client_id: "client".into(),
        space_id: id.into(),
        display_name: id.into(),
        order: None,
        avatar_url: None,
        banner_url: None,
        topic: None,
        permalink: None,
        room_version: None,
        upgrade: Default::default(),
        membership: RoomMembership::Joined,
    }
}

fn links(pairs: &[(&str, &[&str])]) -> Links {
    pairs
        .iter()
        .map(|(parent, ids)| {
            let mut links = ParentLinks::default();
            links.ordered = ids
                .iter()
                .map(|id| RoomId::parse(*id).expect("child"))
                .collect();
            (RoomId::parse(*parent).expect("parent"), links)
        })
        .collect()
}

#[test]
fn roots_preserve_parent_order_invites_disconnected_cycles_and_saved_order() {
    let mut rooms = Rooms::default();
    for id in [
        "!a", "!b", "!child", "!shared", "!deep", "!invite", "!cycle1", "!cycle2", "!self", "!old",
    ] {
        rooms.spaces.insert(id.into(), space(id));
    }
    rooms.spaces.get_mut("!invite").expect("invite").membership = RoomMembership::Invited;
    rooms
        .spaces
        .get_mut("!old")
        .expect("old")
        .upgrade
        .successor_room_id = Some("!a".into());
    rooms.spaces.get_mut("!self").expect("self").order = Some("0".into());
    let links = links(&[
        ("!a", &["!child", "!shared", "!invite"]),
        ("!b", &["!shared", "!child"]),
        ("!cycle1", &["!cycle2"]),
        ("!cycle2", &["!cycle1"]),
        ("!self", &["!self"]),
        ("!child", &["!deep"]),
    ]);
    let state = RailState::new(
        "client".into(),
        3,
        rooms,
        links,
        Filters::default(),
        vec!["!b".into(), "!a".into()],
    );
    let groups = &state.snapshot.groups;
    assert_eq!(
        groups
            .iter()
            .map(|g| g.parent.space_id.as_str())
            .collect::<Vec<_>>(),
        ["!b", "!a", "!self", "!invite", "!cycle1", "!cycle2"]
    );
    assert_eq!(
        groups[0]
            .children
            .iter()
            .map(|s| s.space_id.as_str())
            .collect::<Vec<_>>(),
        ["!shared", "!child"]
    );
    assert_eq!(
        groups[1]
            .children
            .iter()
            .map(|s| s.space_id.as_str())
            .collect::<Vec<_>>(),
        ["!child", "!shared"]
    );
    assert!(groups[2..].iter().all(|g| g.children.is_empty()));
    let order = state.order_for_roots(&["!a".into(), "!b".into()]);
    assert_eq!(&order[..4], ["!a", "!child", "!shared", "!b"]);
    assert!(order.iter().any(|id| id == "!deep"));
}

#[test]
fn badge_only_updates_deduplicate_folders_resolve_upgrades_and_preserve_groups() {
    let mut rooms = Rooms::default();
    for id in ["!parent", "!nested"] {
        rooms.spaces.insert(id.into(), space(id));
    }
    for (id, direct, succ, unread, highlights) in [
        ("old", false, Some("new"), 99, 99),
        ("new", false, None, 3, 1),
        ("dm", true, None, 0, 2),
        ("other", false, None, 1, 3),
    ] {
        rooms.ordinary.insert(
            id.into(),
            BadgeRoom {
                joined: true,
                direct,
                successor: succ.map(str::to_owned),
                counts: RailUnreadCounts { unread, highlights },
                push_rule: PushRule::Notify,
                is_user_defined_rule: false,
            },
        );
    }
    let filters = Filters::from_rows([
        (
            0,
            SpaceRoomFilter {
                client_id: "client".into(),
                space_id: "!parent".into(),
                room_ids: vec!["old".into(), "new".into()],
            },
        ),
        (
            1,
            SpaceRoomFilter {
                client_id: "client".into(),
                space_id: "!nested".into(),
                room_ids: vec!["new".into()],
            },
        ),
    ]);
    let mut state = RailState::new(
        "client".into(),
        3,
        rooms,
        links(&[("!parent", &["!nested"])]),
        filters,
        vec![],
    );
    let before = state.snapshot.clone();
    let badges = &before.badge_snapshot.badges;
    assert_eq!(
        badges.home,
        RailUnreadCounts {
            unread: 2,
            highlights: 2
        }
    );
    assert!(badges.has_other_rooms);
    assert_eq!(
        badges.other_rooms,
        RailUnreadCounts {
            unread: 3,
            highlights: 3
        }
    );
    assert_eq!(
        badges.folders["!parent"],
        RailUnreadCounts {
            unread: 3,
            highlights: 1
        }
    );
    let bus = EventBus::new();
    let mut rx = bus.subscribe();
    let builds = state.scope_builds;
    let previous = state.rooms.ordinary["new"].counts;
    state
        .rooms
        .ordinary
        .get_mut("new")
        .expect("known room")
        .counts
        .unread = 7;
    state.publish_counts(vec![("new".into(), previous)], &bus);
    assert_eq!(state.scope_builds, builds);
    let AppEvent::SpaceRailBadgesUpdated(updated) = rx.try_recv().expect("badge event") else {
        panic!("expected standalone badges")
    };
    assert_eq!(updated.badges.folders["!parent"].unread, 7);
    assert_eq!(updated, state.snapshot.badge_snapshot);
    assert_eq!(state.snapshot.groups, before.groups);
    assert_eq!(state.snapshot.revision, before.revision);
    state.publish_counts(Vec::new(), &bus);
    assert!(rx.try_recv().is_err());
}

#[test]
fn hidden_vault_rooms_are_removed_from_other_rooms_and_unread_badges() {
    use super::Entry;

    let mut rooms = Rooms::default();
    rooms.ordinary.insert(
        "!vault:example.org".into(),
        BadgeRoom {
            joined: true,
            direct: false,
            successor: None,
            counts: RailUnreadCounts {
                unread: 4,
                highlights: 1,
            },
            push_rule: PushRule::Notify,
            is_user_defined_rule: false,
        },
    );
    let mut state = RailState::new(
        "client".into(),
        1,
        rooms,
        Links::default(),
        Filters::default(),
        vec![],
    );
    assert!(state.snapshot.badge_snapshot.badges.has_other_rooms);
    assert_eq!(
        state.snapshot.badge_snapshot.badges.other_rooms,
        RailUnreadCounts {
            unread: 4,
            highlights: 1,
        }
    );

    // When the vault room enters the hidden set, it is applied as Entry::Removed and
    // badges reconcile immediately without leaving stale `has_other_rooms` or unreads.
    let bus = EventBus::new();
    let mut rx = bus.subscribe();
    let _ = state
        .rooms
        .apply("!vault:example.org".into(), Entry::Removed);
    state.publish(false, &bus);

    let AppEvent::SpaceRailBadgesUpdated(updated) = rx.try_recv().expect("badge update") else {
        panic!("expected SpaceRailBadgesUpdated");
    };
    assert!(!updated.badges.has_other_rooms);
    assert_eq!(updated.badges.other_rooms, RailUnreadCounts::default());
}

#[tokio::test]
async fn marked_unread_flag_contributes_to_space_rail_unread_indicator() {
    use matrix_sdk::{
        ruma::{events::AnyRoomAccountDataEvent, room_id, serde::Raw},
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::JoinedRoomBuilder;
    use serde_json::json;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!marked-unread-rail:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let hidden = super::HiddenVaultRooms::default();
    let notification_settings = client.notification_settings().await;

    let super::Entry::Room(before) = super::entry(
        "client",
        Some(room.clone()),
        &hidden,
        &notification_settings,
    )
    .await
    else {
        panic!("expected ordinary room entry");
    };
    assert_eq!(before.counts, RailUnreadCounts::default());

    let marked_true: Raw<AnyRoomAccountDataEvent> = serde_json::from_value(json!({
        "type": "m.marked_unread",
        "content": { "unread": true }
    }))
    .expect("serialize m.marked_unread true");
    let room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid).add_account_data(marked_true),
        )
        .await;
    let super::Entry::Room(after_true) = super::entry(
        "client",
        Some(room.clone()),
        &hidden,
        &notification_settings,
    )
    .await
    else {
        panic!("expected ordinary room entry");
    };
    assert_eq!(
        after_true.counts,
        RailUnreadCounts {
            unread: 1,
            highlights: 0,
        }
    );

    let marked_false: Raw<AnyRoomAccountDataEvent> = serde_json::from_value(json!({
        "type": "m.marked_unread",
        "content": { "unread": false }
    }))
    .expect("serialize m.marked_unread false");
    let room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid).add_account_data(marked_false),
        )
        .await;
    let super::Entry::Room(after_false) =
        super::entry("client", Some(room), &hidden, &notification_settings).await
    else {
        panic!("expected ordinary room entry");
    };
    assert_eq!(after_false.counts, RailUnreadCounts::default());
}

fn ordinary_room(
    joined: bool,
    direct: bool,
    successor: Option<&str>,
    counts: RailUnreadCounts,
    push_rule: PushRule,
    is_user_defined_rule: bool,
) -> BadgeRoom {
    BadgeRoom {
        joined,
        direct,
        successor: successor.map(str::to_owned),
        counts,
        push_rule,
        is_user_defined_rule,
    }
}

#[test]
fn effective_rail_counts_suppresses_muted_and_filters_mentions_only() {
    assert_eq!(
        effective_rail_counts(7, 3, true, PushRule::DontNotify),
        RailUnreadCounts {
            unread: 0,
            highlights: 0,
        }
    );
    assert_eq!(
        effective_rail_counts(7, 0, false, PushRule::MentionsOnly),
        RailUnreadCounts {
            unread: 0,
            highlights: 0,
        }
    );
    assert_eq!(
        effective_rail_counts(7, 0, true, PushRule::MentionsOnly),
        RailUnreadCounts {
            unread: 1,
            highlights: 0,
        }
    );
    assert_eq!(
        effective_rail_counts(7, 2, true, PushRule::MentionsOnly),
        RailUnreadCounts {
            unread: 2,
            highlights: 2,
        }
    );
    assert_eq!(
        effective_rail_counts(0, 0, true, PushRule::Notify),
        RailUnreadCounts {
            unread: 1,
            highlights: 0,
        }
    );
    assert_eq!(
        effective_rail_counts(5, 2, false, PushRule::Notify),
        RailUnreadCounts {
            unread: 5,
            highlights: 2,
        }
    );
}

#[test]
fn resolve_descendant_rooms_handles_depth_cycles_diamonds_upgrades_and_exclusions() {
    let mut rooms = Rooms::default();
    for id in [
        "!root:example.org",
        "!sub1:example.org",
        "!sub2:example.org",
        "!branch-a:example.org",
        "!branch-b:example.org",
        "!cycle-a:example.org",
        "!cycle-b:example.org",
        "!self-loop:example.org",
        "!invited-sub:example.org",
        "!old-space:example.org",
        "!new-space:example.org",
    ] {
        rooms.spaces.insert(id.into(), space(id));
    }
    rooms
        .spaces
        .get_mut("!invited-sub:example.org")
        .expect("invited subspace")
        .membership = RoomMembership::Invited;
    rooms
        .spaces
        .get_mut("!old-space:example.org")
        .expect("old space")
        .upgrade
        .successor_room_id = Some("!new-space:example.org".into());

    // Depth-2 ordinary room, diamond-shared room, filter-only reciprocal child,
    // tombstoned predecessor -> live successor, invited room, DM room, and invited-subspace room.
    for (id, joined, direct, successor) in [
        ("!deep-room:example.org", true, false, None),
        ("!shared-diamond:example.org", true, false, None),
        ("!reciprocal-child:example.org", true, false, None),
        (
            "!old-room:example.org",
            true,
            false,
            Some("!new-room:example.org"),
        ),
        ("!new-room:example.org", true, false, None),
        ("!dm-room:example.org", true, true, None),
        ("!invited-room:example.org", false, false, None),
        ("!cycle-room:example.org", true, false, None),
        ("!self-room:example.org", true, false, None),
        ("!invited-sub-room:example.org", true, false, None),
        ("!upgraded-space-room:example.org", true, false, None),
    ] {
        rooms.ordinary.insert(
            id.into(),
            ordinary_room(
                joined,
                direct,
                successor,
                RailUnreadCounts::default(),
                PushRule::Notify,
                false,
            ),
        );
    }

    let links = links(&[
        (
            "!root:example.org",
            &[
                "!sub1:example.org",
                "!branch-a:example.org",
                "!branch-b:example.org",
                "!invited-sub:example.org",
                "!dm-room:example.org",
                "!invited-room:example.org",
                "!old-room:example.org",
                "!old-space:example.org",
            ],
        ),
        ("!sub1:example.org", &["!sub2:example.org"]),
        ("!sub2:example.org", &["!deep-room:example.org"]),
        ("!branch-a:example.org", &["!shared-diamond:example.org"]),
        ("!branch-b:example.org", &["!shared-diamond:example.org"]),
        (
            "!cycle-a:example.org",
            &["!cycle-b:example.org", "!cycle-room:example.org"],
        ),
        ("!cycle-b:example.org", &["!cycle-a:example.org"]),
        (
            "!self-loop:example.org",
            &["!self-loop:example.org", "!self-room:example.org"],
        ),
        (
            "!invited-sub:example.org",
            &["!invited-sub-room:example.org"],
        ),
        (
            "!new-space:example.org",
            &["!upgraded-space-room:example.org"],
        ),
    ]);

    let filters = Filters::from_rows([(
        0,
        SpaceRoomFilter {
            client_id: "client".into(),
            space_id: "!sub2:example.org".into(),
            room_ids: vec![
                "!reciprocal-child:example.org".into(),
                "!shared-diamond:example.org".into(),
            ],
        },
    )]);

    let state = RailState::new("client".into(), 1, rooms, links, filters, vec![]);

    assert_eq!(
        state.resolve_descendant_rooms("!root:example.org"),
        vec![
            "!deep-room:example.org",
            "!new-room:example.org",
            "!reciprocal-child:example.org",
            "!shared-diamond:example.org",
            "!upgraded-space-room:example.org",
        ]
    );
    // Depth-2 subspace itself is populated in badges.space_notifications (unions links + filters).
    assert_eq!(
        state.resolve_descendant_rooms("!sub2:example.org"),
        vec![
            "!deep-room:example.org",
            "!reciprocal-child:example.org",
            "!shared-diamond:example.org",
        ]
    );
    // Cycles and self-loops terminate cleanly and deduplicate.
    assert_eq!(
        state.resolve_descendant_rooms("!cycle-a:example.org"),
        vec!["!cycle-room:example.org"]
    );
    assert_eq!(
        state.resolve_descendant_rooms("!cycle-b:example.org"),
        vec!["!cycle-room:example.org"]
    );
    assert_eq!(
        state.resolve_descendant_rooms("!self-loop:example.org"),
        vec!["!self-room:example.org"]
    );
    // Invited space and unknown space resolve to empty.
    assert!(
        state
            .resolve_descendant_rooms("!invited-sub:example.org")
            .is_empty()
    );
    assert!(
        state
            .resolve_descendant_rooms("!unknown:example.org")
            .is_empty()
    );
    // Resolving an upgraded space ID follows current_id to the live successor.
    assert_eq!(
        state.resolve_descendant_rooms("!old-space:example.org"),
        vec!["!upgraded-space-room:example.org"]
    );

    let notifications = &state.snapshot.badge_snapshot.badges.space_notifications;
    assert_eq!(
        notifications.get("!root:example.org"),
        Some(&SpaceNotificationSummary {
            mode: SpaceNotificationMode::AllMessages,
            joined_room_count: 5,
            all_default: true,
        })
    );
    assert_eq!(
        notifications.get("!sub2:example.org"),
        Some(&SpaceNotificationSummary {
            mode: SpaceNotificationMode::AllMessages,
            joined_room_count: 3,
            all_default: true,
        })
    );
    assert!(!notifications.contains_key("!invited-sub:example.org"));
    assert!(!notifications.contains_key("!old-space:example.org"));
}

#[test]
fn space_notification_summaries_and_states_derive_all_modes_all_default_and_effective_counts() {
    let mut rooms = Rooms::default();
    for id in [
        "!empty:example.org",
        "!all-default:example.org",
        "!all-explicit:example.org",
        "!mentions:example.org",
        "!muted:example.org",
        "!mixed:example.org",
    ] {
        rooms.spaces.insert(id.into(), space(id));
    }

    rooms.ordinary.insert(
        "!r-default-1:example.org".into(),
        ordinary_room(
            true,
            false,
            None,
            effective_rail_counts(4, 1, false, PushRule::Notify),
            PushRule::Notify,
            false,
        ),
    );
    rooms.ordinary.insert(
        "!r-explicit-notify:example.org".into(),
        ordinary_room(
            true,
            false,
            None,
            effective_rail_counts(2, 0, false, PushRule::Notify),
            PushRule::Notify,
            true,
        ),
    );
    rooms.ordinary.insert(
        "!r-mentions:example.org".into(),
        ordinary_room(
            true,
            false,
            None,
            effective_rail_counts(9, 2, false, PushRule::MentionsOnly),
            PushRule::MentionsOnly,
            true,
        ),
    );
    rooms.ordinary.insert(
        "!r-muted:example.org".into(),
        ordinary_room(
            true,
            false,
            None,
            effective_rail_counts(12, 5, true, PushRule::DontNotify),
            PushRule::DontNotify,
            true,
        ),
    );

    let links = links(&[
        ("!all-default:example.org", &["!r-default-1:example.org"]),
        (
            "!all-explicit:example.org",
            &["!r-default-1:example.org", "!r-explicit-notify:example.org"],
        ),
        ("!mentions:example.org", &["!r-mentions:example.org"]),
        ("!muted:example.org", &["!r-muted:example.org"]),
        (
            "!mixed:example.org",
            &["!r-default-1:example.org", "!r-muted:example.org"],
        ),
    ]);

    let state = RailState::new("client".into(), 1, rooms, links, Filters::default(), vec![]);
    let summaries = &state.snapshot.badge_snapshot.badges.space_notifications;

    assert_eq!(
        summaries["!empty:example.org"],
        SpaceNotificationSummary {
            mode: SpaceNotificationMode::Empty,
            joined_room_count: 0,
            all_default: true,
        }
    );
    assert_eq!(
        summaries["!all-default:example.org"],
        SpaceNotificationSummary {
            mode: SpaceNotificationMode::AllMessages,
            joined_room_count: 1,
            all_default: true,
        }
    );
    assert_eq!(
        summaries["!all-explicit:example.org"],
        SpaceNotificationSummary {
            mode: SpaceNotificationMode::AllMessages,
            joined_room_count: 2,
            all_default: false,
        }
    );
    assert_eq!(
        summaries["!mentions:example.org"],
        SpaceNotificationSummary {
            mode: SpaceNotificationMode::MentionsOnly,
            joined_room_count: 1,
            all_default: false,
        }
    );
    assert_eq!(
        summaries["!muted:example.org"],
        SpaceNotificationSummary {
            mode: SpaceNotificationMode::Muted,
            joined_room_count: 1,
            all_default: false,
        }
    );
    assert_eq!(
        summaries["!mixed:example.org"],
        SpaceNotificationSummary {
            mode: SpaceNotificationMode::Mixed,
            joined_room_count: 2,
            all_default: false,
        }
    );

    let states: std::collections::BTreeMap<_, _> = state
        .space_notification_states("client")
        .into_iter()
        .map(|s| (s.space_id.clone(), s))
        .collect();
    // Muted space reports 0 unread & 0 highlights despite raw counts + marked_unread.
    assert_eq!(states["!muted:example.org"].unread_count, 0);
    assert_eq!(states["!muted:example.org"].notification_count, 0);
    assert_eq!(states["!muted:example.org"].highlight_count, 0);
    assert_eq!(
        states["!muted:example.org"].notification_mode,
        SpaceNotificationMode::Muted
    );
    // MentionsOnly space reports highlight count (2), not raw unread count (9).
    assert_eq!(states["!mentions:example.org"].unread_count, 2);
    assert_eq!(states["!mentions:example.org"].notification_count, 2);
    assert_eq!(states["!mentions:example.org"].highlight_count, 2);
    // Mixed space sums Notify room (4, 1) + Muted room (0, 0) = (4, 1).
    assert_eq!(states["!mixed:example.org"].unread_count, 4);
    assert_eq!(states["!mixed:example.org"].highlight_count, 1);
    assert_eq!(states["!mixed:example.org"].joined_room_count, 2);
    assert!(!states["!mixed:example.org"].all_default);
}

#[tokio::test]
async fn space_rail_observer_debounces_push_rule_syncs_and_updates_badges_without_http() {
    use std::sync::Arc;
    use std::time::Duration;

    use matrix_sdk::{
        ruma::{
            RoomVersionId,
            events::{AnyGlobalAccountDataEvent, AnySyncStateEvent},
            room_id,
            serde::Raw,
        },
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user_id = client.user_id().expect("mock user id").to_owned();
    let space_id = room_id!("!notif-space:example.org");
    let room_id = room_id!("!notif-room:example.org");

    let space_events = EventFactory::new().sender(&user_id).room(space_id);
    let child_event: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
        "type": "m.space.child",
        "state_key": room_id,
        "sender": user_id,
        "event_id": "$child-1",
        "origin_server_ts": 10,
        "content": { "via": ["example.org"] }
    }))
    .expect("valid space child event");
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(space_id)
                .add_state_event(
                    space_events
                        .create(&user_id, RoomVersionId::V10)
                        .with_space_type(),
                )
                .add_state_event(child_event),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id).set_unread_notifications_count(json!({
                "notification_count": 5,
                "highlight_count": 2,
            })),
        )
        .await;

    let bus = Arc::new(EventBus::new());
    let retired = CancellationToken::new();
    let hidden = Arc::new(super::HiddenVaultRooms::default());
    let observer = super::SpaceRailObserver::new(
        client.clone(),
        "client",
        1,
        bus.clone(),
        retired.clone(),
        hidden,
    )
    .await
    .expect("init space rail observer");

    let initial = observer.snapshot();
    assert_eq!(
        initial
            .badge_snapshot
            .badges
            .space_notifications
            .get(space_id.as_str()),
        Some(&SpaceNotificationSummary {
            mode: SpaceNotificationMode::AllMessages,
            joined_room_count: 1,
            all_default: true,
        })
    );
    assert_eq!(
        initial.badge_snapshot.badges.spaces.get(space_id.as_str()),
        Some(&RailUnreadCounts {
            unread: 5,
            highlights: 2,
        })
    );

    let mut rx = bus.subscribe();
    let push_rules: Raw<AnyGlobalAccountDataEvent> = serde_json::from_value(json!({
        "type": "m.push_rules",
        "content": {
            "global": {
                "override": [
                    {
                        "rule_id": room_id.as_str(),
                        "default": false,
                        "enabled": true,
                        "conditions": [
                            {
                                "kind": "event_match",
                                "key": "room_id",
                                "pattern": room_id.as_str()
                            }
                        ],
                        "actions": []
                    }
                ],
                "content": [],
                "room": [],
                "sender": [],
                "underride": []
            }
        }
    }))
    .expect("valid m.push_rules event");
    server
        .mock_sync()
        .ok_and_run(&client, move |builder| {
            builder.add_global_account_data(push_rules);
        })
        .await;

    let updated = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let AppEvent::SpaceRailBadgesUpdated(snapshot) =
                rx.recv().await.expect("event bus open")
                && snapshot
                    .badges
                    .space_notifications
                    .get(space_id.as_str())
                    .is_some_and(|summary| summary.mode == SpaceNotificationMode::Muted)
            {
                break snapshot;
            }
        }
    })
    .await
    .expect("debounced push-rule sync should emit SpaceRailBadgesUpdated");

    assert_eq!(
        updated.badges.space_notifications.get(space_id.as_str()),
        Some(&SpaceNotificationSummary {
            mode: SpaceNotificationMode::Muted,
            joined_room_count: 1,
            all_default: false,
        })
    );
    assert_eq!(
        updated
            .badges
            .spaces
            .get(space_id.as_str())
            .copied()
            .unwrap_or_default(),
        RailUnreadCounts {
            unread: 0,
            highlights: 0,
        }
    );

    retired.cancel();
    observer.close().await;
}

#[tokio::test]
async fn space_rail_excludes_empty_via_removed_children_from_descendants_and_summaries() {
    use std::sync::Arc;

    use matrix_sdk::{
        ruma::{RoomVersionId, events::AnySyncStateEvent, room_id, serde::Raw},
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user_id = client.user_id().expect("mock user id").to_owned();

    let root = room_id!("!via-root:example.org");
    let sub = room_id!("!via-sub:example.org");
    let live_direct = room_id!("!via-live-direct:example.org");
    let removed_direct = room_id!("!via-removed-direct:example.org");
    let live_nested = room_id!("!via-live-nested:example.org");
    let removed_nested = room_id!("!via-removed-nested:example.org");

    let mk_child = |state_key: &matrix_sdk::ruma::RoomId, event_id: &str, via: Vec<&str>| {
        serde_json::from_value::<Raw<AnySyncStateEvent>>(json!({
            "type": "m.space.child",
            "state_key": state_key,
            "sender": user_id,
            "event_id": event_id,
            "origin_server_ts": 10,
            "content": { "via": via }
        }))
        .expect("valid m.space.child")
    };

    let root_events = EventFactory::new().sender(&user_id).room(root);
    let sub_events = EventFactory::new().sender(&user_id).room(sub);

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(root)
                .add_state_event(
                    root_events
                        .create(&user_id, RoomVersionId::V10)
                        .with_space_type(),
                )
                .add_state_event(mk_child(sub, "$c-sub", vec!["example.org"]))
                .add_state_event(mk_child(live_direct, "$c-live", vec!["example.org"]))
                .add_state_event(mk_child(removed_direct, "$c-removed", vec![])),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(sub)
                .add_state_event(
                    sub_events
                        .create(&user_id, RoomVersionId::V10)
                        .with_space_type(),
                )
                .add_state_event(mk_child(live_nested, "$c-nested-live", vec!["example.org"]))
                .add_state_event(mk_child(removed_nested, "$c-nested-removed", vec![])),
        )
        .await;
    for room in [live_direct, removed_direct, live_nested, removed_nested] {
        server
            .sync_room(&client, JoinedRoomBuilder::new(room))
            .await;
    }

    let bus = Arc::new(EventBus::new());
    let retired = CancellationToken::new();
    let hidden = Arc::new(super::HiddenVaultRooms::default());
    let observer =
        super::SpaceRailObserver::new(client.clone(), "client", 1, bus, retired.clone(), hidden)
            .await
            .expect("init space rail observer");

    let root_descendants = observer.descendant_joined_rooms(root.as_str());
    assert_eq!(
        root_descendants,
        vec![live_direct.to_owned(), live_nested.to_owned()],
        "empty-via direct and nested removed children must be excluded from recursive descendants"
    );

    let sub_descendants = observer.descendant_joined_rooms(sub.as_str());
    assert_eq!(
        sub_descendants,
        vec![live_nested.to_owned()],
        "empty-via removed child must be excluded from subspace descendants"
    );

    let snapshot = observer.snapshot();
    assert_eq!(
        snapshot
            .badge_snapshot
            .badges
            .space_notifications
            .get(root.as_str()),
        Some(&SpaceNotificationSummary {
            mode: SpaceNotificationMode::AllMessages,
            joined_room_count: 2,
            all_default: true,
        })
    );
    assert_eq!(
        snapshot
            .badge_snapshot
            .badges
            .space_notifications
            .get(sub.as_str()),
        Some(&SpaceNotificationSummary {
            mode: SpaceNotificationMode::AllMessages,
            joined_room_count: 1,
            all_default: true,
        })
    );

    retired.cancel();
    observer.close().await;
}
