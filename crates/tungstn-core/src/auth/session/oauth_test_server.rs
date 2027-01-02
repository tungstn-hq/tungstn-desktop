//! A real, locally trusted TLS endpoint for SDK OAuth revocation tests.
//! oauth2 rejects HTTP revocation URLs before sending any request.

use std::{sync::Arc, time::Duration};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    task::JoinHandle,
};
use tokio_rustls::{TlsAcceptor, rustls};

pub(super) struct RevocationServer {
    pub endpoint: url::Url,
    pub http: matrix_sdk::reqwest::Client,
    task: Option<JoinHandle<anyhow::Result<String>>>,
}

impl RevocationServer {
    pub(super) async fn start() -> anyhow::Result<Self> {
        let rcgen::CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["localhost".to_owned()])?;
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.der().clone()],
            rustls::pki_types::PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
        )?;
        #[expect(
            clippy::disallowed_methods,
            reason = "Test-only loopback HTTPS client trusting the ephemeral self-signed revocation fixture certificate"
        )]
        let http = matrix_sdk::reqwest::Client::builder()
            .add_root_certificate(matrix_sdk::reqwest::Certificate::from_der(
                cert.der().as_ref(),
            )?)
            .build()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = url::Url::parse(&format!(
            "https://localhost:{}/oauth2/revoke",
            listener.local_addr()?.port()
        ))?;
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await?;
            let mut stream = acceptor.accept(stream).await?;
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            loop {
                let count = stream.read(&mut chunk).await?;
                anyhow::ensure!(count != 0, "revocation request ended early");
                request.extend_from_slice(&chunk[..count]);
                anyhow::ensure!(request.len() < 16_384, "revocation request too large");
                if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                    let headers = std::str::from_utf8(&request[..end])?;
                    let length: usize = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then_some(value.trim())
                        })
                        .ok_or_else(|| anyhow::anyhow!("missing content length"))?
                        .parse()?;
                    if request.len() >= end + 4 + length {
                        break;
                    }
                }
            }
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}").await?;
            stream.shutdown().await?;
            Ok(String::from_utf8(request)?)
        });
        Ok(Self {
            endpoint,
            http,
            task: Some(task),
        })
    }

    pub(super) async fn assert_revoked(mut self, access_token: &str) -> anyhow::Result<()> {
        let request = tokio::time::timeout(
            Duration::from_secs(5),
            self.task.take().expect("TLS endpoint task"),
        )
        .await???;
        assert!(request.starts_with("POST /oauth2/revoke HTTP/1.1\r\n"));
        let (_, body) = request.split_once("\r\n\r\n").expect("request body");
        let params: std::collections::HashMap<_, _> =
            url::form_urlencoded::parse(body.as_bytes()).collect();
        assert_eq!(
            params.get("client_id").map(|value| value.as_ref()),
            Some("test_client_id")
        );
        assert_eq!(
            params.get("token").map(|value| value.as_ref()),
            Some(access_token)
        );
        Ok(())
    }
}

impl Drop for RevocationServer {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}
