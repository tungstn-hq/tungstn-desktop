use matrix_sdk::{
    event_handler::EventHandlerDropGuard,
    ruma::events::{SyncEphemeralRoomEvent, typing::TypingEventContent},
};
use parking_lot::Mutex;
use tokio::task::JoinHandle;

use super::RoomListObserver;
use crate::event_bus::AppEvent;

pub(super) struct SyncEventHandlers {
    owner: Mutex<Option<OwnedSyncEventHandlers>>,
}

impl SyncEventHandlers {
    pub(super) fn new() -> Self {
        Self {
            owner: Mutex::new(None),
        }
    }

    fn register(&self, service: &RoomListObserver) {
        let mut owner = self.owner.lock();
        if owner.is_some() {
            return;
        }

        let mut handlers = vec![
            service.register_typing_handler(),
            service.register_receipt_handler(),
            service.register_fully_read_handler(),
            service.register_marked_unread_handler(),
            service.register_unstable_marked_unread_handler(),
            service.register_power_levels_handler(),
            service.register_power_level_tags_handler(),
            service.register_member_handler(),
            service.register_pins_handler(),
            service.register_call_member_handler(),
            service.register_emoticon_state_handler(),
            service.register_emoticon_account_data_handler(),
            service.register_message_handler(),
            service.register_redaction_handler(),
            service.register_personal_soundboard_rooms_handler(),
        ];
        handlers.extend(crate::voip::signaling::register_owned_call_handlers(
            &service.session.client,
            service.client_id.clone(),
            service.events.clone(),
        ));
        *owner = Some(OwnedSyncEventHandlers {
            handlers,
            observers: [
                service.register_ignored_users_handler(),
                service.observe_room_keys(),
            ],
        });
        drop(owner);
    }

    async fn stop(&self) {
        let owner = self.owner.lock().take();
        if let Some(owner) = owner {
            owner.stop().await;
        }
    }
}

struct OwnedSyncEventHandlers {
    handlers: Vec<EventHandlerDropGuard>,
    observers: [JoinHandle<()>; 2],
}

impl OwnedSyncEventHandlers {
    async fn stop(mut self) {
        self.handlers.clear();
        for task in &mut self.observers {
            task.abort();
            let _ = task.await;
        }
    }
}

impl Drop for OwnedSyncEventHandlers {
    fn drop(&mut self) {
        for task in &self.observers {
            task.abort();
        }
    }
}

impl RoomListObserver {
    pub(in crate::sync) fn register_event_handlers(&self) {
        self.event_handlers.register(self);
    }

    pub(in crate::sync) async fn stop_event_handlers(&self) {
        self.event_handlers.stop().await;
    }

    fn register_emoticon_state_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::AnySyncStateEvent;
        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        // Raw handler ensures updates wake the UI for both v1.19 and legacy image pack/sidecar types.
        let handle = self.session.client.add_event_handler(
            move |raw: matrix_sdk::ruma::serde::Raw<AnySyncStateEvent>, room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    let event_type = raw.get_field::<String>("type").ok().flatten();
                    if should_emit_emoticon_state_event(
                        session.is_hidden_vault_room(room.room_id()),
                        room.state(),
                        event_type.as_deref(),
                    ) {
                        events.emit(AppEvent::EmoticonsChanged {
                            client_id,
                            room_id: Some(room.room_id().to_string()),
                        });
                    }
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_emoticon_account_data_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::{events::AnyGlobalAccountDataEvent, serde::Raw};
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle =
            self.session
                .client
                .add_event_handler(move |raw: Raw<AnyGlobalAccountDataEvent>| {
                    let client_id = client_id.clone();
                    let events = events.clone();
                    async move {
                        let event_type = raw.get_field::<String>("type").ok().flatten();
                        if is_emoticon_account_data_event_type(event_type.as_deref()) {
                            events.emit(AppEvent::EmoticonsChanged {
                                client_id,
                                room_id: None,
                            });
                        }
                    }
                });
        self.event_handler_drop_guard(handle)
    }

