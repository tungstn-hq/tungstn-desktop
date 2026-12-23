//! Cache the SDK's navigation scopes. Its filter graph includes reciprocal
//! declarations and has different descendant rules for roots and subspaces.

use std::collections::HashMap;

use matrix_sdk::{Client, ruma::RoomId};
use matrix_sdk_ui::spaces::SpaceService;
use tungstn_ipc_types::SpaceRoomFilter;

use super::{links::Links, projection::Rooms};

#[derive(Default)]
pub(super) struct Filters {
    groups: Vec<FilterGroup>,
}

struct FilterGroup {
    root: SpaceRoomFilter,
    children: Vec<SpaceRoomFilter>,
}

impl Filters {
    pub(super) async fn read(client: &Client, client_id: &str) -> Self {
        // new() builds the graph once. The subscription returns that snapshot;
        // space_filters() would build it again. Dropping the service also drops
        // its background rebuild-on-every-sync subscription.
        let service = SpaceService::new(client.clone()).await;
        let (snapshot, _) = service.subscribe_to_space_filters().await;
        drop(service);
        Self::from_rows(snapshot.into_iter().map(|filter| {
            (
                filter.level,
                SpaceRoomFilter {
                    client_id: client_id.to_owned(),
                    space_id: filter.space_room.room_id.to_string(),
                    room_ids: filter
                        .descendants
                        .into_iter()
                        .map(|id| id.to_string())
                        .collect(),
                },
            )
        }))
    }

    pub(super) fn from_rows(rows: impl IntoIterator<Item = (u8, SpaceRoomFilter)>) -> Self {
        let mut groups: Vec<FilterGroup> = Vec::new();
        for (level, row) in rows {
            if level == 0 {
                groups.push(FilterGroup {
                    root: row,
                    children: Vec::new(),
                });
            } else if let Some(group) = groups.last_mut() {
                group.children.push(row);
            }
        }
        Self { groups }
    }

    pub(super) fn rows(&self) -> impl Iterator<Item = &SpaceRoomFilter> {
        self.groups
            .iter()
            .flat_map(|g| std::iter::once(&g.root).chain(&g.children))
    }

    pub(super) fn child_kind_changed(&self, child: &RoomId, is_space: bool) -> bool {
        self.groups.iter().any(|group| {
            group.root.room_ids.iter().any(|id| id == child.as_str())
                && group
                    .children
                    .iter()
                    .any(|row| row.space_id == child.as_str())
                    != is_space
        })
    }

    /// Shared-room navigation takes the first matching filter. Preserve root
    /// account-data order and use the advertising parent's own sibling order.
    pub(super) fn sort(&mut self, rooms: &Rooms, links: &Links) {
        self.groups.sort_by(|a, b| {
            let a = &a.root.space_id;
            let b = &b.root.space_id;
            match (rooms.spaces.get(a), rooms.spaces.get(b)) {
                (Some(a), Some(b)) => crate::space::compare_space_order(a, b),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => a.cmp(b),
            }
        });
        for group in &mut self.groups {
            let Some(parent) = links.get(group.root.space_id.as_str()) else {
                continue;
            };
            let ranks: HashMap<_, _> = parent
                .ordered
                .iter()
                .enumerate()
                .map(|(i, id)| (id.as_str(), i))
                .collect();
            group.children.sort_by(|a, b| {
                ranks
                    .get(a.space_id.as_str())
                    .unwrap_or(&usize::MAX)
                    .cmp(ranks.get(b.space_id.as_str()).unwrap_or(&usize::MAX))
                    .then_with(|| a.space_id.cmp(&b.space_id))
            });
        }
    }
}
