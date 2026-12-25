use matrix_sdk::ruma::RoomId;
use tungstn_ipc_types::{RailUnreadCounts, RoomMembership, SpaceRoomFilter, SpaceSummary};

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
                direct,
                successor: succ.map(str::to_owned),
                counts: RailUnreadCounts { unread, highlights },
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
            direct: false,
            successor: None,
            counts: RailUnreadCounts {
                unread: 4,
                highlights: 1,
            },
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

    let super::Entry::Room(before) = super::entry("client", Some(room.clone()), &hidden).await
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
    let super::Entry::Room(after_true) = super::entry("client", Some(room.clone()), &hidden).await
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
    let super::Entry::Room(after_false) = super::entry("client", Some(room), &hidden).await else {
        panic!("expected ordinary room entry");
    };
    assert_eq!(after_false.counts, RailUnreadCounts::default());
}
