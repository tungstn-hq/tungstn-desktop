//! A locally trusted TLS tunnel to the ordinary SDK mock server. No production
//! certificate validation is disabled and fixture credentials stay in memory.
use std::sync::Arc;

use tokio::{
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
};
use tokio_rustls::{TlsAcceptor, rustls};

pub(in crate::auth) struct TlsServer {
    pub base: url::Url,
    pub http: matrix_sdk::reqwest::Client,
    task: JoinHandle<()>,
}

impl TlsServer {
    pub(crate) async fn start(upstream: &str) -> anyhow::Result<Self> {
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
            reason = "Test-only loopback HTTPS client trusting the ephemeral self-signed fixture certificate"
        )]
        let http = matrix_sdk::reqwest::Client::builder()
            .add_root_certificate(matrix_sdk::reqwest::Certificate::from_der(
                cert.der().as_ref(),
            )?)
            .build()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let base = url::Url::parse(&crate::testing::loopback_fixture::endpoint(
            listener.local_addr()?,
            true,
        ))?;
        #[expect(
            clippy::disallowed_methods,
            reason = "Test-only local TLS reverse-proxy resolves its local mock upstream listener address"
        )]
        let upstream = url::Url::parse(upstream)?.socket_addrs(|| None)?[0];
        let acceptor = TlsAcceptor::from(Arc::new(config));
        let task = tokio::spawn(async move {
            let mut tunnels = JoinSet::new();
            loop {
                tokio::select! {
                    connection = listener.accept() => {
                        let Ok((stream, _)) = connection else { break; };
                        let acceptor = acceptor.clone();
                        tunnels.spawn(async move {
                            let mut incoming = acceptor.accept(stream).await?;
                            #[expect(
                                clippy::disallowed_methods,
                                reason = "Test-only local TLS reverse-proxy forwards to its local mock upstream listener"
                            )]
                            let mut outgoing = TcpStream::connect(upstream).await?;
                            tokio::io::copy_bidirectional(&mut incoming, &mut outgoing).await?;
                            Ok::<_, std::io::Error>(())
                        });
                    }
                    _ = tunnels.join_next(), if !tunnels.is_empty() => {}
                }
            }
        });
        Ok(Self { base, http, task })
    }
}

impl Drop for TlsServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}
