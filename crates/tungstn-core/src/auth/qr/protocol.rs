use std::future::IntoFuture;

use futures_util::StreamExt;
use matrix_sdk::{
    Client,
    authentication::oauth::{
        qrcode::{GeneratedQrProgress, LoginProgress},
        registration::{ApplicationType, ClientMetadata, Localized, OAuthGrantType},
    },
};

use super::{Attempt, QrLoginFailure, QrLoginProgress};

pub(super) async fn run(client: &Client, attempt: &Attempt) -> Result<(), QrLoginFailure> {
    let features = client
        .unstable_features()
        .await
        .map_err(|_| QrLoginFailure::Protocol)?;
    if !features.contains(&matrix_sdk::ruma::api::FeatureFlag::Msc4108) {
        return Err(QrLoginFailure::UnsupportedRendezvous);
    }
    if attempt.cancelled.is_cancelled() {
        return Ok(());
    }
    // The existing peer chooses the account homeserver. The SDK discovers that
    // server's OAuth capabilities and performs device-grant registration there.
    // MSC4388's discovery API describes a different, unsupported transport.
    let mut metadata = ClientMetadata::new(
        ApplicationType::Native,
        vec![OAuthGrantType::DeviceCode],
        Localized::new(
            url::Url::parse("https://tungstn.io/").expect("static client information URL"),
            [],
        ),
    );
    metadata.client_name = Some(Localized::new("Tungstn Desktop".to_owned(), []));
    let registration = matrix_sdk::ruma::serde::Raw::new(&metadata)
        .map_err(|_| QrLoginFailure::Protocol)?
        .into();
    let oauth = client.oauth();
    let login = oauth.login_with_qr_code(Some(&registration)).generate();
    let mut progress = login.subscribe_to_progress();
    let future = login.into_future();
    tokio::pin!(future);
    let mut draining = false;
    loop {
        tokio::select! {
            result = &mut future => return result.map_err(|_| QrLoginFailure::Protocol),
            _ = attempt.cancelled.cancelled(), if !draining => {
                // This flag is set synchronously before giving the SDK a code.
                // Progress is coalesced and cannot safely identify token phase.
                if !attempt.decision.lock().may_issue_tokens {
                    return Ok(());
                }
                draining = true;
            }
            Some(progress) = progress.next() => match progress {
                LoginProgress::Starting | LoginProgress::Done => {},
                LoginProgress::EstablishingSecureChannel(GeneratedQrProgress::QrReady(qr)) => {
                    attempt.publish(QrLoginProgress::ShowingQr { bytes: qr.to_bytes() }, None);
                }
                LoginProgress::EstablishingSecureChannel(GeneratedQrProgress::QrScanned(sender)) => {
                    attempt.publish(QrLoginProgress::ConfirmCode, Some(sender));
                }
                LoginProgress::WaitingForToken { user_code } => {
                    attempt.publish(QrLoginProgress::WaitingForApproval { user_code }, None);
                }
                LoginProgress::SyncingSecrets => {
                    attempt.publish(QrLoginProgress::ReceivingSecrets, None);
                }
            }
        }
    }
}
