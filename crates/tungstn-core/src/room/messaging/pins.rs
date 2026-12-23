use matrix_sdk::{
    Room, RoomState,
    config::RequestConfig,
    deserialized_responses::RawAnySyncOrStrippedState,
    ruma::{
        EventId,
        api::{
            client::state::{
                get_state_event_for_key::v3 as get_state, send_state_event::v3 as send_state,
            },
            error::ErrorKind,
        },
        events::StateEventType,
        serde::Raw,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, value::RawValue};

use super::Timeline;
use crate::error::{CoreError, Result};

#[derive(Default, Deserialize, Serialize)]
struct PinContent {
    pinned: Vec<String>,
    #[serde(flatten)]
    other: Map<String, Value>,
}

impl PinContent {
    fn from_event(raw: &RawValue) -> Result<Self> {
        let event: Value = serde_json::from_str(raw.get())?;
        // Servers predating the format parameter can return content alone.
        if event.get("state_key").is_none() && event.get("pinned").is_some() {
            return Ok(serde_json::from_value(event)?);
        }
        if event["type"] != "m.room.pinned_events" || event["state_key"] != "" {
            return Err(CoreError::msg("Unexpected pinned state event"));
        }
        if event
            .pointer("/unsigned/redacted_because")
            .is_some_and(Value::is_object)
        {
            return Ok(Self::default());
        }
        Ok(serde_json::from_value(event["content"].clone())?)
    }

    async fn fetch(room: &Room) -> Result<Self> {
        let mut request = get_state::Request::new(
            room.room_id().to_owned(),
            StateEventType::RoomPinnedEvents,
            String::new(),
        );
        request.format = get_state::StateEventFormat::Event;
        match room.client().send(request).await {
            Ok(response) => Self::from_event(&response.event_or_content),
            Err(error)
                if error.as_client_api_error().is_some_and(|e| {
                    e.status_code.as_u16() == 404
                        && matches!(e.error_kind(), Some(ErrorKind::NotFound))
                }) =>
            {
                Ok(Self::default())
            }
            Err(error) => Err(error.into()),
        }
    }
}

impl Timeline {
    /// Membership and display order come from the empty-key state event, including
    /// entries whose timeline event is unavailable to this reader.
    pub async fn list_room_pins(&self) -> Result<Vec<String>> {
        if self.room.state() != RoomState::Joined {
            return Err(CoreError::RoomNotFound(self.room_id()));
        }
        let state = match self
            .room
            .get_state_event(StateEventType::RoomPinnedEvents, "")
            .await?
        {
            Some(RawAnySyncOrStrippedState::Sync(event)) => PinContent::from_event(event.json())?,
            Some(RawAnySyncOrStrippedState::Stripped(_)) | None => {
                PinContent::fetch(&self.room).await?
            }
        };
        Ok(state.pinned)
    }

    /// The timeline manager holds the room lock through this read and replacement.
    pub(crate) async fn set_room_pin(
        &self,
        event_id: &EventId,
        pinned: bool,
    ) -> Result<Vec<String>> {
        if self.room.state() != RoomState::Joined {
            return Err(CoreError::RoomNotFound(self.room_id()));
        }
        if !self
            .room
            .power_levels_or_default()
            .await
            .user_can_send_state(self.room.own_user_id(), StateEventType::RoomPinnedEvents)
        {
            return Err(CoreError::msg(
                "Permission to change pinned messages is required",
            ));
        }
        let mut state = PinContent::fetch(&self.room).await?;
        if state.pinned.iter().any(|id| id == event_id.as_str()) == pinned {
            return Ok(state.pinned);
        }
        if pinned {
            state.pinned.push(event_id.to_string());
        } else {
            state.pinned.retain(|id| id != event_id.as_str());
        }
        let request = send_state::Request::new_raw(
            self.room.room_id().to_owned(),
            StateEventType::RoomPinnedEvents,
            String::new(),
            Raw::new(&state)?.cast_unchecked(),
        );
        // A retry must repeat the GET as a peer may have changed the list since this attempt.
        self.room
            .client()
            .send(request)
            .with_request_config(RequestConfig::new().disable_retry())
            .await?;
        Ok(state.pinned)
    }
}
