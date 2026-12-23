use std::{cmp::Ordering, collections::HashMap};

use matrix_sdk::{
    Room,
    ruma::{EventId, events::receipt::ReceiptThread},
};
use matrix_sdk_base::{
    event_cache::store::{EventCacheStoreError, EventCacheStoreLockGuard},
    linked_chunk::{ChunkMetadata, LinkedChunkId, Position},
};

use crate::error::Result;

pub(super) async fn already_read<'a>(
    room: &Room,
    thread: &ReceiptThread,
    target: &EventId,
    visible: impl Iterator<Item = &'a EventId>,
    known: [Option<&EventId>; 4],
) -> Result<bool> {
    let mut outside: Vec<_> = known.into_iter().flatten().collect();
    let mut reached_target = false;
    for event in visible {
        if outside.is_empty() {
            return Ok(false);
        }
        reached_target |= event == target;
        if reached_target && outside.contains(&event) {
            return Ok(true);
        }
        outside.retain(|id| *id != event);
    }
    if outside.is_empty() {
        return Ok(false);
    }

    // A focused view and a newly opened live tail can both omit a synced receipt.
    // The SDK caches /relations pages in a separate thread timeline. Compare each
    // pair within one chain, preferring the ordered history for the selected view.
    let thread_chain = match thread {
        ReceiptThread::Thread(root) => Some(LinkedChunkId::Thread(room.room_id(), root)),
        _ => None,
    };
    let chains = [thread_chain, Some(LinkedChunkId::Room(room.room_id()))];
    let client = room.client();
    let lock = client
        .event_cache_store()
        .lock()
        .await
        .map_err(anyhow::Error::from)?;
    let Some(store) = lock.as_clean() else {
        return Ok(false);
    };
    outside.sort_unstable();
    outside.dedup();
    for previous in outside {
        for chain in chains.into_iter().flatten() {
            match cached_order(store, chain, previous, target).await? {
                Some(Ordering::Less) => break,
                Some(_) => return Ok(true),
                None => continue,
            }
        }
    }
    // A /context-only event may have no canonical position. The homeserver
    // decides incomparable submissions and sync remains the source of truth.
    Ok(false)
}

pub(crate) async fn cached_order(
    store: &EventCacheStoreLockGuard,
    chain: LinkedChunkId<'_>,
    previous: &EventId,
    target: &EventId,
) -> anyhow::Result<Option<Ordering>> {
    let positions = || async {
        let ids = vec![previous.to_owned(), target.to_owned()];
        let found = store.filter_duplicated_events(chain, ids).await?;
        let locate = |id: &EventId| {
            found
                .iter()
                .find(|(event, _)| event == id)
                .map(|(_, pos)| *pos)
        };
        Ok::<_, EventCacheStoreError>(locate(previous).zip(locate(target)))
    };
    let Some(pair @ (prior_pos, target_pos)) = positions().await? else {
        return Ok(None);
    };
    if prior_pos.chunk_identifier() == target_pos.chunk_identifier() {
        return Ok(Some(prior_pos.index().cmp(&target_pos.index())));
    }

    let metadata = store.load_all_chunks_metadata(chain).await?;
    // The cross-process lock can be reentered by a local SDK writer.
    if positions().await? != Some(pair) {
        return Ok(None);
    }
    Ok(compare_across_chunks(metadata, prior_pos, target_pos))
}

// Chunk identifiers reflect allocation order. Follow the SDK's bidirectional
// timeline links to recover chronology, including chunks loaded by backfill.
fn compare_across_chunks(
    metadata: Vec<ChunkMetadata>,
    prior: Position,
    target: Position,
) -> Option<Ordering> {
    let count = metadata.len();
    let mut next = Some(
        metadata
            .iter()
            .find(|chunk| chunk.previous.is_none())?
            .identifier,
    );
    let mut chunks: HashMap<_, _> = metadata
        .into_iter()
        .map(|chunk| (chunk.identifier, chunk))
        .collect();
    let mut ranks = HashMap::with_capacity(count);
    let mut previous = None;
    while let Some(id) = next {
        let chunk = chunks.remove(&id)?;
        if chunk.previous != previous {
            return None;
        }
        ranks.insert(id, (ranks.len(), chunk.num_items));
        previous = Some(id);
        next = chunk.next;
    }
    if ranks.len() != count {
        return None;
    }
    let rank = |p: Position| {
        let &(index, length) = ranks.get(&p.chunk_identifier())?;
        (p.index() < length).then_some((index, p.index()))
    };
    Some(rank(prior)?.cmp(&rank(target)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use matrix_sdk_base::linked_chunk::ChunkIdentifier;

    #[test]
    fn backfilled_chunks_follow_links_across_a_gap() {
        let [backfill, gap, live] = [8, 5, 0].map(ChunkIdentifier::new);
        let metadata = || {
            vec![
                ChunkMetadata {
                    identifier: live,
                    previous: Some(gap),
                    next: None,
                    num_items: 2,
                },
                ChunkMetadata {
                    identifier: backfill,
                    previous: None,
                    next: Some(gap),
                    num_items: 3,
                },
                ChunkMetadata {
                    identifier: gap,
                    previous: Some(backfill),
                    next: Some(live),
                    num_items: 0,
                },
            ]
        };
        let old = Position::new(backfill, 2);
        let recent = Position::new(live, 0);
        assert_eq!(
            compare_across_chunks(metadata(), old, recent),
            Some(Ordering::Less)
        );
        assert_eq!(
            compare_across_chunks(metadata(), recent, old),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_across_chunks(metadata(), Position::new(backfill, 3), recent),
            None
        );
        let mut broken = metadata();
        broken[0].previous = Some(backfill);
        assert_eq!(compare_across_chunks(broken, old, recent), None);
    }
}
