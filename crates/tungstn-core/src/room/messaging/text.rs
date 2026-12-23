use matrix_sdk::ruma::events::Mentions;
use matrix_sdk::ruma::events::room::message::{
    MessageType, Relation, ReplacementMetadata, RoomMessageEventContent,
};
use matrix_sdk::ruma::events::{AnySyncMessageLikeEvent, AnySyncTimelineEvent};
use matrix_sdk::ruma::{OwnedEventId, OwnedUserId};

use crate::error::{CoreError, Result};

use super::Timeline;

impl Timeline {
    /// Send a message, optionally with HTML formatting, mentions, and/or a reply relation.
    pub async fn send_text_message(
        &self,
        body: &str,
        formatted_body: Option<&str>,
        reply_to_event_id: Option<&str>,
        mentioned_user_ids: &[String],
    ) -> Result<String> {
        send_room_message_content(
            self,
            build_text_message_content(body, formatted_body, mentioned_user_ids),
            reply_to_event_id,
        )
        .await
    }

    /// Send an emote (`m.emote`) message, optionally with HTML formatting, mentions, and/or a reply relation.
    pub async fn send_emote_message(
        &self,
        body: &str,
        formatted_body: Option<&str>,
        reply_to_event_id: Option<&str>,
        mentioned_user_ids: &[String],
    ) -> Result<String> {
        send_room_message_content(
            self,
            build_emote_message_content(body, formatted_body, mentioned_user_ids),
            reply_to_event_id,
        )
        .await
    }

    /// Send an edit (`m.replace`) for an existing text message.
    pub async fn send_text_message_edit(
        &self,
        target_event_id: &str,
        body: &str,
        formatted_body: Option<&str>,
        mentioned_user_ids: &[String],
        previous_mentioned_user_ids: &[String],
    ) -> Result<String> {
        send_text_message_edit(
            self,
            target_event_id,
            body,
            formatted_body,
            mentioned_user_ids,
            previous_mentioned_user_ids,
        )
        .await
    }
}

pub(super) fn mentions_from_user_ids(user_ids: &[String]) -> Option<Mentions> {
    use std::collections::BTreeSet;

    if user_ids.is_empty() {
        return None;
    }

    let user_ids: BTreeSet<OwnedUserId> = user_ids
        .iter()
        .filter_map(|id| id.parse::<OwnedUserId>().ok())
        .collect();

    if user_ids.is_empty() {
        None
    } else {
        Some(Mentions::with_user_ids(user_ids))
    }
}

pub(crate) fn build_text_message_content(
    body: &str,
    formatted_body: Option<&str>,
    mentioned_user_ids: &[String],
) -> RoomMessageEventContent {
    let mut content = if let Some(html) = formatted_body {
        let clean_html = sanitize_formatted_body(html);
        RoomMessageEventContent::text_html(body, clean_html)
    } else {
        RoomMessageEventContent::text_plain(body)
    };

    content.mentions = mentions_from_user_ids(mentioned_user_ids);
    content
}

pub(crate) fn build_emote_message_content(
    body: &str,
    formatted_body: Option<&str>,
    mentioned_user_ids: &[String],
) -> RoomMessageEventContent {
    let mut content = if let Some(html) = formatted_body {
        let clean_html = sanitize_formatted_body(html);
        RoomMessageEventContent::emote_html(body, clean_html)
    } else {
        RoomMessageEventContent::emote_plain(body)
    };

    content.mentions = mentions_from_user_ids(mentioned_user_ids);
    content
}

pub(crate) fn sanitize_formatted_body(html: &str) -> String {
    ammonia::Builder::default()
        .add_tag_attributes("img", &["data-mx-emoticon", "height"])
        .add_tag_attributes("code", &["class"])
        .add_tag_attributes("span", &["data-mx-spoiler"])
        .add_url_schemes(&["mxc"])
        .clean(html)
        .to_string()
}

