//! Real SDK peers, captured Matrix requests and the application's two projected views.
use super::*;
use matrix_sdk::Room;
use tungstn_ipc_types::{ThreadReplyAction, TimelineEventData};
use wiremock::matchers::path_regex;

const KEY: &str = "👍";

struct Peer {
    manager: TimelineManager,
    room: Room,
    main: Mirror,
    pane: Mirror,
    _dir: tempfile::TempDir,
}

impl Peer {
    async fn open(room: Room, root: &EventId) -> Self {
        let dir = tempfile::tempdir().expect("isolated search index");
        let bus = Arc::new(EventBus::new());
        let manager = manager(&bus, dir.path());
        let updates = bus.subscribe();
        let (main, pane) = open_pane(&manager, &bus, &room, root).await;
        Self {
            manager,
            room,
            main: Mirror::new(main, updates),
            pane,
            _dir: dir,
        }
    }

    async fn act(
        &self,
        id: &EventId,
        action: ThreadReplyAction,
    ) -> tungstn_core::error::Result<()> {
        self.manager
            .apply_thread_reply_action(
                &self.pane.subscription.view,
                self.pane.subscription.generation,
                id.as_str(),
                action,
            )
            .await
    }

    async fn expect_row(
        &mut self,
        description: &str,
        id: &EventId,
        check: impl Fn(&TimelineEventData) -> bool,
    ) {
        self.pane
            .expect_state(description, |items| {
                let mut rows = items
                    .iter()
                    .filter_map(TimelineItemData::as_event)
                    .filter(|row| row.remote_event_id.as_deref() == Some(id.as_str()));
                rows.next().is_some_and(&check) && rows.next().is_none()
            })
            .await;
    }

    async fn expect_synced_row(
        &mut self,
        description: &str,
        id: &EventId,
        check: impl Fn(&TimelineEventData) -> bool,
    ) {
        self.expect_row(description, id, &check).await;
        assert!(
            !self
                .main
                .items
                .iter()
                .filter_map(TimelineItemData::as_event)
                .any(|row| row.remote_event_id.as_deref() == Some(id.as_str())),
            "threaded reply {id} stays hidden from main timeline"
        );
    }

    async fn expect_summary(&mut self, root: &EventId, count: u32) {
        self.main
            .expect_state(&format!("root with {count} remaining replies"), |items| {
                items
                    .iter()
                    .filter_map(TimelineItemData::as_event)
                    .any(|row| {
                        row.remote_event_id.as_deref() == Some(root.as_str())
                            && row.thread_reply_count.unwrap_or(0) == count
                    })
            })
            .await;
    }
}

fn edit() -> ThreadReplyAction {
    ThreadReplyAction::Edit {
        body: "changed reply".into(),
        formatted_body: None,
        mentioned_user_ids: vec![],
    }
}

fn reaction() -> ThreadReplyAction {
    ThreadReplyAction::ToggleReaction {
        key: KEY.to_owned(),
        metadata: None,
    }
}

async fn sync_both(server: &MatrixMockServer, peers: [&Peer; 2], raw: &Raw<AnySyncTimelineEvent>) {
    for peer in peers {
        server
            .sync_room(
                &peer.room.client(),
                JoinedRoomBuilder::new(peer.room.room_id()).add_timeline_event(raw.clone()),
            )
            .await;
    }
}

async fn mutation_paths(server: &MatrixMockServer) -> Vec<String> {
    server
        .received_requests()
        .await
        .expect("request log")
        .iter()
        .map(|request| request.url.path())
        .filter(|path| path.contains("/send/") || path.contains("/redact/"))
        .map(str::to_owned)
        .collect()
}

async fn permission_changes(
    server: &MatrixMockServer,
    actor: &Peer,
    peer: &Peer,
    target: &EventId,
) {
    let before = mutation_paths(server).await;
    let message_type = if actor.room.encryption_state().is_encrypted() {
        "m.room.encrypted"
    } else {
        "m.room.message"
    };
    for (own_power, required) in [(0, 50), (100, 0)] {
        let powers: Raw<AnySyncTimelineEvent> = serde_json::from_value(json!({
            "type":"m.room.power_levels","state_key":"","event_id":event_id(),
            "sender":actor.room.own_user_id(),"origin_server_ts":3000,
            "content":{"users":{(actor.room.own_user_id().as_str()):own_power},
            "events":{(message_type):required,"m.reaction":required,"m.room.redaction":required}}
        }))
        .expect("power state");
        sync_both(server, [actor, peer], &powers).await;
        if own_power == 0 {
            for action in [edit(), reaction(), ThreadReplyAction::Redact] {
                assert!(
                    actor.act(target, action).await.is_err(),
                    "revoked power denies action"
                );
            }
            assert_eq!(mutation_paths(server).await, before);
        }
    }
}

