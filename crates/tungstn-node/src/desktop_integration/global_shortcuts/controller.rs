use std::sync::{Arc, Mutex};

use tokio::sync::{broadcast, mpsc, oneshot};
use tungstn_core::event_bus::{
    AppEvent, EventBus, GlobalShortcutBindingStatus, GlobalShortcutsPortalState,
    GlobalShortcutsStatus,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GlobalShortcutsConfigureAction {
    Apply,
    Reset,
}

#[derive(Debug)]
pub(crate) struct GlobalShortcutsConfigureRequest {
    #[cfg_attr(
        not(target_os = "linux"),
        expect(
            dead_code,
            reason = "the configure action is consumed only by the Linux portal controller"
        )
    )]
    pub(crate) action: GlobalShortcutsConfigureAction,
    #[cfg_attr(
        not(target_os = "linux"),
        expect(
            dead_code,
            reason = "the configure reply channel is consumed only by the Linux portal controller"
        )
    )]
    pub(crate) reply_tx: oneshot::Sender<anyhow::Result<()>>,
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub(crate) type NativeShortcutRecordRequest = oneshot::Sender<anyhow::Result<Option<String>>>;

/// Owns the shared state and command channels for the global-shortcut runtime.
pub(crate) struct GlobalShortcutController {
    events: Arc<EventBus>,
    status: Mutex<GlobalShortcutsStatus>,
    configure_tx: Mutex<Option<mpsc::Sender<GlobalShortcutsConfigureRequest>>>,
    reload_tx: Mutex<Option<broadcast::Sender<()>>>,
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    record_tx: Mutex<Option<mpsc::Sender<NativeShortcutRecordRequest>>>,
}

impl GlobalShortcutController {
    pub(crate) fn new(events: Arc<EventBus>) -> Self {
        Self {
            events,
            status: Mutex::new(default_status()),
            configure_tx: Mutex::new(None),
            reload_tx: Mutex::new(None),
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            record_tx: Mutex::new(None),
        }
    }

    pub(crate) fn status(&self) -> GlobalShortcutsStatus {
        self.status
            .lock()
            .expect("global shortcut status poisoned")
            .clone()
    }

    pub(crate) fn publish_status(&self, status: GlobalShortcutsStatus) {
        *self.status.lock().expect("global shortcut status poisoned") = status.clone();
        self.events
            .emit(AppEvent::GlobalShortcutsStatusChanged(status));
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn set_configure_sender(
        &self,
        tx: Option<mpsc::Sender<GlobalShortcutsConfigureRequest>>,
    ) {
        *self
            .configure_tx
            .lock()
            .expect("global shortcut configure tx poisoned") = tx;
    }

    pub(crate) fn configure_sender(&self) -> Option<mpsc::Sender<GlobalShortcutsConfigureRequest>> {
        self.configure_tx
            .lock()
            .expect("global shortcut configure tx poisoned")
            .clone()
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows", test))]
    pub(crate) fn set_reload_sender(&self, tx: Option<broadcast::Sender<()>>) {
        *self
            .reload_tx
            .lock()
            .expect("global shortcut reload tx poisoned") = tx;
    }

    pub(crate) fn reload_sender(&self) -> Option<broadcast::Sender<()>> {
        self.reload_tx
            .lock()
            .expect("global shortcut reload tx poisoned")
            .clone()
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows", test))]
    pub(crate) fn subscribe_reload(&self) -> Option<broadcast::Receiver<()>> {
        self.reload_sender().map(|sender| sender.subscribe())
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    pub(crate) fn set_record_sender(&self, tx: Option<mpsc::Sender<NativeShortcutRecordRequest>>) {
        *self
            .record_tx
            .lock()
            .expect("native shortcut record tx poisoned") = tx;
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    pub(crate) fn record_sender(&self) -> Option<mpsc::Sender<NativeShortcutRecordRequest>> {
        self.record_tx
            .lock()
            .expect("native shortcut record tx poisoned")
            .clone()
    }
}

fn default_status() -> GlobalShortcutsStatus {
    GlobalShortcutsStatus {
        state: GlobalShortcutsPortalState::Unavailable,
        message: Some("System-global shortcuts have not started.".to_owned()),
        version: None,
        can_configure: false,
        pending_apply: false,
        desktop_environment: None,
        shortcuts: vec![
            GlobalShortcutBindingStatus {
                command_id: "voice.toggleMute".to_owned(),
                description: "Toggle voice mute".to_owned(),
                preferred_trigger: Some("CTRL+SHIFT+m".to_owned()),
                trigger_description: None,
                bound: false,
                unsupported_reason: None,
            },
            GlobalShortcutBindingStatus {
                command_id: "voice.toggleDeafen".to_owned(),
                description: "Toggle voice deafen".to_owned(),
                preferred_trigger: Some("CTRL+SHIFT+d".to_owned()),
                trigger_description: None,
                bound: false,
                unsupported_reason: None,
            },
            GlobalShortcutBindingStatus {
                command_id: "voice.leaveCall".to_owned(),
                description: "Leave voice call".to_owned(),
                preferred_trigger: Some("CTRL+SHIFT+h".to_owned()),
                trigger_description: None,
                bound: false,
                unsupported_reason: None,
            },
            GlobalShortcutBindingStatus {
                command_id: "voice.pushToTalk".to_owned(),
                description: "Push to talk".to_owned(),
                preferred_trigger: None,
                trigger_description: None,
                bound: false,
                unsupported_reason: None,
            },
        ],
    }
}
