//! Reconcile only a changed legacy row, with bounded work and no guesses from partial caches.
use std::{collections::HashSet, time::Duration};

use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    room::{IncludeRelations, RelationsOptions},
    ruma::{OwnedEventId, events::relation::RelationType, uint},
};

use super::{
    super::{
        SearchIndexEvent, message_content::searchable_event_content, mutation::SearchIndexMutation,
        repository::SearchRepository, request_budget::SearchRequestBudget,
    },
    message_versions::raw_mutations,
};
use crate::{
    error::Result,
    timeline::{EventContent, TimelineEventData, convert_timeline_event},
};

const RECONCILE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RELATION_PAGES: usize = 4;

enum Reconciliation {
    Redacted,
    Versions(Vec<SearchIndexEvent>),
}

fn encrypted(event: &TimelineEvent) -> bool {
    event.kind.is_utd()
        || event
            .raw()
            .get_field::<String>("type")
            .ok()
            .flatten()
            .as_deref()
            == Some("m.room.encrypted")
}

fn direct_version(client: &str, room: &str, event: &TimelineEvent) -> Option<SearchIndexEvent> {
    let id = event.event_id()?;
    raw_mutations(client, room, event.raw())
        .into_iter()
        .find_map(|mutation| match mutation {
            SearchIndexMutation::Version { event, .. } if event.event_id == id.as_str() => {
                Some(event)
            }
            _ => None,
        })
}

async fn fetch_complete(
    room: &Room,
    client: &str,
    id: OwnedEventId,
) -> matrix_sdk::Result<Option<Reconciliation>> {
    // Deliberately bypass the partial room cache for this one ambiguous row.
    let original = room.event(&id, None).await?;
    if original.event_id() != Some(id.as_ref()) || encrypted(&original) {
        return Ok(None);
    }
    if convert_timeline_event(&original).is_some_and(|row| row.is_redacted) {
        return Ok(Some(Reconciliation::Redacted));
    }
    let Some(original_version) = direct_version(client, room.room_id().as_str(), &original) else {
        return Ok(None);
    };
    let mut versions = vec![original_version];
    let mut seen = HashSet::new();
    let mut options = RelationsOptions {
        include_relations: IncludeRelations::RelationsOfType(RelationType::Replacement),
        recurse: false,
        limit: Some(uint!(100)),
        ..Default::default()
    };
    for _ in 0..MAX_RELATION_PAGES {
        let page = room.relations(id.clone(), options.clone()).await?;
        if page.chunk.len() > 100 {
            return Ok(None);
        }
        for event in page.chunk {
            if encrypted(&event) {
                return Ok(None);
            }
            if matrix_sdk::check_validity_of_replacement_events(
                original.raw(),
                original.encryption_info().map(AsRef::as_ref),
                event.raw(),
                event.encryption_info().map(AsRef::as_ref),
            )
            .is_ok()
                && let Some(version) = direct_version(client, room.room_id().as_str(), &event)
            {
                versions.push(version);
            }
        }
        let Some(next) = page.next_batch_token else {
            return Ok(Some(Reconciliation::Versions(versions)));
        };
        if !seen.insert(next.clone()) {
            return Ok(None);
        }
        options.from = Some(next);
    }
    Ok(None)
}

pub(in crate::search) async fn reconcile_changed(
    repository: &SearchRepository,
    budget: &SearchRequestBudget,
    client: &str,
    room: &Room,
    rows: &[TimelineEventData],
) -> Result<()> {
    let displayed = rows
        .iter()
        .filter(|row| !row.is_redacted && !matches!(row.content, EventContent::Encrypted { .. }))
        .filter_map(|row| {
            Some((
                row.remote_event_id.clone()?,
                searchable_event_content(&row.content).map_or_else(String::new, |(body, _)| body),
            ))
        })
        .collect();
    let Some(claim) = repository
        .claim_legacy_projection(client, room.room_id().as_str(), displayed)
        .await?
    else {
        return Ok(());
    };
    let Ok(id) = claim.event_id.parse() else {
        return Ok(());
    };
    let result = tokio::time::timeout(
        RECONCILE_TIMEOUT,
        budget.run(&room.client(), fetch_complete(room, client, id)),
    )
    .await;
    let mutation = match result {
        Ok(Ok(Some(Reconciliation::Redacted))) => SearchIndexMutation::ReconcileLegacy {
            claim,
            versions: None,
        },
        Ok(Ok(Some(Reconciliation::Versions(versions)))) => SearchIndexMutation::ReconcileLegacy {
            claim,
            versions: Some(versions),
        },
        _ => {
            tracing::debug!(client_id = client, room_id = %room.room_id(), event_id = %claim.event_id,
                "Legacy search version reconciliation is incomplete; preserving the stored projection");
            return Ok(());
        }
    };
    repository.apply_mutations(vec![mutation]).await
}
