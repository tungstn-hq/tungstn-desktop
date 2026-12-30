//! Pure recursive space notification summaries, descendant resolution, and effective badge counts.

use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};

use tungstn_ipc_types::{
    PushRule, RailUnreadCounts, RoomMembership, SpaceNotificationMode, SpaceNotificationState,
    SpaceNotificationSummary,
};

use super::projection::{RailState, current_id};

pub(super) fn effective_rail_counts(
    unread: u64,
    highlights: u64,
    is_marked_unread: bool,
    push_rule: PushRule,
) -> RailUnreadCounts {
    match push_rule {
        PushRule::DontNotify => RailUnreadCounts {
            unread: 0,
            highlights: 0,
        },
        PushRule::MentionsOnly => RailUnreadCounts {
            unread: if is_marked_unread {
                highlights.max(1)
            } else {
                highlights
            },
            highlights,
        },
        PushRule::Notify => RailUnreadCounts {
            unread: if is_marked_unread {
                unread.max(1)
            } else {
                unread
            },
            highlights,
        },
    }
}

impl RailState {
    /// Resolve all joined, non-direct, non-vault ordinary descendant rooms for a joined space,
    /// traversing nested spaces recursively across all depths with cycle safety, upgrade
    /// resolution, and deterministic deduplication.
    pub(super) fn resolve_descendant_rooms(&self, space_id: &str) -> Vec<String> {
        let root_id = current_id(space_id, &self.rooms.spaces, |s| {
            s.upgrade.successor_room_id.as_deref()
        });
        if !self
            .rooms
            .spaces
            .get(root_id)
            .is_some_and(|space| space.membership == RoomMembership::Joined)
        {
            return Vec::new();
        }

        let mut visited_spaces = HashSet::new();
        let mut queue = VecDeque::new();
        let mut ordered_descendant_rooms = BTreeSet::new();
        let mut filter_descendant_rooms = BTreeSet::new();
        let mut removed_ids = BTreeSet::new();

        visited_spaces.insert(root_id.to_owned());
        queue.push_back(root_id.to_owned());

        while let Some(current_space) = queue.pop_front() {
            let mut ordered_candidates: BTreeSet<&str> = BTreeSet::new();
            let mut filter_candidates: BTreeSet<&str> = BTreeSet::new();
            let current_removed = self
                .links
                .get(current_space.as_str())
                .map(|links| &links.removed);
            if let Some(parent_links) = self.links.get(current_space.as_str()) {
                for child_id in &parent_links.ordered {
                    ordered_candidates.insert(child_id.as_str());
                }
                for removed_id in &parent_links.removed {
                    removed_ids.insert(removed_id.as_str().to_owned());
                    let resolved_room =
                        current_id(removed_id.as_str(), &self.rooms.ordinary, |r| {
                            r.successor.as_deref()
                        });
                    removed_ids.insert(resolved_room.to_owned());
                }
            }
            for row in self.filters.rows() {
                let row_space = current_id(&row.space_id, &self.rooms.spaces, |s| {
                    s.upgrade.successor_room_id.as_deref()
                });
                if row_space == current_space {
                    for child_id in &row.room_ids {
                        if current_removed
                            .is_some_and(|removed| removed.contains(child_id.as_str()))
                        {
                            continue;
                        }
                        if !ordered_candidates.contains(child_id.as_str()) {
                            filter_candidates.insert(child_id.as_str());
                        }
                    }
                }
            }

            for (child_id, from_ordered) in ordered_candidates
                .into_iter()
                .map(|id| (id, true))
                .chain(filter_candidates.into_iter().map(|id| (id, false)))
            {
                let resolved_space = current_id(child_id, &self.rooms.spaces, |s| {
                    s.upgrade.successor_room_id.as_deref()
                });
                if self
                    .rooms
                    .spaces
                    .get(resolved_space)
                    .is_some_and(|space| space.membership == RoomMembership::Joined)
                {
                    if visited_spaces.insert(resolved_space.to_owned()) {
                        queue.push_back(resolved_space.to_owned());
                    }
                    continue;
                }

                let resolved_room =
                    current_id(child_id, &self.rooms.ordinary, |r| r.successor.as_deref());
                if let Some(room) = self.rooms.ordinary.get(resolved_room)
                    && room.joined
                    && !room.direct
                {
                    if from_ordered {
                        ordered_descendant_rooms.insert(resolved_room.to_owned());
                    } else {
                        filter_descendant_rooms.insert(resolved_room.to_owned());
                    }
                }
            }
        }

        for room_id in filter_descendant_rooms {
            if !removed_ids.contains(&room_id) {
                ordered_descendant_rooms.insert(room_id);
            }
        }

        ordered_descendant_rooms.into_iter().collect()
    }

