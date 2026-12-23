use std::collections::HashMap;

use serde_json::{Map, Value};

use crate::room::{RoomPollHistoryAnswer, RoomPollHistoryEntry};

use super::super::string_value;
use super::{PollEndSummary, PollResponseSummary};

const POLL_START_EVENT_TYPE: &str = "m.poll.start";
const UNSTABLE_POLL_START_EVENT_TYPE: &str = "org.matrix.msc3381.poll.start";
const POLL_RESPONSE_EVENT_TYPE: &str = "m.poll.response";
const UNSTABLE_POLL_RESPONSE_EVENT_TYPE: &str = "org.matrix.msc3381.poll.response";
const POLL_END_EVENT_TYPE: &str = "m.poll.end";
const UNSTABLE_POLL_END_EVENT_TYPE: &str = "org.matrix.msc3381.poll.end";

fn is_replacement_event(content: &Map<String, Value>) -> bool {
    content
        .get("m.relates_to")
        .and_then(Value::as_object)
        .and_then(|relates_to| relates_to.get("rel_type"))
        .and_then(Value::as_str)
        == Some("m.replace")
}

fn text_from_extensible_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => non_empty_text(text),
        Value::Array(representations) => {
            let plain = representations
                .iter()
                .filter_map(Value::as_object)
                .find(|representation| {
                    representation
                        .get("mimetype")
                        .and_then(Value::as_str)
                        .unwrap_or("text/plain")
                        == "text/plain"
                })
                .and_then(|representation| representation.get("body"))
                .and_then(Value::as_str)
                .and_then(non_empty_text);
            plain.or_else(|| {
                representations
                    .iter()
                    .filter_map(Value::as_object)
                    .find_map(|representation| {
                        representation
                            .get("body")
                            .and_then(Value::as_str)
                            .and_then(non_empty_text)
                    })
            })
        }
        Value::Object(object) => object
            .get("body")
            .or_else(|| object.get("text"))
            .and_then(Value::as_str)
            .and_then(non_empty_text)
            .or_else(|| text_from_extensible_text(object.get("m.text")))
            .or_else(|| text_from_extensible_text(object.get("org.matrix.msc1767.text"))),
        _ => None,
    }
}

fn non_empty_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn poll_question_from_content(event_type: &str, content: &Map<String, Value>) -> Option<String> {
    if is_replacement_event(content) {
        return None;
    }

    match event_type {
        POLL_START_EVENT_TYPE => {
            let question = content.get("m.poll")?.get("question")?;
            text_from_extensible_text(question.get("m.text"))
                .or_else(|| text_from_extensible_text(Some(question)))
        }
        UNSTABLE_POLL_START_EVENT_TYPE => {
            let question = content
                .get("org.matrix.msc3381.poll.start")?
                .get("question")?;
            text_from_extensible_text(question.get("org.matrix.msc1767.text"))
                .or_else(|| text_from_extensible_text(Some(question)))
        }
        _ => None,
    }
}

fn poll_answer_from_value(value: &Value) -> Option<RoomPollHistoryAnswer> {
    let object = value.as_object()?;
    let id = string_value(object.get("id"))?;
    let text = text_from_extensible_text(object.get("m.text"))
        .or_else(|| text_from_extensible_text(object.get("org.matrix.msc1767.text")))
        .or_else(|| text_from_extensible_text(Some(value)))?;

    Some(RoomPollHistoryAnswer {
        id,
        text,
        vote_count: 0,
    })
}

fn poll_answers_from_content(
    event_type: &str,
    content: &Map<String, Value>,
) -> Vec<RoomPollHistoryAnswer> {
    let answers = match event_type {
        POLL_START_EVENT_TYPE => content
            .get("m.poll")
            .and_then(|poll| poll.get("answers"))
            .and_then(Value::as_array),
        UNSTABLE_POLL_START_EVENT_TYPE => content
            .get("org.matrix.msc3381.poll.start")
            .and_then(|poll| poll.get("answers"))
            .and_then(Value::as_array),
        _ => None,
    };

    answers
        .into_iter()
        .flatten()
        .filter_map(poll_answer_from_value)
        .collect()
}

pub(super) fn poll_history_entry_from_content(
    event_type: &str,
    event_id: &str,
    sender_id: &str,
    timestamp: u64,
    content: &Map<String, Value>,
) -> Option<RoomPollHistoryEntry> {
    Some(RoomPollHistoryEntry {
        event_id: event_id.to_owned(),
        sender_id: sender_id.to_owned(),
        timestamp,
        question: poll_question_from_content(event_type, content)?,
        answers: poll_answers_from_content(event_type, content),
        response_count: 0,
        has_ended: false,
    })
}

fn related_poll_event_id(content: &Map<String, Value>) -> Option<String> {
    string_value(
        content
            .get("m.relates_to")
            .and_then(Value::as_object)
            .and_then(|relates_to| relates_to.get("event_id")),
    )
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

pub(super) fn poll_response_from_content(
    event_type: &str,
    sender_id: &str,
    timestamp: u64,
    content: &Map<String, Value>,
) -> Option<PollResponseSummary> {
    if is_replacement_event(content) {
        return None;
    }

    let selections = match event_type {
        POLL_RESPONSE_EVENT_TYPE => string_array(content.get("m.selections")),
        UNSTABLE_POLL_RESPONSE_EVENT_TYPE => string_array(
            content
                .get("org.matrix.msc3381.poll.response")
                .and_then(|response| response.get("answers")),
        ),
        _ => return None,
    };

    if selections.is_empty() {
        return None;
    }

    Some(PollResponseSummary {
        poll_event_id: related_poll_event_id(content)?,
        sender_id: sender_id.to_owned(),
        timestamp,
        selections,
    })
}

fn poll_results_from_value(value: Option<&Value>) -> HashMap<String, u64> {
    value
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|results| {
            results.iter().filter_map(|(answer_id, count)| {
                count.as_u64().map(|count| (answer_id.to_owned(), count))
            })
        })
        .collect()
}

pub(super) fn poll_end_from_content(
    event_type: &str,
    content: &Map<String, Value>,
) -> Option<PollEndSummary> {
    if is_replacement_event(content) {
        return None;
    }

    match event_type {
        POLL_END_EVENT_TYPE => Some(PollEndSummary {
            poll_event_id: related_poll_event_id(content)?,
            results: poll_results_from_value(content.get("m.poll.results")),
        }),
        UNSTABLE_POLL_END_EVENT_TYPE => Some(PollEndSummary {
            poll_event_id: related_poll_event_id(content)?,
            results: HashMap::new(),
        }),
        _ => None,
    }
}
