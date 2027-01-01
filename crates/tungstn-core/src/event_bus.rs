//! Cross-cutting event bus.
//!
//! All subsystems publish events here; frontends subscribe to receive
//! real-time updates. This keeps modules decoupled — the timeline
//! module doesn't need to know about the notification module, they
//! both just talk through the bus.
//!
//! Events are categorized by domain so subscribers can filter efficiently.

use tokio::sync::broadcast;

pub use tungstn_ipc_types::events::{
    AppEvent, GlobalShortcutAction, GlobalShortcutBindingStatus, GlobalShortcutsPortalState,
    GlobalShortcutsStatus, RoomJoinPhase, RoomJoinProgress, RtcCallNotificationKind,
    ThreadRootChange,
};

/// Capacity of the event channel. Events are dropped if the frontend
/// falls behind by this many unread events.
const BUS_CAPACITY: usize = 1024;

/// The event bus. Wraps a broadcast channel with helper methods.
pub struct EventBus {
    tx: broadcast::Sender<AppEvent>,
}

impl EventBus {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(BUS_CAPACITY);
        Self { tx }
    }

    /// Publish an event. Non-blocking; drops if no subscribers.
    pub fn emit(&self, event: AppEvent) {
        let _ = self.tx.send(event);
    }

    /// Subscribe to all events.
    pub fn subscribe(&self) -> broadcast::Receiver<AppEvent> {
        self.tx.subscribe()
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::{
        models::enums::{PushRule, RoomType},
        room::{RoomMembership, RoomSummary, RoomUpgradeRelation},
        space::SpaceSummary,
        sync::{ClientSyncStatus, RoomListStatus, SyncLifecycle},
        verification::{
            VerificationAction, VerificationDirection, VerificationFlowRef, VerificationSession,
            VerificationSessionState,
        },
    };

    use super::{
        AppEvent, GlobalShortcutAction, RoomJoinPhase, RoomJoinProgress, RtcCallNotificationKind,
    };

    fn room_summary_fixture() -> RoomSummary {
        RoomSummary {
            client_id: "client-a".to_owned(),
            room_id: "!room:example.org".to_owned(),
            display_name: "Design".to_owned(),
            avatar_url: Some("mxc://example.org/room".to_owned()),
            topic: Some("Ship the thing".to_owned()),
            permalink: Some("https://matrix.to/#/!room:example.org".to_owned()),
            room_version: Some("11".to_owned()),
            upgrade: RoomUpgradeRelation {
                predecessor_room_id: Some("!old:example.org".to_owned()),
                successor_room_id: None,
                successor_reason: None,
            },
            room_type: RoomType::Default,
            membership: RoomMembership::Joined,
            is_encrypted: true,
            is_direct: false,
            invite_sender_id: None,
            can_invite: true,
            unread_count: 4,
            highlight_count: 1,
            is_marked_unread: false,
            last_event_timestamp: Some(42),
            last_event_preview: Some("latest".to_owned()),
            push_rule: PushRule::Notify,
            member_count: 3,
        }
    }

    fn space_summary_fixture() -> SpaceSummary {
        SpaceSummary {
            client_id: "client-a".to_owned(),
            space_id: "!space:example.org".to_owned(),
            display_name: "Product".to_owned(),
            order: None,
            avatar_url: None,
            banner_url: Some("mxc://example.org/banner".to_owned()),
            topic: Some("Roadmap".to_owned()),
            permalink: Some("https://matrix.to/#/!space:example.org".to_owned()),
            room_version: Some("11".to_owned()),
            upgrade: RoomUpgradeRelation::default(),
            membership: RoomMembership::Joined,
        }
    }

    #[test]
    fn command_requested_serializes_release_action_for_frontend() {
        let event = AppEvent::CommandRequested {
            command_id: "voice.pushToTalk".to_owned(),
            action: Some(GlobalShortcutAction::Released),
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize command event"),
            json!({
                "domain": "CommandRequested",
                "payload": {
                    "command_id": "voice.pushToTalk",
                    "action": "released",
                },
            }),
        );
    }

    #[test]
    fn screen_share_runtime_serializes_as_an_ordered_dedicated_event() {
        let event = AppEvent::VoipScreenShareRuntimeChanged {
            session_id: "voice-session".to_owned(),
            generation: 3,
            revision: 17,
            runtime: None,
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize screen-share runtime event"),
            json!({
                "domain": "VoipScreenShareRuntimeChanged",
                "payload": {
                    "session_id": "voice-session",
                    "generation": 3,
                    "revision": 17,
                    "runtime": null,
                },
            }),
        );
    }

    #[test]
    fn active_speakers_serialize_as_an_ordered_dedicated_event() {
        let event = AppEvent::VoipActiveSpeakersChanged {
            session_id: "voice-session".to_owned(),
            generation: 3,
            revision: 18,
            active_speakers: vec!["@alice:example.org:ALICE".to_owned()],
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize active-speaker event"),
            json!({
                "domain": "VoipActiveSpeakersChanged",
                "payload": {
                    "session_id": "voice-session",
                    "generation": 3,
                    "revision": 18,
                    "active_speakers": ["@alice:example.org:ALICE"],
                },
            }),
        );
    }

    #[test]
    fn resync_needed_serializes_missed_event_count_for_frontend() {
        let event = AppEvent::ResyncNeeded { missed_events: 7 };

        assert_eq!(
            serde_json::to_value(event).expect("serialize resync event"),
            json!({
                "domain": "ResyncNeeded",
                "payload": {
                    "missed_events": 7,
                },
            }),
        );
    }

    #[test]
    fn verification_session_serializes_the_sdk_lifecycle_projection() {
        let event = AppEvent::VerificationSessionChanged {
            session: VerificationSession {
                client_id: "client-a".to_owned(),
                flow: VerificationFlowRef {
                    other_user_id: "@alice:example.org".to_owned(),
                    flow_id: "$verification:example.org".to_owned(),
                },
                direction: VerificationDirection::Incoming,
                other_device_id: Some("ALICE".to_owned()),
                is_self_verification: true,
                room_id: None,
                event_id: None,
                state: VerificationSessionState::Requested {
                    supported_methods: vec!["m.sas.v1".to_owned()],
                    available_actions: vec![VerificationAction::Accept, VerificationAction::Cancel],
                },
                sequence: 1,
            },
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize verification session"),
            json!({
                "domain": "VerificationSessionChanged",
                "payload": {
                    "session": {
                        "client_id": "client-a",
                        "flow": {
                            "other_user_id": "@alice:example.org",
                            "flow_id": "$verification:example.org",
                        },
                        "direction": "incoming",
                        "other_device_id": "ALICE",
                        "is_self_verification": true,
                        "room_id": null,
                        "event_id": null,
                        "state": {
                            "phase": "requested",
                            "supported_methods": ["m.sas.v1"],
                            "available_actions": ["accept", "cancel"],
                        },
                        "sequence": 1,
                    },
                },
            }),
        );
    }

    #[test]
    fn client_sync_status_changed_serializes_status_for_frontend() {
        let event = AppEvent::ClientSyncStatusChanged {
            status: ClientSyncStatus {
                client_id: "client-a".to_owned(),
                lifecycle: SyncLifecycle::Running,
                room_list: RoomListStatus::Loaded {
                    maximum_number_of_rooms: Some(12),
                    visible_entry_count: Some(4),
                },
                last_error: None,
            },
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize client sync status event"),
            json!({
                "domain": "ClientSyncStatusChanged",
                "payload": {
                    "status": {
                        "client_id": "client-a",
                        "lifecycle": "Running",
                        "room_list": {
                            "kind": "Loaded",
                            "maximum_number_of_rooms": 12,
                            "visible_entry_count": 4,
                        },
                        "last_error": null,
                    },
                },
            }),
        );
    }

    #[test]
    fn rtc_call_incoming_serializes_notification_kind_for_frontend() {
        let event = AppEvent::RtcCallIncoming {
            client_id: "client-a".to_owned(),
            room_id: "!room:example.org".to_owned(),
            notification_event_id: "$notification:example.org".to_owned(),
            notification_kind: RtcCallNotificationKind::Rtc,
            call_intent: Some(tungstn_ipc_types::RtcCallIntent::Audio),
            caller_id: "@alice:example.org".to_owned(),
            lifetime_ms: 30_000,
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize rtc call incoming"),
            json!({
                "domain": "RtcCallIncoming",
                "payload": {
                    "client_id": "client-a",
                    "room_id": "!room:example.org",
                    "notification_event_id": "$notification:example.org",
                    "notification_kind": "rtc",
                    "call_intent": "Audio",
                    "caller_id": "@alice:example.org",
                    "lifetime_ms": 30000,
                },
            }),
        );
    }

    #[test]
    fn room_list_entry_updated_serializes_full_summary_for_frontend() {
        let event = AppEvent::RoomListEntryUpdated {
            room: room_summary_fixture(),
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize room list entry update"),
            json!({
                "domain": "RoomListEntryUpdated",
                "payload": {
                    "room": {
                        "client_id": "client-a",
                        "room_id": "!room:example.org",
                        "display_name": "Design",
                        "avatar_url": "mxc://example.org/room",
                        "topic": "Ship the thing",
                        "permalink": "https://matrix.to/#/!room:example.org",
                        "room_version": "11",
                        "upgrade": {
                            "predecessor_room_id": "!old:example.org",
                            "successor_room_id": null,
                            "successor_reason": null,
                        },
                        "room_type": "Default",
                        "membership": "Joined",
                        "is_encrypted": true,
                        "is_direct": false,
                        "invite_sender_id": null,
                        "can_invite": true,
                        "unread_count": 4,
                        "highlight_count": 1,
                        "is_marked_unread": false,
                        "last_event_timestamp": 42,
                        "last_event_preview": "latest",
                        "push_rule": "Notify",
                        "member_count": 3,
                    },
                },
            }),
        );
    }

    #[test]
    fn space_list_entry_updated_serializes_full_summary_for_frontend() {
        let event = AppEvent::SpaceListEntryUpdated {
            space: space_summary_fixture(),
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize space list entry update"),
            json!({
                "domain": "SpaceListEntryUpdated",
                "payload": {
                    "space": {
                        "client_id": "client-a",
                        "space_id": "!space:example.org",
                        "display_name": "Product",
                        "avatar_url": null,
                        "banner_url": "mxc://example.org/banner",
                        "topic": "Roadmap",
                        "permalink": "https://matrix.to/#/!space:example.org",
                        "room_version": "11",
                        "upgrade": {
                            "predecessor_room_id": null,
                            "successor_room_id": null,
                            "successor_reason": null,
                        },
                        "membership": "Joined",
                        "order": null,
                    },
                },
            }),
        );
    }

    #[test]
    fn space_branch_updated_serializes_branch_revision_for_frontend() {
        let event = AppEvent::SpaceBranchUpdated {
            client_id: "client-a".to_owned(),
            branch_id: "!space:example.org".to_owned(),
            space_id: "!space:example.org".to_owned(),
            revision: 3,
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize space branch update"),
            json!({
                "domain": "SpaceBranchUpdated",
                "payload": {
                    "client_id": "client-a",
                    "branch_id": "!space:example.org",
                    "space_id": "!space:example.org",
                    "revision": 3,
                },
            }),
        );
    }

    #[test]
    fn rich_list_entry_removals_serialize_identifiers_for_frontend() {
        assert_eq!(
            serde_json::to_value(AppEvent::RoomListEntryRemoved {
                client_id: "client-a".to_owned(),
                room_id: "!room:example.org".to_owned(),
            })
            .expect("serialize room list removal"),
            json!({
                "domain": "RoomListEntryRemoved",
                "payload": {
                    "client_id": "client-a",
                    "room_id": "!room:example.org",
                },
            }),
        );

        assert_eq!(
            serde_json::to_value(AppEvent::SpaceListEntryRemoved {
                client_id: "client-a".to_owned(),
                space_id: "!space:example.org".to_owned(),
            })
            .expect("serialize space list removal"),
            json!({
                "domain": "SpaceListEntryRemoved",
                "payload": {
                    "client_id": "client-a",
                    "space_id": "!space:example.org",
                },
            }),
        );
    }

    #[test]
    fn room_read_marker_updated_serializes_event_id_for_frontend() {
        let event = AppEvent::RoomReadMarkerUpdated {
            client_id: "client-a".to_owned(),
            room_id: "!room:example.org".to_owned(),
            event_id: "$marker:example.org".to_owned(),
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize room read marker update"),
            json!({
                "domain": "RoomReadMarkerUpdated",
                "payload": {
                    "client_id": "client-a",
                    "room_id": "!room:example.org",
                    "event_id": "$marker:example.org",
                },
            }),
        );
    }

    #[test]
    fn timeline_read_receipts_updated_serializes_deltas_for_frontend() {
        use tungstn_ipc_types::{
            TimelineEventReadReceipts, TimelineReadReceiptDelta, TimelineReadReceiptEntry,
            TimelineView,
        };

        let event = AppEvent::TimelineReadReceiptsUpdated {
            view: TimelineView::new("client-a", "!room:example.org"),
            generation: 7,
            updates: vec![
                TimelineReadReceiptDelta {
                    event_id: "$old:example.org".to_owned(),
                    receipts: None,
                },
                TimelineReadReceiptDelta {
                    event_id: "$new:example.org".to_owned(),
                    receipts: Some(TimelineEventReadReceipts {
                        readers: vec![TimelineReadReceiptEntry {
                            user_id: "@bob:example.org".to_owned(),
                            display_name: Some("Bob".to_owned()),
                            avatar_url: Some("mxc://example.org/bob".to_owned()),
                            timestamp_ms: Some(1_730_000_000_000),
                        }],
                        total_count: 1,
                    }),
                },
            ],
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize timeline read receipts update"),
            json!({
                "domain": "TimelineReadReceiptsUpdated",
                "payload": {
                    "view": {
                        "clientId": "client-a",
                        "roomId": "!room:example.org",
                        "scope": { "kind": "room" },
                    },
                    "generation": 7,
                    "updates": [
                        {
                            "eventId": "$old:example.org",
                            "receipts": null,
                        },
                        {
                            "eventId": "$new:example.org",
                            "receipts": {
                                "readers": [{
                                    "userId": "@bob:example.org",
                                    "displayName": "Bob",
                                    "avatarUrl": "mxc://example.org/bob",
                                    "timestampMs": 1_730_000_000_000_u64,
                                }],
                                "totalCount": 1,
                            },
                        },
                    ],
                },
            }),
        );
    }

    #[test]
    fn room_join_progress_serializes_staged_phases_for_frontend() {
        let event = AppEvent::RoomJoinProgress {
            progress: RoomJoinProgress {
                operation_id: "op-123".to_owned(),
                client_id: "client-a".to_owned(),
                phase: RoomJoinPhase::SyncingRoom,
                server_name: Some("matrix.org".to_owned()),
                room_id: Some("!room:matrix.org".to_owned()),
            },
        };

        assert_eq!(
            serde_json::to_value(event).expect("serialize room join progress"),
            json!({
                "domain": "RoomJoinProgress",
                "payload": {
                    "progress": {
                        "operationId": "op-123",
                        "clientId": "client-a",
                        "phase": "syncing_room",
                        "serverName": "matrix.org",
                        "roomId": "!room:matrix.org",
                    },
                },
            }),
        );
    }

    #[test]
    fn emoticons_changed_serializes_room_and_global_scopes_for_frontend() {
        assert_eq!(
            serde_json::to_value(AppEvent::EmoticonsChanged {
                client_id: "client-a".to_owned(),
                room_id: Some("!room:example.org".to_owned()),
            })
            .expect("serialize room emoticons changed"),
            json!({
                "domain": "EmoticonsChanged",
                "payload": {
                    "client_id": "client-a",
                    "room_id": "!room:example.org",
                },
            }),
        );

        assert_eq!(
            serde_json::to_value(AppEvent::EmoticonsChanged {
                client_id: "client-a".to_owned(),
                room_id: None,
            })
            .expect("serialize global emoticons changed"),
            json!({
                "domain": "EmoticonsChanged",
                "payload": {
                    "client_id": "client-a",
                    "room_id": null,
                },
            }),
        );
    }
}
