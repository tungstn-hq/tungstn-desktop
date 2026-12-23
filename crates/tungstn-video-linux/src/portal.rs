use std::{fmt, os::fd::OwnedFd};

use ashpd::{
    Error as AshpdError, PortalError,
    desktop::{
        PersistMode, ResponseError, Session,
        screencast::{
            CursorMode, Screencast, SelectSourcesOptions, SourceType, Stream as AshpdStream,
        },
    },
};
use thiserror::Error;

/// Screen source classes supported by Tungstn's first Linux capture slice.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum PortalSourceKind {
    Monitor,
    Window,
}

/// How the portal should expose the pointer for the selected source.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortalCursorMode {
    Hidden,
    Embedded,
    Metadata,
}

/// A validated single-source request for the native portal picker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortalCaptureRequest {
    source_kinds: Vec<PortalSourceKind>,
    cursor_mode: PortalCursorMode,
}

impl PortalCaptureRequest {
    pub fn new(
        source_kinds: impl IntoIterator<Item = PortalSourceKind>,
        cursor_mode: PortalCursorMode,
    ) -> Result<Self, PortalCaptureError> {
        let mut source_kinds: Vec<_> = source_kinds.into_iter().collect();
        source_kinds.sort_unstable();
        source_kinds.dedup();
        if source_kinds.is_empty() {
            return Err(PortalCaptureError::NoSourceKindsRequested);
        }

        Ok(Self {
            source_kinds,
            cursor_mode,
        })
    }

    pub fn source_kinds(&self) -> &[PortalSourceKind] {
        &self.source_kinds
    }

    pub fn cursor_mode(&self) -> PortalCursorMode {
        self.cursor_mode
    }
}

impl Default for PortalCaptureRequest {
    fn default() -> Self {
        Self {
            source_kinds: vec![PortalSourceKind::Monitor, PortalSourceKind::Window],
            cursor_mode: PortalCursorMode::Embedded,
        }
    }
}

/// Capabilities advertised by the active ScreenCast portal frontend/backend pair.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortalCapabilities {
    interface_version: u32,
    source_kinds: Vec<PortalSourceKind>,
    cursor_modes: Vec<PortalCursorMode>,
}

impl PortalCapabilities {
    pub async fn probe() -> Result<Self, PortalCaptureError> {
        let proxy = Screencast::new()
            .await
            .map_err(|error| map_portal_error("create ScreenCast proxy", error))?;
        Self::from_proxy(&proxy).await
    }

    pub fn interface_version(&self) -> u32 {
        self.interface_version
    }

    pub fn source_kinds(&self) -> &[PortalSourceKind] {
        &self.source_kinds
    }

    pub fn cursor_modes(&self) -> &[PortalCursorMode] {
        &self.cursor_modes
    }

    pub fn supports_source(&self, source_kind: PortalSourceKind) -> bool {
        self.source_kinds.contains(&source_kind)
    }

    pub fn supports_cursor_mode(&self, cursor_mode: PortalCursorMode) -> bool {
        self.cursor_modes.contains(&cursor_mode)
    }

    async fn from_proxy(proxy: &Screencast) -> Result<Self, PortalCaptureError> {
        let interface_version = proxy.version();
        let source_flags = proxy
            .available_source_types()
            .await
            .map_err(|error| map_portal_error("query available source types", error))?;
        let source_kinds = [PortalSourceKind::Monitor, PortalSourceKind::Window]
            .into_iter()
            .filter(|source_kind| source_flags.contains(SourceType::from(*source_kind)))
            .collect();

        // CursorMode was introduced in ScreenCast v2. Omitting the option on v1 requests the
        // specification's hidden-cursor default.
        let cursor_modes = if interface_version >= 2 {
            let cursor_flags = proxy
                .available_cursor_modes()
                .await
                .map_err(|error| map_portal_error("query available cursor modes", error))?;
            [
                PortalCursorMode::Hidden,
                PortalCursorMode::Embedded,
                PortalCursorMode::Metadata,
            ]
            .into_iter()
            .filter(|cursor_mode| cursor_flags.contains(CursorMode::from(*cursor_mode)))
            .collect()
        } else {
            vec![PortalCursorMode::Hidden]
        };

        Ok(Self {
            interface_version,
            source_kinds,
            cursor_modes,
        })
    }

