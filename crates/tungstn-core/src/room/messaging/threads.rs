use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

use matrix_sdk::{
    Room, RoomState,
    deserialized_responses::TimelineEvent,
    room::ListThreadsOptions,
    ruma::{
        EventId, OwnedEventId, RoomId, UserId,
        api::error::ErrorKind,
        events::receipt::{Receipt, ReceiptThread, ReceiptType},
    },
};
use matrix_sdk_base::{
    event_cache::store::EventCacheStoreLockGuard,
    linked_chunk::{ChunkContent, LinkedChunkId},
    serde_helpers::extract_thread_root,
};
use tungstn_ipc_types::{
    EventContent, RoomThreadPage, RoomThreadReply, RoomThreadSender, RoomThreadSummary,
    TimelineEventData,
};

use super::Timeline;
use crate::{
    error::{CoreError, Result},
    timeline::{convert_timeline_event, fill_room_sender},
    timeline_manager::cached_event_order,
};

const PAGE_SIZE: u16 = 20;
const LOCAL_EVENT_LIMIT: usize = 200;

type StoredReceipt = (OwnedEventId, Receipt);

struct ThreadRowBundle {
    summary: RoomThreadSummary,
    latest_mentions_user: bool,
}

impl Timeline {
    pub async fn list_room_threads(
        &self,
        from: Option<String>,
        loaded_only: bool,
    ) -> Result<RoomThreadPage> {
        if self.room.state() != RoomState::Joined {
            return Err(CoreError::RoomNotFound(self.room_id()));
        }
        let own_user_id = self.room.own_user_id();
        if !loaded_only {
            let options = ListThreadsOptions {
                from,
                limit: Some(PAGE_SIZE.into()),
                ..Default::default()
            };
            match self.room.list_threads(options).await {
                Ok(page) => {
                    let bundles: Vec<_> = page
                        .chunk
                        .iter()
                        .filter_map(|root| server_row(root, own_user_id.as_str()))
                        .collect();
                    let (mut rows, direct_mentions) = unpack_bundles(bundles);
                    self.fill_thread_senders(&mut rows).await;
                    self.fill_thread_unread_state(&mut rows, &direct_mentions, &HashMap::new())
                        .await;
                    return Ok(RoomThreadPage::Server {
                        rows,
                        next: page.prev_batch_token,
                    });
                }
                Err(e) if matches!(e.client_api_error_kind(), Some(ErrorKind::Unrecognized)) => {}
                Err(e) => return Err(e.into()),
            }
        }

        let (cache, _handles) = self
            .room
            .client()
            .event_cache()
            .ok_or_else(|| anyhow::anyhow!("Event cache is not available"))?
            .room(self.room.room_id())
            .await
            .map_err(matrix_sdk::Error::from)?;
        let mut recent = Vec::with_capacity(LOCAL_EVENT_LIMIT);
        cache
            .rfind_map_event_in_memory_by(|event| {
                recent.push(event.clone());
                (recent.len() == LOCAL_EVENT_LIMIT).then_some(())
            })
            .await
            .map_err(matrix_sdk::Error::from)?;
        let (bundles, local_mentions) = loaded_rows(&recent, own_user_id.as_str());
        let (mut rows, direct_mentions) = unpack_bundles(bundles);
        self.fill_thread_senders(&mut rows).await;
        self.fill_thread_unread_state(&mut rows, &direct_mentions, &local_mentions)
            .await;
        Ok(RoomThreadPage::Loaded {
            rows,
            scanned_events: recent.len() as u16,
        })
    }

    async fn fill_thread_senders(&self, rows: &mut [RoomThreadSummary]) {
        let mut senders = HashMap::<String, RoomThreadSender>::new();
        for row in rows {
            for sender in row
                .root_sender
                .iter_mut()
                .chain(row.latest_reply.iter_mut().map(|reply| &mut reply.sender))
            {
                if let Some(known) = senders.get(&sender.user_id) {
                    sender.clone_from(known);
                    continue;
                }
                fill_room_sender(
                    &self.room,
                    &sender.user_id,
                    &mut sender.name,
                    &mut sender.avatar_url,
                )
                .await;
                senders.insert(sender.user_id.clone(), sender.clone());
            }
        }
    }

