//! Timeline request contracts and their directly testable invocation mappings.

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct SetRoomPinRequest {
    pub client_id: String,
    pub room_id: String,
    pub event_id: String,
    pub pinned: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct ListRoomThreadsRequest {
    pub client_id: String,
    pub room_id: String,
    pub from: Option<String>,
    #[serde(default)]
    pub loaded_only: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct ListMessageReactionsRequest {
    pub client_id: String,
    pub room_id: String,
    pub event_id: String,
    pub from: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct ResolveEventNavigationRequest {
    pub client_id: String,
    pub address: String,
    pub event_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct ResolveThreadRootRequest {
    pub view: tungstn_ipc_types::TimelineView,
    pub generation: u64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct SendTimelineReadReceiptRequest {
    pub view: tungstn_ipc_types::TimelineView,
    pub generation: u64,
    pub event_id: String,
    pub receipt_type: tungstn_ipc_types::TimelineReceiptType,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct GetEventReadReceiptsRequest {
    pub view: tungstn_ipc_types::TimelineView,
    pub generation: u64,
    pub event_id: String,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct MarkRoomAsReadRequest {
    pub client_id: String,
    pub room_id: String,
    pub receipt_type: tungstn_ipc_types::TimelineReceiptType,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct SetRoomMarkedUnreadRequest {
    pub client_id: String,
    pub room_id: String,
    pub unread: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct WarmRoomIntentRequest {
    pub client_id: String,
    pub room_id: String,
    pub intent: tungstn_ipc_types::WarmRoomIntentKind,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::commands::rooms::routing) struct SetWarmingContextRequest {
    pub client_id: String,
    pub context_seq: u64,
    pub scope_key: String,
    pub active_room_id: Option<String>,
    pub candidates: Vec<tungstn_ipc_types::WarmingCandidate>,
}

mod open_room_timeline_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub client_id: String,
        pub room_id: String,
        #[serde(default)]
        pub anchor_event_id: Option<String>,
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct TimelineRequestOptions {
    pub scope: tungstn_ipc_types::TimelineScope,
    pub parent_generation: Option<u64>,
    pub generation: Option<u64>,
    pub items_only: bool,
    pub force_refresh: Option<bool>,
}

pub(in crate::commands::rooms::routing) struct ScopedTimelineRequest<T> {
    pub room: T,
    pub options: TimelineRequestOptions,
}

// The original positional layouts have fixed arities. Lease and response options
// extend only the named object form, preserving legacy diagnostics.
impl<'de, T: serde::de::DeserializeOwned> serde::Deserialize<'de> for ScopedTimelineRequest<T> {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(decoder)?;
        let room = T::deserialize(&value).map_err(serde::de::Error::custom)?;
        let options = if value.is_object() {
            TimelineRequestOptions::deserialize(value).map_err(serde::de::Error::custom)?
        } else {
            TimelineRequestOptions::default()
        };
        Ok(Self { room, options })
    }
}
pub(in crate::commands::rooms::routing) type OpenRoomTimelineRequest =
    ScopedTimelineRequest<open_room_timeline_request::A>;
pub(in crate::commands::rooms::routing) type CloseTimelineRequest =
    ScopedTimelineRequest<super::ClientRoomRequest>;

mod fetch_reply_details_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        replying_event_id: String,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(self) -> (String, String, String) {
            (self.client_id, self.room_id, self.replying_event_id)
        }
    }
}
pub(in crate::commands::rooms::routing) use fetch_reply_details_request::A as FetchReplyDetailsRequest;

mod open_room_timeline_around_event_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        event_id: String,
        num_context_events: Option<u16>,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (String, String, String, Option<u16>) {
            (
                self.client_id,
                self.room_id,
                self.event_id,
                self.num_context_events,
            )
        }
    }
}
pub(in crate::commands::rooms::routing) type OpenRoomTimelineAroundEventRequest =
    ScopedTimelineRequest<open_room_timeline_around_event_request::A>;

mod unsubscribe_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        subscription_id: String,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(self) -> String {
            self.subscription_id
        }
    }
}
pub(in crate::commands::rooms::routing) use unsubscribe_request::A as UnsubscribeRequest;

mod timeline_pagination_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        options: Option<tungstn_ipc_types::TimelinePaginationOptions>,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (
            String,
            String,
            Option<tungstn_ipc_types::TimelinePaginationOptions>,
        ) {
            (self.client_id, self.room_id, self.options)
        }
    }
}
pub(in crate::commands::rooms::routing) use timeline_pagination_request::A as TimelinePaginationRequest;

