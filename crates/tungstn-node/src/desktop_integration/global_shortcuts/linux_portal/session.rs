use std::collections::HashSet;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use ashpd::desktop::global_shortcuts::{Activated, Deactivated, ShortcutsChanged};
use futures_util::StreamExt;
use tokio::sync::mpsc;
use tungstn_core::event_bus::{GlobalShortcutAction, GlobalShortcutsPortalState};
use zbus::Connection;

use super::super::runtime::{GlobalShortcutCancellation, ReloadSignal, recv_reload_signal};
use super::super::{activation_ids, emit_shortcut_action};
use super::bindings::{
    active_portal_command_id, active_session_shortcut_ids, bind_on_explicit_apply,
    new_shortcuts_for_ids, portal_can_configure, session_binding_command_ids,
    session_binding_command_ids_with_preferred_triggers, status_from_bindings, status_state,
    with_pending_apply,
};
use super::configuration::{
    PortalConfigurationPlan, plan_configuration, project_replacement_result,
};
use super::mouse_backend::{LinuxMouseShortcutBackend, LinuxMouseShortcutBackendStatus};
use super::portal::{
    RawGlobalShortcutsPortal, bind_shortcuts_in_replacement_session, deserialize_session_signal,
    register_portal_host_app,
};
use crate::desktop_integration::shortcut_config::ShortcutCommand;
use crate::state::AppState;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum SessionExit {
    ShutdownRequested,
    ReloadRequested,
    Ended,
}

