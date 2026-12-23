use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use ashpd::desktop::global_shortcuts::{
    Activated, Deactivated, NewShortcut, Shortcut, ShortcutsChanged,
};
use ashpd::{AppID, register_host_app_with_connection};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Type, as_value};
use zbus::{Connection, Message, Proxy};

const TUNGSTN_PORTAL_APP_ID: &str = "chat.tungstn";
const TUNGSTN_PORTAL_SESSION_TOKEN: &str = "tungstn_global_shortcuts";
const PORTAL_DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const GLOBAL_SHORTCUTS_INTERFACE: &str = "org.freedesktop.portal.GlobalShortcuts";
const REQUEST_INTERFACE: &str = "org.freedesktop.portal.Request";
const SESSION_INTERFACE: &str = "org.freedesktop.portal.Session";
pub(super) const CONFIGURE_SHORTCUTS_MIN_VERSION: u32 = 2;
static PORTAL_HOST_APP_REGISTRATION_WARNED: AtomicBool = AtomicBool::new(false);
static PORTAL_REQUEST_TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug)]
pub(super) struct RawGlobalShortcutsPortal {
    connection: Connection,
    proxy: Proxy<'static>,
    version: u32,
}

pub(super) struct RawPortalSession {
    pub(super) path: OwnedObjectPath,
    proxy: Proxy<'static>,
}

#[derive(Debug, Serialize, Type)]
#[zvariant(signature = "dict")]
struct RawCreateSessionOptions {
    #[serde(with = "as_value")]
    handle_token: String,
    #[serde(with = "as_value")]
    session_handle_token: String,
}

#[derive(Debug, Serialize, Type)]
#[zvariant(signature = "dict")]
struct RawRequestOptions {
    #[serde(with = "as_value")]
    handle_token: String,
}

#[derive(Debug, Serialize, Type, Default)]
#[zvariant(signature = "dict")]
struct RawConfigureShortcutsOptions {}

#[derive(Debug, Deserialize, Type)]
#[zvariant(signature = "dict")]
pub(super) struct RawShortcutResponse {
    #[serde(default, with = "as_value")]
    pub(super) shortcuts: Vec<Shortcut>,
}

#[derive(Debug, Type)]
#[zvariant(signature = "dict")]
struct RawCreateSessionResponse {
    session_handle: OwnedObjectPath,
}

impl<'de> Deserialize<'de> for RawCreateSessionResponse {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let map = HashMap::<String, OwnedValue>::deserialize(deserializer)?;
        let session_handle = map.get("session_handle").ok_or_else(|| {
            serde::de::Error::custom("CreateSession response did not include a session_handle")
        })?;
        let path = if let Ok(path) = session_handle.downcast_ref::<&str>() {
            ObjectPath::try_from(path)
                .map_err(|error| serde::de::Error::custom(error.to_string()))?
                .into()
        } else if let Ok(path) = session_handle.downcast_ref::<ObjectPath<'_>>() {
            path.into()
        } else {
            return Err(serde::de::Error::custom(
                "CreateSession response session_handle had an unexpected type",
            ));
        };
        Ok(Self {
            session_handle: path,
        })
    }
}

impl RawGlobalShortcutsPortal {
    pub(super) async fn new(connection: Connection) -> anyhow::Result<Self> {
        let proxy: Proxy<'static> = zbus::proxy::Builder::new(&connection)
            .destination(PORTAL_DESTINATION)?
            .path(PORTAL_PATH)?
            .interface(GLOBAL_SHORTCUTS_INTERFACE)?
            .build()
            .await?;
        let version = proxy.get_property::<u32>("version").await.unwrap_or(1);
        Ok(Self {
            connection,
            proxy,
            version,
        })
    }

    pub(super) fn version(&self) -> u32 {
        self.version
    }

    pub(super) async fn create_session(&self) -> anyhow::Result<RawPortalSession> {
        let handle_token = portal_request_token("tungstn_create_session");
        let options = RawCreateSessionOptions {
            handle_token: handle_token.clone(),
            session_handle_token: TUNGSTN_PORTAL_SESSION_TOKEN.to_owned(),
        };
        let response = self
            .request::<RawCreateSessionResponse>(&handle_token, "CreateSession", &options)
            .await?;
        RawPortalSession::new(self.connection.clone(), response.session_handle).await
    }

    pub(super) async fn list_shortcuts(
        &self,
        session: &RawPortalSession,
    ) -> anyhow::Result<RawShortcutResponse> {
        let handle_token = portal_request_token("tungstn_list_shortcuts");
        let options = RawRequestOptions {
            handle_token: handle_token.clone(),
        };
        self.request(
            &handle_token,
            "ListShortcuts",
            &(session.path.as_ref(), options),
        )
        .await
    }

    pub(super) async fn bind_shortcuts(
        &self,
        session: &RawPortalSession,
        shortcuts: &[NewShortcut],
    ) -> anyhow::Result<RawShortcutResponse> {
        let handle_token = portal_request_token("tungstn_bind_shortcuts");
        let options = RawRequestOptions {
            handle_token: handle_token.clone(),
        };
        self.request(
            &handle_token,
            "BindShortcuts",
            &(session.path.as_ref(), shortcuts, "", options),
        )
        .await
    }

    pub(super) async fn configure_shortcuts(
        &self,
        session: &RawPortalSession,
    ) -> anyhow::Result<()> {
        if self.version < CONFIGURE_SHORTCUTS_MIN_VERSION {
            anyhow::bail!(
                "Global shortcut configuration requires XDG Desktop Portal GlobalShortcuts v{CONFIGURE_SHORTCUTS_MIN_VERSION}"
            );
        }
        self.proxy
            .call_method(
                "ConfigureShortcuts",
                &(
                    session.path.as_ref(),
                    "",
                    RawConfigureShortcutsOptions::default(),
                ),
            )
            .await?;
        Ok(())
    }