    fn validate(&self, request: &PortalCaptureRequest) -> Result<(), PortalCaptureError> {
        if let Some(source_kind) = request
            .source_kinds()
            .iter()
            .find(|source_kind| !self.supports_source(**source_kind))
        {
            return Err(PortalCaptureError::UnsupportedSourceKind(*source_kind));
        }
        if !self.supports_cursor_mode(request.cursor_mode()) {
            return Err(PortalCaptureError::UnsupportedCursorMode(
                request.cursor_mode(),
            ));
        }
        Ok(())
    }
}

impl From<PortalSourceKind> for SourceType {
    fn from(value: PortalSourceKind) -> Self {
        match value {
            PortalSourceKind::Monitor => Self::Monitor,
            PortalSourceKind::Window => Self::Window,
        }
    }
}

impl From<PortalCursorMode> for CursorMode {
    fn from(value: PortalCursorMode) -> Self {
        match value {
            PortalCursorMode::Hidden => Self::Hidden,
            PortalCursorMode::Embedded => Self::Embedded,
            PortalCursorMode::Metadata => Self::Metadata,
        }
    }
}

/// Portal metadata for one selected restricted PipeWire stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortalStream {
    pipewire_node_id: u32,
    source_kind: Option<PortalSourceKind>,
    stable_id: Option<String>,
    mapping_id: Option<String>,
    position: Option<(i32, i32)>,
    size: Option<(u32, u32)>,
}

impl PortalStream {
    pub fn pipewire_node_id(&self) -> u32 {
        self.pipewire_node_id
    }

    pub fn source_kind(&self) -> Option<PortalSourceKind> {
        self.source_kind
    }

    pub fn stable_id(&self) -> Option<&str> {
        self.stable_id.as_deref()
    }

    pub fn mapping_id(&self) -> Option<&str> {
        self.mapping_id.as_deref()
    }

    pub fn position(&self) -> Option<(i32, i32)> {
        self.position
    }

    pub fn size(&self) -> Option<(u32, u32)> {
        self.size
    }

    fn from_ashpd(stream: &AshpdStream) -> Result<Self, PortalCaptureError> {
        let source_kind = match stream.source_type() {
            Some(SourceType::Monitor) => Some(PortalSourceKind::Monitor),
            Some(SourceType::Window) => Some(PortalSourceKind::Window),
            Some(SourceType::Virtual) => {
                return Err(PortalCaptureError::UnexpectedVirtualSource);
            }
            None => None,
        };
        let size = validate_stream_size(stream.size())?;

        Ok(Self {
            pipewire_node_id: stream.pipe_wire_node_id(),
            source_kind,
            stable_id: non_empty(stream.id()),
            mapping_id: non_empty(stream.mapping_id()),
            position: stream.position(),
            size,
        })
    }
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value.filter(|value| !value.is_empty()).map(str::to_owned)
}

fn validate_stream_size(
    size: Option<(i32, i32)>,
) -> Result<Option<(u32, u32)>, PortalCaptureError> {
    let Some((width, height)) = size else {
        return Ok(None);
    };
    if width <= 0 || height <= 0 {
        return Err(PortalCaptureError::InvalidStreamDimensions { width, height });
    }
    Ok(Some((
        u32::try_from(width)
            .map_err(|_| PortalCaptureError::InvalidStreamDimensions { width, height })?,
        u32::try_from(height)
            .map_err(|_| PortalCaptureError::InvalidStreamDimensions { width, height })?,
    )))
}

/// A live portal grant and its restricted PipeWire remote.
///
/// Call [`Self::close`] during structured shutdown. Dropping without doing so schedules a
/// best-effort asynchronous portal close when a Tokio runtime is still available.
pub struct PortalCaptureSession {
    capabilities: PortalCapabilities,
    session: Option<Session<Screencast>>,
    pipewire_remote: Option<OwnedFd>,
    stream: PortalStream,
}

