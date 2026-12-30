//! Space-wide notification state queries and sequential, cancelable bulk push-rule application.

use std::{
    collections::HashSet,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use matrix_sdk::{
    NotificationSettingsError, RoomState,
    notification_settings::{NotificationSettings, RoomNotificationMode},
    ruma::{OwnedRoomId, RoomId},
};
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{
    RoomNotificationModeSetting, SpaceNotificationState, SpaceNotificationUpdateResult,
};

use super::{ClientRuntime, ClientSession, SpaceDirectoryHandle};
use crate::{
    error::{CoreError, Result},
    event_bus::AppEvent,
};

#[derive(Clone, Copy)]
struct BulkApplyPolicy {
    retry_delays: [Duration; 2],
    adaptive_pacing: Duration,
    progress_interval: Duration,
}

impl Default for BulkApplyPolicy {
    fn default() -> Self {
        Self {
            retry_delays: [Duration::from_millis(1000), Duration::from_millis(3000)],
            adaptive_pacing: Duration::from_millis(250),
            progress_interval: Duration::from_millis(200),
        }
    }
}

struct SpaceNotificationOpGuard {
    runtime: Arc<ClientRuntime>,
    space_id: OwnedRoomId,
    op_id: u64,
}

impl Drop for SpaceNotificationOpGuard {
    fn drop(&mut self) {
        let mut ops = self.runtime.space_notification_ops.lock();
        if ops
            .get(&self.space_id)
            .is_some_and(|(stored_id, _)| *stored_id == self.op_id)
        {
            ops.remove(&self.space_id);
        }
    }
}

enum RoomWriteOutcome {
    Updated,
    Unchanged,
    Failed,
    Cancelled,
}

impl SpaceDirectoryHandle {
    /// Aggregate notification counts, room counts, and space-wide modes across every joined space.
    pub async fn space_notification_states(&self) -> Result<Vec<SpaceNotificationState>> {
        self.runtime.space_notification_states().await
    }

    /// Apply a notification mode across every joined ordinary descendant room of a joined space.
    pub async fn set_space_notification_setting(
        &self,
        space_id: &str,
        setting: RoomNotificationModeSetting,
    ) -> Result<SpaceNotificationUpdateResult> {
        self.set_space_notification_setting_with_policy(
            space_id,
            setting,
            BulkApplyPolicy::default(),
        )
        .await
    }

    async fn set_space_notification_setting_with_policy(
        &self,
        space_id: &str,
        setting: RoomNotificationModeSetting,
        policy: BulkApplyPolicy,
    ) -> Result<SpaceNotificationUpdateResult> {
        self.runtime.check_rail_generation(None)?;
        let requested_space_id = parse_space_id(space_id)?;
        let session = self.session();
        let parsed_space_id = resolve_canonical_joined_space(&session, &requested_space_id)?;

        let (op_id, op_token, _op_guard) = self.register_space_notification_op(&parsed_space_id);

        let _write_guard = tokio::select! {
            biased;
            () = op_token.cancelled() => {
                return Ok(SpaceNotificationUpdateResult {
                    client_id: self.client_id().to_owned(),
                    space_id: parsed_space_id.to_string(),
                    mode: setting,
                    total_rooms: 0,
                    updated_rooms: 0,
                    unchanged_rooms: 0,
                    failed_rooms: 0,
                    cancelled: true,
                });
            }
            guard = self.runtime.space_notification_write_lock.lock() => guard,
        };

        let target_rooms = self
            .runtime
            .descendant_joined_rooms(parsed_space_id.as_str())
            .await?;
        if target_rooms.is_empty() {
            return Ok(SpaceNotificationUpdateResult {
                client_id: self.client_id().to_owned(),
                space_id: parsed_space_id.to_string(),
                mode: setting,
                total_rooms: 0,
                updated_rooms: 0,
                unchanged_rooms: 0,
                failed_rooms: 0,
                cancelled: false,
            });
        }

        let notification_settings = self.runtime.space_notification_settings().await?;
        let target_mode = crate::notifications::notification_mode_from_setting(setting);
        let total_rooms = u32::try_from(target_rooms.len()).unwrap_or(u32::MAX);
        let mut updated_rooms = 0u32;
        let mut unchanged_rooms = 0u32;
        let mut failed_rooms = 0u32;
        let mut cancelled = false;
        let mut adaptive_pacing = Duration::ZERO;
        let mut last_progress_emit: Option<Instant> = None;

        for room_id_str in &target_rooms {
            if op_token.is_cancelled() {
                cancelled = true;
                break;
            }

            let Ok(room_id) = OwnedRoomId::try_from(room_id_str.as_str()) else {
                unchanged_rooms += 1;
                continue;
            };
            let Some(room) = session.known_room(&room_id).filter(|room| {
                room.state() == RoomState::Joined && !session.is_hidden_vault_room(room.room_id())
            }) else {
                unchanged_rooms += 1;
                continue;
            };

            if notification_settings
                .get_user_defined_room_notification_mode(&room_id)
                .await
                == target_mode
            {
                unchanged_rooms += 1;
            } else {
                if !adaptive_pacing.is_zero()
                    && sleep_cancel_aware(&op_token, adaptive_pacing).await
                {
                    cancelled = true;
                    break;
                }

                match apply_room_notification_with_retries(
                    self.client_id(),
                    &parsed_space_id,
                    &room,
                    &notification_settings,
                    target_mode,
                    &op_token,
                    &mut adaptive_pacing,
                    policy,
                )
                .await
                {
                    RoomWriteOutcome::Updated => updated_rooms += 1,
                    RoomWriteOutcome::Unchanged => unchanged_rooms += 1,
                    RoomWriteOutcome::Failed => failed_rooms += 1,
                    RoomWriteOutcome::Cancelled => {
                        cancelled = true;
                        break;
                    }
                }
            }

            let completed_rooms = updated_rooms + unchanged_rooms + failed_rooms;
            let should_emit =
                last_progress_emit.is_none_or(|last| last.elapsed() >= policy.progress_interval);
            if should_emit && completed_rooms < total_rooms && !self.runtime.retired.is_cancelled()
            {
                last_progress_emit = Some(Instant::now());
                self.runtime
                    .emit_event(AppEvent::SpaceNotificationUpdateProgress {
                        client_id: self.client_id().to_owned(),
                        space_id: parsed_space_id.to_string(),
                        operation_id: op_id,
                        mode: setting,
                        total_rooms,
                        completed_rooms,
                        failed_rooms,
                        done: false,
                    });
            }
        }

        if !self.runtime.retired.is_cancelled() {
            self.runtime.refresh_space_rail_notifications().await;
        }
        if !self.runtime.retired.is_cancelled() {
            let completed_rooms = updated_rooms + unchanged_rooms + failed_rooms;
            if total_rooms > 0 {
                self.runtime
                    .emit_event(AppEvent::SpaceNotificationUpdateProgress {
                        client_id: self.client_id().to_owned(),
                        space_id: parsed_space_id.to_string(),
                        operation_id: op_id,
                        mode: setting,
                        total_rooms,
                        completed_rooms,
                        failed_rooms,
                        done: true,
                    });
            }
        }

        Ok(SpaceNotificationUpdateResult {
            client_id: self.client_id().to_owned(),
            space_id: parsed_space_id.to_string(),
            mode: setting,
            total_rooms,
            updated_rooms,
            unchanged_rooms,
            failed_rooms,
            cancelled,
        })
    }

    fn register_space_notification_op(
        &self,
        space_id: &OwnedRoomId,
    ) -> (u64, CancellationToken, SpaceNotificationOpGuard) {
        let op_id = self
            .runtime
            .next_space_notification_op_id
            .fetch_add(1, Ordering::Relaxed)
            + 1;
        let op_token = self.runtime.retired.child_token();
        {
            let mut ops = self.runtime.space_notification_ops.lock();
            if let Some((_, previous)) = ops.insert(space_id.clone(), (op_id, op_token.clone())) {
                previous.cancel();
            }
        }
        let guard = SpaceNotificationOpGuard {
            runtime: Arc::clone(&self.runtime),
            space_id: space_id.clone(),
            op_id,
        };
        (op_id, op_token, guard)
    }
}

fn parse_space_id(space_id: &str) -> Result<OwnedRoomId> {
    space_id
        .parse()
        .map_err(|_| CoreError::InvalidInput(format!("Invalid space ID: {space_id}")))
}

fn resolve_canonical_joined_space(
    session: &ClientSession,
    space_id: &RoomId,
) -> Result<OwnedRoomId> {
    let mut current = space_id.to_owned();
    let mut seen = HashSet::new();
    loop {
        if session.is_hidden_vault_room(&current) {
            return Err(CoreError::RoomNotFound(space_id.to_string()));
        }
        let room = session
            .known_room(&current)
            .ok_or_else(|| CoreError::RoomNotFound(space_id.to_string()))?;
        if room.state() != RoomState::Joined || !room.is_space() {
            return Err(CoreError::RoomNotFound(space_id.to_string()));
        }
        if let Some(successor) = room.successor_room()
            && seen.insert(current.clone())
            && !session.is_hidden_vault_room(&successor.room_id)
            && session
                .known_room(&successor.room_id)
                .is_some_and(|next| next.state() == RoomState::Joined && next.is_space())
        {
            current = successor.room_id;
            continue;
        }
        return Ok(current);
    }
}

async fn sleep_cancel_aware(op_token: &CancellationToken, duration: Duration) -> bool {
    tokio::select! {
        biased;
        () = op_token.cancelled() => true,
        () = tokio::time::sleep(duration) => false,
    }
}

async fn apply_single_room_write(
    notification_settings: &NotificationSettings,
    room_id: &RoomId,
    target_mode: Option<RoomNotificationMode>,
) -> std::result::Result<(), NotificationSettingsError> {
    match target_mode {
        Some(mode) => {
            notification_settings
                .set_room_notification_mode(room_id, mode)
                .await
        }
        None => {
            notification_settings
                .delete_user_defined_room_rules(room_id)
                .await
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal bulk-write retry helper carries explicit cancellation, pacing, and logging context"
)]
async fn apply_with_retries<F, Fut>(
    client_id: &str,
    space_id: &RoomId,
    room_id: &RoomId,
    target_mode: Option<RoomNotificationMode>,
    op_token: &CancellationToken,
    adaptive_pacing: &mut Duration,
    policy: BulkApplyPolicy,
    mut write_fn: F,
) -> RoomWriteOutcome
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = std::result::Result<(), NotificationSettingsError>>,
{
    let mut attempt = 0usize;
    loop {
        if op_token.is_cancelled() {
            return RoomWriteOutcome::Cancelled;
        }
        let outcome = tokio::select! {
            biased;
            () = op_token.cancelled() => return RoomWriteOutcome::Cancelled,
            res = write_fn() => res,
        };
        match outcome {
            Ok(()) => return RoomWriteOutcome::Updated,
            Err(NotificationSettingsError::RuleNotFound(_)) if target_mode.is_none() => {
                return RoomWriteOutcome::Unchanged;
            }
            Err(
                err @ (NotificationSettingsError::UnableToAddPushRule
                | NotificationSettingsError::UnableToRemovePushRule),
            ) => {
                *adaptive_pacing = policy.adaptive_pacing;
                if let Some(&delay) = policy.retry_delays.get(attempt) {
                    attempt += 1;
                    tracing::debug!(
                        client_id,
                        %space_id,
                        %room_id,
                        attempt,
                        delay_ms = delay.as_millis() as u64,
                        %err,
                        "Retrying room notification update during space bulk apply"
                    );
                    if sleep_cancel_aware(op_token, delay).await {
                        return RoomWriteOutcome::Cancelled;
                    }
                } else {
                    tracing::warn!(
                        client_id,
                        %space_id,
                        %room_id,
                        %err,
                        "Exhausted retries updating room notification setting for space"
                    );
                    return RoomWriteOutcome::Failed;
                }
            }
            Err(err) => {
                tracing::warn!(
                    client_id,
                    %space_id,
                    %room_id,
                    %err,
                    "Failed updating room notification setting for space"
                );
                return RoomWriteOutcome::Failed;
            }
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal bulk-write retry helper carries explicit cancellation, pacing, and logging context"
)]
async fn apply_room_notification_with_retries(
    client_id: &str,
    space_id: &RoomId,
    room: &matrix_sdk::Room,
    notification_settings: &NotificationSettings,
    target_mode: Option<RoomNotificationMode>,
    op_token: &CancellationToken,
    adaptive_pacing: &mut Duration,
    policy: BulkApplyPolicy,
) -> RoomWriteOutcome {
    let room_id = room.room_id();
    let outcome = apply_with_retries(
        client_id,
        space_id,
        room_id,
        target_mode,
        op_token,
        adaptive_pacing,
        policy,
        || apply_single_room_write(notification_settings, room_id, target_mode),
    )
    .await;
    match outcome {
        RoomWriteOutcome::Updated => match target_mode {
            Some(mode) => room.update_cached_user_defined_notification_mode(mode),
            None => room.clear_user_defined_notification_mode(),
        },
        RoomWriteOutcome::Unchanged if target_mode.is_none() => {
            room.clear_user_defined_notification_mode();
        }
        RoomWriteOutcome::Unchanged | RoomWriteOutcome::Failed | RoomWriteOutcome::Cancelled => {}
    }
    outcome
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use matrix_sdk::{
        NotificationSettingsError,
        notification_settings::RoomNotificationMode,
        ruma::{
            RoomId, RoomVersionId,
            events::{AnyGlobalAccountDataEvent, AnySyncStateEvent},
            room_id,
            serde::Raw,
        },
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use serde_json::json;
    use tokio::sync::{Mutex as AsyncMutex, Notify};
    use tokio_util::sync::CancellationToken;
    use tungstn_ipc_types::{
        RoomNotificationModeSetting, SpaceNotificationMode, SpaceNotificationSummary,
    };
    use wiremock::{
        Mock, Request, Respond, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use super::{BulkApplyPolicy, RoomWriteOutcome, apply_with_retries};
    use crate::{
        client::{ClientRuntime, ClientSession, SpaceDirectoryHandle},
        error::CoreError,
        event_bus::{AppEvent, EventBus},
    };

    fn fast_policy() -> BulkApplyPolicy {
        BulkApplyPolicy {
            retry_delays: [Duration::from_millis(20), Duration::from_millis(40)],
            adaptive_pacing: Duration::from_millis(25),
            progress_interval: Duration::from_millis(15),
        }
    }

    async fn setup_space_fixture(
        space_id: &RoomId,
        child_room_ids: &[&RoomId],
        push_rules_override: Option<serde_json::Value>,
    ) -> (
        MatrixMockServer,
        SpaceDirectoryHandle,
        Arc<ClientRuntime>,
        Arc<EventBus>,
    ) {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("mock user id").to_owned();
        let factory = EventFactory::new().sender(&user_id).room(space_id);

        let mut space_builder = JoinedRoomBuilder::new(space_id).add_state_event(
            factory
                .create(&user_id, RoomVersionId::V10)
                .with_space_type(),
        );
        for (idx, child_id) in child_room_ids.iter().enumerate() {
            let child_ev: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
                "type": "m.space.child",
                "state_key": child_id.as_str(),
                "sender": user_id,
                "event_id": format!("$child-{idx}"),
                "origin_server_ts": 10 + idx as u64,
                "content": { "via": ["example.org"] }
            }))
            .expect("valid child event");
            space_builder = space_builder.add_state_event(child_ev);
        }
        server.sync_room(&client, space_builder).await;

        for child_id in child_room_ids {
            server.sync_joined_room(&client, *child_id).await;
        }

        if let Some(global_rules) = push_rules_override {
            let push_rules: Raw<AnyGlobalAccountDataEvent> = serde_json::from_value(json!({
                "type": "m.push_rules",
                "content": { "global": global_rules }
            }))
            .expect("valid m.push_rules");
            server
                .mock_sync()
                .ok_and_run(&client, move |builder| {
                    builder.add_global_account_data(push_rules);
                })
                .await;
        }

        let events = Arc::new(EventBus::new());
        let session = Arc::new(ClientSession::new("client-1".to_owned(), client, None));
        let runtime = Arc::new(ClientRuntime::new(session, events.clone()));
        let handle = SpaceDirectoryHandle::new(runtime.clone(), Arc::new(AsyncMutex::new(())));
        (server, handle, runtime, events)
    }

    async fn pushrule_requests(server: &MatrixMockServer) -> Vec<(String, String)> {
        server
            .received_requests()
            .await
            .expect("recorded requests")
            .into_iter()
            .filter(|req| req.url.path().contains("/pushrules/"))
            .map(|req| (req.method.as_str().to_owned(), req.url.path().to_owned()))
            .collect()
    }

    #[tokio::test]
    async fn diff_only_skipping_and_default_reset_issue_exact_http_requests() {
        let space_id = room_id!("!bulk-space:example.org");
        let r_muted = room_id!("!room-muted:example.org");
        let r_notify = room_id!("!room-notify:example.org");
        let r_default = room_id!("!room-default:example.org");

        let (server, handle, runtime, events) = setup_space_fixture(
            space_id,
            &[r_muted, r_notify, r_default],
            Some(json!({
                "override": [
                    {
                        "rule_id": r_muted.as_str(),
                        "default": false,
                        "enabled": true,
                        "conditions": [
                            {
                                "kind": "event_match",
                                "key": "room_id",
                                "pattern": r_muted.as_str()
                            }
                        ],
                        "actions": []
                    }
                ],
                "room": [
                    {
                        "rule_id": r_notify.as_str(),
                        "default": false,
                        "enabled": true,
                        "actions": ["notify"]
                    }
                ],
                "content": [],
                "sender": [],
                "underride": []
            })),
        )
        .await;

        Mock::given(method("PUT"))
            .and(path_regex(r"/pushrules/global/"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(path_regex(r"/pushrules/global/"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&server)
            .await;

        let mut rx = events.subscribe();

        // 1. Mute space: r_muted is already muted (0 HTTP), r_notify needs PUT override + DELETE room,
        // r_default needs PUT override.
        let result = handle
            .set_space_notification_setting_with_policy(
                space_id.as_str(),
                RoomNotificationModeSetting::DontNotify,
                fast_policy(),
            )
            .await
            .expect("mute space succeeds");
        assert_eq!(result.total_rooms, 3);
        assert_eq!(result.updated_rooms, 2);
        assert_eq!(result.unchanged_rooms, 1);
        assert_eq!(result.failed_rooms, 0);
        assert!(!result.cancelled);

        let requests = pushrule_requests(&server).await;
        let put_count = requests.iter().filter(|(m, _)| m == "PUT").count();
        let delete_count = requests.iter().filter(|(m, _)| m == "DELETE").count();
        assert_eq!(
            put_count, 2,
            "only non-muted rooms should receive PUT: {requests:?}"
        );
        assert_eq!(
            delete_count, 1,
            "only r_notify had a prior room rule to DELETE: {requests:?}"
        );
        assert!(
            requests
                .iter()
                .all(|(_, path)| !path.contains("room-muted")),
            "already-muted room must receive zero HTTP requests: {requests:?}"
        );

        // Immediate flush updated SpaceRailBadges before returning, and emitted final done=true progress.
        let snapshot = handle
            .space_rail_snapshot()
            .await
            .expect("space rail snapshot");
        assert_eq!(
            snapshot
                .badge_snapshot
                .badges
                .space_notifications
                .get(space_id.as_str()),
            Some(&SpaceNotificationSummary {
                mode: SpaceNotificationMode::Muted,
                joined_room_count: 3,
                all_default: false,
            })
        );

        let mut progress_events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let AppEvent::SpaceNotificationUpdateProgress {
                operation_id,
                completed_rooms,
                total_rooms,
                done,
                ..
            } = ev
            {
                progress_events.push((operation_id, completed_rooms, total_rooms, done));
            }
        }
        assert!(
            progress_events
                .last()
                .is_some_and(|&(_, completed, total, done)| completed == 3 && total == 3 && done),
            "expected final done=true progress event: {progress_events:?}"
        );

        // 2. Re-applying DontNotify immediately issues zero additional HTTP requests.
        let before_count = pushrule_requests(&server).await.len();
        let repeat = handle
            .set_space_notification_setting_with_policy(
                space_id.as_str(),
                RoomNotificationModeSetting::DontNotify,
                fast_policy(),
            )
            .await
            .expect("repeat mute succeeds");
        assert_eq!(repeat.updated_rooms, 0);
        assert_eq!(repeat.unchanged_rooms, 3);
        assert_eq!(pushrule_requests(&server).await.len(), before_count);

        // 3. Resetting to Default deletes all 3 user-defined override rules and restores all_default=true.
        let reset = handle
            .set_space_notification_setting_with_policy(
                space_id.as_str(),
                RoomNotificationModeSetting::Default,
                fast_policy(),
            )
            .await
            .expect("reset to default succeeds");
        assert_eq!(reset.total_rooms, 3);
        assert_eq!(reset.updated_rooms, 3);
        assert_eq!(reset.unchanged_rooms, 0);
        assert_eq!(reset.failed_rooms, 0);
        let after_reset = pushrule_requests(&server).await;
        assert_eq!(
            after_reset[before_count..]
                .iter()
                .filter(|(m, _)| m == "DELETE")
                .count(),
            3
        );
        let post_reset_snapshot = handle
            .space_rail_snapshot()
            .await
            .expect("post-reset snapshot");
        assert_eq!(
            post_reset_snapshot
                .badge_snapshot
                .badges
                .space_notifications
                .get(space_id.as_str())
                .map(|s| s.all_default),
            Some(true)
        );

        let _ = runtime.take_and_close_space_service().await;
    }

    #[tokio::test]
    async fn retryable_error_triggers_backoff_and_adaptive_pacing_then_succeeds() {
        let space_id = room_id!("!retry-space:example.org");
        let r1 = room_id!("!retry-room-1:example.org");
        let r2 = room_id!("!retry-room-2:example.org");
        let (server, handle, runtime, _events) =
            setup_space_fixture(space_id, &[r1, r2], None).await;

        struct FailFirstResponder {
            r1_attempts: Arc<AtomicUsize>,
        }
        impl Respond for FailFirstResponder {
            fn respond(&self, request: &Request) -> ResponseTemplate {
                if request.url.path().contains("retry-room-1") {
                    let prev = self.r1_attempts.fetch_add(1, Ordering::SeqCst);
                    if prev == 0 {
                        // 403 skips matrix-sdk's internal short_retry and maps to UnableToAddPushRule.
                        return ResponseTemplate::new(403).set_body_json(json!({
                            "errcode": "M_FORBIDDEN",
                            "error": "transient failure"
                        }));
                    }
                }
                ResponseTemplate::new(200).set_body_json(json!({}))
            }
        }

        let r1_attempts = Arc::new(AtomicUsize::new(0));
        Mock::given(method("PUT"))
            .and(path_regex(r"/pushrules/global/"))
            .respond_with(FailFirstResponder {
                r1_attempts: r1_attempts.clone(),
            })
            .mount(&server)
            .await;

        let policy = fast_policy();
        let started = Instant::now();
        let result = handle
            .set_space_notification_setting_with_policy(
                space_id.as_str(),
                RoomNotificationModeSetting::MentionsOnly,
                policy,
            )
            .await
            .expect("retryable update succeeds");

        assert_eq!(r1_attempts.load(Ordering::SeqCst), 2);
        assert_eq!(result.updated_rooms, 2);
        assert_eq!(result.failed_rooms, 0);
        assert!(!result.cancelled);
        // Should have waited at least retry_delays[0] (20ms) + adaptive_pacing for r2 (25ms).
        assert!(
            started.elapsed() >= policy.retry_delays[0] + policy.adaptive_pacing,
            "expected backoff + adaptive pacing delay, elapsed={:?}",
            started.elapsed()
        );

        let _ = runtime.take_and_close_space_service().await;
    }

    #[tokio::test]
    async fn partial_failure_exhausts_retries_and_continues_remaining_rooms() {
        let space_id = room_id!("!partial-space:example.org");
        let r_bad = room_id!("!partial-room-a-fail:example.org");
        let r_ok = room_id!("!partial-room-b-ok:example.org");
        let (server, handle, runtime, _events) =
            setup_space_fixture(space_id, &[r_bad, r_ok], None).await;

        let bad_attempts = Arc::new(AtomicUsize::new(0));
        struct PartialFailResponder(Arc<AtomicUsize>);
        impl Respond for PartialFailResponder {
            fn respond(&self, request: &Request) -> ResponseTemplate {
                if request.url.path().contains("partial-room-a-fail") {
                    self.0.fetch_add(1, Ordering::SeqCst);
                    return ResponseTemplate::new(403).set_body_json(json!({
                        "errcode": "M_FORBIDDEN",
                        "error": "permanent failure"
                    }));
                }
                ResponseTemplate::new(200).set_body_json(json!({}))
            }
        }

        Mock::given(method("PUT"))
            .and(path_regex(r"/pushrules/global/"))
            .respond_with(PartialFailResponder(bad_attempts.clone()))
            .mount(&server)
            .await;

        let result = handle
            .set_space_notification_setting_with_policy(
                space_id.as_str(),
                RoomNotificationModeSetting::DontNotify,
                fast_policy(),
            )
            .await
            .expect("partial failure returns result");

        // 1 initial attempt + 2 retries = 3 attempts on failing room.
        assert_eq!(bad_attempts.load(Ordering::SeqCst), 3);
        assert_eq!(result.total_rooms, 2);
        assert_eq!(result.updated_rooms, 1);
        assert_eq!(result.failed_rooms, 1);
        assert!(!result.cancelled);

        let _ = runtime.take_and_close_space_service().await;
    }

    #[tokio::test]
    async fn superseding_operation_cancels_in_flight_op_and_completes_with_higher_operation_id() {
        let space_id = room_id!("!cancel-space:example.org");
        let r1 = room_id!("!cancel-room-1:example.org");
        let r2 = room_id!("!cancel-room-2:example.org");
        let (server, handle, runtime, events) =
            setup_space_fixture(space_id, &[r1, r2], None).await;

        let first_started = Arc::new(Notify::new());
        let first_started_clone = first_started.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        Mock::given(method("PUT"))
            .and(path_regex(r"/pushrules/global/"))
            .respond_with(move |_req: &Request| {
                let idx = calls.fetch_add(1, Ordering::SeqCst);
                if idx == 0 {
                    first_started_clone.notify_one();
                    return ResponseTemplate::new(200)
                        .set_delay(Duration::from_millis(250))
                        .set_body_json(json!({}));
                }
                ResponseTemplate::new(200).set_body_json(json!({}))
            })
            .mount(&server)
            .await;

        let mut rx = events.subscribe();
        let handle1 = handle.clone();
        let sid1 = space_id.to_string();
        let op1 = tokio::spawn(async move {
            handle1
                .set_space_notification_setting_with_policy(
                    &sid1,
                    RoomNotificationModeSetting::DontNotify,
                    fast_policy(),
                )
                .await
        });

        tokio::time::timeout(Duration::from_secs(2), first_started.notified())
            .await
            .expect("op1 should start first HTTP request");

        let op2_result = handle
            .set_space_notification_setting_with_policy(
                space_id.as_str(),
                RoomNotificationModeSetting::MentionsOnly,
                fast_policy(),
            )
            .await
            .expect("op2 completes");
        let op1_result = op1
            .await
            .expect("op1 task joined")
            .expect("op1 returns cancelled result");

        assert!(op1_result.cancelled);
        assert!(!op2_result.cancelled);
        assert_eq!(op2_result.updated_rooms, 2);

        let mut done_ops = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let AppEvent::SpaceNotificationUpdateProgress {
                operation_id,
                mode,
                done: true,
                ..
            } = ev
            {
                done_ops.push((operation_id, mode));
            }
        }
        assert!(
            done_ops.len() >= 2,
            "expected done events for both ops: {done_ops:?}"
        );
        assert!(
            done_ops.iter().any(
                |&(id, mode)| mode == RoomNotificationModeSetting::MentionsOnly
                    && done_ops.iter().any(|&(prev_id, prev_mode)| prev_mode
                        == RoomNotificationModeSetting::DontNotify
                        && id > prev_id)
            ),
            "op2 operation_id must be strictly greater than op1: {done_ops:?}"
        );

        let _ = runtime.take_and_close_space_service().await;
    }

    #[tokio::test]
    async fn runtime_retirement_aborts_in_flight_bulk_update_and_suppresses_events() {
        let space_id = room_id!("!retire-space:example.org");
        let r1 = room_id!("!retire-room-1:example.org");
        let (server, handle, runtime, events) = setup_space_fixture(space_id, &[r1], None).await;

        let started = Arc::new(Notify::new());
        let started_clone = started.clone();
        Mock::given(method("PUT"))
            .and(path_regex(r"/pushrules/global/"))
            .respond_with(move |_req: &Request| {
                started_clone.notify_one();
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_secs(5))
                    .set_body_json(json!({}))
            })
            .mount(&server)
            .await;

        let mut rx = events.subscribe();
        let handle_task = handle.clone();
        let sid = space_id.to_string();
        let task = tokio::spawn(async move {
            handle_task
                .set_space_notification_setting_with_policy(
                    &sid,
                    RoomNotificationModeSetting::DontNotify,
                    fast_policy(),
                )
                .await
        });

        tokio::time::timeout(Duration::from_secs(2), started.notified())
            .await
            .expect("HTTP request started");

        drop(runtime.retire_observers());

        let result = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("retirement aborts in-flight update promptly")
            .expect("task joined")
            .expect("returns cancelled result");
        assert!(result.cancelled);
        assert_eq!(result.updated_rooms, 0);

        while let Ok(ev) = rx.try_recv() {
            assert!(
                !matches!(ev, AppEvent::SpaceNotificationUpdateProgress { .. }),
                "retired runtime must not emit progress events: {ev:?}"
            );
        }

        // Subsequent calls on retired runtime fail closed.
        assert!(
            handle
                .set_space_notification_setting(
                    space_id.as_str(),
                    RoomNotificationModeSetting::DontNotify,
                )
                .await
                .is_err()
        );
        let _ = runtime.take_and_close_space_service().await;
    }

    #[tokio::test]
    async fn validation_rejects_invalid_non_space_empty_and_hidden_vault_targets() {
        let space_id = room_id!("!empty-space:example.org");
        let ordinary_id = room_id!("!not-a-space:example.org");
        let (_server, handle, runtime, _events) =
            setup_space_fixture(space_id, &[ordinary_id], None).await;

        // Invalid space ID -> InvalidInput.
        let invalid = handle
            .set_space_notification_setting(
                "not-a-room-id",
                RoomNotificationModeSetting::DontNotify,
            )
            .await
            .expect_err("invalid space id fails");
        assert!(matches!(invalid, CoreError::InvalidInput(_)));

        // Non-space room -> RoomNotFound.
        let non_space = handle
            .set_space_notification_setting(
                ordinary_id.as_str(),
                RoomNotificationModeSetting::DontNotify,
            )
            .await
            .expect_err("ordinary room fails");
        assert!(matches!(non_space, CoreError::RoomNotFound(_)));

        // Hidden vault space -> RoomNotFound.
        runtime.session().add_hidden_vault_room(space_id.to_owned());
        let hidden_err = handle
            .set_space_notification_setting(
                space_id.as_str(),
                RoomNotificationModeSetting::DontNotify,
            )
            .await
            .expect_err("hidden vault space fails");
        assert!(matches!(hidden_err, CoreError::RoomNotFound(_)));

        // Empty space -> 0 rooms, no progress event.
        let empty_space = room_id!("!truly-empty:example.org");
        let (_s2, empty_handle, rt2, ev2) = setup_space_fixture(empty_space, &[], None).await;
        let mut rx2 = ev2.subscribe();
        let empty_res = empty_handle
            .set_space_notification_setting(
                empty_space.as_str(),
                RoomNotificationModeSetting::DontNotify,
            )
            .await
            .expect("empty space succeeds");
        assert_eq!(empty_res.total_rooms, 0);
        assert!(!empty_res.cancelled);
        while let Ok(ev) = rx2.try_recv() {
            assert!(!matches!(
                ev,
                AppEvent::SpaceNotificationUpdateProgress { .. }
            ));
        }

        let _ = runtime.take_and_close_space_service().await;
        let _ = rt2.take_and_close_space_service().await;
    }

    #[tokio::test]
    async fn rule_not_found_on_default_is_idempotent_and_non_retryable_errors_fail_immediately() {
        let space_id = room_id!("!helper-space:example.org");
        let target_room = room_id!("!helper-room:example.org");
        let token = CancellationToken::new();
        let mut pacing = Duration::ZERO;
        let attempts = AtomicUsize::new(0);

        let outcome = apply_with_retries(
            "client-1",
            space_id,
            target_room,
            None,
            &token,
            &mut pacing,
            fast_policy(),
            || {
                attempts.fetch_add(1, Ordering::SeqCst);
                async {
                    Err(NotificationSettingsError::RuleNotFound(
                        target_room.to_string(),
                    ))
                }
            },
        )
        .await;
        assert!(matches!(outcome, RoomWriteOutcome::Unchanged));
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert!(pacing.is_zero());

        let non_retry_attempts = AtomicUsize::new(0);
        let outcome = apply_with_retries(
            "client-1",
            space_id,
            target_room,
            Some(RoomNotificationMode::Mute),
            &token,
            &mut pacing,
            fast_policy(),
            || {
                non_retry_attempts.fetch_add(1, Ordering::SeqCst);
                async { Err(NotificationSettingsError::InvalidParameter("bad".into())) }
            },
        )
        .await;
        assert!(matches!(outcome, RoomWriteOutcome::Failed));
        assert_eq!(non_retry_attempts.load(Ordering::SeqCst), 1);
        assert!(pacing.is_zero());
    }

    #[tokio::test]
    async fn progress_events_throttle_intermediate_frames_and_always_emit_final_done() {
        let space_id = room_id!("!throttle-space:example.org");
        let r1 = room_id!("!throttle-room-1:example.org");
        let r2 = room_id!("!throttle-room-2:example.org");
        let r3 = room_id!("!throttle-room-3:example.org");
        let r4 = room_id!("!throttle-room-4:example.org");
        let (server, handle, runtime, events) =
            setup_space_fixture(space_id, &[r1, r2, r3, r4], None).await;

        Mock::given(method("PUT"))
            .and(path_regex(r"/pushrules/global/"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&server)
            .await;

        let mut rx = events.subscribe();
        let policy = BulkApplyPolicy {
            retry_delays: [Duration::from_millis(10), Duration::from_millis(20)],
            adaptive_pacing: Duration::from_millis(10),
            progress_interval: Duration::from_secs(5),
        };
        let result = handle
            .set_space_notification_setting_with_policy(
                space_id.as_str(),
                RoomNotificationModeSetting::DontNotify,
                policy,
            )
            .await
            .expect("bulk update succeeds");
        assert_eq!(result.updated_rooms, 4);

        let mut progress = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let AppEvent::SpaceNotificationUpdateProgress {
                operation_id,
                completed_rooms,
                total_rooms,
                done,
                ..
            } = ev
            {
                progress.push((operation_id, completed_rooms, total_rooms, done));
            }
        }
        // With a 5s throttle interval across 4 fast rooms, intermediate frames collapse to at most 1
        // (initial room 1) plus the final done=true frame for room 4.
        assert_eq!(
            progress.len(),
            2,
            "expected throttled progress frames: {progress:?}"
        );
        assert_eq!(
            progress[0].0, progress[1].0,
            "same operation_id across frames"
        );
        assert_eq!(progress[0].1, 1);
        assert!(!progress[0].3);
        assert_eq!(progress[1].1, 4);
        assert_eq!(progress[1].2, 4);
        assert!(progress[1].3);

        let _ = runtime.take_and_close_space_service().await;
    }
}
