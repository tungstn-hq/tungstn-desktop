use serde_json::Value;
use tungstn_ipc_types::{ProfileFieldAccess, ProfileFieldSupport};

use super::{PROFILE_BIO_KEY, PROFILE_STATUS_KEY, ProfileHandle, media_fields, username_style};
use crate::{client::capabilities::profile_fields::ProfileFieldsRequest, error::Result};

fn permission(supported: bool, capability: Option<&Value>, key: &str) -> ProfileFieldAccess {
    use ProfileFieldAccess::*;
    if !supported {
        return Unsupported;
    }
    let Some(capability) = capability else {
        return Editable;
    };
    match capability.get("enabled").and_then(Value::as_bool) {
        Some(false) => ReadOnly,
        None => Unknown,
        Some(true) => {
            let (list, allowed) = if let Some(list) = capability.get("allowed") {
                (list, true)
            } else if let Some(list) = capability.get("disallowed") {
                (list, false)
            } else {
                return Editable;
            };
            let Some(list) = list.as_array() else {
                return Unknown;
            };
            if !list.iter().all(Value::is_string) {
                return Unknown;
            }
            if list.iter().any(|field| field.as_str() == Some(key)) == allowed {
                Editable
            } else {
                ReadOnly
            }
        }
    }
}

fn stable_version(version: &str) -> bool {
    version
        .strip_prefix('v')
        .and_then(|version| version.split_once('.'))
        .and_then(|(major, minor)| Some((major.parse::<u32>().ok()?, minor.parse::<u32>().ok()?)))
        .is_some_and(|version| version >= (1, 16))
}

impl ProfileHandle {
    /// Discovery never creates or deletes a profile field. Failures are retryable unknown states.
    pub async fn get_profile_field_support(&self) -> Result<ProfileFieldSupport> {
        let client = &self.session.client;
        let discovered = tokio::try_join!(
            client.fetch_server_versions(None),
            client.send(ProfileFieldsRequest)
        );
        let Ok((versions, capabilities)) = discovered else {
            return Ok(ProfileFieldSupport {
                profile_kv_supported: false,
                username_style: ProfileFieldAccess::Unknown,
                profile_status: ProfileFieldAccess::Unknown,
                profile_bio: ProfileFieldAccess::Unknown,
                profile_banner: ProfileFieldAccess::Unknown,
                member_card_background: ProfileFieldAccess::Unknown,
            });
        };
        let stable = versions
            .versions
            .iter()
            .any(|version| stable_version(version));
        // Explicit stable-route backports use v3 in the pinned SDK.
        // An unstable-only advertisement remains insufficient for style/media writes.
        let stable_backport =
            versions.unstable_features.get("uk.tcpip.msc4133.stable") == Some(&true);
        let legacy = ["uk.tcpip.msc4133", "uk.tcpip.msc4133.stable"]
            .iter()
            .any(|flag| versions.unstable_features.get(*flag) == Some(&true));
        let capabilities = capabilities.capabilities;
        let capability = capabilities.get("m.profile_fields");
        let legacy_capability =
            capability.or_else(|| capabilities.get("uk.tcpip.msc4133.profile_fields"));
        let stable_supported = stable || stable_backport;
        let stable_capability = if stable {
            capability
        } else {
            legacy_capability
        };
        let profile_status = permission(stable || legacy, legacy_capability, PROFILE_STATUS_KEY);
        let profile_bio = permission(stable || legacy, legacy_capability, PROFILE_BIO_KEY);
        let profile_banner = permission(
            stable_supported,
            stable_capability,
            media_fields::PROFILE_BANNER_KEY,
        );
        let member_card_background = permission(
            stable_supported,
            stable_capability,
            media_fields::MEMBER_CARD_BACKGROUND_KEY,
        );
        Ok(ProfileFieldSupport {
            profile_kv_supported: profile_status == ProfileFieldAccess::Editable
                || profile_bio == ProfileFieldAccess::Editable,
            username_style: permission(stable_supported, stable_capability, username_style::KEY),
            profile_status,
            profile_bio,
            profile_banner,
            member_card_background,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn permissions_are_key_specific_and_allowed_takes_precedence() {
        use ProfileFieldAccess::*;
        let key = username_style::KEY;
        assert_eq!(permission(true, None, key), Editable);
        assert_eq!(permission(false, None, key), Unsupported);
        assert_eq!(
            permission(
                true,
                Some(&json!({"enabled": false, "allowed": [key]})),
                key
            ),
            ReadOnly
        );
        assert_eq!(
            permission(
                true,
                Some(&json!({"enabled": true, "allowed": [key], "disallowed": [key]})),
                key
            ),
            Editable
        );
        assert_eq!(
            permission(
                true,
                Some(&json!({"enabled": true, "allowed": [PROFILE_BIO_KEY]})),
                key
            ),
            ReadOnly
        );
        assert_eq!(
            permission(
                true,
                Some(&json!({"enabled": true, "disallowed": [key]})),
                key
            ),
            ReadOnly
        );
        assert_eq!(
            permission(true, Some(&json!({"allowed": []})), key),
            Unknown
        );
        assert!(!stable_version("v1.15"));
        assert!(stable_version("v1.16"));
        assert!(stable_version("v2.0"));
    }
}
