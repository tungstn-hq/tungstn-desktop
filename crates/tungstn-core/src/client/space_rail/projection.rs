//! The one-level desktop rail and badge scopes derived from the SDK's local indexes.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use super::{filters::Filters, links::Links};
use tungstn_ipc_types::{
    PushRule, RailUnreadCounts, RoomMembership, SpaceRailBadgeSnapshot, SpaceRailBadges,
    SpaceRailGroup, SpaceRailSnapshot, SpaceSummary,
};

use crate::event_bus::{AppEvent, EventBus};

#[derive(PartialEq, Eq)]
pub(super) struct BadgeRoom {
    pub(super) joined: bool,
    pub(super) direct: bool,
    pub(super) successor: Option<String>,
    pub(super) counts: RailUnreadCounts,
    pub(super) push_rule: PushRule,
    pub(super) is_user_defined_rule: bool,
}

#[derive(Default)]
pub(super) struct Rooms {
    pub(super) spaces: BTreeMap<String, SpaceSummary>,
    pub(super) ordinary: BTreeMap<String, BadgeRoom>,
}

pub(super) struct RailState {
    pub(super) rooms: Rooms,
    pub(super) links: Links,
    pub(super) filters: Filters,
    pub(super) saved: Vec<String>,
    pub(super) snapshot: SpaceRailSnapshot,
    badge_scopes: BTreeMap<String, BadgeScope>,
    #[cfg(test)]
    pub(super) scope_builds: usize,
}

impl RailState {
    pub(super) fn new(
        client_id: String,
        generation: u64,
        rooms: Rooms,
        links: Links,
        filters: Filters,
        saved: Vec<String>,
    ) -> Self {
        let mut state = Self {
            rooms,
            links,
            filters,
            saved,
            badge_scopes: BTreeMap::new(),
            #[cfg(test)]
            scope_builds: 0,
            snapshot: SpaceRailSnapshot {
                client_id: client_id.clone(),
                generation,
                revision: 0,
                groups: vec![],
                provisional_parents: vec![],
                badge_snapshot: SpaceRailBadgeSnapshot {
                    client_id,
                    generation,
                    revision: 0,
                    badges: SpaceRailBadges::default(),
                },
            },
        };
        state.filters.sort(&state.rooms, &state.links);
        state.refresh_groups();
        state.snapshot.badge_snapshot.badges = state.rebuild_badge_scopes();
        state
    }

    /// The supplied IDs are the draggable roots. Preserve the saved positions
    /// of shared children, deeper spaces and currently disconnected entries.
    pub(super) fn order_for_roots(&self, roots: &[String]) -> Vec<String> {
        let groups: HashMap<_, _> = self
            .snapshot
            .groups
            .iter()
            .map(|g| (&g.parent.space_id, g))
            .collect();
        let mut seen = HashSet::new();
        let mut order = Vec::new();
        for root in roots {
            if let Some(group) = groups.get(root) {
                for space in std::iter::once(&group.parent).chain(&group.children) {
                    if seen.insert(space.space_id.as_str()) {
                        order.push(space.space_id.clone());
                    }
                }
            }
        }
        for id in self.ordered_spaces().into_iter().map(|s| &s.space_id) {
            if seen.insert(id) {
                order.push(id.clone());
            }
        }
        order
    }

    pub(super) fn publish(&mut self, structure: bool, events: &EventBus) {
        self.filters.sort(&self.rooms, &self.links);
        let groups_changed = structure && self.refresh_groups();
        let badges = self.rebuild_badge_scopes();
        let badge_snapshot = &mut self.snapshot.badge_snapshot;
        let badges_changed = badges != badge_snapshot.badges;
        if badges_changed {
            badge_snapshot.badges = badges;
            badge_snapshot.revision += 1;
        }
        if groups_changed {
            self.snapshot.revision += 1;
            events.emit(AppEvent::SpaceRailUpdated(self.snapshot.clone()));
        } else if badges_changed {
            events.emit(AppEvent::SpaceRailBadgesUpdated(badge_snapshot.clone()));
        }
    }

    fn ordered_spaces(&self) -> Vec<&SpaceSummary> {
        let spaces = &self.rooms.spaces;
        let ranks: HashMap<_, _> = self
            .saved
            .iter()
            .enumerate()
            .map(|(i, id)| (id, i))
            .collect();
        let mut sorted: Vec<_> = spaces
            .values()
            .filter(|s| {
                current_id(&s.space_id, spaces, |s| {
                    s.upgrade.successor_room_id.as_deref()
                }) == s.space_id
            })
            .collect();
        sorted.sort_unstable_by(|a, b| {
            ranks
                .get(&a.space_id)
                .unwrap_or(&usize::MAX)
                .cmp(ranks.get(&b.space_id).unwrap_or(&usize::MAX))
                .then_with(|| crate::space::compare_space_order(a, b))
        });
        sorted
    }

