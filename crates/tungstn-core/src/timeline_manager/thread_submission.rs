//! Durable receipts for the handoff between the encrypted editor and the SDK.
//! The SDK owns all actual queued content, Matrix transactions, and delivery.
use matrix_sdk::{Room, send_queue::LocalEchoContent};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tungstn_ipc_types::{ThreadSubmissionState as State, TimelineView};
use uuid::Uuid;

use super::{TimelineManager, thread_send::thread_root};
use crate::{
    error::{CoreError, Result},
    room::RoomHandle,
};

pub(super) const SUBMISSION_FIELD: &str = "chat.tungstn.submission_id";

pub(super) struct Receipt {
    key: String,
    destination: [u8; 32],
}

#[derive(Serialize, Deserialize)]
struct StoredReceipt {
    destination: [u8; 32],
    state: State,
}

impl Receipt {
    pub(super) fn new(view: &TimelineView, id: Uuid) -> Self {
        let mut hash = Sha256::new();
        hash.update(view.client_id.as_bytes());
        hash.update([0]);
        hash.update(view.room_id.as_bytes());
        hash.update([0]);
        if let tungstn_ipc_types::TimelineScope::Thread { root_event_id } = &view.scope {
            hash.update(root_event_id.as_bytes());
        }
        Self {
            key: format!("tungstn.thread-submission.v1.{id}"),
            destination: hash.finalize().into(),
        }
    }

    pub(super) async fn state(&self, room: &Room) -> Result<Option<State>> {
        let Some(bytes) = room
            .client()
            .state_store()
            .get_custom_value(self.key.as_bytes())
            .await
            .map_err(anyhow::Error::from)?
        else {
            return Ok(None);
        };
        let saved: StoredReceipt = serde_json::from_slice(&bytes).map_err(anyhow::Error::from)?;
        if saved.destination != self.destination {
            return Err(CoreError::msg(
                "Submission belongs to a different destination",
            ));
        }
        Ok(Some(saved.state))
    }

    pub(super) async fn save(&self, room: &Room, state: State) -> Result<()> {
        // Custom KV may be unencrypted. Persist only the opaque operation ID,
        // destination digest and state. All recoverable text stays encrypted.
        let bytes = serde_json::to_vec(&StoredReceipt {
            destination: self.destination,
            state,
        })
        .map_err(anyhow::Error::from)?;
        room.client()
            .state_store()
            .set_custom_value_no_read(self.key.as_bytes(), bytes)
            .await
            .map_err(anyhow::Error::from)?;
        Ok(())
    }
}

fn matches_submission(content: &serde_json::Value, root: &str, id: &str) -> bool {
    let rel = &content["m.relates_to"];
    content[SUBMISSION_FIELD] == id && rel["rel_type"] == "m.thread" && rel["event_id"] == root
}

impl TimelineManager {
    pub async fn check_thread_submission(
        &self,
        handle: &RoomHandle,
        view: &TimelineView,
        id: Uuid,
    ) -> Result<State> {
        let root = thread_root(view)?;
        if handle.client_id != view.client_id || handle.room_id() != view.room_id {
            return Err(CoreError::msg("Thread destination has changed"));
        }
        let _guard = self.thread_submissions.lock(id).await;
        let room = handle.matrix_room();
        let receipt = Receipt::new(view, id);
        match receipt.state(&room).await? {
            Some(State::Unknown) => {}
            Some(known) => return Ok(known),
            None => {
                // Fence an old IPC request that might arrive after this status check.
                receipt.save(&room, State::Unsent).await?;
                return Ok(State::Unsent);
            }
        }
        let id = id.to_string();
        let (entries, _) = room
            .send_queue()
            .subscribe()
            .await
            .map_err(anyhow::Error::from)?;
        let queued = entries.iter().any(|entry| {
            let LocalEchoContent::Event {
                serialized_event, ..
            } = &entry.content
            else {
                return false;
            };
            let (raw, ty) = serialized_event.raw();
            ty == "m.room.message"
                && raw
                    .deserialize_as::<serde_json::Value>()
                    .is_ok_and(|content| matches_submission(&content, root.as_str(), &id))
        });
        let accepted = if queued {
            true
        } else {
            let (cache, _guard) = room
                .client()
                .event_cache()
                .ok_or_else(|| anyhow::anyhow!("Event cache is not available"))?
                .room(room.room_id())
                .await
                .map_err(anyhow::Error::from)?;
            cache
                .events()
                .await
                .map_err(anyhow::Error::from)?
                .iter()
                .any(|event| {
                    let raw = event.raw();
                    raw.get_field::<String>("sender").ok().flatten().as_deref()
                        == Some(room.own_user_id().as_str())
                        && raw.get_field::<String>("type").ok().flatten().as_deref()
                            == Some("m.room.message")
                        && raw
                            .get_field::<serde_json::Value>("content")
                            .ok()
                            .flatten()
                            .is_some_and(|content| matches_submission(&content, root.as_str(), &id))
                })
        };
        if accepted {
            receipt.save(&room, State::Accepted).await?;
            return Ok(State::Accepted);
        }
        Ok(State::Unknown)
    }
}
