//! Allocation admission is independent of decoder references and presentation scheduling.

use std::collections::HashMap;

use crate::MAX_ALLOCATION_BYTES;

pub const MAX_TRACK_LEASES: usize = 3;
pub const MAX_GLOBAL_LEASES: usize = 12;

#[derive(Default)]
pub struct LeaseBudget {
    leases: HashMap<(u64, u64), (String, u64)>,
    bytes: u64,
}

impl LeaseBudget {
    pub fn reserve(&mut self, generation: u64, token: u64, track: &str, bytes: u64) -> bool {
        if generation == 0
            || token == 0
            || bytes == 0
            || self.leases.contains_key(&(generation, token))
            || self.leases.len() >= MAX_GLOBAL_LEASES
            || self.leases.values().filter(|(id, _)| id == track).count() >= MAX_TRACK_LEASES
            || bytes > MAX_ALLOCATION_BYTES.saturating_sub(self.bytes)
        {
            return false;
        }
        self.bytes += bytes;
        self.leases
            .insert((generation, token), (track.to_owned(), bytes));
        true
    }

    /// Only an acknowledgment of consumption (or an allocation that was never exported) may
    /// release a lease. A timeout is not evidence that an imported GPU surface is reusable.
    pub fn release(&mut self, generation: u64, token: u64) -> bool {
        let Some((_, bytes)) = self.leases.remove(&(generation, token)) else {
            return false;
        };
        self.bytes -= bytes;
        true
    }

    /// Replace a pre-copy estimate with the actual prepared allocation before export.
    /// Rejection leaves the original reservation intact for CPU fallback.
    pub fn resize(&mut self, generation: u64, token: u64, bytes: u64) -> bool {
        let Some((_, reserved)) = self.leases.get_mut(&(generation, token)) else {
            return false;
        };
        if bytes == 0 || bytes > MAX_ALLOCATION_BYTES.saturating_sub(self.bytes - *reserved) {
            return false;
        }
        self.bytes = self.bytes - *reserved + bytes;
        *reserved = bytes;
        true
    }

    pub fn live(&self) -> (usize, u64) {
        (self.leases.len(), self.bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_allocation_resize_is_atomic_and_keeps_lease_identity() {
        let mut budget = LeaseBudget::default();
        assert!(budget.reserve(1, 1, "upload", 16));
        assert!(budget.reserve(2, 1, "other", MAX_ALLOCATION_BYTES - 32));
        assert!(!budget.resize(9, 1, 1));
        assert!(!budget.resize(1, 1, 0));
        assert!(!budget.resize(1, 1, 33));
        assert_eq!(budget.live(), (2, MAX_ALLOCATION_BYTES - 16));
        assert!(budget.resize(1, 1, 32));
        assert_eq!(budget.live(), (2, MAX_ALLOCATION_BYTES));
        assert!(budget.resize(1, 1, 8));
        assert!(budget.release(1, 1));
        assert_eq!(budget.live(), (1, MAX_ALLOCATION_BYTES - 32));
    }

    #[test]
    fn generations_and_global_budget_cannot_be_bypassed_by_stale_or_duplicate_releases() {
        let mut budget = LeaseBudget::default();
        assert!(budget.reserve(2, 1, "track", MAX_ALLOCATION_BYTES));
        assert!(!budget.release(1, 1));
        assert!(!budget.reserve(3, 1, "other", 1));
        assert!(budget.release(2, 1));
        assert!(!budget.release(2, 1));
        for track in 0..4 {
            for token in 1..=3 {
                assert!(budget.reserve(track + 1, token, &track.to_string(), 1));
            }
        }
        assert!(!budget.reserve(5, 1, "fifth", 1));
        assert!(!budget.reserve(1, 4, "0", 1));
        assert_eq!(budget.live(), (12, 12));
    }
}
