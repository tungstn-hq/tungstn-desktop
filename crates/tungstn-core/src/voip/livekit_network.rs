//! Apply the same destination policy to initial signaling, reconnects, and
//! region discovery performed internally by LiveKit.

use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};

use async_trait::async_trait;
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use livekit_net::{
    Header, HttpClient, HttpMethod, HttpResponse, TransportError, WsClient, WsConnectResult,
    WsConnection,
};
use tokio::{net::TcpStream, sync::Mutex};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, client_async_tls,
    tungstenite::{Error as WsError, Message, client::IntoClientRequest, http::HeaderName},
};
use url::Url;

use crate::net::ssrf::{public_client, public_socket_addresses, read_limited, validate_public_url};

struct PublicTransport(reqwest::Client);

pub(super) fn install() -> Result<(), TransportError> {
    static INSTALL: OnceLock<Result<(), TransportError>> = OnceLock::new();
    INSTALL
        .get_or_init(|| {
            let transport = Arc::new(PublicTransport(public_client().map_err(|_| {
                TransportError::Other("failed to initialize RTC transport".into())
            })?));
            let ws: Arc<dyn WsClient> = transport.clone();
            let http: Arc<dyn HttpClient> = transport;
            livekit_net::set_ws_client(ws.clone());
            livekit_net::set_http_client(http.clone());
            if !livekit_net::ws_client().is_some_and(|installed| Arc::ptr_eq(&ws, &installed))
                || !livekit_net::http_client()
                    .is_some_and(|installed| Arc::ptr_eq(&http, &installed))
            {
                return Err(TransportError::Other(
                    "conflicting RTC transport registration".into(),
                ));
            }
            Ok(())
        })
        .clone()
}

fn endpoint(raw: &str, scheme: &str) -> Result<Url, TransportError> {
    let denied = || TransportError::Connection("invalid RTC transport destination".into());
    let url = Url::parse(raw).map_err(|_| denied())?;
    validate_public_url(&url, scheme).map_err(|_| denied())?;
    if url.fragment().is_some() {
        return Err(denied());
    }
    Ok(url)
}

