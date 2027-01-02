use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use matrix_sdk::ruma::api::client::state::get_state_event_for_key;
use matrix_sdk::ruma::events::StateEventType;
use mime::Mime;
use parking_lot::Mutex;
use serde_json::{Map, Value};
use unicode_segmentation::UnicodeSegmentation;

use super::RoomMembers;
use crate::error::{CoreError, PowerLevelTagError, Result};
use crate::room::state_event::raw_state_content;
use crate::room::{
    CINNY_POWER_LEVEL_TAGS_EVENT_TYPE, MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE, PowerLevelTag,
    PowerLevelTagIcon, PowerLevelTagInput, PowerLevelTagSource, RoomPowerLevelTags,
};

pub(crate) const MIN_MATRIX_POWER_LEVEL: i64 = -((1_i64 << 53) - 1);
pub(crate) const MAX_MATRIX_POWER_LEVEL: i64 = (1_i64 << 53) - 1;
const MAX_TAG_NAME_DISPLAY_CHARS: usize = 64;
const MAX_TAG_ICON_EMOJI_GRAPHEMES: usize = 8;

/// Maximum allowed size in bytes for uploaded power-level role tag icons (8 MiB).
pub const MAX_TAG_ICON_BYTES: usize = 8 * 1024 * 1024;

