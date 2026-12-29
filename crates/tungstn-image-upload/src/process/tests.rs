use super::*;
use std::os::unix::fs::PermissionsExt;

fn fake_executable(directory: &Path, body: &str) -> std::path::PathBuf {
    let executable = directory.join("fake-exiv2");
    fs::write(&executable, format!("#!/bin/sh\n{body}\n")).expect("fake executable");
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700))
        .expect("executable permissions");
    executable
}

#[test]
fn deadline_and_cancellation_kill_and_reap_before_returning() {
    for cancel in [false, true] {
        let directory = tempfile::tempdir().expect("test directory");
        let executable = fake_executable(directory.path(), "echo $$ > child.pid\nexec sleep 10");
        let cancelled = Arc::new(AtomicBool::new(false));
        let signal = cancelled.clone();
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            if cancel {
                signal.store(true, Ordering::Release);
            }
        });
        let runner = Runner {
            executable: &executable,
            directory: directory.path(),
            cancelled: &cancelled,
            deadline: Instant::now() + Duration::from_millis(if cancel { 2000 } else { 100 }),
        };
        assert_eq!(
            runner.run(&[], false).expect_err("child interrupted"),
            if cancel {
                Error::Cancelled
            } else {
                Error::Timeout
            }
        );
        canceller.join().expect("canceller");
        #[cfg(target_os = "linux")]
        {
            let pid =
                fs::read_to_string(directory.path().join("child.pid")).expect("child started");
            assert!(
                !Path::new("/proc").join(pid.trim()).exists(),
                "child must be reaped"
            );
        }
    }
}

#[test]
fn process_failures_and_excess_diagnostics_are_bounded_and_redacted() {
    for body in [
        "echo PRIVATE-METADATA >&2\nexit 2",
        "yes PRIVATE-METADATA",
        "dd if=/dev/zero of=oversized bs=1 count=0 seek=210000000 2>/dev/null\nexec sleep 10",
    ] {
        let directory = tempfile::tempdir().expect("test directory");
        // exec avoids spawning children: the production executable also has no child processes.
        let body = if body.starts_with("yes ") {
            format!("exec {body}")
        } else {
            body.to_string()
        };
        let executable = fake_executable(directory.path(), &body);
        let runner = Runner {
            executable: &executable,
            directory: directory.path(),
            cancelled: &AtomicBool::new(false),
            deadline: Instant::now() + Duration::from_secs(2),
        };
        let error = runner.run(&[], false).expect_err("must fail closed");
        assert!(!error.to_string().contains("PRIVATE"));
    }
}

#[test]
fn missing_invalid_and_oversized_native_output_never_returns_source_bytes() {
    for mutation in [
        "rm image.jpg",
        "printf 'not an image' > image.jpg",
        "dd if=/dev/zero of=image.jpg bs=1 count=0 seek=67108865 2>/dev/null",
        "exit 3",
    ] {
        let directory = tempfile::tempdir().expect("test directory");
        let executable = fake_executable(
            directory.path(),
            &format!(
                "if [ \"$1\" = -V ]; then echo 'exiv2 {ENGINE_VERSION}'; exit 0; fi\nif [ \"$1\" = -deixct ]; then\n{mutation}\nfi\nexit 0"
            ),
        );
        prepare(
            include_bytes!("../../tests/fixtures/private.jpeg").to_vec(),
            Format::Jpeg,
            &executable,
            &AtomicBool::new(false),
        )
        .expect_err("broken engine must fail closed");
    }
}

#[tokio::test]
async fn dropping_preparation_cleans_staging_after_reaping() {
    let directory = tempfile::tempdir().expect("test directory");
    let record = directory.path().join("staging");
    let record_tmp = directory.path().join("staging.tmp");
    let executable = fake_executable(
        directory.path(),
        &format!(
            "if [ \"$1\" = -V ]; then echo 'exiv2 {}'; exit 0; fi\necho $$ > child.pid\npwd > '{}'\nmv '{}' '{}'\nexec sleep 10",
            ENGINE_VERSION,
            record_tmp.display(),
            record_tmp.display(),
            record.display(),
        ),
    );
    let limiter = Arc::new(crate::PreparationLimiter::new(1, 1));
    let task_limiter = Arc::clone(&limiter);
    let task = tokio::spawn(async move {
        task_limiter
            .prepare(
                include_bytes!("../../tests/fixtures/plain.jpeg").to_vec(),
                "image/jpeg",
                Some(executable),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !record.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("worker starts");
    assert_eq!(limiter.jobs.available_permits(), 0);
    assert_eq!(limiter.admission.available_permits(), 0);
    assert_eq!(
        limiter
            .prepare(
                include_bytes!("../../tests/fixtures/plain.jpeg").to_vec(),
                "image/jpeg",
                None,
            )
            .await
            .expect_err("active worker holds admission permit"),
        crate::PreparationError::Busy
    );
    let staging = fs::read_to_string(&record).expect("staging record");
    let staging = Path::new(staging.trim());
    let pid = fs::read_to_string(staging.join("child.pid")).expect("child PID");
    task.abort();
    assert!(
        task.await
            .expect_err("preparation future dropped")
            .is_cancelled()
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        while staging.exists()
            || limiter.jobs.available_permits() == 0
            || limiter.admission.available_permits() == 0
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("staging cleaned and permits released");
    assert_eq!(limiter.jobs.available_permits(), 1);
    assert_eq!(limiter.admission.available_permits(), 1);
    #[cfg(target_os = "linux")]
    assert!(
        !Path::new("/proc").join(pid.trim()).exists(),
        "no surviving or zombie child"
    );
    #[cfg(not(target_os = "linux"))]
    let _ = pid;
}