async fn captured_action(
    server: &MatrixMockServer,
    actor: &Peer,
    target: &EventId,
    action: ThreadReplyAction,
    sent: &EventId,
) -> Raw<AnySyncTimelineEvent> {
    let (capture, mock) = server
        .mock_room_send()
        .ok_with_capture(sent, actor.room.own_user_id());
    let _guard = mock.expect(1).mount_as_scoped().await;
    actor.act(target, action).await.expect("permitted action");
    let raw = tokio::time::timeout(WAIT, capture)
        .await
        .expect("Matrix PUT")
        .expect("captured event");
    let requests = server.received_requests().await.expect("request log");
    let url = &requests
        .iter()
        .rev()
        .find(|r| r.url.path().contains("/send/"))
        .expect("send")
        .url;
    let txn = url
        .path_segments()
        .expect("path segments")
        .next_back()
        .expect("transaction ID");
    let mut wire: Value = raw.deserialize_as().expect("wire JSON");
    wire["unsigned"] = json!({"transaction_id":txn});
    serde_json::from_value(wire).expect("sync event")
}

async fn run(e2ee: bool, reverse: bool) {
    let (server, room, peer_room, root, root_event) = Box::pin(peer_rooms(e2ee, reverse)).await;
    let mut actor = Box::pin(Peer::open(room, &root)).await;
    let mut peer = Box::pin(Peer::open(peer_room, &root)).await;
    let id = actor.room.room_id().to_owned();
    let f = EventFactory::new()
        .room(&id)
        .sender(actor.room.own_user_id());
    let target = event_id();
    let reply = if e2ee {
        encrypted::capture_encrypted(&server, &actor.room, &target, json!({"msgtype":"m.text","body":"original",
            "m.relates_to":{"rel_type":"m.thread","event_id":root,"m.in_reply_to":{"event_id":root},"is_falling_back":true}})).await
    } else {
        f.text_msg("original")
            .event_id(&target)
            .in_thread(&root, &root)
            .into_raw_sync()
    };
    sync_both(&server, [&actor, &peer], &root_event).await;
    sync_both(&server, [&actor, &peer], &reply).await;
    for p in [&mut actor, &mut peer] {
        p.pane.expect_ids(&[&root, &target]).await;
        p.expect_summary(&root, 1).await;
    }
    Box::pin(check_access(&server, &mut actor, &peer, &root, &target)).await;
    Box::pin(check_edit(
        &server, &mut actor, &mut peer, &root, &target, e2ee,
    ))
    .await;
    let reaction_id = Box::pin(check_reaction(&server, &mut actor, &mut peer, &target)).await;
    Box::pin(check_removals(
        &server,
        &mut actor,
        &mut peer,
        &root,
        &target,
        &reaction_id,
    ))
    .await;
    Box::pin(continue_after_delete(
        &server, &mut actor, &mut peer, &root, e2ee,
    ))
    .await;
    Box::pin(delayed_relations(
        &server, &mut actor, &mut peer, &root, e2ee,
    ))
    .await;
    for p in [&actor, &peer] {
        p.manager.close_all_timelines().await;
        p.manager.shutdown_indexing().await.expect("finish worker");
    }
}

async fn check_access(
    server: &MatrixMockServer,
    actor: &mut Peer,
    peer: &Peer,
    root: &EventId,
    target: &EventId,
) {
    let before = mutation_paths(server).await;
    assert!(
        actor
            .manager
            .apply_thread_reply_action(
                &actor.pane.subscription.view,
                actor.pane.subscription.generation + 1,
                target.as_str(),
                reaction()
            )
            .await
            .is_err()
    );
    assert!(actor.act(&event_id(), reaction()).await.is_err());
    assert!(actor.act(root, edit()).await.is_err());
    assert!(peer.act(target, edit()).await.is_err());
    assert!(peer.act(target, ThreadReplyAction::Redact).await.is_err());

    assert_eq!(
        mutation_paths(server).await,
        before,
        "restricted, superseded and foreign targets send nothing"
    );
    permission_changes(server, actor, peer, target).await;
    let denied = Mock::given(method("PUT"))
        .and(path_regex("/(redact|send)/"))
        .respond_with(
            ResponseTemplate::new(403)
                .set_body_json(json!({"errcode":"M_FORBIDDEN","error":"fixture denied"})),
        )
        .expect(2)
        .mount_as_scoped(server)
        .await;
    for action in [edit(), ThreadReplyAction::Redact] {
        assert!(
            actor.act(target, action).await.is_err(),
            "homeserver refuses the mutation"
        );
        actor
            .expect_row("server denial keeps original", target, |row| {
                !row.is_redacted
                    && !row.is_edited
                    && matches!(&row.content, EventContent::Text { body, .. } if body == "original")
            })
            .await;
    }
    drop(denied);
}