/// Enforce the explicit role tag icon upload size bound.
pub fn ensure_tag_icon_size(len: usize) -> Result<()> {
    if len > MAX_TAG_ICON_BYTES {
        return Err(PowerLevelTagError::IconTooLarge {
            max: MAX_TAG_ICON_BYTES as u64,
            current: len as u64,
        }
        .into());
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct MissCacheKey {
    client_id: String,
    homeserver: String,
    room_id: String,
}

static POWER_LEVEL_TAGS_MISS_CACHE: LazyLock<Mutex<HashSet<MissCacheKey>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

pub(crate) fn clear_power_level_tags_miss_cache(client_id: &str, homeserver: &str, room_id: &str) {
    POWER_LEVEL_TAGS_MISS_CACHE.lock().retain(|key| {
        !(key.client_id == client_id && key.homeserver == homeserver && key.room_id == room_id)
    });
}

pub(crate) fn clear_power_level_tags_miss_cache_for_client(client_id: &str, homeserver: &str) {
    POWER_LEVEL_TAGS_MISS_CACHE
        .lock()
        .retain(|key| !(key.client_id == client_id && key.homeserver == homeserver));
}

impl RoomMembers {
    fn tag_miss_cache_key(&self) -> MissCacheKey {
        MissCacheKey {
            client_id: self.client_id.clone(),
            homeserver: self.room.client().homeserver().to_string(),
            room_id: self.room.room_id().to_string(),
        }
    }

    async fn can_edit_power_level_tags(&self) -> bool {
        let power_levels = self.room.power_levels_or_default().await;
        power_levels.user_can_send_state(
            self.room.own_user_id(),
            StateEventType::from(CINNY_POWER_LEVEL_TAGS_EVENT_TYPE),
        )
    }

    async fn ensure_can_edit_power_level_tags(&self) -> Result<()> {
        if self.can_edit_power_level_tags().await {
            Ok(())
        } else {
            Err(PowerLevelTagError::Forbidden.into())
        }
    }

    async fn local_state_event_and_content(
        &self,
        event_type: &str,
    ) -> Result<(Option<Value>, bool)> {
        let event = self
            .room
            .get_state_event(StateEventType::from(event_type), "")
            .await?;
        let is_stripped = matches!(event, Some(RawAnySyncOrStrippedState::Stripped(_)));
        Ok((event.and_then(raw_state_content), is_stripped))
    }

    async fn remote_state_content(&self, event_type: &str) -> Result<Option<Value>> {
        let response = self
            .room
            .client()
            .send(get_state_event_for_key::v3::Request::new(
                self.room.room_id().to_owned(),
                StateEventType::from(event_type),
                String::new(),
            ))
            .await;

        match response {
            Ok(response) => {
                Ok(serde_json::from_str::<Value>(response.into_content().json().get()).ok())
            }
            Err(http_error) => match http_error.as_client_api_error() {
                Some(error) if error.status_code.as_u16() == 404 => Ok(None),
                _ => Err(http_error.into()),
            },
        }
    }

    /// Read room power-level tags from local state or fall back to the homeserver once per session.
    pub async fn power_level_tags(&self) -> Result<RoomPowerLevelTags> {
        self.power_level_tags_with_sync_status(false).await
    }

    /// Read room power-level tags from local state, skipping the remote 404 fallback
    /// once the room list is loaded and this joined room's state has already been at
    /// least partially synced (never skipping when local state is stripped or unsynced).
    pub async fn power_level_tags_with_sync_status(
        &self,
        room_list_loaded: bool,
    ) -> Result<RoomPowerLevelTags> {
        let can_edit = self.can_edit_power_level_tags().await;
        let (local_cinny, cinny_stripped) = self
            .local_state_event_and_content(CINNY_POWER_LEVEL_TAGS_EVENT_TYPE)
            .await?;
        let (local_msc, msc_stripped) = self
            .local_state_event_and_content(MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE)
            .await?;
        let (local_source, local_tags) =
            resolve_power_level_tags_from_values(local_cinny.as_ref(), local_msc.as_ref());
        if local_source != PowerLevelTagSource::None {
            return Ok(RoomPowerLevelTags {
                source: local_source,
                tags: local_tags,
                can_edit,
            });
        }

        let has_stripped_state = cinny_stripped || msc_stripped;
        let cache_key = self.tag_miss_cache_key();
        if !has_stripped_state && POWER_LEVEL_TAGS_MISS_CACHE.lock().contains(&cache_key) {
            return Ok(RoomPowerLevelTags {
                source: PowerLevelTagSource::None,
                tags: Vec::new(),
                can_edit,
            });
        }

        if room_list_loaded
            && !has_stripped_state
            && self.room.state() == matrix_sdk::RoomState::Joined
            && self.room.is_state_partially_or_fully_synced()
        {
            return Ok(RoomPowerLevelTags {
                source: PowerLevelTagSource::None,
                tags: Vec::new(),
                can_edit,
            });
        }

        let remote_cinny = self
            .remote_state_content(CINNY_POWER_LEVEL_TAGS_EVENT_TYPE)
            .await?;
        let (cinny_source, cinny_tags) =
            resolve_power_level_tags_from_values(remote_cinny.as_ref(), None);
        if cinny_source != PowerLevelTagSource::None {
            return Ok(RoomPowerLevelTags {
                source: cinny_source,
                tags: cinny_tags,
                can_edit,
            });
        }

        let remote_msc = self
            .remote_state_content(MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE)
            .await?;
        let (msc_source, msc_tags) =
            resolve_power_level_tags_from_values(None, remote_msc.as_ref());
        if msc_source != PowerLevelTagSource::None {
            return Ok(RoomPowerLevelTags {
                source: msc_source,
                tags: msc_tags,
                can_edit,
            });
        }

        if !has_stripped_state {
            POWER_LEVEL_TAGS_MISS_CACHE.lock().insert(cache_key);
        }
        Ok(RoomPowerLevelTags {
            source: PowerLevelTagSource::None,
            tags: Vec::new(),
            can_edit,
        })
    }

    /// Validate and save room power-level tags to `in.cinny.room.power_level_tags`, preserving
    /// unknown top-level and per-tag fields from the current server state.
    pub async fn set_power_level_tags(&self, tags: Vec<PowerLevelTagInput>) -> Result<()> {
        self.ensure_can_edit_power_level_tags().await?;
        let normalized = validate_tag_inputs(&tags)?;

        let existing_cinny = self
            .remote_state_content(CINNY_POWER_LEVEL_TAGS_EVENT_TYPE)
            .await?;
        let existing_base = if existing_cinny.as_ref().is_some_and(Value::is_object) {
            existing_cinny
        } else {
            let existing_msc = self
                .remote_state_content(MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE)
                .await?;
            existing_msc.filter(Value::is_object)
        };

        let content = merge_power_level_tags_content(existing_base.as_ref(), &normalized);
        self.room
            .send_state_event_raw(CINNY_POWER_LEVEL_TAGS_EVENT_TYPE, "", content)
            .await?;
        let homeserver = self.room.client().homeserver().to_string();
        clear_power_level_tags_miss_cache(
            &self.client_id,
            &homeserver,
            self.room.room_id().as_str(),
        );
        Ok(())
    }

    /// Validate, prepare, and upload a power-level tag icon image, returning its `mxc://` URI.
    pub async fn upload_power_level_tag_icon(
        &self,
        bytes: Vec<u8>,
        mime_type: &str,
    ) -> Result<String> {
        self.upload_power_level_tag_icon_with_policy(
            bytes,
            mime_type,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
    }

    /// Validate, prepare, and upload a power-level tag icon image with an explicit metadata policy.
    pub async fn upload_power_level_tag_icon_with_policy(
        &self,
        bytes: Vec<u8>,
        mime_type: &str,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<String> {
        ensure_tag_icon_size(bytes.len())?;
        self.ensure_can_edit_power_level_tags().await?;
        let (data, mime_type) = crate::image_upload::prepare_required_image_with_policy(
            bytes,
            mime_type,
            metadata_policy,
        )
        .await?
        .into_parts();
        ensure_tag_icon_size(data.len())?;
        let mime: Mime = mime_type
            .parse()
            .map_err(|_| CoreError::msg("Invalid prepared image MIME type"))?;
        let response = self.room.client().media().upload(&mime, data, None).await?;
        Ok(response.content_uri.to_string())
    }
}

pub(crate) fn resolve_power_level_tags_from_values(
    cinny: Option<&Value>,
    msc3949: Option<&Value>,
) -> (PowerLevelTagSource, Vec<PowerLevelTag>) {
    if let Some(tags) = cinny.and_then(parse_power_level_tags_content) {
        return (PowerLevelTagSource::Cinny, tags);
    }
    if let Some(tags) = msc3949.and_then(parse_power_level_tags_content) {
        return (PowerLevelTagSource::Msc3949, tags);
    }
    (PowerLevelTagSource::None, Vec::new())
}

pub(crate) fn parse_power_level_tags_content(content: &Value) -> Option<Vec<PowerLevelTag>> {
    let entries = content.as_object()?;
    let mut tags = Vec::new();

    for (raw_key, raw_entry) in entries {
        let Some(level) = parse_canonical_level_key(raw_key) else {
            continue;
        };
        let Some(entry) = raw_entry.as_object() else {
            continue;
        };
        let Some(raw_name) = entry.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(name) = display_tag_name(raw_name) else {
            continue;
        };
        let color = entry
            .get("color")
            .and_then(Value::as_str)
            .and_then(valid_hex_color)
            .map(str::to_owned);
        let icon = entry.get("icon").and_then(parse_tag_icon);

        tags.push(PowerLevelTag {
            level,
            name,
            color,
            icon,
        });
    }

    tags.sort_by_key(|tag| std::cmp::Reverse(tag.level));
    Some(tags)
}

fn parse_canonical_level_key(key: &str) -> Option<i64> {
    let level = key.parse::<i64>().ok()?;
    if !(MIN_MATRIX_POWER_LEVEL..=MAX_MATRIX_POWER_LEVEL).contains(&level) {
        return None;
    }
    (level.to_string() == key).then_some(level)
}

fn display_tag_name(raw_name: &str) -> Option<String> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_TAG_NAME_DISPLAY_CHARS).collect())
}

fn valid_hex_color(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    let hex = trimmed.strip_prefix('#')?;
    if hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Some(trimmed)
    } else {
        None
    }
}

