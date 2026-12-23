use tokio::sync::watch;
use tungstn_ipc_types::{ClientSyncStatus, RoomListStatus, SyncLifecycle};

#[derive(Clone)]
pub(crate) struct ClientSyncStatusStore {
    sender: watch::Sender<ClientSyncStatus>,
}

impl ClientSyncStatusStore {
    pub(crate) fn new(client_id: String) -> Self {
        let (sender, _) = watch::channel(inactive_status(client_id));
        Self { sender }
    }

    pub(crate) fn snapshot(&self) -> ClientSyncStatus {
        self.sender.borrow().clone()
    }

    pub(crate) fn set_lifecycle(
        &self,
        lifecycle: SyncLifecycle,
        last_error: Option<String>,
    ) -> Option<ClientSyncStatus> {
        self.update(|status| {
            status.lifecycle = lifecycle;
            status.last_error = last_error;
        })
    }

    pub(crate) fn set_room_list(&self, room_list: RoomListStatus) -> Option<ClientSyncStatus> {
        self.update(|status| {
            status.room_list = room_list;
        })
    }

    fn update(&self, mutate: impl FnOnce(&mut ClientSyncStatus)) -> Option<ClientSyncStatus> {
        let mut next = self.snapshot();
        mutate(&mut next);

        if next == *self.sender.borrow() {
            return None;
        }

        self.sender.send_replace(next.clone());
        Some(next)
    }
}

pub fn inactive_status(client_id: String) -> ClientSyncStatus {
    ClientSyncStatus {
        client_id,
        lifecycle: SyncLifecycle::NotStarted,
        room_list: RoomListStatus::Unknown,
        last_error: None,
    }
}
