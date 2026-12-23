//! Explicitly register a single locally bound test listener.
use std::{collections::HashSet, net::SocketAddr, sync::OnceLock};

use parking_lot::Mutex;
use url::{Origin, Url};

fn origins() -> &'static Mutex<HashSet<Origin>> {
    static ORIGINS: OnceLock<Mutex<HashSet<Origin>>> = OnceLock::new();
    ORIGINS.get_or_init(Mutex::default)
}

pub fn endpoint(listener: SocketAddr, tls: bool) -> String {
    assert!(listener.ip().is_loopback());
    assert_ne!(listener.port(), 0);
    let scheme = if tls { "https" } else { "http" };
    let endpoint = format!("{scheme}://localhost:{}", listener.port());
    origins()
        .lock()
        .insert(Url::parse(&endpoint).expect("mock URL").origin());
    endpoint
}

pub(crate) fn allows(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("localhost")
        && origins().lock().contains(&url.origin())
}
