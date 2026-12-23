use matrix_sdk::ruma::{
    api::client::profile::get_profile,
    profile::{ProfileFieldName, ProfileFieldValue},
};
use mime::Mime;
use serde_json::{Value, json};
use tungstn_ipc_types::{MemberCardBackground, MemberCardBackgroundState, ProfileFieldAccess};

use super::ProfileHandle;
use crate::error::{CoreError, Result};

/// Official MSC4427 unstable profile banner key (Commet / Sable Legacy compatible).
pub(super) const PROFILE_BANNER_KEY: &str = "chat.commet.profile_banner";

/// Read priority chain for user profile banners while MSC4427 remains unmerged.
const PROFILE_BANNER_READ_KEYS: [&str; 3] = [
    PROFILE_BANNER_KEY,
    "m.banner_url",
    "eu.cyrneko.msc4427.banner_url",
];

/// Tungstn extensible profile field for member list card backgrounds.
pub(super) const MEMBER_CARD_BACKGROUND_KEY: &str = "chat.tungstn.member_card_background";
const MEMBER_CARD_BACKGROUND_MAX_BYTES: usize = 512;
const MEMBER_CARD_BACKGROUND_VERSION: u8 = 1;

pub(super) fn decode_banner_url(profile: &get_profile::v3::Response) -> Option<String> {
    PROFILE_BANNER_READ_KEYS.iter().find_map(|key| {
        profile
            .get(key)
            .and_then(Value::as_str)
            .and_then(crate::media::validated_mxc)
            .map(ToOwned::to_owned)
    })
}

pub(super) fn decode_member_card_background(
    value: Option<&Value>,
) -> (Option<MemberCardBackground>, MemberCardBackgroundState) {
    use MemberCardBackgroundState::*;
    let Some(value) = value else {
        return (None, Absent);
    };
    let Some(object) = value.as_object() else {
        return (None, Invalid);
    };
    if !serde_json::to_vec(value).is_ok_and(|bytes| bytes.len() <= MEMBER_CARD_BACKGROUND_MAX_BYTES)
    {
        return (None, Invalid);
    }
    let Some(version) = object.get("version").and_then(Value::as_u64) else {
        return (None, Invalid);
    };
    if version != u64::from(MEMBER_CARD_BACKGROUND_VERSION) {
        return (None, UnsupportedVersion);
    }
    let Some(url) = object
        .get("url")
        .and_then(Value::as_str)
        .and_then(crate::media::validated_mxc)
    else {
        return (None, Invalid);
    };
    let animated = match object.get("animated") {
        None => false,
        Some(flag) => {
            let Some(value) = flag.as_bool() else {
                return (None, Invalid);
            };
            value
        }
    };
    (
        Some(MemberCardBackground {
            version: MEMBER_CARD_BACKGROUND_VERSION,
            url: url.to_owned(),
            animated,
        }),
        Valid,
    )
}

pub(super) fn ensure_field_editable(access: ProfileFieldAccess) -> Result<()> {
    match access {
        ProfileFieldAccess::Editable => Ok(()),
        ProfileFieldAccess::ReadOnly => Err(CoreError::MatrixApi {
            kind: "M_FORBIDDEN".into(),
            code: Some("403".into()),
            msg: "This profile field is read-only".into(),
        }),
        ProfileFieldAccess::Unsupported => Err(CoreError::MatrixApi {
            kind: "M_UNRECOGNIZED".into(),
            code: None,
            msg: "Stable profile fields are unsupported".into(),
        }),
        ProfileFieldAccess::Unknown => Err(CoreError::Network(
            "Could not discover profile permissions; retry discovery".into(),
        )),
    }
}

