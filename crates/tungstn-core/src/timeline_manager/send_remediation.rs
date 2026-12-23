use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};

use matrix_sdk::{
    QueueWedgeError, Room as MatrixRoom,
    encryption::LocalTrust,
    send_queue::{LocalEchoContent, SendHandle},
};
use matrix_sdk_ui::timeline::{EventSendState, TimelineEventItemId};
use tokio::sync::Mutex as AsyncMutex;

use crate::{
    error::Result,
    timeline::{
        LocalSendFailureAction, LocalSendFailureDescriptor, LocalSendFailureResolutionResult,
        LocalSendFailureScope,
    },
    verification::VerificationFlowRef,
};

use super::{
    generation_registry::{TimelineGeneration, TimelineGenerationRegistry, TimelineKey},
    send_failure::{describe_sdk_send_failure, descriptor_for_reason, reason_from_queue_wedge},
    session::{TimelineSession, TimelineSessionHandle},
};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RemediationLockKey {
    client_id: String,
    room_id: String,
    generation: TimelineGeneration,
}

struct FailedEntry {
    transaction_id: String,
    send_handle: SendHandle,
    descriptor: LocalSendFailureDescriptor,
    wedge_error: QueueWedgeError,
}

pub(super) struct SendRemediationService {
    sessions: Arc<TimelineGenerationRegistry<TimelineSession>>,
    locks: Mutex<HashMap<RemediationLockKey, Weak<AsyncMutex<()>>>>,
}

impl SendRemediationService {
    pub(super) fn new(sessions: Arc<TimelineGenerationRegistry<TimelineSession>>) -> Self {
        Self {
            sessions,
            locks: Mutex::new(HashMap::new()),
        }
    }

    pub(super) async fn retry_local_message(
        &self,
        client_id: &str,
        room_id: &str,
        transaction_id: &str,
    ) -> Result<()> {
        let session = self.active_session(client_id, room_id)?;
        let lock = self.lock_for(RemediationLockKey {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            generation: session.generation,
        });
        let _guard = lock.lock().await;
        if !self.is_active(client_id, room_id, session.generation) {
            return Err(anyhow::anyhow!("The message timeline changed before retry").into());
        }
        let room = session.room;
        let timeline = session.timeline;

        let retry_result = match event_send_handle_from_room_send_queue(&room, transaction_id).await
        {
            Ok(send_handle) => {
                send_handle
                    .unwedge()
                    .await
                    .map_err(|error| anyhow::anyhow!("retry failed: {error}"))?;
                Ok(())
            }
            Err(send_queue_error) => retry_local_message_from_timeline(timeline, transaction_id)
                .await
                .map_err(|timeline_error| {
                    crate::error::CoreError::msg(format!(
                        "{send_queue_error}; timeline fallback failed: {timeline_error}"
                    ))
                }),
        };

        if retry_result.is_ok() {
            room.send_queue().set_enabled(true);
        }

        retry_result
    }