    /// Computes per-thread `has_unread` and `has_mention` against MSC3771 receipts:
    /// - Missing, redacted, own, or ignored-sender latest replies are never unread.
    /// - Both public (`m.read`) and private (`m.read.private`) receipts are honored.
    /// - `ReceiptThread::Thread(root)` is checked first; when any threaded receipt exists,
    ///   `ReceiptThread::Main` is NOT consulted so reading main-timeline messages cannot clear
    ///   new replies in a thread with threaded read progress.
    /// - `ReceiptThread::Unthreaded` is always consulted per MSC3771 (covers legacy/mark-all reads).
    /// - When NO `ReceiptThread::Thread(root)` receipt exists, `ReceiptThread::Main` is used as a
    ///   pre-thread baseline so ancient already-read threads do not all light up as unread.
    /// - Ordering comparison per receipt: exact event-ID match -> canonical `EventCacheStore`
    ///   linked-chunk order -> cached receipt event `origin_server_ts` -> `receipt.ts`.
    async fn fill_thread_unread_state(
        &self,
        rows: &mut [RoomThreadSummary],
        direct_mentions: &HashMap<String, bool>,
        local_mentions: &HashMap<String, Vec<(OwnedEventId, String, u64)>>,
    ) {
        let own_user_id = self.room.own_user_id();
        let client = self.room.client();
        let room_id = self.room.room_id();
        let unthreaded =
            load_scope_receipts(&self.room, &ReceiptThread::Unthreaded, own_user_id).await;
        let main = load_scope_receipts(&self.room, &ReceiptThread::Main, own_user_id).await;

        let mut candidates = Vec::new();
        for (index, row) in rows.iter_mut().enumerate() {
            row.has_unread = false;
            row.has_mention = false;
            let Some(reply) = row.latest_reply.as_ref() else {
                continue;
            };
            if matches!(reply.content, EventContent::Redacted)
                || reply.sender.user_id == own_user_id.as_str()
            {
                continue;
            }
            if let Ok(sender_id) = <&UserId>::try_from(reply.sender.user_id.as_str())
                && client.is_user_ignored(sender_id).await
            {
                continue;
            }
            let (Ok(root_id), Ok(latest_id)) = (
                row.root_id.parse::<OwnedEventId>(),
                reply.event_id.parse::<OwnedEventId>(),
            ) else {
                continue;
            };
            let threaded = load_scope_receipts(
                &self.room,
                &ReceiptThread::Thread(root_id.clone()),
                own_user_id,
            )
            .await;
            candidates.push((index, root_id, latest_id, reply.timestamp, threaded));
        }

        if candidates.is_empty() {
            return;
        }

        let lock = client.event_cache_store().lock().await.ok();
        let store = lock.as_ref().and_then(|guard| guard.as_clean());
        for (index, root_id, latest_id, latest_ts, threaded) in &candidates {
            let scopes = ReceiptScopes {
                threaded,
                unthreaded: &unthreaded,
                main: &main,
            };
            if is_event_covered_by_receipts(store, room_id, root_id, latest_id, *latest_ts, scopes)
                .await
            {
                continue;
            }
            let row = &mut rows[*index];
            row.has_unread = true;
            if direct_mentions.get(&row.root_id).copied().unwrap_or(false) {
                row.has_mention = true;
                continue;
            }
            if let Some(entries) = local_mentions.get(&row.root_id)
                && has_unread_local_mention(&client, store, room_id, root_id, entries, scopes).await
            {
                row.has_mention = true;
                continue;
            }
            if has_unread_cached_thread_mention(
                &client,
                store,
                room_id,
                root_id,
                own_user_id.as_str(),
                scopes,
            )
            .await
            {
                row.has_mention = true;
            }
        }
    }
}

#[derive(Clone, Copy)]
struct ReceiptScopes<'a> {
    threaded: &'a [StoredReceipt],
    unthreaded: &'a [StoredReceipt],
    main: &'a [StoredReceipt],
}

async fn load_scope_receipts(
    room: &Room,
    thread: &ReceiptThread,
    own_user_id: &UserId,
) -> Vec<StoredReceipt> {
    let mut receipts = Vec::with_capacity(2);
    for kind in [ReceiptType::Read, ReceiptType::ReadPrivate] {
        if let Ok(Some(found)) = room.load_user_receipt(kind, thread, own_user_id).await {
            receipts.push(found);
        }
    }
    receipts
}

async fn is_event_covered_by_receipts(
    store: Option<&EventCacheStoreLockGuard>,
    room_id: &RoomId,
    root_id: &EventId,
    target_id: &EventId,
    target_ts: u64,
    scopes: ReceiptScopes<'_>,
) -> bool {
    let thread_chains = [
        LinkedChunkId::Thread(room_id, root_id),
        LinkedChunkId::Room(room_id),
    ];
    let room_chains = [LinkedChunkId::Room(room_id)];

    if any_receipt_covers(
        store,
        room_id,
        &thread_chains,
        scopes.threaded,
        target_id,
        target_ts,
    )
    .await
    {
        return true;
    }
    if any_receipt_covers(
        store,
        room_id,
        &thread_chains,
        scopes.unthreaded,
        target_id,
        target_ts,
    )
    .await
    {
        return true;
    }
    if scopes.threaded.is_empty()
        && any_receipt_covers(
            store,
            room_id,
            &room_chains,
            scopes.main,
            target_id,
            target_ts,
        )
        .await
    {
        return true;
    }
    false
}