fn ensure_text_message_edit_target(
    event: &matrix_sdk::deserialized_responses::TimelineEvent,
    own_user_id: &str,
) -> Result<()> {
    let deserialized = event
        .raw()
        .deserialize()
        .map_err(|error| CoreError::msg(format!("Cannot validate edit target event: {error}")))?;

    let AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomMessage(message)) =
        deserialized
    else {
        return Err(CoreError::msg("Only text messages can be edited"));
    };

    let Some(original) = message.as_original() else {
        return Err(CoreError::msg("Cannot edit a redacted message"));
    };

    if original.sender.as_str() != own_user_id {
        return Err(CoreError::msg("Cannot edit another user's message"));
    }
    if matches!(original.content.relates_to, Some(Relation::Replacement(_))) {
        return Err(CoreError::msg("Cannot edit an edit replacement event"));
    }
    if !matches!(original.content.msgtype, MessageType::Text(_)) {
        return Err(CoreError::msg("Only text messages can be edited"));
    }

    Ok(())
}

async fn validate_text_message_edit_target(
    timeline: &Timeline,
    target_event_id: &str,
) -> Result<()> {
    let event_id: OwnedEventId = target_event_id.parse()?;
    let event = timeline.room.load_or_fetch_event(&event_id, None).await?;
    ensure_text_message_edit_target(&event, timeline.room.own_user_id().as_str())
}

pub(crate) fn build_text_message_edit_content(
    target_event_id: &str,
    body: &str,
    formatted_body: Option<&str>,
    mentioned_user_ids: &[String],
    previous_mentioned_user_ids: &[String],
) -> Result<RoomMessageEventContent> {
    let event_id: OwnedEventId = target_event_id.parse()?;
    Ok(
        build_text_message_content(body, formatted_body, mentioned_user_ids).make_replacement(
            ReplacementMetadata::new(
                event_id,
                mentions_from_user_ids(previous_mentioned_user_ids),
            ),
        ),
    )
}

async fn send_room_message_content(
    timeline: &Timeline,
    mut content: RoomMessageEventContent,
    reply_to_event_id: Option<&str>,
) -> Result<String> {
    use matrix_sdk::ruma::events::relation::Reply;

    if let Some(reply_id) = reply_to_event_id {
        let event_id: OwnedEventId = reply_id.parse()?;
        content.relates_to = Some(Relation::Reply(Reply::with_event_id(event_id)));
    }

    let response = timeline.room.send(content).await?;
    Ok(response.response.event_id.to_string())
}

async fn send_text_message_edit(
    timeline: &Timeline,
    target_event_id: &str,
    body: &str,
    formatted_body: Option<&str>,
    mentioned_user_ids: &[String],
    previous_mentioned_user_ids: &[String],
) -> Result<String> {
    validate_text_message_edit_target(timeline, target_event_id).await?;

    let content = build_text_message_edit_content(
        target_event_id,
        body,
        formatted_body,
        mentioned_user_ids,
        previous_mentioned_user_ids,
    )?;

    let response = timeline.room.send(content).await?;
    Ok(response.response.event_id.to_string())
}

#[cfg(test)]
mod text_tests {
    use matrix_sdk::ruma::events::room::message::{MessageType, Relation};
    use matrix_sdk::ruma::{OwnedEventId, OwnedUserId};

    use super::{
        build_emote_message_content, build_text_message_content, build_text_message_edit_content,
        sanitize_formatted_body,
    };