    pub(super) async fn discard_local_message(
        &self,
        client_id: &str,
        room_id: &str,
        transaction_id: &str,
    ) -> Result<()> {
        let session = self.active_session(client_id, room_id)?;
        let lock = self.lock_for(RemediationLockKey {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            generation: session.generation,
        });
        let _guard = lock.lock().await;
        if !self.is_active(client_id, room_id, session.generation) {
            return Err(anyhow::anyhow!("The message timeline changed before discard").into());
        }
        let room = session.room;
        let timeline = session.timeline;

        match event_send_handle_from_room_send_queue(&room, transaction_id).await {
            Ok(send_handle) => {
                let did_abort = send_handle
                    .abort()
                    .await
                    .map_err(|error| anyhow::anyhow!("discard failed: {error}"))?;
                if did_abort {
                    return Ok(());
                }

                Err(crate::error::CoreError::msg(format!(
                    "Local message can no longer be discarded: {transaction_id}"
                )))
            }
            Err(send_queue_error) => discard_local_message_from_timeline(timeline, transaction_id)
                .await
                .map_err(|timeline_error| {
                    crate::error::CoreError::msg(format!(
                        "{send_queue_error}; timeline fallback failed: {timeline_error}"
                    ))
                }),
        }
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "the stable remediation command keeps optimistic-concurrency fields explicit"
    )]
    pub(super) async fn resolve_local_send_failure(
        &self,
        client_id: &str,
        room_id: &str,
        transaction_id: &str,
        expected_failure_revision: &str,
        expected_incident_key: Option<&str>,
        scope: LocalSendFailureScope,
        action: LocalSendFailureAction,
    ) -> Result<LocalSendFailureResolutionResult> {
        let session = self.active_session(client_id, room_id)?;
        let lock = self.lock_for(RemediationLockKey {
            client_id: client_id.to_owned(),
            room_id: room_id.to_owned(),
            generation: session.generation,
        });
        let _guard = lock.lock().await;

        if !self.is_active(client_id, room_id, session.generation) {
            return Ok(LocalSendFailureResolutionResult::Stale {
                current_failure: None,
            });
        }

        let current_entries = failed_entries(&session.room, &session.timeline).await?;
        let Some(target) = current_entries
            .iter()
            .find(|entry| entry.transaction_id == transaction_id)
        else {
            return Ok(LocalSendFailureResolutionResult::AlreadyResolved);
        };

        if !command_matches_current_failure(
            &target.descriptor,
            expected_failure_revision,
            expected_incident_key,
            action,
        ) {
            return Ok(LocalSendFailureResolutionResult::Stale {
                current_failure: Some(target.descriptor.clone()),
            });
        }

        let entries = match scope {
            LocalSendFailureScope::ThisEntry => vec![target],
            LocalSendFailureScope::MatchingRoomIncident => {
                let Some(incident_key) = expected_incident_key else {
                    return Ok(LocalSendFailureResolutionResult::Stale {
                        current_failure: Some(target.descriptor.clone()),
                    });
                };
                current_entries
                    .iter()
                    .filter(|entry| entry.descriptor.incident_key.as_deref() == Some(incident_key))
                    .collect()
            }
        };
        if !self.is_active(client_id, room_id, session.generation) {
            return Ok(LocalSendFailureResolutionResult::Stale {
                current_failure: None,
            });
        }

        match action {
            LocalSendFailureAction::VerifyOwnSession => {
                // Core authorizes the route, while the shared setup flow offers
                // SDK verification and recovery without starting a SAS request here.
                Ok(LocalSendFailureResolutionResult::DeviceSetupRequired)
            }
            LocalSendFailureAction::VerifyUsers => {
                let QueueWedgeError::IdentityViolations { users } = &target.wedge_error else {
                    return Ok(LocalSendFailureResolutionResult::Stale {
                        current_failure: Some(target.descriptor.clone()),
                    });
                };
                let user_id = users.first().ok_or_else(|| {
                    anyhow::anyhow!("SDK identity violation has no affected user")
                })?;
                let identity = session
                    .room
                    .client()
                    .encryption()
                    .get_user_identity(user_id)
                    .await?
                    .ok_or_else(|| anyhow::anyhow!("SDK identity is unavailable for {user_id}"))?;
                if let Some(result) = self
                    .revalidate_entry(client_id, room_id, &session, target)
                    .await?
                {
                    return Ok(result);
                }
                let request = identity.request_verification().await?;
                Ok(LocalSendFailureResolutionResult::VerificationStarted {
                    flow: VerificationFlowRef {
                        other_user_id: user_id.to_string(),
                        flow_id: request.flow_id().to_string(),
                    },
                })
            }
            LocalSendFailureAction::IgnoreDeviceTrustAndResend => {
                // Native matrix-sdk exposes the same primitives used by
                // matrix-sdk-ffi's `Room::ignore_device_trust_and_resend`,
                // which is the API Element X calls. Keep trust mutation and
                // retry SDK-owned here; Tungstn only validates explicit user
                // intent and the matching persisted wedge before invoking it.
                let QueueWedgeError::InsecureDevices { user_device_map } = &target.wedge_error
                else {
                    return Ok(LocalSendFailureResolutionResult::Stale {
                        current_failure: Some(target.descriptor.clone()),
                    });
                };
                let encryption = session.room.client().encryption();
                let mut devices = Vec::new();
                for (user_id, device_ids) in user_device_map {
                    for device_id in device_ids {
                        let device = encryption
                            .get_device(user_id, device_id)
                            .await?
                            .ok_or_else(|| {
                                anyhow::anyhow!(
                                    "SDK device is unavailable for {user_id} {device_id}"
                                )
                            })?;
                        devices.push(device);
                    }
                }
                for device in devices {
                    if let Some(result) = self
                        .revalidate_entry(client_id, room_id, &session, target)
                        .await?
                    {
                        return Ok(result);
                    }
                    device.set_local_trust(LocalTrust::Ignored).await?;
                }
                resolve_send_handles(&session.room, entries, false).await
            }
            LocalSendFailureAction::WithdrawVerificationAndResend => {
                // Mirrors matrix-sdk-ffi's
                // `Room::withdraw_verification_and_resend` using the native
                // SDK objects and send handle.
                let QueueWedgeError::IdentityViolations { users } = &target.wedge_error else {
                    return Ok(LocalSendFailureResolutionResult::Stale {
                        current_failure: Some(target.descriptor.clone()),
                    });
                };
                let encryption = session.room.client().encryption();
                let mut identities = Vec::new();
                for user_id in users {
                    let identity =
                        encryption
                            .get_user_identity(user_id)
                            .await?
                            .ok_or_else(|| {
                                anyhow::anyhow!("SDK identity is unavailable for {user_id}")
                            })?;
                    identities.push(identity);
                }
                for identity in identities {
                    if let Some(result) = self
                        .revalidate_entry(client_id, room_id, &session, target)
                        .await?
                    {
                        return Ok(result);
                    }
                    identity.withdraw_verification().await?;
                }
                resolve_send_handles(&session.room, entries, false).await
            }
            LocalSendFailureAction::Retry => {
                resolve_send_handles(&session.room, entries, false).await
            }
            LocalSendFailureAction::Discard => {
                resolve_send_handles(&session.room, entries, true).await
            }
        }
    }

    async fn revalidate_entry(
        &self,
        client_id: &str,
        room_id: &str,
        session: &TimelineSessionHandle,
        target: &FailedEntry,
    ) -> Result<Option<LocalSendFailureResolutionResult>> {
        let entries = failed_entries(&session.room, &session.timeline).await?;
        if !self.is_active(client_id, room_id, session.generation) {
            return Ok(Some(LocalSendFailureResolutionResult::Stale {
                current_failure: None,
            }));
        }
        let Some(current) = entries
            .iter()
            .find(|entry| entry.transaction_id == target.transaction_id)
        else {
            return Ok(Some(LocalSendFailureResolutionResult::AlreadyResolved));
        };
        if current.descriptor != target.descriptor {
            return Ok(Some(LocalSendFailureResolutionResult::Stale {
                current_failure: Some(current.descriptor.clone()),
            }));
        }
        Ok(None)
    }

    fn active_session(&self, client_id: &str, room_id: &str) -> Result<TimelineSessionHandle> {
        Ok(self
            .sessions
            .with_active(&TimelineKey::new(client_id, room_id), |_, session| {
                session.handle()
            })
            .ok_or_else(|| anyhow::anyhow!("No open timeline for room {room_id}"))?)
    }

    fn is_active(&self, client_id: &str, room_id: &str, generation: TimelineGeneration) -> bool {
        self.sessions
            .active_generation(&TimelineKey::new(client_id, room_id))
            == Some(generation)
    }

    fn lock_for(&self, key: RemediationLockKey) -> Arc<AsyncMutex<()>> {
        let mut locks = self
            .locks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }
}