async fn any_receipt_covers(
    store: Option<&EventCacheStoreLockGuard>,
    room_id: &RoomId,
    chains: &[LinkedChunkId<'_>],
    receipts: &[StoredReceipt],
    target_id: &EventId,
    target_ts: u64,
) -> bool {
    for (receipt_id, receipt) in receipts {
        if receipt_covers_target(
            store, room_id, chains, receipt_id, receipt, target_id, target_ts,
        )
        .await
            == Some(true)
        {
            return true;
        }
    }
    false
}

async fn receipt_covers_target(
    store: Option<&EventCacheStoreLockGuard>,
    room_id: &RoomId,
    chains: &[LinkedChunkId<'_>],
    receipt_id: &EventId,
    receipt: &Receipt,
    target_id: &EventId,
    target_ts: u64,
) -> Option<bool> {
    if receipt_id == target_id {
        return Some(true);
    }
    if let Some(store) = store {
        for chain in chains {
            match cached_event_order(store, *chain, receipt_id, target_id).await {
                Ok(Some(Ordering::Equal | Ordering::Greater)) => return Some(true),
                Ok(Some(Ordering::Less)) => return Some(false),
                Ok(None) | Err(_) => continue,
            }
        }
        if target_ts > 0
            && let Ok(Some(event)) = store.find_event(room_id, receipt_id).await
        {
            let event_ts = timestamp(&event);
            if event_ts > 0 {
                return Some(event_ts >= target_ts);
            }
        }
    }
    if target_ts > 0
        && let Some(ts) = receipt.ts
    {
        return Some(u64::from(ts.0) >= target_ts);
    }
    None
}

async fn has_unread_local_mention(
    client: &matrix_sdk::Client,
    store: Option<&EventCacheStoreLockGuard>,
    room_id: &RoomId,
    root_id: &EventId,
    entries: &[(OwnedEventId, String, u64)],
    scopes: ReceiptScopes<'_>,
) -> bool {
    for (event_id, sender_id, ts) in entries {
        if let Ok(sender) = <&UserId>::try_from(sender_id.as_str())
            && client.is_user_ignored(sender).await
        {
            continue;
        }
        if !is_event_covered_by_receipts(store, room_id, root_id, event_id, *ts, scopes).await {
            return true;
        }
    }
    false
}

enum MentionScan {
    Found,
    Stop,
    Continue,
}

async fn inspect_cached_thread_event(
    client: &matrix_sdk::Client,
    store: &EventCacheStoreLockGuard,
    room_id: &RoomId,
    root_id: &EventId,
    own_user_id: &str,
    scopes: ReceiptScopes<'_>,
    event: &TimelineEvent,
) -> MentionScan {
    let Some(event_id) = event.event_id() else {
        return MentionScan::Continue;
    };
    if event_id == root_id
        || is_event_covered_by_receipts(
            Some(store),
            room_id,
            root_id,
            event_id,
            timestamp(event),
            scopes,
        )
        .await
    {
        return MentionScan::Stop;
    }
    let Some(converted) = convert_timeline_event(event) else {
        return MentionScan::Continue;
    };
    if !converted.is_redacted && converted.sender_id == own_user_id {
        return MentionScan::Stop;
    }
    if !event_mentions_own_user(&converted, own_user_id) {
        return MentionScan::Continue;
    }
    if let Ok(sender) = <&UserId>::try_from(converted.sender_id.as_str())
        && client.is_user_ignored(sender).await
    {
        return MentionScan::Continue;
    }
    MentionScan::Found
}

async fn has_unread_cached_thread_mention(
    client: &matrix_sdk::Client,
    store: Option<&EventCacheStoreLockGuard>,
    room_id: &RoomId,
    root_id: &EventId,
    own_user_id: &str,
    scopes: ReceiptScopes<'_>,
) -> bool {
    let Some(store) = store else {
        return false;
    };
    let chain = LinkedChunkId::Thread(room_id, root_id);
    let Ok((mut chunk, _)) = store.load_last_chunk(chain).await else {
        return false;
    };
    let mut scanned = 0usize;
    while let Some(raw_chunk) = chunk {
        let chunk_id = raw_chunk.identifier;
        if let ChunkContent::Items(events) = raw_chunk.content {
            for event in events.iter().rev() {
                scanned += 1;
                if scanned > LOCAL_EVENT_LIMIT {
                    return false;
                }
                match inspect_cached_thread_event(
                    client,
                    store,
                    room_id,
                    root_id,
                    own_user_id,
                    scopes,
                    event,
                )
                .await
                {
                    MentionScan::Found => return true,
                    MentionScan::Stop => return false,
                    MentionScan::Continue => {}
                }
            }
        }
        chunk = store
            .load_previous_chunk(chain, chunk_id)
            .await
            .ok()
            .flatten();
    }
    false
}

fn unpack_bundles(
    bundles: Vec<ThreadRowBundle>,
) -> (Vec<RoomThreadSummary>, HashMap<String, bool>) {
    let mut rows = Vec::with_capacity(bundles.len());
    let mut direct_mentions = HashMap::new();
    for bundle in bundles {
        if bundle.latest_mentions_user {
            direct_mentions.insert(bundle.summary.root_id.clone(), true);
        }
        rows.push(bundle.summary);
    }
    (rows, direct_mentions)
}

fn event_mentions_own_user(event: &TimelineEventData, own_user_id: &str) -> bool {
    !event.is_redacted
        && event.sender_id != own_user_id
        && (event.room_mention
            || event
                .mentioned_user_ids
                .iter()
                .any(|mentioned| mentioned == own_user_id))
}

fn timestamp(event: &TimelineEvent) -> u64 {
    // The SDK bounds a bundled reply's display timestamp by its parent's timestamp.
    event
        .raw()
        .get_field("origin_server_ts")
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn sender(event: &TimelineEventData) -> RoomThreadSender {
    RoomThreadSender {
        user_id: event.sender_id.clone(),
        name: event.sender_name.clone(),
        avatar_url: event.sender_avatar_url.clone(),
    }
}

fn thread_row(
    root_id: String,
    root: Option<&TimelineEvent>,
    latest: Option<&TimelineEvent>,
    own_user_id: &str,
) -> ThreadRowBundle {
    let latest_activity = latest.or(root).map(timestamp).unwrap_or_default();
    let original = root.and_then(convert_timeline_event);
    let converted_latest = latest.and_then(convert_timeline_event);
    let latest_mentions_user = converted_latest
        .as_ref()
        .is_some_and(|event| event_mentions_own_user(event, own_user_id));
    let latest_reply = converted_latest.and_then(|event| {
        Some(RoomThreadReply {
            sender: sender(&event),
            event_id: event.remote_event_id?,
            timestamp: latest_activity,
            content: event.content,
        })
    });
    ThreadRowBundle {
        summary: RoomThreadSummary {
            root_id,
            root_sender: original.as_ref().map(sender),
            content: original.map(|event| event.content),
            latest_activity,
            latest_reply,
            has_unread: false,
            has_mention: false,
        },
        latest_mentions_user,
    }
}

fn server_row(root: &TimelineEvent, own_user_id: &str) -> Option<ThreadRowBundle> {
    Some(thread_row(
        root.event_id()?.to_string(),
        Some(root),
        root.bundled_latest_thread_event().as_ref(),
        own_user_id,
    ))
}

#[expect(
    clippy::type_complexity,
    reason = "internal helper returns thread row bundles alongside lightweight local mention tuples"
)]
fn loaded_rows(
    recent: &[TimelineEvent],
    own_user_id: &str,
) -> (
    Vec<ThreadRowBundle>,
    HashMap<String, Vec<(OwnedEventId, String, u64)>>,
) {
    let mut threads: HashMap<String, Option<&TimelineEvent>> = HashMap::new();
    let mut events = HashMap::new();
    let mut mentions: HashMap<String, Vec<(OwnedEventId, String, u64)>> = HashMap::new();
    let mut seen_own_reply: HashSet<String> = HashSet::new();
    for event in recent {
        let Some(id) = event.event_id() else { continue };
        events.entry(id.as_str()).or_insert(event);
        if let Some(root) = extract_thread_root(event.raw()) {
            let root_key = root.to_string();
            let latest = threads.entry(root_key.clone()).or_default();
            if latest.is_none_or(|previous| timestamp(previous) < timestamp(event)) {
                *latest = Some(event);
            }
            if let Some(converted) = convert_timeline_event(event) {
                if !converted.is_redacted && converted.sender_id == own_user_id {
                    seen_own_reply.insert(root_key);
                } else if !seen_own_reply.contains(&root_key)
                    && event_mentions_own_user(&converted, own_user_id)
                {
                    mentions.entry(root_key).or_default().push((
                        id.to_owned(),
                        converted.sender_id,
                        timestamp(event),
                    ));
                }
            }
        } else if event.thread_summary().is_some_and(|s| s.num_replies > 0) {
            threads.entry(id.to_string()).or_default();
        }
    }
    let mut rows: Vec<_> = threads
        .into_iter()
        .map(|(root_id, cached_reply)| {
            let root = events.get(root_id.as_str()).copied();
            let bundled = root.and_then(TimelineEvent::bundled_latest_thread_event);
            let latest = bundled
                .as_ref()
                .into_iter()
                .chain(cached_reply)
                .max_by_key(|event| timestamp(event));
            thread_row(root_id, root, latest, own_user_id)
        })
        .collect();
    rows.sort_by(|a, b| {
        b.summary
            .latest_activity
            .cmp(&a.summary.latest_activity)
            .then_with(|| a.summary.root_id.cmp(&b.summary.root_id))
    });
    (rows, mentions)
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        ruma::{
            MilliSecondsSinceUnixEpoch, event_id,
            events::{
                AnyTimelineEvent, Mentions,
                receipt::{Receipt, ReceiptThread, ReceiptType},
            },
            room_id,
            serde::Raw,
        },
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};
    use serde_json::json;
    use tungstn_ipc_types::RoomThreadPage;

    use crate::room::RoomHandle;

    fn server_root_with_latest(
        room_id: &matrix_sdk::ruma::RoomId,
        root_id: &matrix_sdk::ruma::EventId,
        root_ts: u64,
        latest: Option<serde_json::Value>,
    ) -> Raw<AnyTimelineEvent> {
        let mut value = json!({
            "type": "m.room.message",
            "room_id": room_id,
            "event_id": root_id,
            "sender": User::Bob,
            "origin_server_ts": root_ts,
            "content": { "msgtype": "m.text", "body": "root" },
        });
        if let Some(latest_event) = latest {
            value["unsigned"] = json!({
                "m.relations": {
                    "m.thread": {
                        "latest_event": latest_event,
                        "count": 1,
                        "current_user_participated": false
                    }
                }
            });
        }
        serde_json::from_value(value).expect("encode server thread root")
    }

    fn reply_json(
        room_id: &matrix_sdk::ruma::RoomId,
        root_id: &matrix_sdk::ruma::EventId,
        reply_id: &matrix_sdk::ruma::EventId,
        sender: &matrix_sdk::ruma::UserId,
        ts: u64,
        mentions: Option<serde_json::Value>,
    ) -> serde_json::Value {
        let mut content = json!({
            "msgtype": "m.text",
            "body": "reply",
            "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": root_id,
                "is_falling_back": true,
                "m.in_reply_to": { "event_id": root_id }
            }
        });
        if let Some(mentions) = mentions {
            content["m.mentions"] = mentions;
        }
        json!({
            "type": "m.room.message",
            "room_id": room_id,
            "event_id": reply_id,
            "sender": sender,
            "origin_server_ts": ts,
            "content": content,
        })
    }

    async fn sync_own_receipt(
        server: &MatrixMockServer,
        room: &matrix_sdk::Room,
        event_id: &matrix_sdk::ruma::EventId,
        kind: ReceiptType,
        thread: ReceiptThread,
        ts: Option<u64>,
    ) {
        let mut receipt = Receipt::default();
        receipt.thread = thread;
        receipt.ts = ts.map(|ms| MilliSecondsSinceUnixEpoch(ms.try_into().expect("valid ts")));
        let content = matrix_sdk::ruma::events::receipt::ReceiptEventContent(
            std::collections::BTreeMap::from([(
                event_id.to_owned(),
                std::collections::BTreeMap::from([(
                    kind,
                    std::collections::BTreeMap::from([(room.own_user_id().to_owned(), receipt)]),
                )]),
            )]),
        );
        let receipt_event = EventFactory::new().room(room.room_id()).event(content);
        server
            .sync_room(
                &room.client(),
                JoinedRoomBuilder::new(room.room_id()).add_receipt(receipt_event),
            )
            .await;
    }

    fn server_rows(page: RoomThreadPage) -> Vec<tungstn_ipc_types::RoomThreadSummary> {
        match page {
            RoomThreadPage::Server { rows, .. } => rows,
            RoomThreadPage::Loaded { .. } => panic!("expected server thread page"),
        }
    }

    #[tokio::test]
    async fn server_thread_unread_handles_own_empty_redacted_and_threaded_receipts() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!thread-unread:example.org");
        let room = server.sync_joined_room(&client, rid).await;
        let own = room.own_user_id().to_owned();
        let peer: &matrix_sdk::ruma::UserId = if own == User::Bob {
            User::Alice.into()
        } else {
            User::Bob.into()
        };

        let r_empty = event_id!("$empty");
        let r_own = event_id!("$own");
        let r_redacted = event_id!("$redacted");
        let r_unread = event_id!("$unread");
        let r_mention = event_id!("$mention");
        let r_pub_read = event_id!("$pub-read");
        let r_priv_read = event_id!("$priv-read");

        let e_own = event_id!("$e-own");
        let e_redacted = event_id!("$e-redacted");
        let e_unread = event_id!("$e-unread");
        let e_mention = event_id!("$e-mention");
        let e_pub = event_id!("$e-pub");
        let e_priv = event_id!("$e-priv");

        sync_own_receipt(
            &server,
            &room,
            e_pub,
            ReceiptType::Read,
            ReceiptThread::Thread(r_pub_read.to_owned()),
            Some(500),
        )
        .await;
        sync_own_receipt(
            &server,
            &room,
            e_priv,
            ReceiptType::ReadPrivate,
            ReceiptThread::Thread(r_priv_read.to_owned()),
            Some(500),
        )
        .await;

        let redacted_reply = json!({
            "type": "m.room.message",
            "room_id": rid,
            "event_id": e_redacted,
            "sender": peer,
            "origin_server_ts": 400,
            "content": {},
            "unsigned": { "redacted_because": { "type": "m.room.redaction", "event_id": "$red", "sender": peer, "origin_server_ts": 401, "content": {} } }
        });

        let chunk = vec![
            server_root_with_latest(rid, r_empty, 100, None),
            server_root_with_latest(
                rid,
                r_own,
                100,
                Some(reply_json(rid, r_own, e_own, &own, 200, None)),
            ),
            server_root_with_latest(rid, r_redacted, 100, Some(redacted_reply)),
            server_root_with_latest(
                rid,
                r_unread,
                100,
                Some(reply_json(rid, r_unread, e_unread, peer, 300, None)),
            ),
            server_root_with_latest(
                rid,
                r_mention,
                100,
                Some(reply_json(
                    rid,
                    r_mention,
                    e_mention,
                    peer,
                    350,
                    Some(json!({ "user_ids": [own] })),
                )),
            ),
            server_root_with_latest(
                rid,
                r_pub_read,
                100,
                Some(reply_json(
                    rid,
                    r_pub_read,
                    e_pub,
                    peer,
                    450,
                    Some(json!({ "room": true })),
                )),
            ),
            server_root_with_latest(
                rid,
                r_priv_read,
                100,
                Some(reply_json(rid, r_priv_read, e_priv, peer, 450, None)),
            ),
        ];
        server.mock_room_threads().ok(chunk, None).mount().await;

        let timeline = RoomHandle::from_matrix_room("acct", room).timeline();
        let rows = server_rows(
            timeline
                .list_room_threads(None, false)
                .await
                .expect("list threads"),
        );
        let by_id: std::collections::HashMap<_, _> = rows
            .into_iter()
            .map(|row| (row.root_id, (row.has_unread, row.has_mention)))
            .collect();

        assert_eq!(by_id[r_empty.as_str()], (false, false));
        assert_eq!(by_id[r_own.as_str()], (false, false));
        assert_eq!(by_id[r_redacted.as_str()], (false, false));
        assert_eq!(by_id[r_unread.as_str()], (true, false));
        assert_eq!(by_id[r_mention.as_str()], (true, true));
        assert_eq!(by_id[r_pub_read.as_str()], (false, false));
        assert_eq!(by_id[r_priv_read.as_str()], (false, false));
    }

    #[tokio::test]
    async fn receipt_precedence_respects_threaded_over_main_and_handles_ancient_and_unthreaded() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!thread-precedence:example.org");
        let room = server.sync_joined_room(&client, rid).await;
        let own = room.own_user_id().to_owned();
        let peer: &matrix_sdk::ruma::UserId = if own == User::Bob {
            User::Alice.into()
        } else {
            User::Bob.into()
        };

        let r_ancient = event_id!("$ancient");
        let r_after_main = event_id!("$after-main");
        let r_threaded_stale = event_id!("$threaded-stale");
        let r_ts_read = event_id!("$ts-read");
        let r_incomparable = event_id!("$incomparable");

        // Main receipt at ts=500 covers r_ancient (ts=200), not r_after_main (ts=600),
        // and must NOT cover r_threaded_stale (ts=400) because it already has a threaded receipt at ts=300.
        sync_own_receipt(
            &server,
            &room,
            event_id!("$main-500"),
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(500),
        )
        .await;
        sync_own_receipt(
            &server,
            &room,
            event_id!("$stale-r1"),
            ReceiptType::Read,
            ReceiptThread::Thread(r_threaded_stale.to_owned()),
            Some(300),
        )
        .await;
        // Uncached threaded receipt with ts >= latest_ts treats thread as read (e.g. later reply redacted).
        sync_own_receipt(
            &server,
            &room,
            event_id!("$ts-later"),
            ReceiptType::ReadPrivate,
            ReceiptThread::Thread(r_ts_read.to_owned()),
            Some(700),
        )
        .await;
        // Uncached threaded receipt without ts on a different event remains unread.
        sync_own_receipt(
            &server,
            &room,
            event_id!("$no-ts-r1"),
            ReceiptType::Read,
            ReceiptThread::Thread(r_incomparable.to_owned()),
            None,
        )
        .await;

        let chunk = vec![
            server_root_with_latest(
                rid,
                r_ancient,
                100,
                Some(reply_json(
                    rid,
                    r_ancient,
                    event_id!("$a1"),
                    peer,
                    200,
                    None,
                )),
            ),
            server_root_with_latest(
                rid,
                r_after_main,
                100,
                Some(reply_json(
                    rid,
                    r_after_main,
                    event_id!("$m1"),
                    peer,
                    600,
                    None,
                )),
            ),
            server_root_with_latest(
                rid,
                r_threaded_stale,
                100,
                Some(reply_json(
                    rid,
                    r_threaded_stale,
                    event_id!("$s2"),
                    peer,
                    400,
                    None,
                )),
            ),
            server_root_with_latest(
                rid,
                r_ts_read,
                100,
                Some(reply_json(
                    rid,
                    r_ts_read,
                    event_id!("$t1"),
                    peer,
                    650,
                    None,
                )),
            ),
            server_root_with_latest(
                rid,
                r_incomparable,
                100,
                Some(reply_json(
                    rid,
                    r_incomparable,
                    event_id!("$i2"),
                    peer,
                    400,
                    None,
                )),
            ),
        ];
        server
            .mock_room_threads()
            .ok(chunk.clone(), None)
            .mount()
            .await;

        let timeline = RoomHandle::from_matrix_room("acct", room.clone()).timeline();
        let rows = server_rows(
            timeline
                .list_room_threads(None, false)
                .await
                .expect("list threads"),
        );
        let by_id: std::collections::HashMap<_, _> = rows
            .into_iter()
            .map(|row| (row.root_id, row.has_unread))
            .collect();

        assert!(
            !by_id[r_ancient.as_str()],
            "ancient thread covered by main baseline"
        );
        assert!(
            by_id[r_after_main.as_str()],
            "reply after main receipt is unread"
        );
        assert!(
            by_id[r_threaded_stale.as_str()],
            "main receipt must not mask stale threaded receipt"
        );
        assert!(
            !by_id[r_ts_read.as_str()],
            "threaded receipt.ts >= latest_ts marks read"
        );
        assert!(
            by_id[r_incomparable.as_str()],
            "incomparable threaded receipt without ts stays unread"
        );

        // An unthreaded receipt at ts=800 overrides every thread per MSC3771.
        sync_own_receipt(
            &server,
            &room,
            event_id!("$unthreaded-800"),
            ReceiptType::Read,
            ReceiptThread::Unthreaded,
            Some(800),
        )
        .await;
        let after_unthreaded = server_rows(
            timeline
                .list_room_threads(None, false)
                .await
                .expect("list after unthreaded"),
        );
        assert!(after_unthreaded.iter().all(|row| !row.has_unread));
    }

    #[tokio::test]
    async fn loaded_fallback_detects_earlier_unread_mention_and_clears_after_receipt() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!thread-loaded:example.org");
        let room = server.sync_joined_room(&client, rid).await;
        let own = room.own_user_id().to_owned();
        let peer: &matrix_sdk::ruma::UserId = if own == User::Bob {
            User::Alice.into()
        } else {
            User::Bob.into()
        };
        let f = EventFactory::new().room(rid).sender(peer);
        let root = event_id!("$root");
        let mention_reply = event_id!("$r-mention");
        let follow_up = event_id!("$r-follow");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(rid)
                    .add_timeline_event(f.text_msg("root").event_id(root).server_ts(100))
                    .add_timeline_event(
                        f.text_msg("ping")
                            .event_id(mention_reply)
                            .in_thread(root, root)
                            .mentions(Mentions::with_user_ids([own.clone()]))
                            .server_ts(200),
                    )
                    .add_timeline_event(
                        f.text_msg("follow up")
                            .event_id(follow_up)
                            .in_thread(root, mention_reply)
                            .server_ts(300),
                    ),
            )
            .await;

        let timeline = RoomHandle::from_matrix_room("acct", room.clone()).timeline();
        let RoomThreadPage::Loaded { rows, .. } = timeline
            .list_room_threads(None, true)
            .await
            .expect("list loaded threads")
        else {
            panic!("expected loaded page");
        };
        assert_eq!(rows.len(), 1);
        assert!(rows[0].has_unread);
        assert!(
            rows[0].has_mention,
            "earlier unread reply mentioned own user"
        );

        // Reading the mention reply leaves follow_up unread without a mention.
        sync_own_receipt(
            &server,
            &room,
            mention_reply,
            ReceiptType::Read,
            ReceiptThread::Thread(root.to_owned()),
            Some(250),
        )
        .await;
        let RoomThreadPage::Loaded { rows, .. } = timeline
            .list_room_threads(None, true)
            .await
            .expect("list after reading mention")
        else {
            panic!("expected loaded page");
        };
        assert!(rows[0].has_unread);
        assert!(!rows[0].has_mention, "mention itself is now read");

        // Reading follow_up clears unread completely.
        sync_own_receipt(
            &server,
            &room,
            follow_up,
            ReceiptType::Read,
            ReceiptThread::Thread(root.to_owned()),
            Some(350),
        )
        .await;
        let RoomThreadPage::Loaded { rows, .. } = timeline
            .list_room_threads(None, true)
            .await
            .expect("list after reading latest")
        else {
            panic!("expected loaded page");
        };
        assert!(!rows[0].has_unread);
        assert!(!rows[0].has_mention);
    }

    #[tokio::test]
    async fn cached_thread_mention_cleared_by_unthreaded_and_main_baseline_receipts() {
        let server = MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .on_builder(|builder| {
                builder.with_threading_support(matrix_sdk::ThreadingSupport::Enabled {
                    with_subscriptions: false,
                })
            })
            .build()
            .await;
        let rid = room_id!("!thread-cached-mention:example.org");
        let room = server.sync_joined_room(&client, rid).await;
        let own = room.own_user_id().to_owned();
        let peer: &matrix_sdk::ruma::UserId = if own == User::Bob {
            User::Alice.into()
        } else {
            User::Bob.into()
        };
        let f = EventFactory::new().room(rid).sender(peer);
        let root_main = event_id!("$root-main");
        let root_unthreaded = event_id!("$root-unthreaded");
        let m_main = event_id!("$m-main");
        let r_main = event_id!("$r-main");
        let m_unthreaded = event_id!("$m-unthreaded");
        let r_unthreaded = event_id!("$r-unthreaded");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(rid)
                    .add_timeline_event(f.text_msg("root m").event_id(root_main).server_ts(100))
                    .add_timeline_event(
                        f.text_msg("root u")
                            .event_id(root_unthreaded)
                            .server_ts(110),
                    )
                    .add_timeline_event(
                        f.text_msg("ping main")
                            .event_id(m_main)
                            .in_thread(root_main, root_main)
                            .mentions(Mentions::with_user_ids([own.clone()]))
                            .server_ts(200),
                    )
                    .add_timeline_event(
                        f.text_msg("ping unthreaded")
                            .event_id(m_unthreaded)
                            .in_thread(root_unthreaded, root_unthreaded)
                            .mentions(Mentions::with_user_ids([own.clone()]))
                            .server_ts(210),
                    )
                    .add_timeline_event(
                        f.text_msg("follow main")
                            .event_id(r_main)
                            .in_thread(root_main, m_main)
                            .server_ts(300),
                    )
                    .add_timeline_event(
                        f.text_msg("follow unthreaded")
                            .event_id(r_unthreaded)
                            .in_thread(root_unthreaded, m_unthreaded)
                            .server_ts(310),
                    ),
            )
            .await;

        // Materialize Thread linked chunks in the event cache store for both threads.
        let event_cache = client.event_cache().expect("event cache available");
        let _ = event_cache
            .thread(rid, root_main)
            .await
            .expect("open root_main thread cache");
        let _ = event_cache
            .thread(rid, root_unthreaded)
            .await
            .expect("open root_unthreaded thread cache");

        // Give root_unthreaded a stale threaded receipt before the mention so Main cannot clear it.
        sync_own_receipt(
            &server,
            &room,
            root_unthreaded,
            ReceiptType::Read,
            ReceiptThread::Thread(root_unthreaded.to_owned()),
            Some(120),
        )
        .await;
        // Main baseline at ts=250 covers m_main (200) since root_main has no threaded receipt.
        sync_own_receipt(
            &server,
            &room,
            event_id!("$main-250"),
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(250),
        )
        .await;

        let chunk = vec![
            server_root_with_latest(
                rid,
                root_main,
                100,
                Some(reply_json(rid, root_main, r_main, peer, 300, None)),
            ),
            server_root_with_latest(
                rid,
                root_unthreaded,
                110,
                Some(reply_json(
                    rid,
                    root_unthreaded,
                    r_unthreaded,
                    peer,
                    310,
                    None,
                )),
            ),
        ];
        server.mock_room_threads().ok(chunk, None).mount().await;

        let timeline = RoomHandle::from_matrix_room("acct", room.clone()).timeline();
        let rows = server_rows(
            timeline
                .list_room_threads(None, false)
                .await
                .expect("server list"),
        );
        let by_id: std::collections::HashMap<_, _> = rows
            .into_iter()
            .map(|row| (row.root_id, (row.has_unread, row.has_mention)))
            .collect();
        assert_eq!(
            by_id[root_main.as_str()],
            (true, false),
            "main baseline clears earlier mention"
        );
        assert_eq!(
            by_id[root_unthreaded.as_str()],
            (true, true),
            "stale threaded receipt preserves mention"
        );

        // Unthreaded receipt at ts=260 clears m_unthreaded (210) in both Server and Loaded modes.
        sync_own_receipt(
            &server,
            &room,
            event_id!("$unthreaded-260"),
            ReceiptType::Read,
            ReceiptThread::Unthreaded,
            Some(260),
        )
        .await;
        let server_after = server_rows(
            timeline
                .list_room_threads(None, false)
                .await
                .expect("server list after unthreaded"),
        );
        for row in server_after {
            assert!(row.has_unread, "{} follow-up stays unread", row.root_id);
            assert!(
                !row.has_mention,
                "{} earlier mention cleared by unthreaded receipt",
                row.root_id
            );
        }
        let RoomThreadPage::Loaded {
            rows: loaded_after, ..
        } = timeline
            .list_room_threads(None, true)
            .await
            .expect("loaded list after unthreaded")
        else {
            panic!("expected loaded page");
        };
        for row in loaded_after {
            assert!(
                row.has_unread,
                "loaded {} follow-up stays unread",
                row.root_id
            );
            assert!(
                !row.has_mention,
                "loaded {} earlier mention cleared by unthreaded receipt",
                row.root_id
            );
        }
    }

    #[tokio::test]
    async fn own_reply_implicitly_clears_earlier_peer_mention_in_loaded_and_cached_modes() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!thread-own-implicit:example.org");
        let room = server.sync_joined_room(&client, rid).await;
        let own = room.own_user_id().to_owned();
        let peer: &matrix_sdk::ruma::UserId = if own == User::Bob {
            User::Alice.into()
        } else {
            User::Bob.into()
        };
        let peer_f = EventFactory::new().room(rid).sender(peer);
        let own_f = EventFactory::new().room(rid).sender(&own);
        let root = event_id!("$root-own");
        let m1 = event_id!("$m1");
        let own_r2 = event_id!("$own-r2");
        let peer_r3 = event_id!("$peer-r3");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(rid)
                    .add_timeline_event(peer_f.text_msg("root").event_id(root).server_ts(100))
                    .add_timeline_event(
                        peer_f
                            .text_msg("ping")
                            .event_id(m1)
                            .in_thread(root, root)
                            .mentions(Mentions::with_user_ids([own.clone()]))
                            .server_ts(200),
                    )
                    .add_timeline_event(
                        own_f
                            .text_msg("seen")
                            .event_id(own_r2)
                            .in_thread(root, m1)
                            .server_ts(250),
                    )
                    .add_timeline_event(
                        peer_f
                            .text_msg("thanks")
                            .event_id(peer_r3)
                            .in_thread(root, own_r2)
                            .server_ts(300),
                    ),
            )
            .await;

        let timeline = RoomHandle::from_matrix_room("acct", room.clone()).timeline();
        let RoomThreadPage::Loaded { rows, .. } = timeline
            .list_room_threads(None, true)
            .await
            .expect("loaded list with own reply")
        else {
            panic!("expected loaded page");
        };
        assert_eq!(rows.len(), 1);
        assert!(rows[0].has_unread);
        assert!(
            !rows[0].has_mention,
            "own reply implicitly clears earlier peer mention"
        );

        // Also check Server mode with a populated Thread linked chunk.
        let _ = client
            .event_cache()
            .expect("event cache available")
            .thread(rid, root)
            .await
            .expect("open thread cache");
        server
            .mock_room_threads()
            .ok(
                vec![server_root_with_latest(
                    rid,
                    root,
                    100,
                    Some(reply_json(rid, root, peer_r3, peer, 300, None)),
                )],
                None,
            )
            .mount()
            .await;
        let rows = server_rows(
            timeline
                .list_room_threads(None, false)
                .await
                .expect("server list with own reply"),
        );
        assert_eq!(rows.len(), 1);
        assert!(rows[0].has_unread);
        assert!(
            !rows[0].has_mention,
            "cached thread walk stops at own reply"
        );
    }

    #[tokio::test]
    async fn same_batch_redacted_own_reply_does_not_mask_earlier_peer_mention_in_server_mode() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!thread-same-batch-redact:example.org");
        let room = server.sync_joined_room(&client, rid).await;
        let own = room.own_user_id().to_owned();
        let peer: &matrix_sdk::ruma::UserId = if own == User::Bob {
            User::Alice.into()
        } else {
            User::Bob.into()
        };
        let peer_f = EventFactory::new().room(rid).sender(peer);
        let own_f = EventFactory::new().room(rid).sender(&own);
        let root = event_id!("$root-redact");
        let m1 = event_id!("$m1-redact");
        let own_r2 = event_id!("$own-r2-redact");
        let peer_r3 = event_id!("$peer-r3-redact");

        // Own reply and its redaction arrive in the exact same initial sync batch.
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(rid)
                    .add_timeline_event(peer_f.text_msg("root").event_id(root).server_ts(100))
                    .add_timeline_event(
                        peer_f
                            .text_msg("ping")
                            .event_id(m1)
                            .in_thread(root, root)
                            .mentions(Mentions::with_user_ids([own.clone()]))
                            .server_ts(200),
                    )
                    .add_timeline_event(
                        own_f
                            .text_msg("oops")
                            .event_id(own_r2)
                            .in_thread(root, m1)
                            .server_ts(250),
                    )
                    .add_timeline_event(own_f.redaction(own_r2).server_ts(260))
                    .add_timeline_event(
                        peer_f
                            .text_msg("follow-up")
                            .event_id(peer_r3)
                            .in_thread(root, m1)
                            .server_ts(300),
                    ),
            )
            .await;

        let timeline = RoomHandle::from_matrix_room("acct", room.clone()).timeline();
        let RoomThreadPage::Loaded { rows, .. } = timeline
            .list_room_threads(None, true)
            .await
            .expect("loaded list with same-batch redacted own reply")
        else {
            panic!("expected loaded page");
        };
        assert_eq!(rows.len(), 1);
        assert!(rows[0].has_unread);
        assert!(
            rows[0].has_mention,
            "loaded mode must ignore same-batch redacted own reply"
        );

        let _ = client
            .event_cache()
            .expect("event cache available")
            .thread(rid, root)
            .await
            .expect("open thread cache");
        server
            .mock_room_threads()
            .ok(
                vec![server_root_with_latest(
                    rid,
                    root,
                    100,
                    Some(reply_json(rid, root, peer_r3, peer, 300, None)),
                )],
                None,
            )
            .mount()
            .await;
        let rows = server_rows(
            timeline
                .list_room_threads(None, false)
                .await
                .expect("server list with same-batch redacted own reply"),
        );
        assert_eq!(rows.len(), 1);
        assert!(rows[0].has_unread);
        assert!(
            rows[0].has_mention,
            "Server mode cached thread walk must ignore same-batch redacted own reply"
        );
    }
}