mod send_typing_notice_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        typing: bool,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(self) -> (String, String, bool) {
            (self.client_id, self.room_id, self.typing)
        }
    }
}
pub(in crate::commands::rooms::routing) use send_typing_notice_request::A as SendTypingNoticeRequest;

// The original DTOs define the legacy positional layouts, defaults and diagnostics.
// A scoped payload misrouted to either command must not become a room-wide mark.
pub(in crate::commands::rooms::routing) struct LegacyReceiptRequest<T>(
    pub(in crate::commands::rooms::routing) T,
);

impl<'de, T: serde::de::DeserializeOwned> serde::Deserialize<'de> for LegacyReceiptRequest<T> {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(decoder)?;
        if let Some(field) = [
            "view",
            "scope",
            "generation",
            "parentGeneration",
            "receiptType",
            "receipt_type",
            "threadId",
            "thread_id",
            "rootEventId",
            "root_event_id",
        ]
        .iter()
        .find(|field| value.get(**field).is_some())
        {
            return Err(serde::de::Error::custom(format_args!(
                "scoped receipt field `{field}` on a room-wide command"
            )));
        }
        T::deserialize(value)
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}

pub(in crate::commands::rooms::routing) struct SendFullyReadMarkerPayload {
    pub client_id: String,
    pub room_id: String,
    pub event_id: String,
    pub mode: tungstn_ipc_types::FullyReadMarkerMode,
}

impl<'de> serde::Deserialize<'de> for SendFullyReadMarkerPayload {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct ObjectPayload {
            client_id: String,
            room_id: String,
            event_id: String,
            #[serde(default)]
            mode: Option<tungstn_ipc_types::FullyReadMarkerMode>,
        }

        let value = serde_json::Value::deserialize(decoder)?;
        if value.is_object() {
            let payload = ObjectPayload::deserialize(value).map_err(serde::de::Error::custom)?;
            Ok(Self {
                client_id: payload.client_id,
                room_id: payload.room_id,
                event_id: payload.event_id,
                mode: payload.mode.unwrap_or_default(),
            })
        } else {
            let base = super::ClientRoomEventRequest::deserialize(&value)
                .map_err(serde::de::Error::custom)?;
            Ok(Self {
                client_id: base.client_id,
                room_id: base.room_id,
                event_id: base.event_id,
                mode: tungstn_ipc_types::FullyReadMarkerMode::default(),
            })
        }
    }
}

