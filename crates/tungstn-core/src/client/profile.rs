use std::sync::Arc;
use std::time::Duration;

use crate::error::Result;
use mime::Mime;
use serde_json::json;

use matrix_sdk::config::RequestConfig;
use matrix_sdk::ruma;
use matrix_sdk::ruma::api::client::profile::get_profile;
use matrix_sdk::ruma::api::error::ErrorKind;
use matrix_sdk::ruma::events::room::message::RoomMessageEventContent;
use matrix_sdk::ruma::profile::{ProfileFieldName, ProfileFieldValue};
use tungstn_ipc_types::{MyProfile, UserProfile};

use crate::client::ClientSession;

mod media_fields;
#[cfg(test)]
mod protocol_tests;
mod style_mutations;
mod support;
mod username_style;

const PROFILE_BIO_KEY: &str = "chat.tungstn.profile_bio";
const PROFILE_STATUS_KEY: &str = "chat.tungstn.profile_status";
const PROFILE_LOOKUP_TIMEOUT: Duration = Duration::from_secs(10);

fn profile_lookup_request_config() -> RequestConfig {
    RequestConfig::new()
        .disable_retry()
        .timeout(PROFILE_LOOKUP_TIMEOUT)
}

/// Profile operations bound to one authenticated client generation.
///
/// Like [`crate::client::AuthenticatedClient`], this is a strong generation
/// snapshot rather than a revocable registry lookup.
#[derive(Clone)]
pub struct ProfileHandle {
    session: Arc<ClientSession>,
    write_lock: Arc<tokio::sync::Mutex<()>>,
}

impl ProfileHandle {
    pub(super) fn new(
        session: Arc<ClientSession>,
        write_lock: Arc<tokio::sync::Mutex<()>>,
    ) -> Self {
        Self {
            session,
            write_lock,
        }
    }

    /// Return the external ID of the bound client generation.
    pub fn client_id(&self) -> &str {
        &self.session.id
    }

    #[cfg(test)]
    pub(super) fn owns_session(&self, session: &Arc<ClientSession>) -> bool {
        Arc::ptr_eq(&self.session, session)
    }
}

fn profile_bio_content(bio: &str) -> serde_json::Value {
    let mut content = serde_json::Map::new();
    content.insert("body".to_owned(), json!(bio));

    let markdown = RoomMessageEventContent::text_markdown(bio);
    if let Ok(markdown_json) = serde_json::to_value(markdown)
        && let Some(raw_html) = markdown_json
            .get("formatted_body")
            .and_then(serde_json::Value::as_str)
    {
        let clean_html = crate::room::sanitize_formatted_body(raw_html);
        if !clean_html.is_empty() {
            content.insert("formatted_body".to_owned(), json!(clean_html));
            if let Some(format) = markdown_json.get("format").cloned() {
                content.insert("format".to_owned(), format);
            }
        }
    }

    serde_json::Value::Object(content)
}

fn url_encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn presence_status_payload(status: Option<&str>) -> serde_json::Value {
    match status {
        Some(message) => json!({
            "presence": "online",
            "status_msg": message,
        }),
        None => json!({
            "presence": "online",
            "status_msg": "",
        }),
    }
}

async fn sync_presence_status(client: &matrix_sdk::Client, status: Option<&str>) -> Result<()> {
    let access_token = client
        .access_token()
        .ok_or_else(|| anyhow::anyhow!("missing access token"))?;
    let user_id = client
        .user_id()
        .ok_or_else(|| anyhow::anyhow!("not logged in"))?;
    let homeserver = client.homeserver().to_string();
    let homeserver = homeserver.trim_end_matches('/');
    let user_enc = url_encode(user_id.as_str());
    let url = format!("{homeserver}/_matrix/client/v3/presence/{user_enc}/status");
    let payload = presence_status_payload(status);

    client
        .http_client()
        .raw()
        .put(&url)
        .bearer_auth(access_token)
        .json(&payload)
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}

fn profile_lookup_error(error: matrix_sdk::HttpError) -> crate::error::CoreError {
    use matrix_sdk::ruma::api::error::RetryAfter;
    if let Some(api_error) = error.as_client_api_error()
        && let Some(ErrorKind::LimitExceeded(details)) = api_error.error_kind()
        && let Some(retry_after) = &details.retry_after
    {
        let delay = match retry_after {
            RetryAfter::Delay(delay) => *delay,
            RetryAfter::DateTime(time) => time
                .duration_since(std::time::SystemTime::now())
                .unwrap_or_default(),
        };
        return crate::error::CoreError::ProfileRateLimited {
            retry_after_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
        };
    }
    error.into()
}

