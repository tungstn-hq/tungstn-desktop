mod independent_handles;
mod same_handle;
mod support;
mod terminal_waiter;

use super::support::{LOCAL_ROOM_ID, SERVER_ROOM_ID};
use crate::search::{SearchRoomEncryption, SearchRoomInfo};

fn combined_rooms() -> Vec<SearchRoomInfo> {
    vec![
        SearchRoomInfo {
            room_id: LOCAL_ROOM_ID.to_owned(),
            encryption: SearchRoomEncryption::Encrypted,
        },
        SearchRoomInfo {
            room_id: SERVER_ROOM_ID.to_owned(),
            encryption: SearchRoomEncryption::Unencrypted,
        },
    ]
}