    fn refresh_groups(&mut self) -> bool {
        let ordered = self.ordered_spaces();
        let joined: HashMap<_, _> = ordered
            .iter()
            .copied()
            .filter(|s| s.membership == RoomMembership::Joined)
            .map(|s| (s.space_id.as_str(), s))
            .collect();
        let mut nested = HashSet::new();
        let mut children = HashMap::new();
        for (parent, links) in &self.links {
            if !joined.contains_key(parent.as_str()) {
                continue;
            }
            let entries: Vec<_> = links
                .ordered
                .iter()
                .filter(|id| *id != parent)
                .filter_map(|id| joined.get(id.as_str()).copied())
                .collect();
            nested.extend(entries.iter().map(|s| s.space_id.as_str()));
            children.insert(parent.as_str(), entries);
        }
        let roots: Vec<_> = ordered
            .iter()
            .copied()
            .filter(|s| !nested.contains(s.space_id.as_str()))
            .collect();
        let mut reachable = HashSet::new();
        let mut stack = roots.clone();
        while let Some(space) = stack.pop() {
            if reachable.insert(space.space_id.as_str())
                && let Some(child) = children.get(space.space_id.as_str())
            {
                stack.extend(child);
            }
        }
        let mut groups: Vec<_> = roots
            .into_iter()
            .map(|s| SpaceRailGroup {
                parent: s.clone(),
                children: children
                    .get(s.space_id.as_str())
                    .into_iter()
                    .flatten()
                    .map(|s| (*s).clone())
                    .collect(),
            })
            .collect();
        groups.extend(
            ordered
                .iter()
                .filter(|s| !reachable.contains(s.space_id.as_str()))
                .map(|s| SpaceRailGroup {
                    parent: (*s).clone(),
                    children: Vec::new(),
                }),
        );
        let provisional: Vec<_> = self
            .links
            .iter()
            .filter(|(_, links)| links.provisional)
            .map(|(id, _)| id.to_string())
            .collect();
        if groups == self.snapshot.groups && provisional == self.snapshot.provisional_parents {
            return false;
        }
        self.snapshot.groups = groups;
        self.snapshot.provisional_parents = provisional;
        true
    }

    fn rebuild_badge_scopes(&mut self) -> SpaceRailBadges {
        #[cfg(test)]
        {
            self.scope_builds += 1;
        }
        let rooms = &self.rooms.ordinary;
        let mut filters = BTreeMap::<_, BTreeSet<_>>::new();
        for row in self.filters.rows() {
            filters.entry(row.space_id.as_str()).or_insert_with(|| {
                row.room_ids
                    .iter()
                    .map(|id| current_id(id, rooms, |r| r.successor.as_deref()))
                    .collect()
            });
        }
        let known: HashSet<_> = filters.values().flatten().copied().collect();
        self.badge_scopes.clear();
        let mut badges = SpaceRailBadges::default();
        for (id, room) in rooms {
            if current_id(id, rooms, |r| r.successor.as_deref()) == id {
                let other = !room.direct && !known.contains(id.as_str());
                badges.has_other_rooms |= other;
                self.badge_scopes.insert(
                    id.clone(),
                    BadgeScope {
                        home: room.direct,
                        other,
                        ..Default::default()
                    },
                );
            }
        }
        for group in &self.snapshot.groups {
            for space in std::iter::once(&group.parent).chain(&group.children) {
                if let Some(ids) = filters.get(space.space_id.as_str()) {
                    for id in ids {
                        if let Some(scope) = self.badge_scopes.get_mut(*id) {
                            scope.spaces.insert(space.space_id.clone());
                            if !group.children.is_empty() {
                                scope.folders.insert(group.parent.space_id.clone());
                            }
                        }
                    }
                }
            }
        }
        for (id, scope) in &self.badge_scopes {
            scope.change_counts(&mut badges, RailUnreadCounts::default(), rooms[id].counts);
        }
        badges.space_notifications = self.space_notification_summaries();
        badges
    }

    /// Ordinary unread/mention changes only touch counters whose existing
    /// scope includes the changed room. No link, filter or group traversal.
    pub(super) fn publish_counts(
        &mut self,
        changes: Vec<(String, RailUnreadCounts)>,
        events: &EventBus,
    ) {
        let snapshot = &mut self.snapshot.badge_snapshot;
        let mut changed = false;
        for (id, previous) in changes {
            if let Some(scope) = self.badge_scopes.get(&id) {
                changed |= scope.change_counts(
                    &mut snapshot.badges,
                    previous,
                    self.rooms.ordinary[&id].counts,
                );
            }
        }
        if changed {
            snapshot.revision += 1;
            events.emit(AppEvent::SpaceRailBadgesUpdated(snapshot.clone()));
        }
    }
}

#[derive(Default)]
struct BadgeScope {
    home: bool,
    other: bool,
    spaces: BTreeSet<String>,
    folders: BTreeSet<String>,
}

impl BadgeScope {
    fn change_counts(
        &self,
        badges: &mut SpaceRailBadges,
        old: RailUnreadCounts,
        new: RailUnreadCounts,
    ) -> bool {
        if old == new {
            return false;
        }
        fn adjust(total: &mut RailUnreadCounts, old: RailUnreadCounts, new: RailUnreadCounts) {
            total.unread = total.unread - old.unread + new.unread;
            total.highlights = total.highlights - old.highlights + new.highlights;
        }
        if self.home || self.other {
            let total = if self.home {
                &mut badges.home
            } else {
                &mut badges.other_rooms
            };
            let visible = |n: RailUnreadCounts| RailUnreadCounts {
                unread: n.unread.max(n.highlights),
                ..n
            };
            adjust(total, visible(old), visible(new));
        }
        for id in &self.spaces {
            adjust(badges.spaces.entry(id.clone()).or_default(), old, new);
        }
        for id in &self.folders {
            adjust(badges.folders.entry(id.clone()).or_default(), old, new);
        }
        self.home || self.other || !self.spaces.is_empty() || !self.folders.is_empty()
    }
}

// A successor only replaces a visible room once it is known locally. Keep
// malformed upgrade cycles accessible under their original IDs.
pub(super) fn current_id<'a, T>(
    id: &'a str,
    rooms: &'a BTreeMap<String, T>,
    successor: impl Fn(&T) -> Option<&str>,
) -> &'a str {
    let mut current = id;
    let mut seen = HashSet::new();
    while let Some(next) = rooms
        .get(current)
        .and_then(&successor)
        .filter(|next| rooms.contains_key(*next))
    {
        if !seen.insert(current) {
            return id;
        }
        current = next;
    }
    current
}