impl ProfileHandle {
    /// Fetch the public profile of any Matrix user, including custom bio and status fields.
    pub async fn get_user_profile(&self, user_id: &str) -> Result<UserProfile> {
        let ruma_user_id =
            ruma::UserId::parse(user_id).map_err(|e| anyhow::anyhow!("Invalid user ID: {e}"))?;

        let profile = self
            .session
            .client
            .send(get_profile::v3::Request::new(ruma_user_id.to_owned()))
            .with_request_config(profile_lookup_request_config())
            .await
            .map_err(profile_lookup_error)?;

        let display_name = profile
            .get("displayname")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let avatar_url = profile
            .get("avatar_url")
            .and_then(|v| v.as_str())
            .and_then(crate::media::validated_mxc)
            .map(ToOwned::to_owned);
        let profile_status = profile
            .get(PROFILE_STATUS_KEY)
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let profile_bio = profile
            .get(PROFILE_BIO_KEY)
            .and_then(|v| {
                v.get("body")
                    .and_then(|body| body.as_str())
                    .or_else(|| v.as_str())
            })
            .map(ToOwned::to_owned);

        let banner_url = media_fields::decode_banner_url(&profile);
        let (username_style, username_style_state) =
            username_style::decode(profile.get(username_style::KEY));
        let (member_card_background, member_card_background_state) =
            media_fields::decode_member_card_background(
                profile.get(media_fields::MEMBER_CARD_BACKGROUND_KEY),
            );
        Ok(UserProfile {
            username_style,
            username_style_state,
            member_card_background,
            member_card_background_state,
            user_id: user_id.to_owned(),
            display_name,
            avatar_url,
            banner_url,
            profile_status,
            profile_bio,
        })
    }

    /// Set the display name for a Matrix session.
    pub async fn set_display_name(&self, name: &str) -> Result<()> {
        self.session
            .client
            .account()
            .set_display_name(Some(name))
            .await?;
        Ok(())
    }