impl PortalCaptureSession {
    pub async fn open(request: PortalCaptureRequest) -> Result<Self, PortalCaptureError> {
        let proxy = Screencast::new()
            .await
            .map_err(|error| map_portal_error("create ScreenCast proxy", error))?;
        let capabilities = PortalCapabilities::from_proxy(&proxy).await?;
        capabilities.validate(&request)?;

        let session = proxy
            .create_session(Default::default())
            .await
            .map_err(|error| map_portal_error("create ScreenCast session", error))?;
        let mut pending_session = PendingPortalSession::new(session);

        let source_types = match (
            request.source_kinds().contains(&PortalSourceKind::Monitor),
            request.source_kinds().contains(&PortalSourceKind::Window),
        ) {
            (true, true) => SourceType::Monitor | SourceType::Window,
            (true, false) => SourceType::Monitor.into(),
            (false, true) => SourceType::Window.into(),
            (false, false) => return Err(PortalCaptureError::NoSourceKindsRequested),
        };
        let mut options = SelectSourcesOptions::default()
            .set_sources(source_types)
            .set_multiple(false)
            .set_restore_token(None)
            .set_persist_mode(PersistMode::DoNot);
        if capabilities.interface_version() >= 2 {
            options = options.set_cursor_mode(CursorMode::from(request.cursor_mode()));
        }

        proxy
            .select_sources(pending_session.session(), options)
            .await
            .map_err(|error| map_portal_error("select ScreenCast sources", error))?
            .response()
            .map_err(|error| map_portal_error("select ScreenCast sources", error))?;

        let response = proxy
            .start(pending_session.session(), None, Default::default())
            .await
            .map_err(|error| map_portal_error("start ScreenCast picker", error))?
            .response()
            .map_err(|error| map_portal_error("start ScreenCast picker", error))?;
        let [selected] = response.streams() else {
            return Err(PortalCaptureError::UnexpectedStreamCount(
                response.streams().len(),
            ));
        };
        let stream = PortalStream::from_ashpd(selected)?;

        let pipewire_remote = proxy
            .open_pipe_wire_remote(pending_session.session(), Default::default())
            .await
            .map_err(|error| map_portal_error("open restricted PipeWire remote", error))?;

        Ok(Self {
            capabilities,
            session: Some(pending_session.take()),
            pipewire_remote: Some(pipewire_remote),
            stream,
        })
    }

    pub fn capabilities(&self) -> &PortalCapabilities {
        &self.capabilities
    }

    pub fn stream(&self) -> &PortalStream {
        &self.stream
    }

    /// Move the restricted remote into the PipeWire connection exactly once.
    pub fn take_pipewire_remote(&mut self) -> Result<OwnedFd, PortalCaptureError> {
        self.pipewire_remote
            .take()
            .ok_or(PortalCaptureError::PipeWireRemoteAlreadyTaken)
    }

    pub fn is_closed(&self) -> bool {
        self.session.is_none()
    }

    /// Close the portal grant. Repeated calls after a successful close are harmless.
    pub async fn close(&mut self) -> Result<(), PortalCaptureError> {
        self.pipewire_remote.take();
        let Some(session) = self.session.take() else {
            return Ok(());
        };
        if let Err(error) = session.close().await {
            self.session = Some(session);
            return Err(map_portal_error("close ScreenCast session", error));
        }
        Ok(())
    }
}

impl fmt::Debug for PortalCaptureSession {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PortalCaptureSession")
            .field("capabilities", &self.capabilities)
            .field("stream", &self.stream)
            .field("pipewire_remote_taken", &self.pipewire_remote.is_none())
            .field("closed", &self.is_closed())
            .finish()
    }
}

impl Drop for PortalCaptureSession {
    fn drop(&mut self) {
        self.pipewire_remote.take();
        if let Some(session) = self.session.take() {
            close_session_in_background(session);
        }
    }
}

struct PendingPortalSession {
    session: Option<Session<Screencast>>,
}

impl PendingPortalSession {
    fn new(session: Session<Screencast>) -> Self {
        Self {
            session: Some(session),
        }
    }

    fn session(&self) -> &Session<Screencast> {
        self.session
            .as_ref()
            .expect("pending portal session must remain owned")
    }

    fn take(&mut self) -> Session<Screencast> {
        self.session
            .take()
            .expect("pending portal session must remain owned")
    }
}

impl Drop for PendingPortalSession {
    fn drop(&mut self) {
        if let Some(session) = self.session.take() {
            close_session_in_background(session);
        }
    }
}

fn close_session_in_background(session: Session<Screencast>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    runtime.spawn(async move {
        if let Err(error) = session.close().await {
            tracing::warn!(%error, "best-effort ScreenCast session close failed");
        }
    });
}