async fn check_edit(
    server: &MatrixMockServer,
    actor: &mut Peer,
    peer: &mut Peer,
    root: &EventId,
    target: &EventId,
    e2ee: bool,
) {
    let replacement = captured_action(server, actor, target, edit(), &event_id()).await;
    let plain: Value = if e2ee {
        assert_eq!(
            replacement
                .get_field::<String>("type")
                .expect("wire event type")
                .as_deref(),
            Some("m.room.encrypted")
        );
        peer.room
            .decrypt_event(replacement.cast_ref_unchecked(), None)
            .await
            .expect("peer decrypts edit")
            .raw()
            .deserialize_as()
            .expect("decrypted payload")
    } else {
        replacement.deserialize_as().expect("plaintext edit")
    };
    assert_eq!(
        plain["content"]["m.relates_to"],
        json!({"rel_type":"m.replace","event_id":target})
    );
    assert_eq!(plain["content"]["m.new_content"]["body"], "changed reply");
    sync_both(server, [actor, peer], &replacement).await;
    sync_both(server, [actor, peer], &replacement).await;
    for p in [&mut *actor, &mut *peer] {
        p.expect_synced_row("edit reconciled once", target, |row| {
            row.is_edited
                && matches!(&row.content, EventContent::Text {body,..} if body == "changed reply")
        })
        .await;
        p.expect_summary(root, 1).await;
    }
}

async fn check_reaction(
    server: &MatrixMockServer,
    actor: &mut Peer,
    peer: &mut Peer,
    target: &EventId,
) -> OwnedEventId {
    let before_retry = mutation_paths(server).await.len();
    let failure = server
        .mock_room_send()
        .error_too_large()
        .expect(1)
        .mount_as_scoped()
        .await;
    actor
        .act(target, reaction())
        .await
        .expect("SDK admits the add before rejection");
    actor
        .expect_row("queued add rejected", target, |row| {
            row.reactions
                .iter()
                .any(|g| g.key == KEY && g.failed && g.count == 0 && !g.includes_self)
        })
        .await;
    peer.expect_row("peer count after rejection", target, |row| {
        row.reactions.is_empty()
    })
    .await;
    drop(failure);
    let reaction_id = event_id();
    let annotation = captured_action(server, actor, target, reaction(), &reaction_id).await;
    let paths = mutation_paths(server).await;
    let attempts = &paths[before_retry..];
    assert_eq!(attempts.len(), 2, "one rejected add and one accepted retry");
    assert_eq!(
        attempts[0], attempts[1],
        "the retry reuses the exact transaction"
    );
    let raw: Value = annotation.deserialize_as().expect("annotation payload");
    assert_eq!(raw["type"], "m.reaction");
    assert_eq!(
        raw["content"]["m.relates_to"],
        json!({"rel_type":"m.annotation","event_id":target,"key":KEY})
    );
    sync_both(server, [actor, peer], &annotation).await;
    sync_both(server, [actor, peer], &annotation).await;
    actor
        .expect_synced_row("sending peer toggle on", target, |row| {
            row.reactions
                .iter()
                .any(|g| g.key == KEY && g.count == 1 && g.includes_self && !g.failed)
        })
        .await;
    peer.expect_synced_row("receiving peer toggle on", target, |row| {
        row.reactions
            .iter()
            .any(|g| g.key == KEY && g.count == 1 && !g.includes_self && !g.failed)
    })
    .await;
    let failed_remove = server
        .mock_room_redact()
        .expect_any_access_token()
        .error500()
        .mock_once()
        .mount_as_scoped()
        .await;
    assert!(
        actor.act(target, reaction()).await.is_err(),
        "rejected removal reaches renderer"
    );
    actor
        .expect_row("rejected removal restored", target, |row| {
            row.reactions
                .iter()
                .any(|g| g.count == 1 && g.includes_self)
        })
        .await;
    drop(failed_remove);
    reaction_id
}

