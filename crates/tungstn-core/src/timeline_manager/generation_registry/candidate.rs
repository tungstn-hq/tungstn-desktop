use std::sync::Arc;

use super::{
    TimelineActiveToken, TimelineActivity, TimelineGeneration, TimelineGenerationRegistry,
    TimelineKey,
};

/// A pending open that removes itself from the registry when abandoned.
pub(in crate::timeline_manager) struct TimelineGenerationReservation<T> {
    registry: Arc<TimelineGenerationRegistry<T>>,
    key: TimelineKey,
    generation: TimelineGeneration,
    activity: TimelineActivity,
    armed: bool,
}

impl<T> TimelineGenerationReservation<T> {
    pub(in crate::timeline_manager) fn new(
        registry: Arc<TimelineGenerationRegistry<T>>,
        key: TimelineKey,
        generation: TimelineGeneration,
        activity: TimelineActivity,
    ) -> Self {
        Self {
            registry,
            key,
            generation,
            activity,
            armed: true,
        }
    }

    pub(in crate::timeline_manager) fn key(&self) -> &TimelineKey {
        &self.key
    }

    pub(in crate::timeline_manager) const fn generation(&self) -> TimelineGeneration {
        self.generation
    }

    pub(in crate::timeline_manager) fn activity(&self) -> TimelineActivity {
        self.activity.clone()
    }

    pub(in crate::timeline_manager) fn is_current(&self) -> bool {
        self.registry
            .state
            .lock()
            .slots
            .get(&self.key)
            .is_some_and(|slot| {
                slot.candidates
                    .last_key_value()
                    .is_some_and(|(generation, _)| *generation == self.generation)
            })
    }

    pub(in crate::timeline_manager) fn claim(mut self) -> Option<TimelineGenerationClaim<T>> {
        let claimed = self
            .registry
            .claim_candidate(&self.key, self.generation, &self.activity);
        self.armed = false;
        claimed.then(|| TimelineGenerationClaim {
            registry: self.registry.clone(),
            key: self.key.clone(),
            generation: self.generation,
            activity: self.activity.clone(),
            armed: true,
        })
    }
}

impl<T> Drop for TimelineGenerationReservation<T> {
    fn drop(&mut self) {
        if self.armed {
            self.registry
                .cancel_candidate(&self.key, self.generation, &self.activity);
        }
    }
}

/// A claimed candidate that removes itself from the registry when abandoned.
pub(in crate::timeline_manager) struct TimelineGenerationClaim<T> {
    registry: Arc<TimelineGenerationRegistry<T>>,
    key: TimelineKey,
    generation: TimelineGeneration,
    activity: TimelineActivity,
    armed: bool,
}

impl<T> TimelineGenerationClaim<T> {
    pub(in crate::timeline_manager) fn install(
        mut self,
        value: T,
    ) -> Result<(TimelineActiveToken, Vec<T>), T> {
        let installed =
            self.registry
                .install_claim(&self.key, self.generation, &self.activity, value);
        self.armed = false;
        installed
    }
}

impl<T> Drop for TimelineGenerationClaim<T> {
    fn drop(&mut self) {
        if self.armed {
            self.registry
                .cancel_candidate(&self.key, self.generation, &self.activity);
        }
    }
}
