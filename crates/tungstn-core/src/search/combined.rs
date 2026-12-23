use crate::error::{CoreError, Result};

use super::{
    MAX_SEARCH_LIMIT, SearchResult, SearchResultSource, SearchWarning, local::LocalSearchPage,
    server::ServerSearchPage,
};

#[derive(Debug, Clone)]
pub(super) struct CombinedCursor {
    local_offset: Option<usize>,
    server_next_batch: Option<String>,
    server_rooms: Vec<String>,
    overflow: Vec<SearchResult>,
    estimated_total: Option<u64>,
    warnings: Vec<SearchWarning>,
}

impl CombinedCursor {
    pub(super) fn local_offset(&self) -> Option<usize> {
        self.local_offset
    }

    pub(super) fn server_next_batch(&self) -> Option<&str> {
        self.server_next_batch.as_deref()
    }

    pub(super) fn server_rooms(&self) -> &[String] {
        &self.server_rooms
    }

    pub(super) fn server_room_count(&self) -> usize {
        self.server_rooms.len()
    }
}

#[derive(Debug)]
pub(super) enum LocalLegResult {
    NotRequested,
    SkippedUnsupportedQuery,
    Page(LocalSearchPage),
    Failed(CoreError),
}

impl LocalLegResult {
    pub(super) fn from_result(result: Result<LocalSearchPage>) -> Self {
        match result {
            Ok(page) => Self::Page(page),
            Err(error) => Self::Failed(error),
        }
    }
}

#[derive(Debug)]
pub(super) enum ServerLegResult {
    NotRequested,
    Page(ServerSearchPage),
    Failed(CoreError),
}

enum ServerCursorUpdate {
    Preserve,
    Replace(Option<String>),
}

impl ServerCursorUpdate {
    fn apply(self, cursor: &mut Option<String>) {
        if let Self::Replace(next_batch) = self {
            *cursor = next_batch;
        }
    }
}

impl ServerLegResult {
    pub(super) fn from_result(result: Result<ServerSearchPage>) -> Self {
        match result {
            Ok(page) => Self::Page(page),
            Err(error) => Self::Failed(error),
        }
    }
}

#[derive(Debug)]
pub(super) struct CombinedPage {
    pub(super) results: Vec<SearchResult>,
    pub(super) estimated_total: Option<u64>,
    pub(super) warnings: Vec<SearchWarning>,
    pub(super) next_cursor: Option<CombinedCursor>,
}

pub(super) fn fetch_limit(limit: usize) -> usize {
    limit.saturating_mul(2).clamp(1, MAX_SEARCH_LIMIT)
}

pub(super) fn resolve_initial_page(
    limit: usize,
    server_rooms: Vec<String>,
    local_leg: LocalLegResult,
    server_leg: ServerLegResult,
) -> Result<CombinedPage> {
    resolve_page(
        limit,
        CombinedCursor {
            local_offset: Some(0),
            server_next_batch: None,
            server_rooms,
            overflow: Vec::new(),
            estimated_total: None,
            warnings: Vec::new(),
        },
        local_leg,
        server_leg,
    )
}

pub(super) fn resolve_next_page(
    limit: usize,
    cursor: CombinedCursor,
    local_leg: LocalLegResult,
    server_leg: ServerLegResult,
) -> Result<CombinedPage> {
    resolve_page(limit, cursor, local_leg, server_leg)
}

fn resolve_page(
    limit: usize,
    mut cursor: CombinedCursor,
    local_leg: LocalLegResult,
    server_leg: ServerLegResult,
) -> Result<CombinedPage> {
    let mut candidates = std::mem::take(&mut cursor.overflow);
    let (local_offset_increment, local_has_more, estimated_local_total, mut warnings) =
        resolve_local_leg(&mut candidates, local_leg)?;
    let (server_cursor_update, estimated_server_total, server_warning) =
        resolve_server_leg(&mut candidates, server_leg);
    warnings.extend(server_warning);
    cursor.estimated_total = cursor
        .estimated_total
        .or_else(|| combine_totals(estimated_local_total, estimated_server_total));
    merge_warnings(&mut cursor.warnings, warnings);

    sort_results_recent(&mut candidates);
    let (results, overflow) = split_results(candidates, limit);
    cursor.local_offset = cursor
        .local_offset
        .filter(|_| local_has_more)
        .map(|offset| offset.saturating_add(local_offset_increment));
    server_cursor_update.apply(&mut cursor.server_next_batch);
    cursor.overflow = overflow;

    let has_more = !cursor.overflow.is_empty()
        || cursor.local_offset.is_some()
        || cursor.server_next_batch.is_some();
    let warnings = cursor.warnings.clone();
    Ok(CombinedPage {
        results,
        estimated_total: cursor.estimated_total,
        warnings,
        next_cursor: has_more.then_some(cursor),
    })
}

fn resolve_local_leg(
    candidates: &mut Vec<SearchResult>,
    local_leg: LocalLegResult,
) -> Result<(usize, bool, Option<u64>, Vec<SearchWarning>)> {
    match local_leg {
        LocalLegResult::NotRequested => Ok((0, false, None, Vec::new())),
        LocalLegResult::SkippedUnsupportedQuery => Ok((
            0,
            false,
            None,
            vec![search_warning(
                SearchResultSource::LocalE2ee,
                "local_query_unsupported",
            )],
        )),
        LocalLegResult::Page(page) => {
            let result_count = page.results.len();
            candidates.extend(page.results);
            Ok((
                result_count,
                page.has_more,
                Some(page.estimated_total),
                Vec::new(),
            ))
        }
        LocalLegResult::Failed(error) => Err(error),
    }
}

fn resolve_server_leg(
    candidates: &mut Vec<SearchResult>,
    server_leg: ServerLegResult,
) -> (ServerCursorUpdate, Option<u64>, Vec<SearchWarning>) {
    match server_leg {
        ServerLegResult::NotRequested => (ServerCursorUpdate::Preserve, None, Vec::new()),
        ServerLegResult::Page(page) => {
            candidates.extend(page.results);
            (
                ServerCursorUpdate::Replace(page.next_batch),
                page.estimated_total,
                Vec::new(),
            )
        }
        ServerLegResult::Failed(error) => {
            drop(error);
            (
                ServerCursorUpdate::Preserve,
                None,
                vec![search_warning(
                    SearchResultSource::Server,
                    "server_search_failed",
                )],
            )
        }
    }
}

fn sort_results_recent(results: &mut [SearchResult]) {
    results.sort_by(|a, b| {
        b.timestamp
            .cmp(&a.timestamp)
            .then_with(|| b.event_id.cmp(&a.event_id))
    });
}

fn split_results(
    mut results: Vec<SearchResult>,
    limit: usize,
) -> (Vec<SearchResult>, Vec<SearchResult>) {
    if results.len() <= limit {
        return (results, Vec::new());
    }
    let overflow = results.split_off(limit);
    (results, overflow)
}

fn search_warning(source: SearchResultSource, code: &str) -> SearchWarning {
    SearchWarning {
        source,
        code: code.to_owned(),
    }
}

fn combine_totals(local: Option<u64>, server: Option<u64>) -> Option<u64> {
    match (local, server) {
        (Some(local), Some(server)) => Some(local.saturating_add(server)),
        (Some(total), None) | (None, Some(total)) => Some(total),
        (None, None) => None,
    }
}

fn merge_warnings(existing: &mut Vec<SearchWarning>, observed: Vec<SearchWarning>) {
    for warning in observed {
        if !existing.contains(&warning) {
            existing.push(warning);
        }
    }
}

#[cfg(test)]
mod combined_tests;
