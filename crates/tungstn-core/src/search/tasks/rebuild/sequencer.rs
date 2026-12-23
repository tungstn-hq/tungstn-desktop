use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
};

use parking_lot::Mutex;
use tokio::sync::watch;

#[derive(Clone, Default)]
pub(in crate::search) struct SearchRebuildSequencer {
    lanes: Arc<Mutex<HashMap<String, Arc<SearchRebuildLane>>>>,
}

impl SearchRebuildSequencer {
    pub(super) fn reserve(&self, client_id: &str) -> SearchRebuildTurn {
        let lane = self
            .lanes
            .lock()
            .entry(client_id.to_owned())
            .or_insert_with(|| Arc::new(SearchRebuildLane::default()))
            .clone();
        let ticket = lane.reserve();
        SearchRebuildTurn {
            lane,
            ticket,
            active: true,
        }
    }
}

struct SearchRebuildLane {
    state: Mutex<SearchRebuildLaneState>,
    serving: watch::Sender<u64>,
}

impl Default for SearchRebuildLane {
    fn default() -> Self {
        let (serving, _) = watch::channel(0);
        Self {
            state: Mutex::new(SearchRebuildLaneState::default()),
            serving,
        }
    }
}

impl SearchRebuildLane {
    fn reserve(&self) -> u64 {
        let mut state = self.state.lock();
        let ticket = state.next_ticket;
        state.next_ticket = state
            .next_ticket
            .checked_add(1)
            .expect("search rebuild ticket overflow");
        ticket
    }

    async fn wait(&self, ticket: u64) {
        let mut serving = self.serving.subscribe();
        loop {
            if *serving.borrow_and_update() == ticket {
                return;
            }
            serving
                .changed()
                .await
                .expect("search rebuild lane retains its serving sender");
        }
    }

    fn release(&self, ticket: u64) {
        let mut state = self.state.lock();
        if ticket < state.serving {
            return;
        }
        if ticket > state.serving {
            state.cancelled.insert(ticket);
            return;
        }

        state.serving = state
            .serving
            .checked_add(1)
            .expect("search rebuild ticket overflow");
        loop {
            let serving = state.serving;
            if !state.cancelled.remove(&serving) {
                break;
            }
            state.serving = state
                .serving
                .checked_add(1)
                .expect("search rebuild ticket overflow");
        }
        self.serving.send_replace(state.serving);
    }
}

#[derive(Default)]
struct SearchRebuildLaneState {
    next_ticket: u64,
    serving: u64,
    cancelled: BTreeSet<u64>,
}

pub(super) struct SearchRebuildTurn {
    lane: Arc<SearchRebuildLane>,
    ticket: u64,
    active: bool,
}

impl SearchRebuildTurn {
    pub(super) async fn wait(&mut self) {
        self.lane.wait(self.ticket).await;
    }
}

impl Drop for SearchRebuildTurn {
    fn drop(&mut self) {
        if self.active {
            self.lane.release(self.ticket);
            self.active = false;
        }
    }
}