    pub(super) async fn receive_signal(
        &self,
        signal_name: &'static str,
    ) -> zbus::Result<zbus::proxy::SignalStream<'_>> {
        self.proxy.receive_signal(signal_name).await
    }

    async fn request<T>(
        &self,
        handle_token: &str,
        method_name: &str,
        body: &(impl Serialize + Type + std::fmt::Debug),
    ) -> anyhow::Result<T>
    where
        T: for<'de> Deserialize<'de> + Type + std::fmt::Debug,
    {
        let request_path = request_path(&self.connection, handle_token)?;
        let request_proxy: Proxy<'static> = zbus::proxy::Builder::new(&self.connection)
            .destination(PORTAL_DESTINATION)?
            .path(request_path.clone())?
            .interface(REQUEST_INTERFACE)?
            .build()
            .await?;
        let mut response_stream = request_proxy.receive_signal("Response").await?;
        let reply = self.proxy.call_method(method_name, body).await?;
        let returned_path = reply.body().deserialize::<OwnedObjectPath>()?;
        if returned_path != request_path {
            tracing::debug!(
                expected = request_path.as_str(),
                actual = returned_path.as_str(),
                method_name,
                "Portal returned an unexpected request path"
            );
        }
        let response = response_stream
            .next()
            .await
            .ok_or_else(|| anyhow::anyhow!("{method_name} portal request produced no response"))?;
        let (response_code, response_body) = response.body().deserialize::<(u32, T)>()?;
        match response_code {
            0 => Ok(response_body),
            1 => anyhow::bail!("{method_name} portal request was cancelled"),
            _ => anyhow::bail!("{method_name} portal request failed with code {response_code}"),
        }
    }
}

impl RawPortalSession {
    async fn new(connection: Connection, path: OwnedObjectPath) -> anyhow::Result<Self> {
        let proxy: Proxy<'static> = zbus::proxy::Builder::new(&connection)
            .destination(PORTAL_DESTINATION)?
            .path(path.clone())?
            .interface(SESSION_INTERFACE)?
            .build()
            .await?;
        Ok(Self { path, proxy })
    }

    pub(super) async fn close(&self) -> zbus::Result<()> {
        self.proxy.call_method("Close", &()).await?;
        Ok(())
    }
}

pub(super) async fn register_portal_host_app(connection: &Connection) {
    let app_id = AppID::try_from(TUNGSTN_PORTAL_APP_ID)
        .expect("Tungstn portal app ID should be a valid desktop application ID");
    match register_host_app_with_connection(connection.clone(), app_id).await {
        Ok(()) => {
            tracing::debug!(
                app_id = TUNGSTN_PORTAL_APP_ID,
                "Registered host app with XDG Desktop Portal"
            );
        }
        Err(error) => {
            if PORTAL_HOST_APP_REGISTRATION_WARNED
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                tracing::warn!(
                    app_id = TUNGSTN_PORTAL_APP_ID,
                    %error,
                    "Failed to register host app with XDG Desktop Portal; continuing with inferred portal identity"
                );
            } else {
                tracing::debug!(
                    app_id = TUNGSTN_PORTAL_APP_ID,
                    %error,
                    "Failed to register host app with XDG Desktop Portal"
                );
            }
        }
    }
}

pub(super) async fn bind_shortcuts_in_replacement_session(
    portal: &RawGlobalShortcutsPortal,
    session: &mut RawPortalSession,
    shortcuts: &[NewShortcut],
) -> anyhow::Result<Vec<Shortcut>> {
    if let Err(error) = session.close().await {
        tracing::debug!(%error, "Failed to close stale XDG GlobalShortcuts session before binding");
    }
    let next_session = portal.create_session().await?;
    let result = portal
        .bind_shortcuts(&next_session, shortcuts)
        .await
        .map(|bound| bound.shortcuts);
    *session = next_session;
    result
}

pub(super) trait PortalSessionSignal: for<'de> Deserialize<'de> + Type {
    fn session_handle(&self) -> ObjectPath<'_>;
}

impl PortalSessionSignal for Activated {
    fn session_handle(&self) -> ObjectPath<'_> {
        self.session_handle()
    }
}

impl PortalSessionSignal for Deactivated {
    fn session_handle(&self) -> ObjectPath<'_> {
        self.session_handle()
    }
}

impl PortalSessionSignal for ShortcutsChanged {
    fn session_handle(&self) -> ObjectPath<'_> {
        self.session_handle()
    }
}

pub(super) fn deserialize_session_signal<T>(
    message: Message,
    session_path: &OwnedObjectPath,
) -> Option<T>
where
    T: PortalSessionSignal,
{
    let event = match message.body().deserialize::<T>() {
        Ok(event) => event,
        Err(error) => {
            tracing::warn!(%error, "Ignoring malformed global shortcut portal signal");
            return None;
        }
    };
    if event.session_handle().as_str() != session_path.as_str() {
        return None;
    }
    Some(event)
}

fn portal_request_token(token: &str) -> String {
    let request_id = PORTAL_REQUEST_TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{token}_{request_id}")
}

fn request_path(connection: &Connection, handle_token: &str) -> anyhow::Result<OwnedObjectPath> {
    let unique_name = connection
        .unique_name()
        .ok_or_else(|| anyhow::anyhow!("DBus connection does not have a unique name"))?;
    let unique_identifier = unique_name.trim_start_matches(':').replace('.', "_");
    Ok(ObjectPath::try_from(format!(
        "/org/freedesktop/portal/desktop/request/{unique_identifier}/{handle_token}"
    ))?
    .into())
}