    fn register_call_member_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::AnySyncStateEvent;
        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        // Raw handler ensures updates still wake the UI for both legacy and stable call.member types.
        let handle = self.session.client.add_event_handler(
            move |raw: matrix_sdk::ruma::serde::Raw<AnySyncStateEvent>, room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id())
                        || room.state() != matrix_sdk::RoomState::Joined
                    {
                        return;
                    }
                    let event_type = raw.get_field::<String>("type").ok().flatten();
                    if matches!(
                        event_type.as_deref(),
                        Some("org.matrix.msc3401.call.member" | "m.call.member")
                    ) {
                        events.emit(AppEvent::RoomVoiceParticipantsChanged {
                            client_id,
                            room_id: room.room_id().to_string(),
                        });
                    }
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_pins_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::room::pinned_events::SyncRoomPinnedEventsEvent;
        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        // The raw event also wakes readers for lists containing an unrecognized ID.
        let handle = self.session.client.add_event_handler(
            move |raw: matrix_sdk::ruma::serde::Raw<SyncRoomPinnedEventsEvent>,
                  room: matrix_sdk::Room| {
                let session = session.clone();
                let events = events.clone();
                let client_id = client_id.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id()) {
                        return;
                    }
                    if room.state() == matrix_sdk::RoomState::Joined
                        && raw
                            .get_field::<String>("state_key")
                            .ok()
                            .flatten()
                            .as_deref()
                            == Some("")
                    {
                        let room_id = room.room_id().to_string();
                        let homeserver = room.client().homeserver().to_string();
                        crate::room::Timeline::clear_pins_miss_cache(
                            &client_id,
                            &homeserver,
                            &room_id,
                        );
                        if let Ok(event_ids) =
                            crate::room::Timeline::from_matrix_room(client_id.clone(), room.clone())
                                .list_room_pins()
                                .await
                        {
                            events.emit(AppEvent::RoomPinsChanged {
                                client_id,
                                room_id,
                                event_ids,
                            });
                        }
                    }
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn observe_room_keys(&self) -> JoinHandle<()> {
        use futures_util::{StreamExt, pin_mut};
        let session = self.session.clone();
        let client = self.session.client.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        tokio::spawn(async move {
            let Some(keys) = client.encryption().room_keys_received_stream().await else {
                return;
            };
            pin_mut!(keys);
            while let Some(update) = keys.next().await {
                let rooms: std::collections::HashSet<_> = match update {
                    Ok(batch) => batch.into_iter().map(|key| key.room_id).collect(),
                    Err(_) => client
                        .joined_rooms()
                        .into_iter()
                        .filter(|room| room.encryption_state().is_encrypted())
                        .map(|room| room.room_id().to_owned())
                        .collect(),
                };
                for room_id in rooms {
                    if session.is_hidden_vault_room(&room_id) {
                        continue;
                    }
                    events.emit(AppEvent::RoomPreviewChanged {
                        client_id: client_id.clone(),
                        room_id: room_id.to_string(),
                        event_id: None,
                    });
                }
            }
        })
    }

    fn register_power_levels_handler(&self) -> EventHandlerDropGuard {
        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |_: matrix_sdk::ruma::events::room::power_levels::SyncRoomPowerLevelsEvent,
                  room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id()) {
                        return;
                    }
                    events.emit(AppEvent::RoomUpdated {
                        client_id,
                        room_id: room.room_id().to_string(),
                    });
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_member_handler(&self) -> EventHandlerDropGuard {
        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |_: matrix_sdk::ruma::events::room::member::SyncRoomMemberEvent,
                  room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id()) {
                        return;
                    }
                    events.emit(AppEvent::RoomUpdated {
                        client_id,
                        room_id: room.room_id().to_string(),
                    });
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_power_level_tags_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::AnySyncStateEvent;
        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |raw: matrix_sdk::ruma::serde::Raw<AnySyncStateEvent>, room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id())
                        || room.state() != matrix_sdk::RoomState::Joined
                    {
                        return;
                    }
                    let event_type = raw.get_field::<String>("type").ok().flatten();
                    if !matches!(
                        event_type.as_deref(),
                        Some(
                            crate::room::CINNY_POWER_LEVEL_TAGS_EVENT_TYPE
                                | crate::room::MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE
                        )
                    ) {
                        return;
                    }
                    if raw
                        .get_field::<String>("state_key")
                        .ok()
                        .flatten()
                        .as_deref()
                        != Some("")
                    {
                        return;
                    }
                    let room_id = room.room_id().to_string();
                    let homeserver = room.client().homeserver().to_string();
                    crate::room::members::clear_power_level_tags_miss_cache(
                        &client_id,
                        &homeserver,
                        &room_id,
                    );
                    events.emit(AppEvent::RoomUpdated { client_id, room_id });
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_receipt_handler(&self) -> EventHandlerDropGuard {
        use std::collections::HashMap;

        use matrix_sdk::ruma::events::receipt::{ReceiptEventContent, ReceiptThread, ReceiptType};

        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |event: SyncEphemeralRoomEvent<ReceiptEventContent>, room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id())
                        || room.state() != matrix_sdk::RoomState::Joined
                    {
                        return;
                    }
                    let own_user_id = room.own_user_id();
                    let mut updates: HashMap<Option<String>, (u64, String)> = HashMap::new();
                    let mut saw_own_room_receipt = false;
                    for (event_id, by_type) in &event.content.0 {
                        for kind in [ReceiptType::Read, ReceiptType::ReadPrivate] {
                            let Some(receipt) = by_type.get(&kind).and_then(|u| u.get(own_user_id))
                            else {
                                continue;
                            };
                            let key = match &receipt.thread {
                                ReceiptThread::Thread(root) => Some(root.to_string()),
                                ReceiptThread::Unthreaded => {
                                    saw_own_room_receipt = true;
                                    None
                                }
                                ReceiptThread::Main => {
                                    saw_own_room_receipt = true;
                                    continue;
                                }
                                _ => continue,
                            };
                            let ts = receipt.ts.map_or(0, |value| u64::from(value.0));
                            let entry = updates
                                .entry(key)
                                .or_insert_with(|| (ts, event_id.to_string()));
                            if ts >= entry.0 {
                                *entry = (ts, event_id.to_string());
                            }
                        }
                    }
                    let room_id = room.room_id().to_string();
                    for (root_id, (_, event_id)) in updates {
                        events.emit(AppEvent::ThreadReadReceiptUpdated {
                            client_id: client_id.clone(),
                            room_id: room_id.clone(),
                            root_id,
                            event_id,
                        });
                    }
                    if saw_own_room_receipt && !room.is_space() {
                        let room_id = room.room_id().to_owned();
                        let summary = crate::room::RoomHandle::from_matrix_room(&client_id, room)
                            .local_summary()
                            .await;
                        if !session.is_hidden_vault_room(&room_id) {
                            events.emit(AppEvent::RoomListEntryUpdated { room: summary });
                        }
                    }
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_fully_read_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::{RoomAccountDataEvent, fully_read::FullyReadEventContent};

        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |event: RoomAccountDataEvent<FullyReadEventContent>, room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id())
                        || room.state() != matrix_sdk::RoomState::Joined
                    {
                        return;
                    }
                    events.emit(AppEvent::RoomReadMarkerUpdated {
                        client_id,
                        room_id: room.room_id().to_string(),
                        event_id: event.content.event_id.to_string(),
                    });
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_marked_unread_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::{
            RoomAccountDataEvent, marked_unread::MarkedUnreadEventContent,
        };

        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |_: RoomAccountDataEvent<MarkedUnreadEventContent>, room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    emit_room_summary_if_visible(&session, &client_id, &events, room).await;
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_unstable_marked_unread_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::events::{
            RoomAccountDataEvent, marked_unread::UnstableMarkedUnreadEventContent,
        };

        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |_: RoomAccountDataEvent<UnstableMarkedUnreadEventContent>,
                  room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    emit_room_summary_if_visible(&session, &client_id, &events, room).await;
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }

    fn register_typing_handler(&self) -> EventHandlerDropGuard {
        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle = self.session.client.add_event_handler(
            move |event: SyncEphemeralRoomEvent<TypingEventContent>, room: matrix_sdk::Room| {
                let session = session.clone();
                let client_id = client_id.clone();
                let events = events.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id()) {
                        return;
                    }
                    events.emit(AppEvent::TypingChanged {
                        client_id,
                        room_id: room.room_id().to_string(),
                        user_ids: event
                            .content
                            .user_ids
                            .iter()
                            .map(|user_id| user_id.to_string())
                            .collect(),
                    });
                }
            },
        );
        self.session.client.event_handler_drop_guard(handle)
    }

    fn register_personal_soundboard_rooms_handler(&self) -> EventHandlerDropGuard {
        use matrix_sdk::ruma::{OwnedRoomId, events::AnyGlobalAccountDataEvent, serde::Raw};

        let session = self.session.clone();
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let handle =
            self.session
                .client
                .add_event_handler(move |raw: Raw<AnyGlobalAccountDataEvent>| {
                    let session = session.clone();
                    let client_id = client_id.clone();
                    let events = events.clone();
                    async move {
                        let event_type = raw.get_field::<String>("type").ok().flatten();
                        if event_type.as_deref()
                            != Some(crate::soundboard::PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                        {
                            return;
                        }
                        let content = raw
                            .get_field::<serde_json::Map<String, serde_json::Value>>("content")
                            .ok()
                            .flatten()
                            .unwrap_or_default();
                        let parsed = crate::soundboard::parse_personal_soundboard_rooms(&content);
                        let next = parsed
                            .room_ids
                            .into_iter()
                            .filter_map(|id| OwnedRoomId::try_from(id).ok())
                            .collect();
                        let (newly_hidden, _) = session.replace_hidden_vault_rooms(next);
                        for room_id in newly_hidden {
                            events.emit(AppEvent::RoomListEntryRemoved {
                                client_id: client_id.clone(),
                                room_id: room_id.to_string(),
                            });
                        }
                    }
                });
        self.event_handler_drop_guard(handle)
    }

    fn register_ignored_users_handler(&self) -> JoinHandle<()> {
        let client_id = self.client_id.clone();
        let events = self.events.clone();
        let mut ignored_users = self.session.client.subscribe_to_ignore_user_list_changes();

        tokio::spawn(async move {
            while let Some(user_ids) = ignored_users.next().await {
                events.emit(AppEvent::IgnoredUsersChanged {
                    client_id: client_id.clone(),
                    user_ids: user_ids.into_iter().map(Into::into).collect(),
                });
            }
        })
    }
}

