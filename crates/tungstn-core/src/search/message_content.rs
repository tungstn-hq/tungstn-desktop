use matrix_sdk::ruma::events::room::message::MessageType;

use crate::timeline::EventContent;

pub(super) fn searchable_event_content(content: &EventContent) -> Option<(String, String)> {
    match content {
        EventContent::Text { body, .. } => Some((body.clone(), "m.text".to_owned())),
        EventContent::Notice { body, .. } => Some((body.clone(), "m.notice".to_owned())),
        EventContent::Emote { body, .. } => Some((body.clone(), "m.emote".to_owned())),
        EventContent::Location { body, .. } => Some((body.clone(), "m.location".to_owned())),
        _ => None,
    }
    .filter(|(body, _)| !body.trim().is_empty())
}

pub(super) fn searchable_message_body(msgtype: &MessageType) -> Option<(String, String)> {
    match msgtype {
        MessageType::Text(text) => Some((text.body.clone(), "m.text".to_owned())),
        MessageType::Notice(notice) => Some((notice.body.clone(), "m.notice".to_owned())),
        MessageType::Emote(emote) => Some((emote.body.clone(), "m.emote".to_owned())),
        MessageType::Location(location) => Some((location.body.clone(), "m.location".to_owned())),
        _ => None,
    }
    .filter(|(body, _)| !body.trim().is_empty())
}

#[cfg(test)]
mod message_content_tests {
    use matrix_sdk::ruma::events::room::message::MessageType;
    use serde_json::{Value, json};

    use super::searchable_message_body;

    fn message_type(content: Value) -> MessageType {
        serde_json::from_value(content).expect("valid room message content")
    }

    #[test]
    fn live_sync_message_types_keep_the_existing_searchable_mapping() {
        let cases = [
            (
                json!({ "body": "text body", "msgtype": "m.text" }),
                "text body",
                "m.text",
            ),
            (
                json!({ "body": "notice body", "msgtype": "m.notice" }),
                "notice body",
                "m.notice",
            ),
            (
                json!({ "body": "emote body", "msgtype": "m.emote" }),
                "emote body",
                "m.emote",
            ),
            (
                json!({
                    "body": "location body",
                    "geo_uri": "geo:52.0,4.0",
                    "msgtype": "m.location"
                }),
                "location body",
                "m.location",
            ),
        ];

        for (content, expected_body, expected_msgtype) in cases {
            assert_eq!(
                searchable_message_body(&message_type(content)),
                Some((expected_body.to_owned(), expected_msgtype.to_owned()))
            );
        }

        assert_eq!(
            searchable_message_body(&message_type(
                json!({ "body": " \n\t ", "msgtype": "m.text" })
            )),
            None
        );
        assert_eq!(
            searchable_message_body(&message_type(json!({
                "body": "image body",
                "msgtype": "m.image",
                "url": "mxc://example.org/image"
            }))),
            None
        );
    }
}