fn map_portal_error(operation: &'static str, error: AshpdError) -> PortalCaptureError {
    match error {
        AshpdError::Response(ResponseError::Cancelled)
        | AshpdError::Portal(PortalError::Cancelled(_)) => PortalCaptureError::Cancelled,
        AshpdError::Portal(PortalError::NotAllowed(_)) => PortalCaptureError::PermissionDenied,
        AshpdError::PortalNotFound(_) | AshpdError::RequiresVersion(_, _) => {
            PortalCaptureError::UnsupportedDisplaySession
        }
        source => PortalCaptureError::Portal { operation, source },
    }
}

#[derive(Debug, Error)]
pub enum PortalCaptureError {
    #[error("at least one portal source kind must be requested")]
    NoSourceKindsRequested,
    #[error("the active ScreenCast portal does not support {0:?} capture")]
    UnsupportedSourceKind(PortalSourceKind),
    #[error("the active ScreenCast portal does not support the {0:?} cursor mode")]
    UnsupportedCursorMode(PortalCursorMode),
    #[error("the active desktop does not provide a compatible ScreenCast portal")]
    UnsupportedDisplaySession,
    #[error("screen selection was cancelled")]
    Cancelled,
    #[error("screen capture permission was denied")]
    PermissionDenied,
    #[error("the portal returned {0} streams for a single-source request")]
    UnexpectedStreamCount(usize),
    #[error("the portal returned a virtual source that Tungstn did not request")]
    UnexpectedVirtualSource,
    #[error("the portal returned invalid stream dimensions {width}x{height}")]
    InvalidStreamDimensions { width: i32, height: i32 },
    #[error("the restricted PipeWire remote has already been consumed")]
    PipeWireRemoteAlreadyTaken,
    #[error("failed to {operation}: {source}")]
    Portal {
        operation: &'static str,
        #[source]
        source: AshpdError,
    },
}

#[cfg(test)]
mod tests {
    use ashpd::desktop::ResponseError;

    use super::{
        PortalCapabilities, PortalCaptureError, PortalCaptureRequest, PortalCursorMode,
        PortalSourceKind, map_portal_error, non_empty, validate_stream_size,
    };

    #[test]
    fn requests_are_non_empty_deduplicated_and_stably_ordered() {
        let request = PortalCaptureRequest::new(
            [
                PortalSourceKind::Window,
                PortalSourceKind::Monitor,
                PortalSourceKind::Window,
            ],
            PortalCursorMode::Embedded,
        )
        .expect("fixture request should be valid");

        assert_eq!(
            request.source_kinds(),
            &[PortalSourceKind::Monitor, PortalSourceKind::Window]
        );
        assert!(matches!(
            PortalCaptureRequest::new([], PortalCursorMode::Hidden),
            Err(PortalCaptureError::NoSourceKindsRequested)
        ));
    }

    #[test]
    fn portal_cancellation_remains_a_normal_typed_outcome() {
        assert!(matches!(
            map_portal_error(
                "start ScreenCast picker",
                ashpd::Error::Response(ResponseError::Cancelled)
            ),
            PortalCaptureError::Cancelled
        ));
    }

    #[test]
    fn optional_stream_identifiers_discard_empty_values() {
        assert_eq!(non_empty(Some("stream-1")), Some("stream-1".to_owned()));
        assert_eq!(non_empty(Some("")), None);
        assert_eq!(non_empty(None), None);
    }

    #[test]
    fn stream_dimensions_are_optional_but_never_zero_or_negative() {
        assert_eq!(
            validate_stream_size(None).expect("missing dimensions should be valid"),
            None
        );
        assert_eq!(
            validate_stream_size(Some((1920, 1080))).expect("positive dimensions should be valid"),
            Some((1920, 1080))
        );
        assert!(matches!(
            validate_stream_size(Some((0, 1080))),
            Err(PortalCaptureError::InvalidStreamDimensions {
                width: 0,
                height: 1080
            })
        ));
    }

    #[tokio::test]
    #[ignore = "requires an active desktop ScreenCast portal"]
    async fn active_desktop_portal_capabilities_can_be_probed() {
        let capabilities = PortalCapabilities::probe()
            .await
            .expect("the active desktop should provide ScreenCast capabilities");

        assert!(capabilities.interface_version() >= 1);
        assert!(!capabilities.source_kinds().is_empty());
    }
}