    fn summarize_descendants(&self, descendant_ids: &[String]) -> SpaceNotificationSummary {
        let joined_room_count = u32::try_from(descendant_ids.len()).unwrap_or(u32::MAX);
        if descendant_ids.is_empty() {
            return SpaceNotificationSummary {
                mode: SpaceNotificationMode::Empty,
                joined_room_count: 0,
                all_default: true,
            };
        }

        let mut first_rule: Option<PushRule> = None;
        let mut mixed = false;
        let mut all_default = true;

        for room_id in descendant_ids {
            let Some(room) = self.rooms.ordinary.get(room_id) else {
                continue;
            };
            if room.is_user_defined_rule {
                all_default = false;
            }
            match first_rule {
                None => first_rule = Some(room.push_rule),
                Some(existing) if existing != room.push_rule => mixed = true,
                Some(_) => {}
            }
        }

        let mode = if mixed {
            SpaceNotificationMode::Mixed
        } else {
            match first_rule {
                None => SpaceNotificationMode::Empty,
                Some(PushRule::Notify) => SpaceNotificationMode::AllMessages,
                Some(PushRule::MentionsOnly) => SpaceNotificationMode::MentionsOnly,
                Some(PushRule::DontNotify) => SpaceNotificationMode::Muted,
            }
        };

        SpaceNotificationSummary {
            mode,
            joined_room_count,
            all_default,
        }
    }

    pub(super) fn space_notification_summaries(
        &self,
    ) -> BTreeMap<String, SpaceNotificationSummary> {
        let mut summaries = BTreeMap::new();
        for (space_id, space) in &self.rooms.spaces {
            if space.membership != RoomMembership::Joined {
                continue;
            }
            if current_id(space_id, &self.rooms.spaces, |s| {
                s.upgrade.successor_room_id.as_deref()
            }) != space_id
            {
                continue;
            }
            let descendants = self.resolve_descendant_rooms(space_id);
            summaries.insert(space_id.clone(), self.summarize_descendants(&descendants));
        }
        summaries
    }

    pub(super) fn space_notification_states(&self, client_id: &str) -> Vec<SpaceNotificationState> {
        let mut states = Vec::new();
        for (space_id, space) in &self.rooms.spaces {
            if space.membership != RoomMembership::Joined {
                continue;
            }
            if current_id(space_id, &self.rooms.spaces, |s| {
                s.upgrade.successor_room_id.as_deref()
            }) != space_id
            {
                continue;
            }
            let descendants = self.resolve_descendant_rooms(space_id);
            let summary = self.summarize_descendants(&descendants);
            let mut unread_count = 0u64;
            let mut highlight_count = 0u64;
            for room_id in &descendants {
                if let Some(room) = self.rooms.ordinary.get(room_id) {
                    unread_count = unread_count.saturating_add(room.counts.unread);
                    highlight_count = highlight_count.saturating_add(room.counts.highlights);
                }
            }
            states.push(SpaceNotificationState {
                client_id: client_id.to_owned(),
                space_id: space_id.clone(),
                unread_count,
                notification_count: unread_count,
                highlight_count,
                joined_room_count: summary.joined_room_count,
                notification_mode: summary.mode,
                all_default: summary.all_default,
            });
        }
        states
    }
}
