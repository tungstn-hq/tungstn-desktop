use std::{
    sync::{Mutex, mpsc},
    time::Duration,
};

use serde_json::Value;
use wiremock::{Request, Respond, ResponseTemplate};

pub(super) struct SignaledDelayedPage {
    arrived: Mutex<Option<mpsc::Sender<()>>>,
    body: Value,
}

impl SignaledDelayedPage {
    pub(super) fn new(arrived: mpsc::Sender<()>, body: Value) -> Self {
        Self {
            arrived: Mutex::new(Some(arrived)),
            body,
        }
    }
}

impl Respond for SignaledDelayedPage {
    fn respond(&self, _request: &Request) -> ResponseTemplate {
        self.arrived
            .lock()
            .expect("arrival sender lock")
            .take()
            .expect("delayed responder must run once")
            .send(())
            .expect("test must wait for delayed continuation");

        ResponseTemplate::new(200)
            .set_delay(Duration::from_secs(1))
            .set_body_json(self.body.clone())
    }
}

pub(super) async fn wait_for_delayed_request(arrived: mpsc::Receiver<()>) {
    tokio::task::spawn_blocking(move || {
        arrived
            .recv_timeout(Duration::from_secs(10))
            .expect("delayed continuation must reach its responder");
    })
    .await
    .expect("request waiter must not panic");
}