fn is_emoji_base_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x00A9
            | 0x00AE
            | 0x203C
            | 0x2049
            | 0x2122
            | 0x2139
            | 0x2194..=0x21AA
            | 0x231A..=0x23FA
            | 0x24C2
            | 0x25AA..=0x25FE
            | 0x2600..=0x27BF
            | 0x2934..=0x2935
            | 0x2B05..=0x2B55
            | 0x3030
            | 0x303D
            | 0x3297
            | 0x3299
            | 0x1F000..=0x1FAFF
    )
}

fn is_emoji_sequence_char(ch: char) -> bool {
    is_emoji_base_char(ch)
        || matches!(
            ch as u32,
            0x200D | 0x20E3 | 0xFE0E | 0xFE0F | 0xE0020..=0xE007F
        )
}

fn is_valid_emoji_grapheme(grapheme: &str) -> bool {
    if grapheme
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return false;
    }
    let chars: Vec<char> = grapheme.chars().collect();
    // Keycap emoji sequence: [0-9#*] + optional FE0F + 20E3
    if chars.last() == Some(&'\u{20E3}') {
        return match chars.as_slice() {
            [base, '\u{20E3}'] | [base, '\u{FE0F}', '\u{20E3}'] => {
                matches!(base, '0'..='9' | '#' | '*')
            }
            _ => false,
        };
    }

    chars.iter().any(|&ch| is_emoji_base_char(ch))
        && chars.iter().all(|&ch| is_emoji_sequence_char(ch))
}