pub(in crate::commands::rooms::routing) type SendFullyReadMarkerRequest =
    LegacyReceiptRequest<SendFullyReadMarkerPayload>;

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tungstn_ipc_types::TimelinePaginationReason;

    use super::super::{ClientRoomEventKeyRequest, ClientRoomEventRequest, ClientRoomRequest};
    use super::*;

    #[test]
    fn fetch_reply_details_request_names_the_replying_event_explicitly() {
        let request: FetchReplyDetailsRequest =
            serde_json::from_value(json!(["reply-client", "reply-room", "replying-event"]))
                .expect("fetch reply details request");
        assert_eq!(
            request.into_parts(),
            (
                "reply-client".to_owned(),
                "reply-room".to_owned(),
                "replying-event".to_owned()
            )
        );
    }

    #[test]
    fn focused_timeline_request_forwards_none_to_existing_fifty_event_default() {
        let request: OpenRoomTimelineAroundEventRequest =
            serde_json::from_value(json!(["focus-client", "focus-room", "focus-event", null]))
                .expect("focused timeline request");
        assert!(!request.options.items_only);
        assert_eq!(
            request.room.into_parts(),
            (
                "focus-client".to_owned(),
                "focus-room".to_owned(),
                "focus-event".to_owned(),
                None
            )
        );

        let omitted: OpenRoomTimelineAroundEventRequest = serde_json::from_value(json!({
            "clientId": "omitted-client",
            "roomId": "omitted-room",
            "eventId": "omitted-event"
        }))
        .expect("focused timeline request with omitted context count");
        assert_eq!(omitted.room.into_parts().3, None);
        assert!(omitted.options.scope.is_room());
        let scoped: OpenRoomTimelineAroundEventRequest = serde_json::from_value(json!({
            "clientId":"a", "roomId":"!room:test", "eventId":"$reply",
            "scope":{"kind":"thread","root_event_id":"$root"}, "parentGeneration":12
        }))
        .expect("decode scoped focused request");
        assert_eq!(scoped.options.parent_generation, Some(12));
        assert_eq!(
            scoped.options.scope,
            tungstn_ipc_types::TimelineScope::Thread {
                root_event_id: "$root".into()
            }
        );
    }

    #[test]
    fn pagination_request_preserves_none_and_nested_values() {
        let omitted: TimelinePaginationRequest = serde_json::from_value(json!({
            "clientId": "omitted-client",
            "roomId": "omitted-room"
        }))
        .expect("pagination request with omitted options");
        assert!(omitted.into_parts().2.is_none());

        let request: TimelinePaginationRequest = serde_json::from_value(json!([
            "page-client",
            "page-room",
            {
                "limit": 29,
                "requestId": "page-request",
                "reason": "Jump"
            }
        ]))
        .expect("pagination request");
        let (client_id, room_id, options) = request.into_parts();
        let options = options.expect("nested pagination options");
        assert_eq!(client_id, "page-client");
        assert_eq!(room_id, "page-room");
        assert_eq!(options.limit, Some(29));
        assert_eq!(options.request_id, "page-request");
        assert!(matches!(options.reason, TimelinePaginationReason::Jump));
        assert!(!options.include_state_events);

        let with_state_events: TimelinePaginationRequest = serde_json::from_value(json!({
            "clientId": "page-client",
            "roomId": "page-room",
            "options": {
                "limit": 20,
                "requestId": "page-state",
                "reason": "ViewportFill",
                "includeStateEvents": true
            }
        }))
        .expect("pagination request with includeStateEvents");
        assert!(
            with_state_events
                .into_parts()
                .2
                .expect("options")
                .include_state_events
        );

        let forced_open: OpenRoomTimelineRequest = serde_json::from_value(json!({
            "clientId": "open-client",
            "roomId": "!open:example.org",
            "forceRefresh": true
        }))
        .expect("open request with forceRefresh");
        assert_eq!(forced_open.options.force_refresh, Some(true));

        let positional_open: OpenRoomTimelineRequest =
            serde_json::from_value(json!(["open-client", "!open:example.org"]))
                .expect("positional open request");
        assert_eq!(positional_open.options.force_refresh, None);
    }

    #[test]
    fn scoped_receipt_requires_view_generation_and_explicit_visibility() {
        use tungstn_ipc_types::TimelineReceiptType;
        let args = json!({
            "view":{"clientId":"a","roomId":"!r:example.org","scope":{"kind":"thread","root_event_id":"$a"}},
            "generation":12,"eventId":"$reply","receiptType":"m.read.private"
        });
        let decoded: super::SendTimelineReadReceiptRequest =
            serde_json::from_value(args.clone()).expect("decode scoped receipt");
        assert_eq!(decoded.receipt_type, TimelineReceiptType::Private);
        assert_eq!(decoded.generation, 12);
        assert_eq!(
            decoded.view.scope,
            tungstn_ipc_types::TimelineScope::Thread {
                root_event_id: "$a".into()
            }
        );
        for field in ["view", "generation", "receiptType"] {
            let mut missing = args.clone();
            missing.as_object_mut().expect("object").remove(field);
            assert!(
                serde_json::from_value::<super::SendTimelineReadReceiptRequest>(missing).is_err()
            );
        }
        let mut wide = args;
        wide["receiptType"] = json!("m.fully_read");
        assert!(serde_json::from_value::<super::SendTimelineReadReceiptRequest>(wide).is_err());
    }

    #[test]
    fn get_event_read_receipts_request_enforces_strict_contract_and_defaults() {
        let minimal = json!({
            "view": { "clientId": "a", "roomId": "!r:example.org", "scope": { "kind": "room" } },
            "generation": 4,
            "eventId": "$ev:example.org"
        });
        let decoded: super::GetEventReadReceiptsRequest = serde_json::from_value(minimal.clone())
            .expect("decode minimal get_event_read_receipts");
        assert_eq!(decoded.generation, 4);
        assert_eq!(decoded.event_id, "$ev:example.org");
        assert_eq!(decoded.offset, None);
        assert_eq!(decoded.limit, None);

        let paged = json!({
            "view": {
                "clientId": "a",
                "roomId": "!r:example.org",
                "scope": { "kind": "thread", "root_event_id": "$root:example.org" }
            },
            "generation": 9,
            "eventId": "$reply:example.org",
            "offset": 8,
            "limit": 25
        });
        let decoded_paged: super::GetEventReadReceiptsRequest =
            serde_json::from_value(paged).expect("decode paged get_event_read_receipts");
        assert_eq!(decoded_paged.offset, Some(8));
        assert_eq!(decoded_paged.limit, Some(25));
        assert_eq!(
            decoded_paged.view.scope,
            tungstn_ipc_types::TimelineScope::Thread {
                root_event_id: "$root:example.org".into()
            }
        );

        let explicit_nulls = json!({
            "view": { "clientId": "a", "roomId": "!r:example.org", "scope": { "kind": "room" } },
            "generation": 4,
            "eventId": "$ev:example.org",
            "offset": null,
            "limit": null
        });
        let decoded_nulls: super::GetEventReadReceiptsRequest =
            serde_json::from_value(explicit_nulls).expect("decode explicit nulls");
        assert_eq!(decoded_nulls.offset, None);
        assert_eq!(decoded_nulls.limit, None);

        for missing_field in ["view", "generation", "eventId"] {
            let mut invalid = minimal.clone();
            invalid
                .as_object_mut()
                .expect("object")
                .remove(missing_field);
            assert!(
                serde_json::from_value::<super::GetEventReadReceiptsRequest>(invalid).is_err(),
                "missing required field `{missing_field}` must fail"
            );
        }

        let mut with_unknown = minimal.clone();
        with_unknown["extra"] = json!(true);
        assert!(
            serde_json::from_value::<super::GetEventReadReceiptsRequest>(with_unknown).is_err(),
            "unknown JSON field must be rejected by deny_unknown_fields"
        );

        let mut negative_offset = minimal;
        negative_offset["offset"] = json!(-1);
        assert!(
            serde_json::from_value::<super::GetEventReadReceiptsRequest>(negative_offset).is_err(),
            "negative offset must be rejected"
        );
    }

    #[test]
    fn fully_read_marker_rejects_scoped_arguments() {
        for (key, value) in [
            ("scope", json!({"kind":"thread","root_event_id":"$a"})),
            (
                "view",
                json!({"clientId":"a","roomId":"!r:test","scope":{"kind":"room"}}),
            ),
            ("generation", json!(9)),
            ("receiptType", json!("m.read.private")),
            ("thread_id", json!("$a")),
        ] {
            let args = json!({"clientId":"a","roomId":"!r:test","eventId":"$e",(key):value});
            assert!(serde_json::from_value::<SendFullyReadMarkerRequest>(args).is_err());
        }
    }

    #[test]
    fn fully_read_marker_supports_optional_mode_and_legacy_forms() {
        use tungstn_ipc_types::FullyReadMarkerMode;

        let default_obj: SendFullyReadMarkerRequest = serde_json::from_value(json!({
            "clientId": "a", "roomId": "!r:test", "eventId": "$e"
        }))
        .expect("default object form");
        assert_eq!(default_obj.0.mode, FullyReadMarkerMode::AdvanceOnly);

        let null_mode: SendFullyReadMarkerRequest = serde_json::from_value(json!({
            "clientId": "a", "roomId": "!r:test", "eventId": "$e", "mode": null
        }))
        .expect("null mode defaults to advance_only");
        assert_eq!(null_mode.0.mode, FullyReadMarkerMode::AdvanceOnly);

        let explicit: SendFullyReadMarkerRequest = serde_json::from_value(json!({
            "clientId": "a", "roomId": "!r:test", "eventId": "$e", "mode": "explicit_reposition"
        }))
        .expect("explicit_reposition mode");
        assert_eq!(explicit.0.mode, FullyReadMarkerMode::ExplicitReposition);

        let positional: SendFullyReadMarkerRequest =
            serde_json::from_value(json!(["a", "!r:test", "$e"])).expect("legacy positional form");
        assert_eq!(positional.0.mode, FullyReadMarkerMode::AdvanceOnly);

        assert!(
            serde_json::from_value::<SendFullyReadMarkerRequest>(json!({
                "clientId": "a", "roomId": "!r:test", "eventId": "$e", "mode": "bogus"
            }))
            .is_err()
        );

        assert!(
            serde_json::from_value::<SendFullyReadMarkerRequest>(json!({
                "clientId": "a", "roomId": "!r:test", "eventId": "$e", "extra": true
            }))
            .is_err(),
            "unknown JSON fields on send_fully_read_marker object payload must be rejected"
        );
    }

    #[test]
    fn mark_room_as_read_and_set_room_marked_unread_enforce_strict_contracts() {
        use tungstn_ipc_types::TimelineReceiptType;

        let private: MarkRoomAsReadRequest = serde_json::from_value(json!({
            "clientId": "a",
            "roomId": "!r:test",
            "receiptType": "m.read.private"
        }))
        .expect("private mark_room_as_read request");
        assert_eq!(private.receipt_type, TimelineReceiptType::Private);

        let public: MarkRoomAsReadRequest = serde_json::from_value(json!({
            "clientId": "a",
            "roomId": "!r:test",
            "receiptType": "m.read"
        }))
        .expect("public mark_room_as_read request");
        assert_eq!(public.receipt_type, TimelineReceiptType::Public);

        // Missing receiptType, invalid receiptType, or unknown fields must fail.
        for invalid in [
            json!({ "clientId": "a", "roomId": "!r:test" }),
            json!({ "clientId": "a", "roomId": "!r:test", "receiptType": "m.fully_read" }),
            json!({ "clientId": "a", "roomId": "!r:test", "receiptType": "m.read.private", "extra": true }),
        ] {
            assert!(serde_json::from_value::<MarkRoomAsReadRequest>(invalid).is_err());
        }

        let unread: SetRoomMarkedUnreadRequest = serde_json::from_value(json!({
            "clientId": "a",
            "roomId": "!r:test",
            "unread": true
        }))
        .expect("set_room_marked_unread request");
        assert!(unread.unread);

        for invalid in [
            json!({ "clientId": "a", "roomId": "!r:test" }),
            json!({ "clientId": "a", "roomId": "!r:test", "unread": true, "extra": 1 }),
        ] {
            assert!(serde_json::from_value::<SetRoomMarkedUnreadRequest>(invalid).is_err());
        }
    }

    #[test]
    fn typing_and_unsubscribe_mappings_preserve_values() {
        let typing: SendTypingNoticeRequest =
            serde_json::from_value(json!(["typing-client", "typing-room", true]))
                .expect("typing request");
        assert_eq!(
            typing.into_parts(),
            ("typing-client".to_owned(), "typing-room".to_owned(), true)
        );

        let unsubscribe: UnsubscribeRequest =
            serde_json::from_value(json!(["subscription-sentinel"])).expect("unsubscribe request");
        assert_eq!(unsubscribe.into_parts(), "subscription-sentinel");
    }

    #[test]
    fn reused_room_event_contracts_keep_timeline_sentinel_order() {
        let room: ClientRoomRequest =
            serde_json::from_value(json!(["room-client", "room-id"])).expect("room request");
        assert_eq!(
            (room.client_id.as_str(), room.room_id.as_str()),
            ("room-client", "room-id")
        );

        let event: ClientRoomEventRequest =
            serde_json::from_value(json!(["event-client", "event-room", "event-id"]))
                .expect("event request");
        assert_eq!(event.client_id, "event-client");
        assert_eq!(event.room_id, "event-room");
        assert_eq!(event.event_id, "event-id");

        let reaction: ClientRoomEventKeyRequest = serde_json::from_value(json!([
            "reaction-client",
            "reaction-room",
            "reaction-event",
            "reaction-key"
        ]))
        .expect("reaction request");
        assert_eq!(reaction.client_id, "reaction-client");
        assert_eq!(reaction.room_id, "reaction-room");
        assert_eq!(reaction.event_id, "reaction-event");
        assert_eq!(reaction.key, "reaction-key");
    }

    #[test]
    fn warm_room_intent_request_enforces_strict_contract() {
        use tungstn_ipc_types::WarmRoomIntentKind;

        let hover: WarmRoomIntentRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "roomId": "!room:example.org",
            "intent": "hover"
        }))
        .expect("hover request decodes");
        assert_eq!(hover.client_id, "client-1");
        assert_eq!(hover.room_id, "!room:example.org");
        assert_eq!(hover.intent, WarmRoomIntentKind::Hover);

        let press: WarmRoomIntentRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "roomId": "!room:example.org",
            "intent": "press"
        }))
        .expect("press request decodes");
        assert_eq!(press.intent, WarmRoomIntentKind::Press);

        for invalid in [
            json!({ "clientId": "client-1", "roomId": "!room:example.org" }),
            json!({ "clientId": "client-1", "roomId": "!room:example.org", "intent": "click" }),
            json!({ "clientId": "client-1", "roomId": "!room:example.org", "intent": "hover", "extra": true }),
        ] {
            assert!(serde_json::from_value::<WarmRoomIntentRequest>(invalid).is_err());
        }
    }

    #[test]
    fn set_warming_context_request_rejects_unknown_fields_on_request_and_candidate() {
        let valid: SetWarmingContextRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "contextSeq": 1,
            "scopeKey": "space:!s1:example.org",
            "activeRoomId": "!active:example.org",
            "candidates": [
                {
                    "roomId": "!room:example.org",
                    "kind": "text",
                    "score": 120.0,
                    "memberCount": 8,
                    "lastEventTs": 1700000000000_u64
                }
            ]
        }))
        .expect("valid SetWarmingContextRequest decodes");
        assert_eq!(valid.candidates.len(), 1);

        // Unknown field on outer request must be rejected.
        assert!(
            serde_json::from_value::<SetWarmingContextRequest>(json!({
                "clientId": "client-1",
                "contextSeq": 1,
                "scopeKey": "home",
                "activeRoomId": null,
                "candidates": [],
                "extra": true
            }))
            .is_err()
        );

        // Unknown field on nested WarmingCandidate must be rejected.
        assert!(
            serde_json::from_value::<SetWarmingContextRequest>(json!({
                "clientId": "client-1",
                "contextSeq": 1,
                "scopeKey": "home",
                "activeRoomId": null,
                "candidates": [
                    {
                        "roomId": "!room:example.org",
                        "kind": "text",
                        "score": 100,
                        "memberCount": 4,
                        "lastEventTs": null,
                        "extraCandidateField": 1
                    }
                ]
            }))
            .is_err()
        );
    }
}
