//! Room-emoticon wire contracts and directly testable invocation mappings.

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct GetRoomEmoticonStateOptions {
    local_only: Option<bool>,
}

pub(in crate::commands::rooms::routing) struct GetRoomEmoticonStateRequest {
    pub client_id: String,
    pub room_id: String,
    pub local_only: bool,
}

// Keep legacy positional arity (`[clientId, roomId]`) and error diagnostics intact;
// `localOnly` extends only the named object form.
impl<'de> serde::Deserialize<'de> for GetRoomEmoticonStateRequest {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(decoder)?;
        let room =
            super::ClientRoomRequest::deserialize(&value).map_err(serde::de::Error::custom)?;
        let options = if value.is_object() {
            GetRoomEmoticonStateOptions::deserialize(value).map_err(serde::de::Error::custom)?
        } else {
            GetRoomEmoticonStateOptions::default()
        };
        Ok(Self {
            client_id: room.client_id,
            room_id: room.room_id,
            local_only: options.local_only.unwrap_or(false),
        })
    }
}

mod create_pack {
    use tungstn_core::emoticons::EmoticonUsage;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        name: String,
        usage: EmoticonUsage,
        avatar_bytes: Option<Vec<u8>>,
        avatar_mime_type: Option<String>,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (
            String,
            String,
            String,
            EmoticonUsage,
            Option<Vec<u8>>,
            Option<String>,
        ) {
            (
                self.client_id,
                self.room_id,
                self.name,
                self.usage,
                self.avatar_bytes,
                self.avatar_mime_type,
            )
        }
    }
}
pub(in crate::commands::rooms::routing) use create_pack::A as CreateRoomEmoticonPackRequest;

mod state_key {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        state_key: String,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(self) -> (String, String, String) {
            (self.client_id, self.room_id, self.state_key)
        }
    }
}
pub(in crate::commands::rooms::routing) use state_key::A as ClientRoomStateKeyRequest;

mod delete_emoticon {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        state_key: String,
        shortcode: String,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (String, String, String, String) {
            (self.client_id, self.room_id, self.state_key, self.shortcode)
        }
    }
}
pub(in crate::commands::rooms::routing) use delete_emoticon::A as DeleteRoomEmoticonRequest;

mod metadata {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        metadata: tungstn_core::emoticons::TungstnEmojiMeta,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (String, String, tungstn_core::emoticons::TungstnEmojiMeta) {
            (self.client_id, self.room_id, self.metadata)
        }
    }
}
pub(in crate::commands::rooms::routing) use metadata::A as ClientRoomMetadataRequest;

mod emoji_id {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        emoji_id: String,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(self) -> (String, String, String) {
            (self.client_id, self.room_id, self.emoji_id)
        }
    }
}
pub(in crate::commands::rooms::routing) use emoji_id::A as ClientRoomEmojiIdRequest;

mod repair {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        repair: tungstn_core::emoticons::TungstnEmojiRepair,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (String, String, tungstn_core::emoticons::TungstnEmojiRepair) {
            (self.client_id, self.room_id, self.repair)
        }
    }
}
pub(in crate::commands::rooms::routing) use repair::A as ClientRoomRepairRequest;

mod publish_location {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        emoji_id: String,
        mxc_url: String,
        #[serde(default)]
        mirrors: Vec<String>,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (String, String, String, String, Vec<String>) {
            (
                self.client_id,
                self.room_id,
                self.emoji_id,
                self.mxc_url,
                self.mirrors,
            )
        }
    }
}
pub(in crate::commands::rooms::routing) use publish_location::A as PublishRoomRepairLocationRequest;

mod relink_metadata {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        emoji_id: String,
        new_image_key: String,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (String, String, String, String) {
            (
                self.client_id,
                self.room_id,
                self.emoji_id,
                self.new_image_key,
            )
        }
    }
}
pub(in crate::commands::rooms::routing) use relink_metadata::A as RelinkRoomEmoticonMetadataRequest;

mod record {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        client_id: String,
        room_id: String,
        emoji_id: String,
        url: Option<String>,
    }

    impl A {
        pub(in crate::commands::rooms::routing) fn into_parts(
            self,
        ) -> (String, String, String, Option<String>) {
            (self.client_id, self.room_id, self.emoji_id, self.url)
        }
    }
}
pub(in crate::commands::rooms::routing) use record::A as RecordRoomEmoticonRequest;

#[cfg(test)]
#[path = "emoticons/emoticons_tests.rs"]
mod emoticons_tests;