fn valid_emoji_icon(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let graphemes: Vec<&str> = trimmed.graphemes(true).collect();
    if graphemes.is_empty() || graphemes.len() > MAX_TAG_ICON_EMOJI_GRAPHEMES {
        return None;
    }
    graphemes
        .into_iter()
        .all(is_valid_emoji_grapheme)
        .then_some(trimmed)
}

fn parse_tag_icon(raw_icon: &Value) -> Option<PowerLevelTagIcon> {
    let icon_obj = raw_icon.as_object()?;
    let raw_key = icon_obj.get("key").and_then(Value::as_str)?;
    let trimmed_key = raw_key.trim();
    if trimmed_key.is_empty() {
        return None;
    }

    if trimmed_key.starts_with("mxc://") {
        let mxc = crate::media::validated_mxc(trimmed_key)?.to_owned();
        let info = icon_obj.get("info").and_then(Value::as_object);
        let width = info
            .and_then(|map| map.get("w"))
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok());
        let height = info
            .and_then(|map| map.get("h"))
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok());
        let mimetype = info
            .and_then(|map| map.get("mimetype"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        return Some(PowerLevelTagIcon::Image {
            mxc,
            width,
            height,
            mimetype,
        });
    }

    valid_emoji_icon(trimmed_key).map(|value| PowerLevelTagIcon::Emoji {
        value: value.to_owned(),
    })
}

struct NormalizedTagInput {
    level: i64,
    name: String,
    color: Option<String>,
    icon: Option<PowerLevelTagIcon>,
}

fn validate_tag_inputs(inputs: &[PowerLevelTagInput]) -> Result<Vec<NormalizedTagInput>> {
    let mut seen_levels = HashSet::with_capacity(inputs.len());
    let mut normalized = Vec::with_capacity(inputs.len());

    for input in inputs {
        if !(MIN_MATRIX_POWER_LEVEL..=MAX_MATRIX_POWER_LEVEL).contains(&input.level) {
            return Err(PowerLevelTagError::LevelOutOfRange { level: input.level }.into());
        }
        if !seen_levels.insert(input.level) {
            return Err(PowerLevelTagError::DuplicateLevel { level: input.level }.into());
        }

        let name = input.name.trim();
        if name.is_empty() {
            return Err(PowerLevelTagError::EmptyName.into());
        }

        let color = match input.color.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(value) => Some(
                valid_hex_color(value)
                    .ok_or(PowerLevelTagError::InvalidColor)?
                    .to_owned(),
            ),
        };

        let icon = match &input.icon {
            None => None,
            Some(PowerLevelTagIcon::Emoji { value }) => {
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(PowerLevelTagIcon::Emoji {
                        value: valid_emoji_icon(trimmed)
                            .ok_or(PowerLevelTagError::InvalidIcon)?
                            .to_owned(),
                    })
                }
            }
            Some(PowerLevelTagIcon::Image {
                mxc,
                width,
                height,
                mimetype,
            }) => {
                let trimmed = mxc.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    let valid_mxc = crate::media::validated_mxc(trimmed)
                        .ok_or(PowerLevelTagError::InvalidIcon)?
                        .to_owned();
                    let cleaned_mime = mimetype
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned);
                    Some(PowerLevelTagIcon::Image {
                        mxc: valid_mxc,
                        width: *width,
                        height: *height,
                        mimetype: cleaned_mime,
                    })
                }
            }
        };

        normalized.push(NormalizedTagInput {
            level: input.level,
            name: name.to_owned(),
            color,
            icon,
        });
    }

    Ok(normalized)
}

