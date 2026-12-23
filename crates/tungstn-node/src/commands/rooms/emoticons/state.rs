use tungstn_core::emoticons::RoomEmoticonState;
use url::Url;

use super::super::with_visible_non_space_room_handle;
use crate::commands::error_projection::map_command_error;
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms) async fn get_room_emoticon_state(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomEmoticonState> {
    let clients = state.app.clients().clone();
    let emoji_healing = state.app.emoji_healing().clone();
    let lookup_client_id = client_id.clone();
    let lookup_room_id = room_id.clone();
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        let mut emoticon_state = handle.emoticons().state().await.map_err(|e| {
            map_command_error(
                e,
                "Failed to get room emoticons",
                "Failed to load room emoticons",
            )
        })?;
        attach_local_emoji_cache(
            &mut emoticon_state,
            &clients
                .room_emoji_cache(&lookup_client_id, &lookup_room_id)
                .map_err(crate::error::project_core_error)?,
            &emoji_healing,
            &lookup_client_id,
            &lookup_room_id,
        );
        Ok(emoticon_state)
    })
    .await
}

fn attach_local_emoji_cache(
    emoticon_state: &mut RoomEmoticonState,
    emoji_cache: &tungstn_core::emoji_cache::RoomEmojiCache,
    emoji_healing: &tungstn_core::emoji_healing::EmojiHealingStore,
    client_id: &str,
    room_id: &str,
) {
    for pack in &mut emoticon_state.packs {
        for emoticon in &mut pack.emoticons {
            if let Some(emoji_id) = emoticon.emoji_id.as_deref()
                && let Some(record) = emoji_healing.get(client_id, room_id, emoji_id)
            {
                emoticon.last_fetch_failed_at = record.last_fetch_failed_at;
                emoticon.last_validated_at = record.last_validated_at;
                emoticon.last_validated_url = record.last_validated_url;
                emoticon.last_request_opened_at = record.last_request_opened_at;
                emoticon.last_request_claimed_at = record.last_request_claimed_at;
                emoticon.last_repair_published_at = record.last_repair_published_at;
                emoticon.bad_candidate_urls = record.bad_candidate_urls;
                emoticon.bad_publishers = record.bad_publishers;
            }

            let Some(sha256) = emoticon.sha256.as_deref() else {
                continue;
            };
            if emoji_cache.has(sha256) {
                let local = Url::parse_with_params(
                    "tungstn-media-playback://emoji",
                    &[
                        ("clientId", client_id),
                        ("roomId", room_id),
                        ("sha256", sha256),
                    ],
                );
                emoticon.local_url = local.ok().map(String::from);
                emoticon.has_local_verified_copy = true;
            }
        }
    }
}