fn command_matches_current_failure(
    descriptor: &LocalSendFailureDescriptor,
    expected_failure_revision: &str,
    expected_incident_key: Option<&str>,
    action: LocalSendFailureAction,
) -> bool {
    descriptor.failure_revision == expected_failure_revision
        && descriptor.incident_key.as_deref() == expected_incident_key
        && descriptor.available_actions.contains(&action)
}

async fn failed_entries(
    room: &MatrixRoom,
    timeline: &matrix_sdk_ui::timeline::Timeline,
) -> Result<Vec<FailedEntry>> {
    // Recoverable errors are not persisted as wedges. Retain their presentation
    // only when the SDK queue still contains the same local echo. Security actions
    // always come from the queue's freshly loaded persisted error, never UI lag.
    let items = timeline.items().await;
    let mut transient = HashMap::new();
    for item in items.iter() {
        let Some(event) = item.as_event() else {
            continue;
        };
        let TimelineEventItemId::TransactionId(transaction_id) = event.identifier() else {
            continue;
        };
        if let Some(EventSendState::SendingFailed {
            error,
            is_recoverable: true,
        }) = event.send_state()
        {
            transient.insert(
                transaction_id.to_string(),
                (
                    describe_sdk_send_failure(error, true),
                    QueueWedgeError::from(&**error),
                ),
            );
        }
    }
    let (echoes, _) = room
        .send_queue()
        .subscribe()
        .await
        .map_err(|error| anyhow::anyhow!("send queue local echoes unavailable: {error}"))?;
    let mut failed = Vec::new();
    for echo in echoes {
        let LocalEchoContent::Event {
            send_handle,
            send_error,
            ..
        } = echo.content
        else {
            continue;
        };
        let transaction_id = echo.transaction_id.to_string();
        let (descriptor, wedge_error) = if let Some(error) = send_error {
            (
                descriptor_for_reason(reason_from_queue_wedge(&error), false),
                error,
            )
        } else if let Some(value) = transient.remove(&transaction_id) {
            value
        } else {
            continue;
        };
        failed.push(FailedEntry {
            transaction_id,
            send_handle,
            descriptor,
            wedge_error,
        });
    }
    Ok(failed)
}