impl ProfileHandle {
    async fn upload_profile_media(
        &self,
        data: Vec<u8>,
        mime_type: &str,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<String> {
        let (data, mime_type) = crate::image_upload::prepare_required_image_with_policy(
            data,
            mime_type,
            metadata_policy,
        )
        .await?
        .into_parts();
        if let Ok(max_upload_size) = self.session.client.load_or_fetch_max_upload_size().await {
            let limit = u64::from(max_upload_size);
            if u64::try_from(data.len()).unwrap_or(u64::MAX) > limit {
                return Err(CoreError::MatrixApi {
                    kind: "M_TOO_LARGE".into(),
                    code: Some("413".into()),
                    msg: format!("Image exceeds server maximum upload size ({limit} bytes)"),
                });
            }
        }
        let mime: Mime = mime_type.parse()?;
        let response = self
            .session
            .client
            .media()
            .upload(&mime, data, None)
            .await?;
        let uri = response.content_uri.to_string();
        let validated = crate::media::validated_mxc(&uri)
            .ok_or_else(|| CoreError::msg("Homeserver returned an invalid MXC URI"))?;
        Ok(validated.to_owned())
    }

    /// Upload and publish a user profile banner under `chat.commet.profile_banner`.
    pub async fn set_profile_banner(&self, data: Vec<u8>, mime_type: &str) -> Result<()> {
        self.set_profile_banner_with_policy(
            data,
            mime_type,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
    }

    /// Upload and publish a user profile banner with an explicit image metadata policy.
    pub async fn set_profile_banner_with_policy(
        &self,
        data: Vec<u8>,
        mime_type: &str,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        let _guard = self.write_lock.lock().await;
        ensure_field_editable(self.get_profile_field_support().await?.profile_banner)?;
        let mxc_uri = self
            .upload_profile_media(data, mime_type, metadata_policy)
            .await?;
        self.session
            .client
            .account()
            .set_profile_field(ProfileFieldValue::new(PROFILE_BANNER_KEY, json!(mxc_uri))?)
            .await?;
        Ok(())
    }

    /// Delete the user's profile banner via `DELETE` (never `PUT null`).
    pub async fn remove_profile_banner(&self) -> Result<()> {
        let _guard = self.write_lock.lock().await;
        ensure_field_editable(self.get_profile_field_support().await?.profile_banner)?;
        self.session
            .client
            .account()
            .delete_profile_field(ProfileFieldName::from(PROFILE_BANNER_KEY))
            .await?;
        Ok(())
    }

    /// Upload and publish a member list card background under `chat.tungstn.member_card_background`.
    pub async fn set_member_card_background(
        &self,
        data: Vec<u8>,
        mime_type: &str,
        animated: bool,
    ) -> Result<MemberCardBackground> {
        self.set_member_card_background_with_policy(
            data,
            mime_type,
            animated,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
    }

    /// Upload and publish a member list card background with an explicit image metadata policy.
    pub async fn set_member_card_background_with_policy(
        &self,
        data: Vec<u8>,
        mime_type: &str,
        animated: bool,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<MemberCardBackground> {
        let _guard = self.write_lock.lock().await;
        ensure_field_editable(
            self.get_profile_field_support()
                .await?
                .member_card_background,
        )?;
        let mxc_uri = self
            .upload_profile_media(data, mime_type, metadata_policy)
            .await?;
        let background = MemberCardBackground {
            version: MEMBER_CARD_BACKGROUND_VERSION,
            url: mxc_uri,
            animated,
        };
        self.session
            .client
            .account()
            .set_profile_field(ProfileFieldValue::new(
                MEMBER_CARD_BACKGROUND_KEY,
                serde_json::to_value(&background)?,
            )?)
            .await?;
        Ok(background)
    }

    /// Delete the user's member list card background via `DELETE` (never `PUT null`).
    pub async fn remove_member_card_background(&self) -> Result<()> {
        let _guard = self.write_lock.lock().await;
        ensure_field_editable(
            self.get_profile_field_support()
                .await?
                .member_card_background,
        )?;
        self.session
            .client
            .account()
            .delete_profile_field(ProfileFieldName::from(MEMBER_CARD_BACKGROUND_KEY))
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::decode_member_card_background;
    use serde_json::json;
    use tungstn_ipc_types::{MemberCardBackground, MemberCardBackgroundState};

    #[test]
    fn member_card_background_decode_handles_valid_invalid_and_unsupported_versions() {
        assert_eq!(
            decode_member_card_background(None),
            (None, MemberCardBackgroundState::Absent)
        );
        assert_eq!(
            decode_member_card_background(Some(&json!({
                "version": 1,
                "url": "mxc://example.org/bg123",
                "animated": true,
                "futureField": "ignored"
            }))),
            (
                Some(MemberCardBackground {
                    version: 1,
                    url: "mxc://example.org/bg123".to_owned(),
                    animated: true,
                }),
                MemberCardBackgroundState::Valid
            )
        );
        assert_eq!(
            decode_member_card_background(Some(&json!({
                "version": 2,
                "url": "mxc://example.org/bg123",
                "animated": false
            }))),
            (None, MemberCardBackgroundState::UnsupportedVersion)
        );
        assert_eq!(
            decode_member_card_background(Some(&json!({
                "version": 1,
                "url": "https://evil.example/bg.png",
                "animated": false
            }))),
            (None, MemberCardBackgroundState::Invalid)
        );
        assert_eq!(
            decode_member_card_background(Some(&json!({
                "version": 1,
                "url": "mxc://example.org/bg123",
                "animated": "yes"
            }))),
            (None, MemberCardBackgroundState::Invalid)
        );
        assert_eq!(
            decode_member_card_background(Some(&json!("mxc://example.org/bg123"))),
            (None, MemberCardBackgroundState::Invalid)
        );
    }
}
