use std::collections::HashMap;
use std::io::BufRead;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::oneshot;
use tungstn_core::App;

use super::{
    HelperMessage, NativeShortcutRecordRequest, NativeShortcutRuntime, SupervisorEvent,
    finish_pending_records, run_supervisor,
};
use crate::desktop_integration::global_shortcuts::trigger::NativeShortcutSet;
use crate::state::AppState;

const TEST_TIMEOUT: Duration = Duration::from_secs(1);
const RETIRING_HELPER_CHILD_ENV: &str = "TUNGSTN_RETIRING_HELPER_TEST_CHILD";
const RETIRING_HELPER_CHILD_TEST: &str =
    "desktop_integration::global_shortcuts::shortcut_helper::tests::retiring_helper_child";

async fn receive_record_reply(
    reply_rx: oneshot::Receiver<anyhow::Result<Option<String>>>,
) -> anyhow::Result<Option<String>> {
    tokio::time::timeout(TEST_TIMEOUT, reply_rx)
        .await
        .expect("pending record reply should not hang")
        .expect("pending record reply should not be canceled")
}

#[tokio::test]
async fn pending_record_success_is_cloned_and_every_request_is_drained() {
    for expected in [Some("<Control>MouseBack".to_owned()), None] {
        let (first_tx, first_rx) = oneshot::channel();
        let (second_tx, second_rx) = oneshot::channel();
        let mut pending =
            HashMap::<u64, NativeShortcutRecordRequest>::from([(3, first_tx), (7, second_tx)]);

        finish_pending_records(&mut pending, Ok(expected.clone()));

        assert!(pending.is_empty());
        assert_eq!(
            receive_record_reply(first_rx)
                .await
                .expect("first pending record should succeed"),
            expected
        );
        assert_eq!(
            receive_record_reply(second_rx)
                .await
                .expect("second pending record should succeed"),
            expected
        );
    }
}

#[tokio::test]
async fn pending_record_errors_are_cloned_and_every_request_is_drained() {
    let (first_tx, first_rx) = oneshot::channel();
    let (second_tx, second_rx) = oneshot::channel();
    let mut pending =
        HashMap::<u64, NativeShortcutRecordRequest>::from([(3, first_tx), (7, second_tx)]);

    finish_pending_records(
        &mut pending,
        Err(anyhow::anyhow!("Fake Native Backend helper stopped")),
    );

    assert!(pending.is_empty());
    assert_eq!(
        receive_record_reply(first_rx)
            .await
            .expect_err("first pending record should fail")
            .to_string(),
        "Fake Native Backend helper stopped"
    );
    assert_eq!(
        receive_record_reply(second_rx)
            .await
            .expect_err("second pending record should fail")
            .to_string(),
        "Fake Native Backend helper stopped"
    );
}

#[test]
fn retiring_helper_child() {
    if std::env::var_os(RETIRING_HELPER_CHILD_ENV).is_none() {
        return;
    }

    for line in std::io::stdin().lock().lines() {
        let line = line.expect("read retiring helper test command");
        if line.contains("\"type\":\"shutdown\"") {
            std::thread::sleep(Duration::from_secs(5));
            return;
        }
    }
}

#[tokio::test]
async fn stop_rejects_late_results_for_accepted_recordings() {
    let data_dir =
        std::env::temp_dir().join(format!("tungstn-retiring-helper-{}", std::process::id()));
    let app = App::new(data_dir.clone()).expect("create retiring helper test app");
    let state = Arc::new(AppState::new_for_test(app));
    let runtime = NativeShortcutRuntime::new(
        Arc::clone(&state),
        NativeShortcutSet {
            registrations: Vec::new(),
            statuses: Vec::new(),
        },
    );

    let mut child = Command::new(std::env::current_exe().expect("resolve current test binary"))
        .arg("--exact")
        .arg(RETIRING_HELPER_CHILD_TEST)
        .arg("--nocapture")
        .env(RETIRING_HELPER_CHILD_ENV, "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn retiring helper test child");
    let stdin = child
        .stdin
        .take()
        .expect("retiring helper test child should have piped stdin");
    let (event_tx, event_rx) = std::sync::mpsc::channel();
    let supervisor = std::thread::spawn(move || {
        run_supervisor("Retiring native backend", runtime, child, stdin, event_rx)
    });

    let (reply_tx, reply_rx) = oneshot::channel();
    event_tx
        .send(SupervisorEvent::RecordRequest(reply_tx))
        .expect("retiring supervisor should accept a record request");
    event_tx
        .send(SupervisorEvent::Stop)
        .expect("retiring supervisor should accept stop");
    let (late_reply_tx, late_reply_rx) = oneshot::channel();
    event_tx
        .send(SupervisorEvent::RecordRequest(late_reply_tx))
        .expect("retiring supervisor should receive the late record request");
    event_tx
        .send(SupervisorEvent::HelperMessage(
            HelperMessage::RecordResult {
                id: 1,
                shortcut: Some("late shortcut".to_owned()),
            },
        ))
        .expect("retiring supervisor should receive the late helper result");

    let reply = tokio::time::timeout(TEST_TIMEOUT, reply_rx).await;
    let late_reply = tokio::time::timeout(TEST_TIMEOUT, late_reply_rx).await;

    event_tx
        .send(SupervisorEvent::HelperMessage(HelperMessage::Error {
            message: "test cleanup".to_owned(),
        }))
        .expect("retiring supervisor should accept cleanup");
    let supervisor_result = supervisor.join().expect("join retiring helper supervisor");
    assert!(
        supervisor_result.is_err(),
        "cleanup protocol error should stop the retiring helper supervisor"
    );
    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);

    for (request, reply) in [("accepted", reply), ("late", late_reply)] {
        let reply = reply
            .unwrap_or_else(|_| {
                panic!("retiring generation should settle {request} recordings promptly")
            })
            .unwrap_or_else(|_| panic!("retiring generation should answer {request} recordings"));
        assert!(
            reply.is_err(),
            "retiring generation must reject the {request} recording after Stop"
        );
    }
}
