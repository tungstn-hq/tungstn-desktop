use matrix_sdk::{
    RoomState,
    room::{IncludeRelations, RelationsOptions},
    ruma::{
        EventId, OwnedEventId, OwnedUserId, UserId,
        events::{AnySyncMessageLikeEvent, AnySyncTimelineEvent, relation::RelationType},
    },
};
use tungstn_ipc_types::{MessageReaction, MessageReactionPage};

use super::Timeline;
use crate::error::{CoreError, Result};

fn message_reaction(
    event: AnySyncTimelineEvent,
    target: &EventId,
) -> Option<(OwnedUserId, String)> {
    let AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::Reaction(reaction)) = event
    else {
        return None;
    };
    let reaction = reaction.as_original()?;
    let annotation = &reaction.content.relates_to;
    (annotation.event_id == target).then(|| (reaction.sender.clone(), annotation.key.clone()))
}

impl Timeline {
    /// The timeline can contain only a subset of an old message's annotations.
    pub async fn list_message_reactions(
        &self,
        event_id: &str,
        from: Option<String>,
    ) -> Result<MessageReactionPage> {
        if self.room.state() != RoomState::Joined {
            return Err(CoreError::RoomNotFound(self.room_id()));
        }
        let target: OwnedEventId = event_id
            .parse()
            .map_err(|_| CoreError::msg("Invalid event ID"))?;
        let page = self
            .room
            .relations(
                target.clone(),
                RelationsOptions {
                    from,
                    limit: Some(100_u16.into()),
                    include_relations: IncludeRelations::RelationsOfType(RelationType::Annotation),
                    recurse: false,
                    ..Default::default()
                },
            )
            .await?;
        let annotations: Vec<_> = page
            .chunk
            .iter()
            .filter_map(|event| message_reaction(event.raw().deserialize().ok()?, &target))
            .collect();
        let mut users: Vec<_> = annotations
            .iter()
            .map(|(sender, _)| sender.clone())
            .collect();
        users.sort_unstable();
        users.dedup();
        // One local lookup per page. A missing profile must not hide a reaction.
        let profiles = self
            .room
            .client()
            .state_store()
            .get_profiles(self.room.room_id(), &users)
            .await
            .unwrap_or_default();
        let reactions = annotations
            .into_iter()
            .map(|(sender, key)| {
                let profile = profiles.get::<UserId>(&sender);
                MessageReaction {
                    key,
                    sender: sender.to_string(),
                    display_name: profile.and_then(|p| p.content.displayname.clone()),
                    avatar_url: profile
                        .and_then(|p| p.content.avatar_url.as_ref())
                        .map(ToString::to_string),
                }
            })
            .collect();
        Ok(MessageReactionPage {
            reactions,
            next_batch: page.next_batch_token,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use matrix_sdk::{
        ruma::{event_id, events::reaction::RedactedReactionEventContent, room_id, user_id},
        test_utils::mocks::{MatrixMockServer, RoomRelationsResponseTemplate},
    };
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

    #[tokio::test]
    async fn lists_original_reactions_to_the_message_across_pages() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!reactions:example.org");
        let sender = user_id!("@alice:example.org");
        let target = event_id!("$message");
        let events = EventFactory::new().room(room_id).sender(sender);
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id)
                    .add_state_event(events.member(sender).display_name("Alice")),
            )
            .await;
        let timeline = Timeline::from_matrix_room("client".into(), room);
        let endpoint = || {
            server
                .mock_room_relations()
                .match_target_event(target.to_owned())
                .match_limit(100)
                .match_subrequest(IncludeRelations::RelationsOfType(RelationType::Annotation))
        };
        let first = RoomRelationsResponseTemplate::default()
            .events(vec![
                events.reaction(target, "💪").into_raw_timeline(),
                events
                    .reaction(event_id!("$different"), "👍")
                    .into_raw_timeline(),
                events
                    .redacted(sender, RedactedReactionEventContent::new())
                    .into_raw_timeline(),
                events
                    .text_msg("a reply")
                    .reply_to(target)
                    .into_raw_timeline(),
            ])
            .next_batch("older");
        let first_mock = endpoint().ok(first).mock_once().mount_as_scoped().await;
        let page = timeline
            .list_message_reactions(target.as_str(), None)
            .await
            .expect("read the first page of message reactions");
        let [reaction] = page.reactions.as_slice() else {
            panic!("expected one reaction")
        };
        assert_eq!(reaction.key, "💪");
        assert_eq!(reaction.sender, sender.as_str());
        assert_eq!(reaction.display_name.as_deref(), Some("Alice"));
        assert_eq!(page.next_batch.as_deref(), Some("older"));
        drop(first_mock);

        let other = user_id!("@unknown:example.org");
        let second = RoomRelationsResponseTemplate::default()
            .events(vec![events.reaction(target, ":custom:").sender(other)]);
        endpoint()
            .match_from("older")
            .ok(second)
            .mock_once()
            .mount()
            .await;
        let page = timeline
            .list_message_reactions(target.as_str(), page.next_batch)
            .await
            .expect("read older message reactions");
        let [reaction] = page.reactions.as_slice() else {
            panic!("expected one reaction")
        };
        assert_eq!(reaction.sender, other.as_str());
        assert_eq!(reaction.key, ":custom:");
        assert!(reaction.display_name.is_none());
        assert!(page.next_batch.is_none());
    }
}
