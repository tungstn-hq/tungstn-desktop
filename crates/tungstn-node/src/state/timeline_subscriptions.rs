//! Generation-aware ownership of node timeline subscription leases.

use std::collections::HashMap;

use uuid::Uuid;

use tungstn_ipc_types::TimelineView;

#[derive(Debug)]
struct ActiveSubscription<T> {
    subscription_id: Uuid,
    generation: u64,
    owner: T,
}

#[derive(Debug)]
struct TimelineSubscriptionState<T> {
    watermark: u64,
    active: Option<ActiveSubscription<T>>,
}

impl<T> TimelineSubscriptionState<T> {
    fn new(watermark: u64) -> Self {
        Self {
            watermark,
            active: None,
        }
    }
}

#[derive(Debug)]
pub(crate) enum TimelineSubscriptionInstall<T> {
    Installed {
        subscription_id: Uuid,
        retired: Vec<T>,
    },
    Rejected {
        owner: T,
    },
}

#[derive(Debug)]
pub(crate) struct TimelineSubscriptionRegistry<T> {
    states: HashMap<TimelineView, TimelineSubscriptionState<T>>,
    keys_by_subscription: HashMap<Uuid, TimelineView>,
}

impl<T> TimelineSubscriptionRegistry<T> {
    pub(crate) fn new() -> Self {
        Self {
            states: HashMap::new(),
            keys_by_subscription: HashMap::new(),
        }
    }

    pub(crate) fn install(
        &mut self,
        key: TimelineView,
        generation: u64,
        parent_generation: Option<u64>,
        owner: T,
    ) -> TimelineSubscriptionInstall<T> {
        if !key.scope.is_room() {
            let room = TimelineView::new(&key.client_id, &key.room_id);
            let current_parent = self
                .states
                .get(&room)
                .and_then(|state| state.active.as_ref())
                .map(|active| active.generation);
            if current_parent.is_none() || current_parent != parent_generation {
                return TimelineSubscriptionInstall::Rejected { owner };
            }
        }
        if self
            .states
            .get(&key)
            .is_some_and(|state| generation <= state.watermark)
        {
            return TimelineSubscriptionInstall::Rejected { owner };
        }

        let subscription_id = self.unique_subscription_id();
        let replacement = ActiveSubscription {
            subscription_id,
            generation,
            owner,
        };
        let retired = {
            let state = self
                .states
                .entry(key.clone())
                .or_insert_with(|| TimelineSubscriptionState::new(generation));
            state.watermark = generation;
            state.active.replace(replacement)
        };

        let retired = self.retire_with_children(&key, retired);
        self.keys_by_subscription.insert(subscription_id, key);
        TimelineSubscriptionInstall::Installed {
            subscription_id,
            retired,
        }
    }

    pub(crate) fn take_exact(&mut self, subscription_id: Uuid) -> Vec<T> {
        let Some(key) = self.keys_by_subscription.get(&subscription_id).cloned() else {
            return Vec::new();
        };
        let active = self.states.get_mut(&key).and_then(|state| {
            state
                .active
                .take_if(|entry| entry.subscription_id == subscription_id)
        });
        self.retire_with_children(&key, active)
    }

    pub(crate) fn take_generation(&mut self, key: &TimelineView, generation: u64) -> Vec<T> {
        let active = self
            .states
            .get_mut(key)
            .and_then(|state| state.active.take_if(|entry| entry.generation == generation));
        self.retire_with_children(key, active)
    }

    fn retire_with_children(
        &mut self,
        key: &TimelineView,
        active: Option<ActiveSubscription<T>>,
    ) -> Vec<T> {
        let Some(active) = active else {
            return Vec::new();
        };
        self.keys_by_subscription.remove(&active.subscription_id);
        let mut retired = vec![active.owner];
        if key.scope.is_room() {
            for (child, state) in &mut self.states {
                if child.is_thread_of(key)
                    && let Some(child) = state.active.take()
                {
                    self.keys_by_subscription.remove(&child.subscription_id);
                    retired.push(child.owner);
                }
            }
        }
        retired
    }