fn merge_power_level_tags_content(
    existing: Option<&Value>,
    inputs: &[NormalizedTagInput],
) -> Value {
    let mut root = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let by_key: HashMap<String, &NormalizedTagInput> = inputs
        .iter()
        .map(|input| (input.level.to_string(), input))
        .collect();

    // Remove canonical numeric level keys omitted from the editor payload while preserving
    // unknown top-level keys written by other clients or future extensions.
    root.retain(|key, _| parse_canonical_level_key(key).is_none() || by_key.contains_key(key));

    for (key, input) in by_key {
        let mut entry = root
            .get(&key)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        // Preserve an unchanged stored name (for example, one longer than the 64-char display cap).
        let keep_existing_name = entry
            .get("name")
            .and_then(Value::as_str)
            .and_then(display_tag_name)
            .is_some_and(|existing_display| existing_display == input.name);
        if !keep_existing_name {
            entry.insert("name".to_owned(), Value::String(input.name.clone()));
        }

        match &input.color {
            Some(color) => {
                entry.insert("color".to_owned(), Value::String(color.clone()));
            }
            None => {
                entry.remove("color");
            }
        }

        merge_tag_icon(&mut entry, input.icon.as_ref());
        root.insert(key, Value::Object(entry));
    }

    Value::Object(root)
}

