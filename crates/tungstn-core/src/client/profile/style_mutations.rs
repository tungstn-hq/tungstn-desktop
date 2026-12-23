use matrix_sdk::ruma::profile::{ProfileFieldName, ProfileFieldValue};
use tungstn_ipc_types::UsernameStyle;

use super::{ProfileHandle, media_fields::ensure_field_editable, username_style};
use crate::error::Result;

impl ProfileHandle {
    /// Publish only the authenticated user's style; serialize writes within this generation.
    pub async fn set_username_style(&self, style: UsernameStyle) -> Result<Option<UsernameStyle>> {
        let style = username_style::validate(style)?;
        self.write_username_style(style).await
    }

    pub async fn clear_username_style(&self) -> Result<Option<UsernameStyle>> {
        self.write_username_style(None).await
    }

    async fn write_username_style(
        &self,
        style: Option<UsernameStyle>,
    ) -> Result<Option<UsernameStyle>> {
        let _guard = self.write_lock.lock().await;
        ensure_field_editable(self.get_profile_field_support().await?.username_style)?;
        let account = self.session.client.account();
        match &style {
            Some(style) => {
                account
                    .set_profile_field(ProfileFieldValue::new(
                        username_style::KEY,
                        serde_json::to_value(style)?,
                    )?)
                    .await?
            }
            None => {
                account
                    .delete_profile_field(ProfileFieldName::from(username_style::KEY))
                    .await?
            }
        }
        // Read-back is separate: a failed confirmation cannot turn this accepted write into failure.
        Ok(style)
    }
}