    pub(crate) fn close_through(&mut self, key: TimelineView, barrier: u64) -> Option<T> {
        let state = self
            .states
            .entry(key)
            .or_insert_with(|| TimelineSubscriptionState::new(barrier));
        state.watermark = state.watermark.max(barrier);

        let closed = state.active.take_if(|active| active.generation <= barrier);
        if let Some(closed) = closed.as_ref() {
            self.keys_by_subscription.remove(&closed.subscription_id);
        }
        closed.map(|subscription| subscription.owner)
    }

    pub(crate) fn close_room_through(&mut self, room: TimelineView, barrier: u64) -> Vec<T> {
        let mut keys: Vec<_> = self
            .states
            .keys()
            .filter(|key| key.is_thread_of(&room))
            .cloned()
            .collect();
        keys.push(room);
        keys.into_iter()
            .filter_map(|key| self.close_through(key, barrier))
            .collect()
    }

    pub(crate) fn take_all(&mut self) -> Vec<T> {
        self.keys_by_subscription.clear();
        self.states
            .values_mut()
            .filter_map(|state| state.active.take().map(|subscription| subscription.owner))
            .collect()
    }

    fn unique_subscription_id(&self) -> Uuid {
        loop {
            let candidate = Uuid::new_v4();
            if !self.keys_by_subscription.contains_key(&candidate) {
                return candidate;
            }
        }
    }
}

