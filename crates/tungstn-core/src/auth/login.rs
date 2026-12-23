use crate::error::{CoreError, Result, SsoLoginError};

use crate::client::ClientManager;
use matrix_sdk::{authentication::matrix::MatrixSession, ruma::UserId};
use std::sync::Arc;
use tungstn_ipc_types::LoginResult;

use super::{
    client_factory::AuthenticationClientBuildRequest, homeserver::validate_homeserver_url,
    session::reset_local_client_store_async,
};

fn sanitize_client_id(raw: &str) -> String {
    let mut sanitized = String::with_capacity(raw.len());

    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-' | b'@' => {
                sanitized.push(byte as char);
            }
            _ => {
                sanitized.push('%');
                sanitized.push_str(&format!("{byte:02X}"));
            }
        }
    }

    if sanitized.is_empty() {
        "client".to_owned()
    } else {
        sanitized
    }
}

pub(super) fn client_id_for_user_id(user_id: &UserId) -> String {
    let raw = user_id.as_str();
    let readable = raw
        .strip_prefix('@')
        .and_then(|without_sigil| without_sigil.split_once(':'))
        .map(|(localpart, server_name)| format!("{localpart}@{server_name}"))
        .unwrap_or_else(|| raw.to_owned());

    sanitize_client_id(&readable)
}

fn password_login_client_id(url: &url::Url, username: &str) -> String {
    if let Ok(user_id) = UserId::parse(username) {
        return client_id_for_user_id(&user_id);
    }

    sanitize_client_id(&format!(
        "{}@{}",
        username,
        url.host_str().unwrap_or("unknown")
    ))
}

pub(super) fn require_sso_session(session: Option<MatrixSession>) -> Result<MatrixSession> {
    Ok(session.ok_or(SsoLoginError::MissingMatrixSession)?)
}

impl ClientManager {
    /// Login with username and password.
    pub async fn login_password(
        self: &Arc<Self>,
        homeserver_url: &str,
        username: &str,
        password: &str,
    ) -> Result<LoginResult> {
        let url = validate_homeserver_url(homeserver_url)?;

        let client_id = password_login_client_id(&url, username);
        let _transition = self.session_transitions.lock(&client_id).await;
        if self.get_client(&client_id).is_some() {
            return Ok(LoginResult::AlreadyLoggedIn { client_id });
        }

        self.prepare_explicit_login_async(&client_id).await?;
        let store_id = self.stored_store_id(&client_id)?;
        let db_path = super::session_store_path(&self.data_dir, &client_id, store_id.as_ref())?;
        let soft_logged_out_session = self
            .stored_session_checked(&client_id)?
            .filter(|session| session.invalidated && session.soft_logout && session.is_matrix());
        let crypto_store_exists = db_path.join("matrix-sdk-crypto.sqlite3").is_file();
        let mut reauth_device_id = soft_logged_out_session
            .as_ref()
            .filter(|_| crypto_store_exists)
            .map(|session| session.device_id.as_str());
        std::fs::create_dir_all(&db_path)?;
        let build_request = AuthenticationClientBuildRequest::sqlite(url.clone(), db_path.clone());

        let client = match self
            .authentication_client_factory
            .build(build_request.clone())
            .await
        {
            Ok(client) => client,
            Err(e) if e.is_crypto_store_mismatch() => {
                tracing::warn!(
                    "Crypto store mismatch for {}, resetting local store before login",
                    client_id
                );
                reset_local_client_store_async(&db_path).await?;
                reauth_device_id = None;
                self.authentication_client_factory
                    .build(build_request.clone())
                    .await?
            }
            Err(e) => return Err(e),
        };
        let client = self.prepare_client_session_in_store(&client_id, client, store_id.clone())?;

        let login_result = {
            let mut login = client
                .client
                .matrix_auth()
                .login_username(username, password)
                .initial_device_display_name("Tungstn Desktop");
            if let Some(device_id) = reauth_device_id {
                login = login.device_id(device_id);
            }
            login.send().await.map_err(CoreError::from)
        };
        let response = match login_result {
            Ok(response) => Ok((client, response)),
            Err(e) if e.is_crypto_store_mismatch() => {
                tracing::warn!(
                    "Crypto store mismatch during login for {}, resetting local store and retrying",
                    client_id
                );
                let _ = client.client.pause().await;
                drop(client);
                reset_local_client_store_async(&db_path).await?;
                let client = self
                    .authentication_client_factory
                    .build(build_request.clone())
                    .await?;
                let client = self.prepare_client_session_in_store(&client_id, client, store_id)?;
                client
                    .client
                    .matrix_auth()
                    .login_username(username, password)
                    .initial_device_display_name("Tungstn Desktop")
                    .send()
                    .await
                    .map(|response| (client, response))
                    .map_err(CoreError::from)
            }
            Err(e) => Err(e),
        };

        match response {
            Ok((client, _)) => {
                client.hydrate_hidden_vault_rooms().await;
                match self.commit_client_session(client.clone()) {
                    Ok(true) => Ok(LoginResult::Success { client_id }),
                    Ok(false) => Ok(LoginResult::AlreadyLoggedIn { client_id }),
                    Err(_) => {
                        super::sso::discard_candidate(
                            &client.client,
                            Err(CoreError::msg(
                                "Sign-in could not be saved on this device. Please try again.",
                            )),
                        )
                        .await
                    }
                }
            }
            Err(e) => Ok(LoginResult::Error {
                message: e.to_string(),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        client_id_for_user_id, password_login_client_id, require_sso_session, sanitize_client_id,
    };
    use crate::error::{CoreError, SsoLoginError};

    #[test]
    fn user_id_client_id_is_readable_and_windows_safe() {
        let user_id = matrix_sdk::ruma::UserId::parse("@alice:matrix.org")
            .expect("static Matrix user ID should parse");
        assert_eq!(client_id_for_user_id(&user_id), "alice@matrix.org");
    }

    #[test]
    fn client_id_sanitizes_path_separators_and_colons() {
        assert_eq!(
            sanitize_client_id("alice/dev@example.com:8448"),
            "alice%2Fdev@example.com%3A8448"
        );
    }

    #[test]
    fn password_login_client_id_normalizes_full_mxid_input() {
        let url =
            url::Url::parse("https://matrix.org").expect("static homeserver URL should parse");
        assert_eq!(
            password_login_client_id(&url, "@alice:matrix.org"),
            "alice@matrix.org"
        );
    }

    #[test]
    fn missing_sso_session_message_is_stable() {
        let error = require_sso_session(None).expect_err("missing SSO session must fail");

        assert!(matches!(
            &error,
            CoreError::SsoLogin(SsoLoginError::MissingMatrixSession)
        ));
        assert_eq!(
            error.to_string(),
            "SSO login did not return a Matrix session"
        );
    }
}
