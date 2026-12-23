use std::{panic::AssertUnwindSafe, sync::Arc};

use futures_util::FutureExt;
use matrix_sdk::{Client, encryption::VerificationState};
use tungstn_ipc_types::LoginResult;

use crate::{
    auth::{client_factory::AuthenticationClientBuildRequest, login::client_id_for_user_id},
    client::ClientManager,
    error::CoreError,
};

use super::{Attempt, QrLoginFailure, QrLoginOutcome, protocol, store::Reservation};

type LoginOutcome = std::result::Result<LoginResult, QrLoginFailure>;

pub(super) async fn run(
    manager: Arc<ClientManager>,
    attempt: Arc<Attempt>,
    rendezvous: url::Url,
) -> QrLoginOutcome {
    let reservation = match Reservation::allocate_async(&manager).await {
        Ok(reservation) => reservation,
        Err(_) => {
            return QrLoginOutcome {
                result: Err(QrLoginFailure::Storage),
                local_cleanup_pending: true,
                sync_started: false,
            };
        }
    };
    let request =
        AuthenticationClientBuildRequest::qr_candidate(rendezvous, reservation.path.clone());
    let build = manager.authentication_client_factory.build(request);
    let client = match AssertUnwindSafe(build).catch_unwind().await {
        Ok(Ok(client)) => client,
        _ => {
            return QrLoginOutcome {
                result: if attempt.cancelled.is_cancelled() {
                    Ok(LoginResult::Cancelled)
                } else {
                    Err(QrLoginFailure::Storage)
                },
                local_cleanup_pending: match reservation.cleanup_async().await {
                    Ok(()) => false,
                    Err(error) => {
                        log_candidate_cleanup_failure(&error);
                        true
                    }
                },
                sync_started: false,
            };
        }
    };
    let mut sync_started = false;
    let result =
        if attempt.cancelled.is_cancelled() {
            Ok(LoginResult::Cancelled)
        } else {
            match AssertUnwindSafe(protocol::run(&client, &attempt))
                .catch_unwind()
                .await
            {
                _ if attempt.cancelled.is_cancelled() => Ok(LoginResult::Cancelled),
                Ok(Ok(())) => adopt(&manager, &attempt, &client, &reservation).await.map(
                    |(result, started)| {
                        sync_started = started;
                        result
                    },
                ),
                Ok(Err(error)) => Err(error),
                Err(_) => Err(QrLoginFailure::Protocol),
            }
        };
    if matches!(result, Ok(LoginResult::Success { .. })) {
        reservation.adopted();
        return QrLoginOutcome {
            result,
            local_cleanup_pending: false,
            sync_started,
        };
    }
    let mut outcome = discard(&manager, client, result, &reservation).await;
    if attempt.cancelled.is_cancelled()
        && !matches!(outcome.result, Ok(LoginResult::SsoCleanupFailed { .. }))
    {
        outcome.result = Ok(LoginResult::Cancelled);
    }
    outcome
}