    /// Upload a new avatar and apply it to a Matrix session.
    pub async fn set_avatar(&self, data: Vec<u8>, mime_type: &str) -> Result<()> {
        self.set_avatar_with_policy(
            data,
            mime_type,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
    }

    /// Upload a new avatar with an explicit image metadata policy.
    pub async fn set_avatar_with_policy(
        &self,
        data: Vec<u8>,
        mime_type: &str,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        let (data, mime_type) = crate::image_upload::prepare_required_image_with_policy(
            data,
            mime_type,
            metadata_policy,
        )
        .await?
        .into_parts();
        let mime: Mime = mime_type.parse()?;
        self.session
            .client
            .account()
            .upload_avatar(&mime, data)
            .await?;
        Ok(())
    }

    /// Remove the avatar for a Matrix session.
    pub async fn remove_avatar(&self) -> Result<()> {
        self.session.client.account().set_avatar_url(None).await?;
        Ok(())
    }

    /// Set the custom profile status for a Matrix session.
    pub async fn set_profile_status(&self, status: Option<&str>) -> Result<()> {
        let account = self.session.client.account();
        let trimmed = status.map(str::trim).filter(|value| !value.is_empty());

        match trimmed {
            Some(value) => match account
                .set_profile_field(ProfileFieldValue::new(PROFILE_STATUS_KEY, json!(value))?)
                .await
            {
                Ok(()) => {}
                Err(error) if error.client_api_error_kind() == Some(&ErrorKind::Unrecognized) => {
                    tracing::warn!(
                        "Custom profile status field unsupported by homeserver; continuing with presence sync only"
                    );
                }
                Err(error) => return Err(error.into()),
            },
            None => match account
                .delete_profile_field(ProfileFieldName::from(PROFILE_STATUS_KEY))
                .await
            {
                Ok(()) => {}
                Err(error) if error.client_api_error_kind() == Some(&ErrorKind::Unrecognized) => {
                    tracing::warn!(
                        "Custom profile status delete unsupported by homeserver; continuing with presence sync only"
                    );
                }
                Err(error) => return Err(error.into()),
            },
        }

        if let Err(error) = sync_presence_status(&self.session.client, trimmed).await {
            tracing::warn!("Failed to sync profile status to presence: {error:#}");
        }

        Ok(())
    }

    /// Set the custom profile bio for a Matrix session.
    pub async fn set_profile_bio(&self, bio: Option<&str>) -> Result<()> {
        let account = self.session.client.account();
        let trimmed = bio.map(str::trim).filter(|value| !value.is_empty());

        match trimmed {
            Some(value) => {
                match account
                    .set_profile_field(ProfileFieldValue::new(
                        PROFILE_BIO_KEY,
                        profile_bio_content(value),
                    )?)
                    .await
                {
                    Ok(()) => {}
                    Err(error)
                        if error.client_api_error_kind() == Some(&ErrorKind::Unrecognized) =>
                    {
                        tracing::warn!(
                            "Custom profile bio field unsupported by homeserver; skipping custom bio write"
                        );
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            None => match account
                .delete_profile_field(ProfileFieldName::from(PROFILE_BIO_KEY))
                .await
            {
                Ok(()) => {}
                Err(error) if error.client_api_error_kind() == Some(&ErrorKind::Unrecognized) => {
                    tracing::warn!(
                        "Custom profile bio delete unsupported by homeserver; skipping custom bio delete"
                    );
                }
                Err(error) => return Err(error.into()),
            },
        }

        Ok(())
    }

    /// Get the current user's Matrix profile (display name, avatar URL, device ID).
    pub async fn get_my_profile(&self) -> Result<MyProfile> {
        let user_id = self
            .session
            .client
            .user_id()
            .ok_or_else(|| anyhow::anyhow!("Not logged in"))?
            .to_owned();

        let device_id = self.session.client.device_id().map(|d| d.to_string());
        let profile = self
            .session
            .client
            .send(get_profile::v3::Request::new(user_id.clone()))
            .await?;
        let display_name = profile
            .get("displayname")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned);
        let avatar_url = profile
            .get("avatar_url")
            .and_then(|value| value.as_str())
            .and_then(crate::media::validated_mxc)
            .map(ToOwned::to_owned);
        let profile_status = profile
            .get(PROFILE_STATUS_KEY)
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned);
        let profile_bio = profile
            .get(PROFILE_BIO_KEY)
            .and_then(|value| {
                value
                    .get("body")
                    .and_then(|body| body.as_str())
                    .or_else(|| value.as_str())
            })
            .map(ToOwned::to_owned);

        let banner_url = media_fields::decode_banner_url(&profile);
        let (username_style, username_style_state) =
            username_style::decode(profile.get(username_style::KEY));
        let (member_card_background, member_card_background_state) =
            media_fields::decode_member_card_background(
                profile.get(media_fields::MEMBER_CARD_BACKGROUND_KEY),
            );
        Ok(MyProfile {
            username_style,
            username_style_state,
            member_card_background,
            member_card_background_state,
            user_id: user_id.to_string(),
            device_id,
            display_name,
            avatar_url,
            banner_url,
            profile_status,
            profile_bio,
        })
    }
}

#[cfg(test)]
mod profile_tests {
    use serde_json::json;

    use super::{presence_status_payload, profile_bio_content, url_encode};

    #[test]
    fn profile_bio_content_always_keeps_plain_body() {
        let content = profile_bio_content("hello");
        assert_eq!(
            content.get("body").and_then(|value| value.as_str()),
            Some("hello")
        );
    }

    #[test]
    fn profile_bio_content_keeps_markdown_fields_when_available() {
        let content = profile_bio_content("**bold**");
        assert_eq!(
            content.get("body").and_then(|value| value.as_str()),
            Some("**bold**")
        );
        assert_eq!(
            content.get("format").and_then(|value| value.as_str()),
            Some("org.matrix.custom.html")
        );
        assert!(
            content
                .get("formatted_body")
                .and_then(|value| value.as_str())
                .is_some()
        );
    }

    #[test]
    fn profile_bio_content_sanitizes_dangerous_html_and_links() {
        let bio = "hi <script>alert(1)</script><img src=\"x\" onerror=\"alert(1)\">[click](javascript:alert(1)) **ok**";
        let content = profile_bio_content(bio);
        assert_eq!(
            content.get("body").and_then(|value| value.as_str()),
            Some(bio)
        );
        let formatted = content
            .get("formatted_body")
            .and_then(|value| value.as_str())
            .expect("sanitized formatted_body should remain for safe markdown");
        assert!(!formatted.contains("<script"), "formatted={formatted}");
        assert!(!formatted.contains("alert(1)"), "formatted={formatted}");
        assert!(!formatted.contains("onerror"), "formatted={formatted}");
        assert!(!formatted.contains("javascript:"), "formatted={formatted}");
        assert!(
            formatted.contains("<strong>ok</strong>"),
            "formatted={formatted}"
        );

        let script_only = profile_bio_content("<script>alert(1)</script>");
        assert!(script_only.get("formatted_body").is_none());
        assert!(script_only.get("format").is_none());
    }

    #[test]
    fn presence_payload_includes_status_message_when_set() {
        let payload = presence_status_payload(Some("Available"));
        assert_eq!(
            payload,
            json!({
                "presence": "online",
                "status_msg": "Available",
            })
        );
    }

    #[test]
    fn presence_payload_clears_status_message_when_unset() {
        let payload = presence_status_payload(None);
        assert_eq!(
            payload,
            json!({
                "presence": "online",
                "status_msg": "",
            })
        );
    }

    #[test]
    fn url_encode_escapes_matrix_identifiers_for_paths() {
        let encoded = url_encode("@alice:matrix.org");
        assert_eq!(encoded, "%40alice%3Amatrix.org");
    }
}