pub(super) async fn run_portal_session(
    state: Arc<AppState>,
    commands: Vec<ShortcutCommand>,
    cancellation: GlobalShortcutCancellation,
) -> anyhow::Result<SessionExit> {
    let controller = state.global_shortcuts();
    if cancellation.is_cancelled() {
        return Ok(SessionExit::ShutdownRequested);
    }
    let connection = tokio::select! {
        biased;
        () = cancellation.cancelled() => return Ok(SessionExit::ShutdownRequested),
        result = Connection::session() => result?,
    };
    tokio::select! {
        biased;
        () = cancellation.cancelled() => return Ok(SessionExit::ShutdownRequested),
        () = register_portal_host_app(&connection) => {}
    }

    let portal_result = tokio::select! {
        biased;
        () = cancellation.cancelled() => return Ok(SessionExit::ShutdownRequested),
        result = RawGlobalShortcutsPortal::new(connection) => result,
    };
    let portal = match portal_result {
        Ok(portal) => portal,
        Err(error) => {
            controller.publish_status(status_from_bindings(
                GlobalShortcutsPortalState::Unavailable,
                Some(format!("XDG Desktop Portal is unavailable: {error}")),
                None,
                false,
                &commands,
                &[],
                &LinuxMouseShortcutBackendStatus::default(),
            ));
            anyhow::bail!("XDG Desktop Portal is unavailable: {error}");
        }
    };
    let version = portal.version();
    if version == 0 {
        controller.publish_status(status_from_bindings(
            GlobalShortcutsPortalState::Unsupported,
            Some("The desktop portal does not expose GlobalShortcuts.".to_owned()),
            Some(version),
            false,
            &commands,
            &[],
            &LinuxMouseShortcutBackendStatus::default(),
        ));
        anyhow::bail!("GlobalShortcuts portal interface is unavailable");
    }

    let mut session = portal.create_session().await?;
    if cancellation.is_cancelled() {
        if let Err(error) = session.close().await {
            tracing::debug!(%error, "Failed to close XDG GlobalShortcuts session");
        }
        return Ok(SessionExit::ShutdownRequested);
    }
    let mut native_record_tx = None;
    let mut native_mouse_backend =
        LinuxMouseShortcutBackend::start(state.clone(), &commands, &mut native_record_tx);
    controller.set_record_sender(native_record_tx);
    let session_run = async {
        let (configure_tx, mut configure_rx) = mpsc::channel(4);
        let can_configure = portal_can_configure(version);
        let bind_on_explicit_apply = bind_on_explicit_apply(version);
        controller.set_configure_sender(Some(configure_tx));
        let mut reload_rx = controller
            .subscribe_reload()
            .expect("global shortcut reload channel should be installed before session starts");

        let mut current_shortcuts = portal.list_shortcuts(&session).await?.shortcuts;

        let pending_binding_shortcut_ids = if bind_on_explicit_apply {
            session_binding_command_ids_with_preferred_triggers(&commands, &current_shortcuts)
        } else {
            let listed_shortcut_ids = current_shortcuts
                .iter()
                .map(|shortcut| shortcut.id().to_owned())
                .collect::<HashSet<_>>();
            session_binding_command_ids(&commands, &listed_shortcut_ids)
        };
        if !bind_on_explicit_apply
            && let Some(binding_shortcut_ids) = pending_binding_shortcut_ids.as_deref()
        {
            let new_shortcuts = new_shortcuts_for_ids(&commands, binding_shortcut_ids);
            let bind_result = portal
                .bind_shortcuts(&session, &new_shortcuts)
                .await
                .map(|bound| bound.shortcuts);
            let (shortcuts, message) = match bind_result {
                Ok(shortcuts) => (shortcuts, None),
                Err(error) => (
                    current_shortcuts,
                    Some(format!(
                        "Global shortcut binding request did not complete: {error}"
                    )),
                ),
            };
            current_shortcuts = shortcuts;
            controller.publish_status(status_from_bindings(
                status_state(&commands, &current_shortcuts, &native_mouse_backend.status),
                message,
                Some(version),
                can_configure,
                &commands,
                &current_shortcuts,
                &native_mouse_backend.status,
            ));
        } else if bind_on_explicit_apply && pending_binding_shortcut_ids.is_some() {
            controller.publish_status(with_pending_apply(
                status_from_bindings(
                    GlobalShortcutsPortalState::NeedsSetup,
                    Some(
                        "System shortcut changes are pending. Apply the shortcut request to update desktop assignments."
                            .to_owned(),
                    ),
                    Some(version),
                    can_configure,
                    &commands,
                    &current_shortcuts,
                    &native_mouse_backend.status,
                ),
                true,
            ));
        } else {
            controller.publish_status(status_from_bindings(
                status_state(&commands, &current_shortcuts, &native_mouse_backend.status),
                None,
                Some(version),
                can_configure,
                &commands,
                &current_shortcuts,
                &native_mouse_backend.status,
            ));
        }

        let activation_ids = activation_ids()?;
        let active_shortcut_ids = active_session_shortcut_ids(&commands);
        let mut activated = portal.receive_signal("Activated").await?;
        let mut deactivated = portal.receive_signal("Deactivated").await?;
        let mut changed = portal.receive_signal("ShortcutsChanged").await?;
        let mut native_mouse_status_tick = tokio::time::interval(Duration::from_secs(2));

        loop {
            tokio::select! {
                Some(event) = activated.next() => {
                    let Some(event) = deserialize_session_signal::<Activated>(event, &session.path) else {
                        continue;
                    };
                    let raw_shortcut_id = event.shortcut_id();
                    let Some(command_id) = active_portal_command_id(
                        raw_shortcut_id,
                        &activation_ids,
                        &active_shortcut_ids,
                    ) else {
                        tracing::warn!(
                            shortcut_id = raw_shortcut_id,
                            "Ignoring unknown or inactive global shortcut activation"
                        );
                        continue;
                    };
                    let action = GlobalShortcutAction::Pressed;
                    tracing::debug!(command_id, ?action, "Global shortcut activated");
                    emit_shortcut_action(&state, command_id, action);
                }
                Some(event) = deactivated.next() => {
                    let Some(event) = deserialize_session_signal::<Deactivated>(event, &session.path) else {
                        continue;
                    };
                    let raw_shortcut_id = event.shortcut_id();
                    let Some(command_id) = active_portal_command_id(
                        raw_shortcut_id,
                        &activation_ids,
                        &active_shortcut_ids,
                    ) else {
                        tracing::warn!(
                            shortcut_id = raw_shortcut_id,
                            "Ignoring unknown or inactive global shortcut deactivation"
                        );
                        continue;
                    };
                    let action = GlobalShortcutAction::Released;
                    tracing::debug!(command_id, ?action, "Global shortcut deactivated");
                    emit_shortcut_action(&state, command_id, action);
                }
                Some(event) = changed.next() => {
                    let Some(event) = deserialize_session_signal::<ShortcutsChanged>(event, &session.path) else {
                        continue;
                    };
                    current_shortcuts = event.shortcuts().to_vec();
                    controller.publish_status(status_from_bindings(
                        status_state(&commands, &current_shortcuts, &native_mouse_backend.status),
                        None,
                        Some(version),
                        can_configure,
                        &commands,
                        &current_shortcuts,
                        &native_mouse_backend.status,
                    ));
                }
                _ = native_mouse_status_tick.tick() => {
                    if native_mouse_backend.poll_finished(&commands) {
                        controller.set_record_sender(None);
                        controller.publish_status(status_from_bindings(
                            status_state(&commands, &current_shortcuts, &native_mouse_backend.status),
                            None,
                            Some(version),
                            can_configure,
                            &commands,
                            &current_shortcuts,
                            &native_mouse_backend.status,
                        ));
                    }
                }
                Some(request) = configure_rx.recv() => {
                    let plan = plan_configuration(version, request.action, &commands)
                        .map_err(anyhow::Error::msg);
                    let result = match plan {
                        Ok(PortalConfigurationPlan::ConfigureCurrentSession) => {
                            portal.configure_shortcuts(&session).await
                        }
                        Ok(PortalConfigurationPlan::ReplaceSession {
                            shortcuts,
                            completion,
                        }) => {
                            let replacement = bind_shortcuts_in_replacement_session(
                                &portal,
                                &mut session,
                                &shortcuts,
                            )
                            .await;
                            let outcome = project_replacement_result(
                                replacement,
                                completion,
                                &mut current_shortcuts,
                                version,
                                &commands,
                                &native_mouse_backend.status,
                            );
                            controller.publish_status(outcome.status);
                            outcome.result
                        }
                        Err(error) => Err(error),
                    };
                    let _ = request.reply_tx.send(result);
                }
                reload = recv_reload_signal(&mut reload_rx) => {
                    break Ok(match reload {
                        ReloadSignal::Requested => SessionExit::ReloadRequested,
                        ReloadSignal::Closed => SessionExit::ShutdownRequested,
                    });
                }
                else => break Ok(SessionExit::Ended),
            }
        }
    };
    let result = await_session_or_shutdown(&cancellation, session_run).await;

    if matches!(result, Ok(SessionExit::ShutdownRequested)) {
        controller.set_configure_sender(None);
    }
    controller.set_record_sender(None);
    let (close_result, ()) = tokio::join!(session.close(), native_mouse_backend.stop());
    if let Err(error) = close_result {
        tracing::debug!(%error, "Failed to close XDG GlobalShortcuts session");
    }

    result
}

async fn await_session_or_shutdown<F>(
    cancellation: &GlobalShortcutCancellation,
    session: F,
) -> anyhow::Result<SessionExit>
where
    F: Future<Output = anyhow::Result<SessionExit>>,
{
    tokio::select! {
        biased;
        () = cancellation.cancelled() => Ok(SessionExit::ShutdownRequested),
        result = session => result,
    }
}

#[cfg(test)]
mod session_tests;