    #[test]
    fn formatted_body_sanitizer_preserves_matrix_custom_emoji() {
        let clean = sanitize_formatted_body(
            r#"hello <img data-mx-emoticon src="mxc://example.org/media" alt="tungstn" title=":tungstn:" height="32">"#,
        );

        assert!(clean.contains("<img"));
        assert!(clean.contains("data-mx-emoticon"));
        assert!(clean.contains(r#"src="mxc://example.org/media""#));
        assert!(clean.contains(r#"alt="tungstn""#));
        assert!(clean.contains(r#"title=":tungstn:""#));
        assert!(clean.contains(r#"height="32""#));
    }

    #[test]
    fn formatted_body_sanitizer_removes_unsafe_html() {
        let clean = sanitize_formatted_body(
            r#"<script>alert(1)</script><img data-mx-emoticon src="mxc://example.org/media" onerror="alert(1)" alt="ok"><a href="javascript:alert(1)">bad</a>"#,
        );

        assert!(!clean.contains("<script"));
        assert!(!clean.contains("alert(1)"));
        assert!(!clean.contains("onerror"));
        assert!(!clean.contains("javascript:"));
        assert!(clean.contains("data-mx-emoticon"));
        assert!(clean.contains(r#"src="mxc://example.org/media""#));
    }

    #[test]
    fn formatted_body_sanitizer_removes_non_portable_image_src_schemes() {
        let clean = sanitize_formatted_body(
            r#"<img data-mx-emoticon src="file:///tmp/emoji.webp" alt="bad"><img data-mx-emoticon src="javascript:alert(1)" alt="worse">"#,
        );

        assert!(!clean.contains("file:///tmp/emoji.webp"));
        assert!(!clean.contains("javascript:"));
        assert!(!clean.contains("alert(1)"));
        assert!(clean.contains(r#"alt="bad""#));
        assert!(clean.contains(r#"alt="worse""#));
    }

    #[test]
    fn formatted_body_sanitizer_preserves_code_block_language_class() {
        let clean =
            sanitize_formatted_body(r#"<pre><code class="language-md"># Title</code></pre>"#);

        assert!(clean.contains("<pre>"));
        assert!(clean.contains(r#"<code class="language-md"># Title</code>"#));
    }

    #[test]
    fn formatted_body_sanitizer_preserves_matrix_spoiler_marker() {
        let clean = sanitize_formatted_body(
            r#"<span data-mx-spoiler class="mx-spoiler" onclick="alert(1)">hidden</span>"#,
        );

        assert!(clean.contains("<span"));
        assert!(clean.contains("data-mx-spoiler"));
        assert!(clean.contains(">hidden</span>"));
        assert!(!clean.contains("onclick"));
        assert!(!clean.contains("alert(1)"));
    }

    #[test]
    fn formatted_body_sanitizer_preserves_strikethrough_tags() {
        let clean = sanitize_formatted_body(r#"keep <del>this part</del> crossed out"#);

        assert_eq!(clean, "keep <del>this part</del> crossed out");
    }

    #[test]
    fn builds_plain_text_messages_without_markdown_formatting() {
        let content = build_text_message_content("Haha <insert joke here>", None, &[]);

        match &content.msgtype {
            MessageType::Text(text) => {
                assert_eq!(text.body, "Haha <insert joke here>");
                assert!(text.formatted.is_none());
            }
            other => panic!("expected text message content, got {other:?}"),
        }
    }

    #[test]
    fn builds_formatted_text_messages_preserving_matrix_spoilers() {
        let content = build_text_message_content(
            "||hidden||",
            Some(r#"<span data-mx-spoiler>hidden</span>"#),
            &[],
        );

        match &content.msgtype {
            MessageType::Text(text) => {
                assert_eq!(text.body, "||hidden||");
                let formatted = text.formatted.as_ref().expect("formatted body");
                assert_eq!(formatted.format.to_string(), "org.matrix.custom.html");
                assert!(formatted.body.contains("data-mx-spoiler"));
                assert!(formatted.body.contains(">hidden</span>"));
            }
            other => panic!("expected text message content, got {other:?}"),
        }
    }

    #[test]
    fn builds_plain_and_formatted_emote_messages_with_sanitization_and_mentions() {
        let plain = build_emote_message_content("waves hello", None, &[]);
        match &plain.msgtype {
            MessageType::Emote(emote) => {
                assert_eq!(emote.body, "waves hello");
                assert!(emote.formatted.is_none());
            }
            other => panic!("expected emote message content, got {other:?}"),
        }
        assert!(plain.mentions.is_none());

        let alice: OwnedUserId = "@alice:example.org".parse().expect("alice user id parses");
        let formatted = build_emote_message_content(
            "waves at Alice",
            Some(
                r#"waves at <a href="https://matrix.to/#/@alice:example.org">Alice</a><script>alert(1)</script>"#,
            ),
            &[alice.to_string()],
        );
        match &formatted.msgtype {
            MessageType::Emote(emote) => {
                assert_eq!(emote.body, "waves at Alice");
                let formatted = emote.formatted.as_ref().expect("formatted emote body");
                assert_eq!(formatted.format.to_string(), "org.matrix.custom.html");
                assert!(
                    formatted
                        .body
                        .contains("https://matrix.to/#/@alice:example.org")
                );
                assert!(!formatted.body.contains("<script"));
            }
            other => panic!("expected emote message content, got {other:?}"),
        }
        assert!(
            formatted
                .mentions
                .as_ref()
                .is_some_and(|mentions| mentions.user_ids.contains(&alice))
        );
    }

    #[test]
    fn builds_text_edit_replacement_with_filtered_mentions() {
        let old_user: OwnedUserId = "@old:example.org".parse().expect("old user id parses");
        let new_user: OwnedUserId = "@new:example.org".parse().expect("new user id parses");
        let event_id: OwnedEventId = "$event:example.org".parse().expect("event id parses");

        let content = build_text_message_edit_content(
            event_id.as_str(),
            "hello @old:example.org @new:example.org",
            None,
            &[old_user.to_string(), new_user.to_string()],
            &[old_user.to_string()],
        )
        .expect("edit content builds");

        match &content.msgtype {
            MessageType::Text(text) => {
                assert_eq!(text.body, "* hello @old:example.org @new:example.org");
            }
            other => panic!("expected text fallback content, got {other:?}"),
        }

        let top_level_mentions = content.mentions.as_ref().expect("top-level mentions");
        assert!(!top_level_mentions.user_ids.contains(&old_user));
        assert!(top_level_mentions.user_ids.contains(&new_user));

        let Some(Relation::Replacement(replacement)) = content.relates_to.as_ref() else {
            panic!("expected replacement relation");
        };
        assert_eq!(replacement.event_id, event_id);
        match &replacement.new_content.msgtype {
            MessageType::Text(text) => {
                assert_eq!(text.body, "hello @old:example.org @new:example.org");
            }
            other => panic!("expected text new content, got {other:?}"),
        }

        let replacement_mentions = replacement
            .new_content
            .mentions
            .as_ref()
            .expect("replacement mentions");
        assert!(replacement_mentions.user_ids.contains(&old_user));
        assert!(replacement_mentions.user_ids.contains(&new_user));
    }

    #[test]
    fn builds_text_edit_replacement_preserving_custom_emoji_formatted_body() {
        let event_id: OwnedEventId = "$event:example.org".parse().expect("event id parses");
        let content = build_text_message_edit_content(
            event_id.as_str(),
            "hello :tungstn:",
            Some(r#"hello <img data-mx-emoticon src="mxc://example.org/tungstn" alt="tungstn" title=":tungstn:" onerror="alert(1)">"#),
            &[],
            &[],
        )
        .expect("edit content builds");

        let Some(Relation::Replacement(replacement)) = content.relates_to.as_ref() else {
            panic!("expected replacement relation");
        };

        match &replacement.new_content.msgtype {
            MessageType::Text(text) => {
                assert_eq!(text.body, "hello :tungstn:");
                let formatted = text.formatted.as_ref().expect("formatted body");
                assert!(formatted.body.contains("data-mx-emoticon"));
                assert!(
                    formatted
                        .body
                        .contains(r#"src="mxc://example.org/tungstn""#)
                );
                assert!(!formatted.body.contains("onerror"));
            }
            other => panic!("expected text new content, got {other:?}"),
        }
    }
}