impl<T> Default for TimelineSubscriptionRegistry<T> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::{TimelineSubscriptionInstall, TimelineSubscriptionRegistry};
    use tungstn_ipc_types::TimelineView;
    use uuid::Uuid;

    #[derive(Debug, Eq, PartialEq)]
    struct Owner(&'static str);

    fn install(
        registry: &mut TimelineSubscriptionRegistry<Owner>,
        client_id: &str,
        room_id: &str,
        generation: u64,
        owner: &'static str,
    ) -> (Uuid, Vec<Owner>) {
        match registry.install(
            TimelineView::new(client_id, room_id),
            generation,
            None,
            Owner(owner),
        ) {
            TimelineSubscriptionInstall::Installed {
                subscription_id,
                retired,
            } => (subscription_id, retired),
            TimelineSubscriptionInstall::Rejected { owner } => {
                panic!("unexpectedly rejected {owner:?}")
            }
        }
    }

    #[test]
    fn delayed_older_install_is_rejected_without_losing_its_owner() {
        let mut registry = TimelineSubscriptionRegistry::new();
        let (current_id, retired) = install(&mut registry, "client", "room", 8, "current");
        assert!(retired.is_empty());

        let outcome = registry.install(
            TimelineView::new("client", "room"),
            7,
            None,
            Owner("delayed"),
        );

        assert!(matches!(
            outcome,
            TimelineSubscriptionInstall::Rejected {
                owner: Owner("delayed")
            }
        ));
        assert_eq!(registry.take_exact(current_id), [Owner("current")]);
    }

    #[test]
    fn replacement_returns_the_previous_owner() {
        let mut registry = TimelineSubscriptionRegistry::new();
        let (old_id, retired) = install(&mut registry, "client", "room", 2, "old");
        assert!(retired.is_empty());

        let (new_id, retired) = install(&mut registry, "client", "room", 3, "new");

        assert_eq!(retired, [Owner("old")]);
        assert!(registry.take_exact(old_id).is_empty());
        assert_eq!(registry.take_exact(new_id), [Owner("new")]);
    }

    #[test]
    fn stale_subscription_id_cannot_remove_a_newer_owner() {
        let mut registry = TimelineSubscriptionRegistry::new();
        let (old_id, _) = install(&mut registry, "client", "room", 1, "old");
        let (new_id, retired) = install(&mut registry, "client", "room", 2, "new");
        assert_eq!(retired, [Owner("old")]);

        assert!(registry.take_exact(old_id).is_empty());
        assert_eq!(registry.take_exact(new_id), [Owner("new")]);
    }

    #[test]
    fn close_barrier_rejects_an_open_that_started_before_it() {
        let mut registry = TimelineSubscriptionRegistry::new();

        assert_eq!(
            registry.close_through(TimelineView::new("client", "room"), 5),
            None
        );
        let outcome = registry.install(
            TimelineView::new("client", "room"),
            5,
            None,
            Owner("delayed"),
        );

        assert!(matches!(
            outcome,
            TimelineSubscriptionInstall::Rejected {
                owner: Owner("delayed")
            }
        ));
    }

    #[test]
    fn delayed_close_completion_preserves_a_later_reopen() {
        let mut registry = TimelineSubscriptionRegistry::new();
        let (_, _) = install(&mut registry, "client", "room", 4, "old");
        assert_eq!(
            registry.close_through(TimelineView::new("client", "room"), 4),
            Some(Owner("old"))
        );
        let (new_id, _) = install(&mut registry, "client", "room", 5, "new");

        assert_eq!(
            registry.close_through(TimelineView::new("client", "room"), 4),
            None
        );
        assert_eq!(registry.take_exact(new_id), [Owner("new")]);
    }

    #[test]
    fn client_and_room_keys_have_independent_watermarks() {
        let mut registry = TimelineSubscriptionRegistry::new();
        let (other_room_id, _) = install(&mut registry, "client-a", "room-b", 2, "other-room");
        let (other_client_id, _) = install(&mut registry, "client-b", "room-a", 2, "other-client");

        assert_eq!(
            registry.close_through(TimelineView::new("client-a", "room-a"), 10),
            None
        );
        let (_, _) = install(&mut registry, "client-a", "room-b", 3, "new-other-room");

        assert_eq!(
            registry.take_exact(other_room_id),
            Vec::<Owner>::new(),
            "the same client's other room may be replaced independently"
        );
        assert_eq!(
            registry.take_exact(other_client_id),
            [Owner("other-client")]
        );
    }

    #[test]
    fn take_all_returns_every_active_owner_and_preserves_watermarks() {
        let mut registry = TimelineSubscriptionRegistry::default();
        let (_, _) = install(&mut registry, "client-a", "room", 3, "a");
        let (_, _) = install(&mut registry, "client-b", "room", 7, "b");

        let mut owners = registry.take_all();
        owners.sort_by_key(|owner| owner.0);

        assert_eq!(owners, vec![Owner("a"), Owner("b")]);
        assert!(registry.take_all().is_empty());
        assert!(matches!(
            registry.install(
                TimelineView::new("client-a", "room"),
                3,
                None,
                Owner("stale")
            ),
            TimelineSubscriptionInstall::Rejected {
                owner: Owner("stale")
            }
        ));
    }
    #[test]
    fn child_install_and_teardown_use_the_exact_parent_after_crossed_completions() {
        let mut registry = TimelineSubscriptionRegistry::new();
        let room = TimelineView::new("client", "room");
        let a = TimelineView::scoped(
            "client",
            "room",
            tungstn_ipc_types::TimelineScope::Thread {
                root_event_id: "$a".into(),
            },
        );
        let (old_room, _) = install(&mut registry, "client", "room", 1, "g1");
        assert!(matches!(
            registry.install(a.clone(), 3, Some(1), Owner("a3")),
            TimelineSubscriptionInstall::Installed { .. }
        ));
        let (new_room, retired) = install(&mut registry, "client", "room", 2, "g2");
        assert_eq!(retired, [Owner("g1"), Owner("a3")]);
        assert!(matches!(
            registry.install(a.clone(), 4, Some(1), Owner("late")),
            TimelineSubscriptionInstall::Rejected { .. }
        ));
        assert!(matches!(
            registry.install(a.clone(), 5, Some(2), Owner("a5")),
            TimelineSubscriptionInstall::Installed { .. }
        ));
        assert!(registry.take_exact(old_room).is_empty());
        assert!(registry.take_generation(&room, 1).is_empty());
        assert!(registry.take_generation(&room, 20).is_empty());
        assert_eq!(registry.take_exact(new_room), [Owner("g2"), Owner("a5")]);
        assert!(matches!(
            registry.install(a, 8, Some(2), Owner("late")),
            TimelineSubscriptionInstall::Rejected { .. }
        ));
    }
}