async fn check_removals(
    server: &MatrixMockServer,
    actor: &mut Peer,
    peer: &mut Peer,
    root: &EventId,
    target: &EventId,
    reaction_id: &EventId,
) {
    let f = EventFactory::new()
        .room(actor.room.room_id())
        .sender(actor.room.own_user_id());
    for (remove, action) in [
        (reaction_id, reaction()),
        (target, ThreadReplyAction::Redact),
    ] {
        let redaction = event_id();
        let _guard = Mock::given(method("PUT"))
            .and(path_regex(format!("/redact/\\{remove}/")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id":redaction})))
            .expect(1)
            .mount_as_scoped(server)
            .await;
        actor.act(target, action).await.expect("redaction succeeds");
        let raw = f.redaction(remove).event_id(&redaction).into_raw_sync();
        sync_both(server, [actor, peer], &raw).await;
        sync_both(server, [actor, peer], &raw).await;
        for p in [&mut *actor, &mut *peer] {
            if remove == target {
                p.pane
                    .expect_state("original text removed", |items| {
                        items
                            .iter()
                            .filter_map(TimelineItemData::as_event)
                            .filter(|row| row.remote_event_id.as_deref() == Some(target.as_str()))
                            .all(|row| row.is_redacted)
                    })
                    .await;
                p.expect_summary(root, 0).await;
            } else {
                p.expect_synced_row("remote removal applied", target, |row| {
                    row.reactions.is_empty()
                })
                .await;
                p.expect_summary(root, 1).await;
            }
        }
    }
    for action in [edit(), reaction(), ThreadReplyAction::Redact] {
        assert!(
            actor.act(target, action).await.is_err(),
            "deleted target rejects mutation"
        );
    }
}

#[tokio::test]
async fn plaintext_reply_actions_and_summary() {
    for reverse in [false, true] {
        Box::pin(run(false, reverse)).await;
    }
}

#[tokio::test]
async fn encrypted_reply_actions_and_summary() {
    for reverse in [false, true] {
        Box::pin(run(true, reverse)).await;
    }
}

async fn continue_after_delete(
    server: &MatrixMockServer,
    actor: &mut Peer,
    peer: &mut Peer,
    root: &EventId,
    e2ee: bool,
) {
    let id = event_id();
    let (capture, mock) = server
        .mock_room_send()
        .ok_with_capture(id.clone(), actor.room.own_user_id());
    let _guard = mock.expect(1).mount_as_scoped().await;
    let ticket = submission(actor.pane.subscription.generation);
    let token = ticket.id;
    actor
        .manager
        .send_thread_message(
            &actor.pane.subscription.view,
            ticket,
            "continuation",
            None,
            None,
            &[],
        )
        .await
        .expect("send after deleting latest reply");
    let raw = tokio::time::timeout(WAIT, capture)
        .await
        .expect("queued continuation")
        .expect("captured continuation");
    let clear = if e2ee {
        peer.room
            .decrypt_event(raw.cast_ref_unchecked(), None)
            .await
            .expect("decrypted continuation")
            .raw()
            .clone()
    } else {
        raw.clone()
    };
    let plain: Value = clear.deserialize_as().expect("continuation payload");
    assert_eq!(
        plain["content"]["m.relates_to"],
        json!({"rel_type":"m.thread","event_id":root,
        "m.in_reply_to":{"event_id":root},"is_falling_back":true})
    );
    assert_eq!(
        plain["content"]["chat.tungstn.submission_id"],
        token.to_string()
    );
    sync_both(server, [actor, peer], &raw).await;
    peer.expect_row("continuation stays in A", &id, |row| {
        row.thread_root_event_id.as_deref() == Some(root.as_str())
    })
    .await;
    peer.expect_summary(root, 1).await;
}

async fn delayed_relations(
    server: &MatrixMockServer,
    actor: &mut Peer,
    peer: &mut Peer,
    root: &EventId,
    e2ee: bool,
) {
    let target = event_id();
    let f = EventFactory::new()
        .room(actor.room.room_id())
        .sender(actor.room.own_user_id());
    let replacement = json!({"msgtype":"m.text","body":"* delayed edit","m.new_content":{"msgtype":"m.text","body":"delayed edit"},
        "m.relates_to":{"rel_type":"m.replace","event_id":target}});
    let original = json!({"msgtype":"m.text","body":"old value","m.relates_to":{"rel_type":"m.thread","event_id":root,
        "m.in_reply_to":{"event_id":root},"is_falling_back":true}});
    let mut raws = Vec::new();
    for (id, content) in [(event_id(), replacement), (target.clone(), original)] {
        let raw = if e2ee {
            encrypted::capture_encrypted(server, &actor.room, &id, content).await
        } else {
            serde_json::from_value(
                json!({"type":"m.room.message","event_id":id,"origin_server_ts":2000,
            "sender":actor.room.own_user_id(),"content":content}),
            )
            .expect("clear fixture event")
        };
        raws.push(raw);
    }
    let annotation_id = event_id();
    let annotation = f
        .reaction(&target, KEY)
        .event_id(&annotation_id)
        .into_raw_sync();
    let gone_id = event_id();
    let gone = f
        .reaction(&target, "already removed")
        .event_id(&gone_id)
        .into_raw_sync();
    let remove_gone = f.redaction(&gone_id).event_id(event_id()).into_raw_sync();
    // The removal even precedes its annotation, which is repeated after the original.
    for raw in [
        &raws[0],
        &remove_gone,
        &gone,
        &annotation,
        &raws[1],
        &gone,
        &annotation,
    ] {
        sync_both(server, [actor, peer], raw).await;
    }
    let actor_id = actor.room.own_user_id().to_owned();
    for p in [&mut *actor, &mut *peer] {
        let own = p.room.own_user_id() == actor_id;
        p.expect_row("early relations applied once, tombstoned annotation excluded", &target, |row| {
            row.is_edited && matches!(&row.content, EventContent::Text { body, .. } if body == "delayed edit")
                && row.reactions.len() == 1 && row.reactions[0].key == KEY && row.reactions[0].count == 1
                && row.reactions[0].includes_self == own
        }).await;
        p.expect_summary(root, 2).await;
    }
    let redaction = event_id();
    let _guard = Mock::given(method("PUT"))
        .and(path_regex(format!("/redact/\\{annotation_id}/")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id":redaction})))
        .expect(1)
        .mount_as_scoped(server)
        .await;
    let before = mutation_paths(server).await.len();
    actor
        .act(&target, reaction())
        .await
        .expect("remove the original early annotation");
    assert_eq!(mutation_paths(server).await.len(), before + 1);
    let raw = f
        .redaction(&annotation_id)
        .event_id(&redaction)
        .into_raw_sync();
    for update in [&raw, &annotation, &raw] {
        sync_both(server, [actor, peer], update).await;
    }
    for p in [&mut *actor, &mut *peer] {
        p.expect_row(
            "remote reaction redaction clears the surviving reply",
            &target,
            |row| row.reactions.is_empty() && row.is_edited,
        )
        .await;
        p.expect_summary(root, 2).await;
    }
    let edit_id = raws[0]
        .get_field::<OwnedEventId>("event_id")
        .expect("wire edit ID")
        .expect("remote edit");
    let erased = f.redaction(&edit_id).event_id(event_id()).into_raw_sync();
    sync_both(server, [actor, peer], &erased).await;
    for p in [&mut *actor, &mut *peer] {
        p.expect_row(
            "redacting the early replacement restores the original",
            &target,
            |row| {
                !row.is_edited
                    && matches!(&row.content, EventContent::Text {body, ..} if body == "old value")
            },
        )
        .await;
    }
    Box::pin(moderator_removes_reply(server, actor, peer, root, &target)).await;
}

async fn moderator_removes_reply(
    server: &MatrixMockServer,
    actor: &mut Peer,
    peer: &mut Peer,
    root: &EventId,
    target: &EventId,
) {
    let powers: Raw<AnySyncTimelineEvent> = serde_json::from_value(json!({"type":"m.room.power_levels","state_key":"",
        "event_id":event_id(),"sender":actor.room.own_user_id(),"origin_server_ts":4000,
        "content":{"users":{(actor.room.own_user_id().as_str()):100,(peer.room.own_user_id().as_str()):75},"redact":50}
    })).expect("grant moderation power");
    sync_both(server, [actor, peer], &powers).await;
    let redaction = event_id();
    let _guard = Mock::given(method("PUT"))
        .and(path_regex(format!("/redact/\\{target}/")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id":redaction})))
        .expect(1)
        .mount_as_scoped(server)
        .await;
    peer.act(target, ThreadReplyAction::Redact)
        .await
        .expect("the promoted peer may redact another user's reply");
    let erased = EventFactory::new()
        .room(peer.room.room_id())
        .sender(peer.room.own_user_id())
        .redaction(target)
        .event_id(&redaction)
        .into_raw_sync();
    sync_both(server, [actor, peer], &erased).await;
    for p in [actor, peer] {
        p.pane
            .expect_state("the moderated reply has no visible content", |items| {
                items
                    .iter()
                    .filter_map(TimelineItemData::as_event)
                    .filter(|row| row.remote_event_id.as_deref() == Some(target.as_str()))
                    .all(|row| row.is_redacted && matches!(row.content, EventContent::Redacted))
            })
            .await;
        p.expect_summary(root, 1).await;
    }
}
