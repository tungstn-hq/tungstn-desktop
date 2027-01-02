use std::collections::HashSet;

use tungstn_core::emoticons::{EmoticonPack, RoomEmoticonState};
use tungstn_ipc_types::GlobalEmoticonPack;
use url::Url;

use super::super::with_visible_joined_room_and_client;
use crate::commands::error_projection::map_command_error;
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms) async fn get_room_emoticon_state(
    state: &AppState,
    client_id: String,
    room_id: String,
    local_only: bool,
) -> Result<RoomEmoticonState> {
    let clients = state.app.clients().clone();
    let emoji_healing = state.app.emoji_healing().clone();
    let lookup_client_id = client_id.clone();
    let lookup_room_id = room_id.clone();
    with_visible_joined_room_and_client(state, &client_id, &room_id, |client, handle| async move {
        let emoticons = handle.emoticons();
        let mut emoticon_state = if local_only {
            emoticons.local_state().await
        } else {
            emoticons.state().await
        }
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to get room emoticons",
                "Failed to load room emoticons",
            )
        })?;
        attach_local_emoji_cache_to_packs(
            &mut emoticon_state.packs,
            &clients
                .room_emoji_cache(&lookup_client_id, &lookup_room_id)
                .map_err(crate::error::project_core_error)?,
            &emoji_healing,
            &lookup_client_id,
            &lookup_room_id,
        );

        let ancestor_spaces = match client
            .joined_ancestor_spaces_for_room(&lookup_room_id)
            .await
        {
            Ok(spaces) => spaces,
            Err(error) => {
                tracing::debug!(
                    client_id = %lookup_client_id,
                    room_id = %lookup_room_id,
                    %error,
                    "Failed to resolve ancestor spaces for room emoticon state"
                );
                Vec::new()
            }
        };

        let mut seen_pack_keys = HashSet::<(String, String)>::new();
        let mut parent_space_packs = Vec::new();
        for space in ancestor_spaces {
            let space_id = space.room_id();
            if space_id == lookup_room_id {
                continue;
            }
            let space_name = space.name();
            let mut space_packs = match space.emoticons().local_packs().await {
                Ok(packs) => packs,
                Err(error) => {
                    tracing::debug!(
                        client_id = %lookup_client_id,
                        space_id = %space_id,
                        %error,
                        "Failed to read ancestor space local emoticon packs"
                    );
                    continue;
                }
            };
            if space_packs.is_empty() {
                continue;
            }
            match clients.room_emoji_cache(&lookup_client_id, &space_id) {
                Ok(space_cache) => attach_local_emoji_cache_to_packs(
                    &mut space_packs,
                    &space_cache,
                    &emoji_healing,
                    &lookup_client_id,
                    &space_id,
                ),
                Err(error) => {
                    tracing::debug!(
                        client_id = %lookup_client_id,
                        space_id = %space_id,
                        %error,
                        "Failed to open ancestor space emoji cache"
                    );
                }
            }
            for pack in space_packs {
                let pack_state_key = pack.state_key.clone();
                if seen_pack_keys.insert((space_id.clone(), pack_state_key.clone())) {
                    parent_space_packs.push(GlobalEmoticonPack {
                        room_id: space_id.clone(),
                        room_name: space_name.clone(),
                        pack_state_key,
                        pack,
                    });
                }
            }
        }
        emoticon_state.parent_space_packs = parent_space_packs;

        Ok(emoticon_state)
    })
    .await
}

fn attach_local_emoji_cache_to_packs(
    packs: &mut [EmoticonPack],
    emoji_cache: &tungstn_core::emoji_cache::RoomEmojiCache,
    emoji_healing: &tungstn_core::emoji_healing::EmojiHealingStore,
    client_id: &str,
    room_id: &str,
) {
    for pack in packs {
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