async fn adopt(
    manager: &Arc<ClientManager>,
    attempt: &Attempt,
    client: &Client,
    reservation: &Reservation,
) -> std::result::Result<(LoginResult, bool), QrLoginFailure> {
    let user = client.user_id().ok_or(QrLoginFailure::Protocol)?;
    let client_id = client_id_for_user_id(user);
    let _transition = manager.session_transitions.lock(&client_id).await;
    // Completion is a protocol success, not itself a readiness assertion.
    // Keep the SDK's own device trust and imported identity as the authority.
    let signing = client
        .encryption()
        .cross_signing_status()
        .await
        .ok_or(QrLoginFailure::DeviceNotVerified)?;
    if client.encryption().verification_state().get() != VerificationState::Verified
        || !signing.is_complete()
    {
        return Err(QrLoginFailure::DeviceNotVerified);
    }
    {
        let mut decision = attempt.decision.lock();
        if decision.cancelled {
            return Ok((LoginResult::Cancelled, false));
        }
        if let Some(existing) = manager.get_client(&client_id) {
            decision.continuation = Some(Arc::downgrade(&existing));
            return Ok((LoginResult::AlreadyLoggedIn { client_id }, false));
        }
    }
    let clearance = manager
        .prepare_explicit_login_cleanup_async(&client_id)
        .await
        .map_err(|_| QrLoginFailure::Storage)?;
    let session = {
        let mut decision = attempt.decision.lock();
        if decision.cancelled {
            return Ok((LoginResult::Cancelled, false));
        }
        if let Some(existing) = manager.get_client(&client_id) {
            decision.continuation = Some(Arc::downgrade(&existing));
            return Ok((LoginResult::AlreadyLoggedIn { client_id }, false));
        }
        if let Some(clearance) = clearance {
            manager
                .commit_explicit_login_clearance(&client_id, clearance)
                .map_err(|_| QrLoginFailure::Storage)?;
        } else if manager.is_explicitly_logged_out(&client_id) {
            return Err(QrLoginFailure::Storage);
        }
        {
            let _persistence = manager.session_persistence.lock();
            if manager
                .read_sessions_checked()
                .map_err(|_| QrLoginFailure::Storage)?
                .iter()
                .any(|session| session.client_id == client_id)
            {
                // Do not orphan or replace an offline saved device as a side effect
                // of QR sign-in. Existing browser/password reauthentication remains.
                return Err(QrLoginFailure::SavedSessionRequiresReauthentication);
            }
        }
        let session = manager
            .prepare_client_session_in_store(
                &client_id,
                client.clone(),
                Some(reservation.id.clone()),
            )
            .map_err(|_| QrLoginFailure::Storage)?;
        if !manager
            .commit_client_session(session.clone())
            .map_err(|_| QrLoginFailure::Storage)?
        {
            decision.continuation = manager.get_client(&client_id).as_ref().map(Arc::downgrade);
            return Ok((LoginResult::AlreadyLoggedIn { client_id }, false));
        }
        // Cancellation after the synchronous commit cannot reinterpret adoption.
        decision.finished = true;
        decision.continuation = Some(Arc::downgrade(&session));
        session
    };
    // Keep the transition lock and exact session through startup. A failed start
    // cannot undo adoption or send this committed client through discard.
    let sync_started = matches!(
        AssertUnwindSafe(manager.start_sync_for_session(&session))
            .catch_unwind()
            .await,
        Ok(Ok(()))
    );
    Ok((LoginResult::Success { client_id }, sync_started))
}

async fn discard(
    manager: &ClientManager,
    client: Client,
    mut result: LoginOutcome,
    reservation: &Reservation,
) -> QrLoginOutcome {
    // Join SDK initialization before closing its stores. It is separate from
    // the protocol future and pause alone does not join it.
    client
        .encryption()
        .wait_for_e2ee_initialization_tasks()
        .await;
    let client_id = client.user_id().map(client_id_for_user_id);
    let _transition = match client_id.as_deref() {
        Some(id) => Some(manager.session_transitions.lock(id).await),
        None => None,
    };
    let retained = client_id
        .as_deref()
        .and_then(|id| manager.get_client(id))
        .is_some_and(|retained| {
            retained.client.user_id() == client.user_id()
                && retained.client.device_id() == client.device_id()
        });
    if !retained && client.session_tokens().is_some() && client.logout().await.is_err() {
        result = Ok(LoginResult::SsoCleanupFailed {
            user_id: client
                .user_id()
                .map(ToString::to_string)
                .unwrap_or_default(),
            device_id: client
                .device_id()
                .map(ToString::to_string)
                .unwrap_or_default(),
        });
    }
    let paused = client.pause().await.is_ok();
    drop(client);
    if let Some(client_id) = client_id.as_deref() {
        let saved_candidate = {
            let _persistence = manager.session_persistence.lock();
            manager
                .read_sessions_checked()
                .ok()
                .is_some_and(|sessions| {
                    sessions.iter().any(|session| {
                        session.client_id == client_id
                            && session.store_id.as_ref() == Some(&reservation.id)
                    })
                })
        };
        if saved_candidate {
            // An error after the atomic rename can leave a barred checkpoint.
            // This candidate was never installed; remove only its own record.
            manager.remove_stored_session(client_id);
        }
    }
    let local_cleanup_pending = if !paused {
        tracing::warn!(
            "Discarded QR candidate client did not pause cleanly; cleanup remains pending"
        );
        true
    } else if let Err(error) = reservation.cleanup_async().await {
        log_candidate_cleanup_failure(&error);
        true
    } else {
        false
    };
    QrLoginOutcome {
        result,
        local_cleanup_pending,
        sync_started: false,
    }
}

fn log_candidate_cleanup_failure(error: &CoreError) {
    match error {
        CoreError::Io(io_error) => {
            tracing::warn!(
                error_kind = ?io_error.kind(),
                os_error = io_error.raw_os_error(),
                "Discarded QR candidate store cleanup remains pending"
            );
        }
        CoreError::StorageProtection(protection_error) => {
            tracing::warn!(
                reason = %protection_error,
                "Discarded QR candidate store cleanup remains pending"
            );
        }
        _ => {
            tracing::warn!("Discarded QR candidate store cleanup remains pending");
        }
    }
}