const ACCOUNT_EMOTICON_EVENT_TYPES: [&str; 3] = [
    crate::client::IMAGE_PACK_ROOMS_EVENT_TYPE,
    crate::client::LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE,
    crate::client::USER_EMOTES_EVENT_TYPE,
];

fn is_emoticon_state_event_type(event_type: &str) -> bool {
    matches!(
        event_type,
        crate::room::ROOM_IMAGE_PACK_EVENT_TYPE
            | crate::room::LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE
            | crate::room::LEGACY_ROOM_EMOTES_EVENT_TYPE
            | crate::room::TUNGSTN_EMOJI_META_EVENT_TYPE
            | crate::room::TUNGSTN_EMOJI_REPAIR_EVENT_TYPE
            | crate::room::TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE
    )
}

fn should_emit_emoticon_state_event(
    is_hidden_vault: bool,
    room_state: matrix_sdk::RoomState,
    event_type: Option<&str>,
) -> bool {
    !is_hidden_vault
        && room_state == matrix_sdk::RoomState::Joined
        && event_type.is_some_and(is_emoticon_state_event_type)
}

fn is_emoticon_account_data_event_type(event_type: Option<&str>) -> bool {
    event_type.is_some_and(|event_type| ACCOUNT_EMOTICON_EVENT_TYPES.contains(&event_type))
}

async fn emit_room_summary_if_visible(
    session: &crate::client::ClientSession,
    client_id: &str,
    events: &crate::event_bus::EventBus,
    room: matrix_sdk::Room,
) {
    let room_id = room.room_id().to_owned();
    if session.is_hidden_vault_room(&room_id)
        || room.state() != matrix_sdk::RoomState::Joined
        || room.is_space()
    {
        return;
    }
    let summary = crate::room::RoomHandle::from_matrix_room(client_id, room)
        .local_summary()
        .await;
    if session.is_hidden_vault_room(&room_id) {
        return;
    }
    events.emit(AppEvent::RoomListEntryUpdated { room: summary });
}