fn merge_tag_icon(entry: &mut Map<String, Value>, icon: Option<&PowerLevelTagIcon>) {
    match icon {
        None => {
            entry.remove("icon");
        }
        Some(PowerLevelTagIcon::Emoji { value }) => {
            let mut icon_obj = entry
                .get("icon")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            icon_obj.insert("key".to_owned(), Value::String(value.clone()));
            icon_obj.remove("info");
            entry.insert("icon".to_owned(), Value::Object(icon_obj));
        }
        Some(PowerLevelTagIcon::Image {
            mxc,
            width,
            height,
            mimetype,
        }) => {
            let mut icon_obj = entry
                .get("icon")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            icon_obj.insert("key".to_owned(), Value::String(mxc.clone()));

            let mut info_obj = icon_obj
                .get("info")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            match width {
                Some(w) => {
                    info_obj.insert("w".to_owned(), Value::from(*w));
                }
                None => {
                    info_obj.remove("w");
                }
            }
            match height {
                Some(h) => {
                    info_obj.insert("h".to_owned(), Value::from(*h));
                }
                None => {
                    info_obj.remove("h");
                }
            }
            match mimetype {
                Some(mime) => {
                    info_obj.insert("mimetype".to_owned(), Value::String(mime.clone()));
                }
                None => {
                    info_obj.remove("mimetype");
                }
            }

            if info_obj.is_empty() {
                icon_obj.remove("info");
            } else {
                icon_obj.insert("info".to_owned(), Value::Object(info_obj));
            }
            entry.insert("icon".to_owned(), Value::Object(icon_obj));
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{
        merge_power_level_tags_content, resolve_power_level_tags_from_values, validate_tag_inputs,
    };
    use crate::error::{CoreError, PowerLevelTagError};
    use crate::room::{PowerLevelTagIcon, PowerLevelTagInput};

    #[test]
    fn shared_power_level_tags_fixture_contract() {
        let fixtures: Vec<Value> = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../test-fixtures/power-level-tags.json"
        )))
        .expect("power-level tags fixtures parse");

        for fixture in fixtures {
            let name = fixture["name"].as_str().expect("fixture name");
            let cinny = fixture.get("cinny").filter(|value| !value.is_null());
            let msc3949 = fixture.get("msc3949").filter(|value| !value.is_null());
            let (source, tags) = resolve_power_level_tags_from_values(cinny, msc3949);

            assert_eq!(
                serde_json::to_value(source).expect("source serializes"),
                fixture["source"],
                "{name}"
            );
            assert_eq!(
                serde_json::to_value(tags).expect("tags serialize"),
                fixture["tags"],
                "{name}"
            );
        }
    }

    #[test]
    fn merge_preserves_unknown_fields_clears_empty_values_and_drops_removed_levels() {
        let existing = json!({
            "custom_top_level": { "version": 2 },
            "100": {
                "name": "0123456789012345678901234567890123456789012345678901234567890123456789",
                "color": "#e5484d",
                "icon": {
                    "key": "mxc://example.org/old",
                    "custom_icon_flag": true,
                    "info": {
                        "w": 64,
                        "h": 64,
                        "mimetype": "image/png",
                        "blurhash": "LKO2?U%2Tw=w]~RBVZRi"
                    }
                },
                "custom_entry_field": "keep-me"
            },
            "50": {
                "name": "Mod",
                "color": "#30a46c",
                "icon": { "key": "🛡️" }
            },
            "25": {
                "name": "Removed"
            }
        });

        let inputs = vec![
            PowerLevelTagInput {
                level: 100,
                // Matches the 64-char display name so the original stored value is preserved.
                name: "0123456789012345678901234567890123456789012345678901234567890123".to_owned(),
                color: Some("#112233".to_owned()),
                icon: Some(PowerLevelTagIcon::Image {
                    mxc: "mxc://example.org/new".to_owned(),
                    width: Some(152),
                    height: Some(152),
                    mimetype: Some("image/webp".to_owned()),
                }),
            },
            PowerLevelTagInput {
                level: 50,
                name: "Moderator".to_owned(),
                color: Some(String::new()),
                icon: Some(PowerLevelTagIcon::Emoji {
                    value: String::new(),
                }),
            },
        ];

        let normalized = validate_tag_inputs(&inputs).expect("inputs should validate");
        let merged = merge_power_level_tags_content(Some(&existing), &normalized);

        assert_eq!(
            merged,
            json!({
                "custom_top_level": { "version": 2 },
                "100": {
                    "name": "0123456789012345678901234567890123456789012345678901234567890123456789",
                    "color": "#112233",
                    "icon": {
                        "key": "mxc://example.org/new",
                        "custom_icon_flag": true,
                        "info": {
                            "w": 152,
                            "h": 152,
                            "mimetype": "image/webp",
                            "blurhash": "LKO2?U%2Tw=w]~RBVZRi"
                        }
                    },
                    "custom_entry_field": "keep-me"
                },
                "50": {
                    "name": "Moderator"
                }
            })
        );
    }

    #[test]
    fn validation_rejects_duplicate_levels_empty_names_bad_colors_and_bad_icons() {
        let duplicate = validate_tag_inputs(&[
            PowerLevelTagInput {
                level: 25,
                name: "Helper".to_owned(),
                color: None,
                icon: None,
            },
            PowerLevelTagInput {
                level: 25,
                name: "Guide".to_owned(),
                color: None,
                icon: None,
            },
        ]);
        assert!(matches!(
            duplicate,
            Err(CoreError::InvalidPowerLevelTag(
                PowerLevelTagError::DuplicateLevel { level: 25 }
            ))
        ));

        let empty_name = validate_tag_inputs(&[PowerLevelTagInput {
            level: 25,
            name: "   ".to_owned(),
            color: None,
            icon: None,
        }]);
        assert!(matches!(
            empty_name,
            Err(CoreError::InvalidPowerLevelTag(
                PowerLevelTagError::EmptyName
            ))
        ));

        let bad_color = validate_tag_inputs(&[PowerLevelTagInput {
            level: 25,
            name: "Helper".to_owned(),
            color: Some("#xyz123".to_owned()),
            icon: None,
        }]);
        assert!(matches!(
            bad_color,
            Err(CoreError::InvalidPowerLevelTag(
                PowerLevelTagError::InvalidColor
            ))
        ));

        let bad_icon = validate_tag_inputs(&[PowerLevelTagInput {
            level: 25,
            name: "Helper".to_owned(),
            color: None,
            icon: Some(PowerLevelTagIcon::Image {
                mxc: "https://example.org/not-mxc.png".to_owned(),
                width: None,
                height: None,
                mimetype: None,
            }),
        }]);
        assert!(matches!(
            bad_icon,
            Err(CoreError::InvalidPowerLevelTag(
                PowerLevelTagError::InvalidIcon
            ))
        ));
    }
}