#[async_trait]
impl HttpClient for PublicTransport {
    async fn request(
        &self,
        method: HttpMethod,
        raw: String,
        headers: Vec<Header>,
        body: Option<Vec<u8>>,
    ) -> Result<HttpResponse, TransportError> {
        let url = endpoint(&raw, "https")?;
        let mut request = match method {
            HttpMethod::Get => self.0.get(url),
            HttpMethod::Post => self.0.post(url),
        };
        for header in headers {
            request = request.header(header.name, header.value);
        }
        if let Some(body) = body {
            request = request.body(body);
        }
        let response = request
            .send()
            .await
            .map_err(|error| TransportError::Connection(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(name, value)| {
                Some(Header {
                    name: name.to_string(),
                    value: value.to_str().ok()?.to_owned(),
                })
            })
            .collect();
        let body = read_limited(response, super::focus::MAX_FOCUS_RESPONSE_BYTES)
            .await
            .map_err(|_| TransportError::Other("invalid RTC HTTP response".into()))?;
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

#[async_trait]
impl WsClient for PublicTransport {
    async fn connect(
        &self,
        raw: String,
        headers: Vec<Header>,
        timeout_ms: u64,
    ) -> Result<WsConnectResult, TransportError> {
        let url = endpoint(&raw, "wss")?;
        let mut request = url.as_str().into_client_request().map_err(ws_error)?;
        for header in headers {
            let name: HeaderName = header
                .name
                .parse()
                .map_err(|_| TransportError::Other("invalid RTC header".into()))?;
            let value = header
                .value
                .parse()
                .map_err(|_| TransportError::Other("invalid RTC header".into()))?;
            request.headers_mut().insert(name, value);
        }
        let connect = async {
            let addresses = public_socket_addresses(&url)
                .await
                .map_err(|_| TransportError::Connection("no public RTC address".into()))?;
            #[expect(
                clippy::disallowed_methods,
                reason = "Connects strictly to SSRF-validated socket addresses returned by public_socket_addresses()"
            )]
            let tcp = TcpStream::connect(addresses.as_slice())
                .await
                .map_err(|error| TransportError::Connection(error.to_string()))?;
            // TLS and the HTTP upgrade retain the original host for SNI, certificate
            // validation, and Host, while TCP uses only the inspected DNS answers.
            let (stream, _) = client_async_tls(request, tcp).await.map_err(ws_error)?;
            let (writer, reader) = stream.split();
            Ok(WsConnectResult {
                connection: Arc::new(RtcSocket {
                    writer: Mutex::new(writer),
                    reader: Mutex::new(reader),
                }),
            })
        };
        tokio::time::timeout(Duration::from_millis(timeout_ms), connect)
            .await
            .map_err(|_| TransportError::Timeout)?
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
struct RtcSocket {
    writer: Mutex<SplitSink<Socket, Message>>,
    reader: Mutex<SplitStream<Socket>>,
}

fn ws_error(error: WsError) -> TransportError {
    match error {
        WsError::Http(response) => TransportError::Http {
            status: response.status().as_u16(),
        },
        WsError::ConnectionClosed | WsError::AlreadyClosed => TransportError::Closed,
        _ => TransportError::Connection("RTC WebSocket transport failed".into()),
    }
}

#[async_trait]
impl WsConnection for RtcSocket {
    async fn send(&self, frame: Vec<u8>) -> Result<(), TransportError> {
        self.writer
            .lock()
            .await
            .send(Message::Binary(frame.into()))
            .await
            .map_err(ws_error)
    }

    async fn recv(&self) -> Result<Option<Vec<u8>>, TransportError> {
        let mut reader = self.reader.lock().await;
        while let Some(frame) = reader.next().await {
            match frame.map_err(ws_error)? {
                Message::Binary(data) => return Ok(Some(data.to_vec())),
                Message::Close(_) => return Ok(None),
                // Tungstenite queues the pong automatically. Flush it even when
                // signaling has no pending application frames to send.
                Message::Ping(_) => self.writer.lock().await.flush().await.map_err(ws_error)?,
                _ => {}
            }
        }
        Ok(None)
    }

    async fn close(&self) {
        let _ = self.writer.lock().await.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sdk_connections_enforce_destination_policy_on_every_request() {
        let transport = PublicTransport(public_client().expect("build public client"));
        for url in [
            "ws://example.org/rtc",
            "wss://127.0.0.1/rtc",
            "wss://[::ffff:127.0.0.1]/rtc",
        ] {
            assert!(
                transport
                    .connect(url.to_owned(), Vec::new(), 1000)
                    .await
                    .is_err()
            );
        }
        for url in [
            "http://example.org/settings/regions",
            "https://127.0.0.1/rtc/validate",
        ] {
            assert!(
                transport
                    .request(HttpMethod::Get, url.to_owned(), Vec::new(), None)
                    .await
                    .is_err()
            );
        }
        assert!(endpoint("wss://example.org/rtc?join_request=abc", "wss").is_ok());
    }

    #[test]
    #[expect(
        clippy::disallowed_methods,
        reason = "Unit test exercises patched reqwest::Client::builder() redirect-policy fail-closed checks without making network requests"
    )]
    fn patched_reqwest_request_body_policy_requires_redirect_policy_none() {
        let default_err = reqwest::Client::builder()
            .request_body_policy(|_| Some(1024))
            .build()
            .expect_err("default redirect policy must fail closed with request_body_policy");
        assert!(default_err.is_builder());

        let limited_err = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(3))
            .request_body_policy(|_| Some(1024))
            .build()
            .expect_err("limited redirect policy must fail closed with request_body_policy");
        assert!(limited_err.is_builder());

        let custom_err = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(|attempt| attempt.stop()))
            .request_body_policy(|_| Some(1024))
            .build()
            .expect_err("custom redirect policy must fail closed with request_body_policy");
        assert!(custom_err.is_builder());

        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .request_body_policy(|_| Some(1024))
            .build()
            .expect("Policy::none() must succeed with request_body_policy");
    }
}