async fn resolve_send_handles(
    room: &MatrixRoom,
    entries: Vec<&FailedEntry>,
    discard: bool,
) -> Result<LocalSendFailureResolutionResult> {
    let mut resolved_count = 0;
    let mut stale_count = 0;
    let mut failed_count = 0;

    for entry in entries {
        let (echoes, _) = room
            .send_queue()
            .subscribe()
            .await
            .map_err(|error| anyhow::anyhow!("send queue local echoes unavailable: {error}"))?;
        let current = echoes
            .iter()
            .find(|echo| echo.transaction_id.as_str() == entry.transaction_id);
        let Some(LocalEchoContent::Event { send_error, .. }) = current.map(|echo| &echo.content)
        else {
            stale_count += 1;
            continue;
        };
        // Each member of a bulk operation is independently revalidated. A changed
        // or already unwedged entry cannot acquire a retry from an older incident.
        let matches = match send_error {
            Some(error) => {
                descriptor_for_reason(reason_from_queue_wedge(error), false) == entry.descriptor
            }
            None => entry.descriptor.reason == crate::timeline::LocalSendFailureReason::Transient,
        };
        if !matches {
            stale_count += 1;
            continue;
        }
        if discard {
            match entry.send_handle.abort().await {
                Ok(true) => resolved_count += 1,
                Ok(false) => stale_count += 1,
                Err(error) => {
                    tracing::warn!(
                        transaction_id = %entry.transaction_id,
                        "Failed to discard SDK send queue entry: {error}"
                    );
                    failed_count += 1;
                }
            }
        } else {
            match entry.send_handle.unwedge().await {
                Ok(()) => resolved_count += 1,
                Err(error) => {
                    tracing::warn!(
                        transaction_id = %entry.transaction_id,
                        "Failed to unwedge SDK send queue entry: {error}"
                    );
                    failed_count += 1;
                }
            }
        }
    }

    if resolved_count > 0 {
        room.send_queue().set_enabled(true);
    }

    if stale_count == 0 && failed_count == 0 {
        return Ok(LocalSendFailureResolutionResult::Resolved { resolved_count });
    }
    Ok(LocalSendFailureResolutionResult::Partial {
        resolved_count,
        stale_count,
        failed_count,
    })
}

async fn event_send_handle_from_room_send_queue(
    room: &MatrixRoom,
    transaction_id: &str,
) -> Result<SendHandle> {
    let (local_echoes, _updates) = room
        .send_queue()
        .subscribe()
        .await
        .map_err(|error| anyhow::anyhow!("send queue local echoes unavailable: {error}"))?;

    for local_echo in local_echoes {
        if local_echo.transaction_id.as_str() != transaction_id {
            continue;
        }

        return match local_echo.content {
            LocalEchoContent::Event { send_handle, .. } => Ok(send_handle),
            LocalEchoContent::React { .. } | LocalEchoContent::Redaction { .. } => {
                Err(crate::error::CoreError::msg(format!(
                    "Manual retry/discard is only supported for event local echoes: {transaction_id}"
                )))
            }
        };
    }

    Err(crate::error::CoreError::msg(format!(
        "Failed to find local message in send queue: {transaction_id}"
    )))
}

async fn retry_local_message_from_timeline(
    timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
    transaction_id: &str,
) -> Result<()> {
    let items = timeline.items().await;
    for item in items.iter().rev() {
        let Some(event) = item.as_event() else {
            continue;
        };
        let TimelineEventItemId::TransactionId(txn_id) = event.identifier() else {
            continue;
        };
        if txn_id.as_str() != transaction_id {
            continue;
        }

        let send_handle = event.local_echo_send_handle().ok_or_else(|| {
            anyhow::anyhow!("Local message send handle unavailable: {transaction_id}")
        })?;
        send_handle
            .unwedge()
            .await
            .map_err(|error| anyhow::anyhow!("retry failed: {error}"))?;
        return Ok(());
    }

    Err(crate::error::CoreError::msg(format!(
        "Failed to find local message in timeline: {transaction_id}"
    )))
}

async fn discard_local_message_from_timeline(
    timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
    transaction_id: &str,
) -> Result<()> {
    let items = timeline.items().await;
    for item in items.iter().rev() {
        let Some(event) = item.as_event() else {
            continue;
        };
        let TimelineEventItemId::TransactionId(txn_id) = event.identifier() else {
            continue;
        };
        if txn_id.as_str() != transaction_id {
            continue;
        }

        let send_handle = event.local_echo_send_handle().ok_or_else(|| {
            anyhow::anyhow!("Local message send handle unavailable: {transaction_id}")
        })?;
        let did_abort = send_handle
            .abort()
            .await
            .map_err(|error| anyhow::anyhow!("discard failed: {error}"))?;
        if did_abort {
            return Ok(());
        }

        return Err(crate::error::CoreError::msg(format!(
            "Local message can no longer be discarded: {transaction_id}"
        )));
    }

    Err(crate::error::CoreError::msg(format!(
        "Failed to find local message in timeline: {transaction_id}"
    )))
}

#[cfg(test)]
#[path = "send_remediation/send_remediation_tests.rs"]
mod tests;
