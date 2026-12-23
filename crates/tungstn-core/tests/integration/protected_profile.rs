//! Each stage runs in an isolated child process with its own SQLite extension registry, as does
//! the desktop sidecar.
use matrix_sdk_base::crypto::{OlmMachineBuilder, store::CryptoStore};
use matrix_sdk_sqlite::SqliteCryptoStore;
use tempfile::tempdir;
use tungstn_core::{App, search::SearchIndexService};
use zeroize::Zeroizing;

async fn verify_upgraded_profile(root: std::path::PathBuf, expected_identity: &str) {
    let account = root.join("alice");
    let search_file = root.join("search/search-index.sqlite3");
    let before = std::fs::read(&search_file).expect("read encrypted search database");
    assert!(App::open_protected(root.clone(), Zeroizing::new([0x90; 32])).is_err());
    assert_eq!(
        std::fs::read(&search_file).expect("reread encrypted search database"),
        before
    );
    let app = App::open_protected(root, Zeroizing::new([0x82; 32])).expect("cold reopen");
    let restored = SqliteCryptoStore::open(&account, None)
        .await
        .expect("reopen SDK pool");
    assert_eq!(
        restored
            .get_custom_value("identity-fixture")
            .await
            .expect("lookup"),
        Some(b"legacy-device-secret".to_vec())
    );
    let restored_identity = format!(
        "{:?}",
        restored
            .load_account()
            .await
            .expect("load migrated Olm account")
            .expect("original device")
            .static_data()
            .identity_keys()
    );
    assert_eq!(restored_identity, expected_identity);
    let connection = rusqlite::Connection::open(app.search().path()).expect("reopen search");
    let search_journal: String = connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .expect("read search journal mode");
    assert!(search_journal.eq_ignore_ascii_case("wal"));
    let crypto_conn = rusqlite::Connection::open(account.join("matrix-sdk-crypto.sqlite3"))
        .expect("reopen migrated crypto db");
    let crypto_journal: String = crypto_conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .expect("read crypto journal mode");
    assert!(crypto_journal.eq_ignore_ascii_case("wal"));
    drop(crypto_conn);
    assert_eq!(
        connection
            .query_row(
                "SELECT value FROM search_meta WHERE key = 'legacy'",
                [],
                |row| row.get::<_, String>(0)
            )
            .expect("legacy record"),
        "decrypted-message-fixture"
    );
    let found: String = connection
        .query_row(
            "SELECT body FROM indexed_events_fts WHERE indexed_events_fts MATCH 'migration'",
            [],
            |row| row.get(0),
        )
        .expect("query migrated full-text index");
    assert_eq!(found, "device migration search fixture");
}

#[tokio::test]
async fn migrates_plain_sdk_identity_and_search_and_reopens_encrypted_pools() {
    if let Ok(mode) = std::env::var("TUNGSTN_TEST_UPGRADE_MODE") {
        let root: std::path::PathBuf = std::env::var_os("TUNGSTN_TEST_UPGRADE_ROOT")
            .expect("upgrade root")
            .into();
        match mode.as_str() {
            "upgrade" => {
                App::open_protected(root, Zeroizing::new([0x82; 32])).expect("upgrade profile");
                return;
            }
            "verify" => {
                let expected_identity =
                    std::env::var("TUNGSTN_TEST_UPGRADE_IDENTITY").expect("expected identity");
                verify_upgraded_profile(root, &expected_identity).await;
                return;
            }
            other => panic!("unexpected upgrade mode {other}"),
        }
    }
    let temporary = tempdir().expect("temporary data directory");
    let root = temporary.path();
    let account = root.join("alice");
    let old_crypto = SqliteCryptoStore::open(&account, None)
        .await
        .expect("legacy SDK store");
    old_crypto
        .set_custom_value("identity-fixture", b"legacy-device-secret".to_vec())
        .await
        .expect("legacy identity");
    let machine =
        OlmMachineBuilder::new(matrix_sdk::ruma::user_id!("@alice:example.org"), "G".into())
            .with_crypto_store(old_crypto)
            .build()
            .await
            .expect("seed SDK device");
    let identity_debug = format!("{:?}", machine.identity_keys());
    drop(machine);
    let search_file = root.join("search/search-index.sqlite3");
    drop(SearchIndexService::open(&search_file).expect("legacy search schema"));
    let plain = rusqlite::Connection::open(&search_file).expect("legacy search connection");
    plain
        .execute(
            "INSERT INTO search_meta VALUES ('legacy', 'decrypted-message-fixture')",
            [],
        )
        .expect("write search value");
    plain.execute_batch("INSERT INTO indexed_events(rowid,client_id,room_id,event_id,sender_id,origin_server_ts,event_type,body,indexed_at_ms)
      VALUES (42,'alice','!r','$e','@s',1,'m.room.message','device migration search fixture',1);
      INSERT INTO indexed_events_fts(rowid,body) SELECT rowid,body FROM indexed_events;").expect("create indexed event");
    drop(plain);
    let sessions = root.join("sessions.json");
    std::fs::write(&sessions, br#"[{"client_id":"alice","homeserver_url":"https://example.org","user_id":"@alice:example.org","device_id":"G","access_token":"private-token-fixture","refresh_token":null}]"#).expect("legacy session");

    let unrelated = root.join("chromium/cache/matrix-sdk-crypto.sqlite3");
    std::fs::create_dir_all(unrelated.parent().expect("fixture directory"))
        .expect("create fixture directory");
    std::fs::write(&unrelated, b"other active database").expect("create unrelated database");
    let upgrade = std::process::Command::new(std::env::current_exe().expect("current test binary"))
        .arg("--exact")
        .arg(
            "protected_profile::migrates_plain_sdk_identity_and_search_and_reopens_encrypted_pools",
        )
        .env("TUNGSTN_TEST_UPGRADE_MODE", "upgrade")
        .env("TUNGSTN_TEST_UPGRADE_ROOT", root)
        .status()
        .expect("start isolated upgrade process");
    assert!(upgrade.success());
    assert_eq!(
        std::fs::read(unrelated).expect("read unrelated fixture"),
        b"other active database"
    );
    let verify = std::process::Command::new(std::env::current_exe().expect("current test binary"))
        .arg("--exact")
        .arg(
            "protected_profile::migrates_plain_sdk_identity_and_search_and_reopens_encrypted_pools",
        )
        .env("TUNGSTN_TEST_UPGRADE_MODE", "verify")
        .env("TUNGSTN_TEST_UPGRADE_ROOT", root)
        .env("TUNGSTN_TEST_UPGRADE_IDENTITY", &identity_debug)
        .status()
        .expect("start isolated verify process");
    assert!(verify.success());
    for (file, secret) in [
        (sessions, "private-token-fixture"),
        (
            account.join("matrix-sdk-crypto.sqlite3"),
            "legacy-device-secret",
        ),
        (search_file, "decrypted-message-fixture"),
    ] {
        let bytes = std::fs::read(file).expect("read protected file");
        assert!(!bytes.starts_with(b"SQLite format 3"));
        assert!(
            !bytes
                .windows(secret.len())
                .any(|part| part == secret.as_bytes())
        );
    }
}

#[tokio::test]
async fn recovers_encrypted_database_with_hot_rollback_journal_and_upgrades_to_wal() {
    let key = Zeroizing::new([0x82; 32]);
    let wrong_key = Zeroizing::new([0x90; 32]);
    if let Ok(mode) = std::env::var("TUNGSTN_TEST_HOT_JOURNAL_MODE") {
        let root: std::path::PathBuf = std::env::var_os("TUNGSTN_TEST_HOT_JOURNAL_ROOT")
            .expect("hot journal root")
            .into();
        let db_path = root.join("alice/matrix-sdk-crypto.sqlite3");
        match mode.as_str() {
            "seed" => {
                std::fs::create_dir_all(db_path.parent().expect("account dir"))
                    .expect("create account dir");
                let _app = App::open_protected(root, key).expect("open protected profile");
                let conn = rusqlite::Connection::open(&db_path).expect("open encrypted crypto db");
                conn.execute_batch(
                    "PRAGMA journal_mode = DELETE;
                     CREATE TABLE recovery_test (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
                     INSERT INTO recovery_test VALUES (1, 'committed-before-crash');",
                )
                .expect("seed committed data in DELETE mode");
                // Force dirty pages to spill to disk inside an uncommitted transaction so
                // SQLite writes a real encrypted rollback journal before the simulated crash.
                let large_blob = "X".repeat(64 * 1024);
                conn.execute_batch("PRAGMA cache_size = 1; BEGIN IMMEDIATE;")
                    .expect("begin uncommitted transaction");
                for id in 2..=32 {
                    conn.execute(
                        "INSERT INTO recovery_test VALUES (?1, ?2)",
                        (id, &large_blob),
                    )
                    .expect("insert uncommitted row");
                }
                conn.execute(
                    "UPDATE recovery_test SET payload = 'uncommitted-crash-data' WHERE id = 1",
                    [],
                )
                .expect("update uncommitted row");
                // Leak the open transaction and terminate immediately so SQLite leaves a hot journal.
                std::mem::forget(conn);
                std::process::exit(0);
            }
            "wrong_key" => {
                let Err(err) = App::open_protected(root, wrong_key) else {
                    panic!("wrong key must reject profile with hot journal");
                };
                assert!(
                    matches!(
                        err,
                        tungstn_core::error::CoreError::StorageProtection(
                            tungstn_core::error::StorageProtectionError::KeyMismatch
                        )
                    ),
                    "unexpected error for wrong key: {err:?}"
                );
                return;
            }
            "recover" => {
                let _app = App::open_protected(root, key).expect("recover hot rollback journal");
                let conn = rusqlite::Connection::open(&db_path).expect("open recovered crypto db");
                let journal_mode: String = conn
                    .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                    .expect("query journal mode");
                assert!(journal_mode.eq_ignore_ascii_case("wal"));
                let payload: String = conn
                    .query_row(
                        "SELECT payload FROM recovery_test WHERE id = 1",
                        [],
                        |row| row.get(0),
                    )
                    .expect("read committed row");
                assert_eq!(payload, "committed-before-crash");
                let count: i64 = conn
                    .query_row("SELECT count(*) FROM recovery_test", [], |row| row.get(0))
                    .expect("count rows");
                assert_eq!(count, 1);
                return;
            }
            other => panic!("unexpected mode {other}"),
        }
    }

    let temporary = tempdir().expect("temporary data directory");
    let root = temporary.path();
    let db_path = root.join("alice/matrix-sdk-crypto.sqlite3");
    let journal_path = root.join("alice/matrix-sdk-crypto.sqlite3-journal");

    let run_stage = |mode: &str| {
        std::process::Command::new(std::env::current_exe().expect("current test binary"))
            .arg("--exact")
            .arg("protected_profile::recovers_encrypted_database_with_hot_rollback_journal_and_upgrades_to_wal")
            .env("TUNGSTN_TEST_HOT_JOURNAL_MODE", mode)
            .env("TUNGSTN_TEST_HOT_JOURNAL_ROOT", root)
            .status()
            .expect("spawn isolated hot-journal stage")
    };

    assert!(run_stage("seed").success());
    let db_before = std::fs::read(&db_path).expect("read seeded db");
    let journal_before = std::fs::read(&journal_path).expect("hot rollback journal must exist");
    assert!(!journal_before.is_empty(), "hot journal must be non-empty");

    assert!(run_stage("wrong_key").success());
    assert_eq!(
        std::fs::read(&db_path).expect("reread db after wrong key"),
        db_before
    );
    assert_eq!(
        std::fs::read(&journal_path).expect("reread journal after wrong key"),
        journal_before
    );

    assert!(run_stage("recover").success());
    assert!(
        !journal_path.exists(),
        "hot rollback journal should be cleaned up after recovery"
    );
}

#[tokio::test]
async fn recovers_encrypted_wal_database_after_unclean_exit() {
    let key = Zeroizing::new([0x82; 32]);
    let wrong_key = Zeroizing::new([0x90; 32]);
    if let Ok(mode) = std::env::var("TUNGSTN_TEST_HOT_WAL_MODE") {
        let root: std::path::PathBuf = std::env::var_os("TUNGSTN_TEST_HOT_WAL_ROOT")
            .expect("hot wal root")
            .into();
        let db_path = root.join("alice/matrix-sdk-state.sqlite3");
        match mode.as_str() {
            "seed" => {
                std::fs::create_dir_all(db_path.parent().expect("account dir"))
                    .expect("create account dir");
                let _app = App::open_protected(root, key).expect("open protected profile");
                let conn = rusqlite::Connection::open(&db_path).expect("open encrypted state db");
                conn.execute_batch(
                    "PRAGMA journal_mode = WAL;
                     PRAGMA wal_autocheckpoint = 0;
                     CREATE TABLE wal_test (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
                     INSERT INTO wal_test VALUES (1, 'committed-before-checkpoint');",
                )
                .expect("seed base WAL table");
                // Checkpoint once so page 1 exists on disk, then write uncheckpointed WAL frames.
                conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                    .expect("checkpoint base table");
                conn.execute(
                    "INSERT INTO wal_test VALUES (2, 'committed-only-in-wal')",
                    [],
                )
                .expect("write committed WAL frame");
                std::mem::forget(conn);
                std::process::exit(0);
            }
            "wrong_key" => {
                let Err(err) = App::open_protected(root, wrong_key) else {
                    panic!("wrong key must reject profile with uncheckpointed WAL");
                };
                assert!(
                    matches!(
                        err,
                        tungstn_core::error::CoreError::StorageProtection(
                            tungstn_core::error::StorageProtectionError::KeyMismatch
                        )
                    ),
                    "unexpected error for wrong key: {err:?}"
                );
                return;
            }
            "recover" => {
                let _app = App::open_protected(root, key).expect("recover uncheckpointed WAL");
                let conn = rusqlite::Connection::open(&db_path).expect("open recovered state db");
                let journal_mode: String = conn
                    .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                    .expect("query journal mode");
                assert!(journal_mode.eq_ignore_ascii_case("wal"));
                let payload: String = conn
                    .query_row("SELECT payload FROM wal_test WHERE id = 2", [], |row| {
                        row.get(0)
                    })
                    .expect("read WAL-recovered row");
                assert_eq!(payload, "committed-only-in-wal");
                return;
            }
            other => panic!("unexpected mode {other}"),
        }
    }

    let temporary = tempdir().expect("temporary data directory");
    let root = temporary.path();
    let db_path = root.join("alice/matrix-sdk-state.sqlite3");
    let wal_path = root.join("alice/matrix-sdk-state.sqlite3-wal");
    let shm_path = root.join("alice/matrix-sdk-state.sqlite3-shm");

    let run_stage = |mode: &str| {
        std::process::Command::new(std::env::current_exe().expect("current test binary"))
            .arg("--exact")
            .arg("protected_profile::recovers_encrypted_wal_database_after_unclean_exit")
            .env("TUNGSTN_TEST_HOT_WAL_MODE", mode)
            .env("TUNGSTN_TEST_HOT_WAL_ROOT", root)
            .status()
            .expect("spawn isolated hot-wal stage")
    };

    assert!(run_stage("seed").success());
    let _ = std::fs::remove_file(&shm_path);
    let db_before = std::fs::read(&db_path).expect("read seeded wal db");
    let wal_before = std::fs::read(&wal_path).expect("uncheckpointed wal must exist");
    assert!(!wal_before.is_empty(), "wal file must be non-empty");

    assert!(run_stage("wrong_key").success());
    assert_eq!(
        std::fs::read(&db_path).expect("reread wal db after wrong key"),
        db_before
    );
    assert_eq!(
        std::fs::read(&wal_path).expect("reread wal after wrong key"),
        wal_before
    );

    assert!(run_stage("recover").success());
}

#[tokio::test]
async fn rejects_mismatched_key_hot_journal_without_mutation_even_when_sessions_match() {
    let key_a = Zeroizing::new([0x82; 32]);
    let key_b = Zeroizing::new([0x90; 32]);
    if let Ok(mode) = std::env::var("TUNGSTN_TEST_MIXED_KEY_MODE") {
        let root: std::path::PathBuf = std::env::var_os("TUNGSTN_TEST_MIXED_KEY_ROOT")
            .expect("mixed key root")
            .into();
        let db_path = root.join("alice/matrix-sdk-crypto.sqlite3");
        match mode.as_str() {
            "seed_db_a" => {
                std::fs::create_dir_all(db_path.parent().expect("account dir"))
                    .expect("create account dir");
                let _app = App::open_protected(root, key_a).expect("open profile with key A");
                let conn = rusqlite::Connection::open(&db_path).expect("open encrypted crypto db");
                conn.execute_batch(
                    "PRAGMA journal_mode = DELETE;
                     CREATE TABLE t (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
                     INSERT INTO t VALUES (1, 'key-a-committed');",
                )
                .expect("seed committed data");
                let blob = "Y".repeat(64 * 1024);
                conn.execute_batch("PRAGMA cache_size = 1; BEGIN IMMEDIATE;")
                    .expect("begin uncommitted tx");
                for id in 2..=24 {
                    conn.execute("INSERT INTO t VALUES (?1, ?2)", (id, &blob))
                        .expect("insert uncommitted row");
                }
                std::mem::forget(conn);
                std::process::exit(0);
            }
            "seed_sessions_b" => {
                let sessions_dir = root.join("key_b_sessions");
                std::fs::create_dir_all(&sessions_dir).expect("create temp sessions dir");
                std::fs::write(
                    sessions_dir.join("sessions.json"),
                    br#"[{"client_id":"bob","homeserver_url":"https://example.org","user_id":"@bob:example.org","device_id":"B","access_token":"tok","refresh_token":null}]"#,
                )
                .expect("write plain sessions");
                let _app =
                    App::open_protected(sessions_dir.clone(), key_b).expect("seal sessions key B");
                std::fs::copy(
                    sessions_dir.join("sessions.json"),
                    root.join("sessions.json"),
                )
                .expect("copy key-B sessions into profile");
                let _ = std::fs::remove_dir_all(&sessions_dir);
                return;
            }
            "open_with_key_b" => {
                let Err(err) = App::open_protected(root, key_b) else {
                    panic!("mismatched DB key must fail even when sessions.json matches key B");
                };
                assert!(
                    matches!(
                        err,
                        tungstn_core::error::CoreError::StorageProtection(
                            tungstn_core::error::StorageProtectionError::KeyMismatch
                        )
                    ),
                    "expected KeyMismatch, got {err:?}"
                );
                return;
            }
            other => panic!("unexpected mode {other}"),
        }
    }

    let temporary = tempdir().expect("temporary data directory");
    let root = temporary.path();
    let db_path = root.join("alice/matrix-sdk-crypto.sqlite3");
    let journal_path = root.join("alice/matrix-sdk-crypto.sqlite3-journal");

    let run_stage = |mode: &str| {
        std::process::Command::new(std::env::current_exe().expect("current test binary"))
            .arg("--exact")
            .arg("protected_profile::rejects_mismatched_key_hot_journal_without_mutation_even_when_sessions_match")
            .env("TUNGSTN_TEST_MIXED_KEY_MODE", mode)
            .env("TUNGSTN_TEST_MIXED_KEY_ROOT", root)
            .status()
            .expect("spawn isolated mixed-key stage")
    };

    assert!(run_stage("seed_db_a").success());
    assert!(run_stage("seed_sessions_b").success());

    let db_before = std::fs::read(&db_path).expect("read key-A db");
    let journal_before = std::fs::read(&journal_path).expect("read key-A hot journal");
    assert!(!journal_before.is_empty());

    assert!(run_stage("open_with_key_b").success());
    assert_eq!(
        std::fs::read(&db_path).expect("db must remain unchanged"),
        db_before
    );
    assert_eq!(
        std::fs::read(&journal_path).expect("hot journal must remain intact"),
        journal_before
    );
}

#[cfg(unix)]
#[tokio::test]
async fn rejects_readonly_encrypted_wal_databases_clean_and_with_hot_wal() {
    use std::os::unix::fs::PermissionsExt;

    let key = Zeroizing::new([0x82; 32]);
    if let Ok(mode) = std::env::var("TUNGSTN_TEST_RO_WAL_MODE") {
        let root: std::path::PathBuf = std::env::var_os("TUNGSTN_TEST_RO_WAL_ROOT")
            .expect("ro wal root")
            .into();
        let db_path = root.join("alice/matrix-sdk-state.sqlite3");
        match mode.as_str() {
            "seed_clean" => {
                std::fs::create_dir_all(db_path.parent().expect("account dir"))
                    .expect("create account dir");
                let _app = App::open_protected(root, key).expect("open profile");
                let conn = rusqlite::Connection::open(&db_path).expect("open encrypted state db");
                conn.execute_batch(
                    "PRAGMA journal_mode = WAL;
                     CREATE TABLE ro_test (id INTEGER PRIMARY KEY);
                     INSERT INTO ro_test VALUES (1);",
                )
                .expect("seed clean WAL db");
                return;
            }
            "seed_hot_wal" => {
                std::fs::create_dir_all(db_path.parent().expect("account dir"))
                    .expect("create account dir");
                let _app = App::open_protected(root, key).expect("open profile");
                let conn = rusqlite::Connection::open(&db_path).expect("open encrypted state db");
                conn.execute_batch(
                    "PRAGMA journal_mode = WAL;
                     PRAGMA wal_autocheckpoint = 0;
                     CREATE TABLE ro_test (id INTEGER PRIMARY KEY);
                     INSERT INTO ro_test VALUES (1);
                     PRAGMA wal_checkpoint(TRUNCATE);
                     INSERT INTO ro_test VALUES (2);",
                )
                .expect("seed hot WAL db");
                std::mem::forget(conn);
                std::process::exit(0);
            }
            "expect_readonly" => {
                let Err(err) = App::open_protected(root, key) else {
                    panic!("read-only WAL database must fail App::open_protected");
                };
                assert!(
                    matches!(
                        err.classify_storage_startup_failure(),
                        tungstn_core::error::StorageFailureKind::DatabaseReadonly { .. }
                    ),
                    "expected DatabaseReadonly, got {err:?}"
                );
                return;
            }
            other => panic!("unexpected mode {other}"),
        }
    }

    for seed_mode in ["seed_clean", "seed_hot_wal"] {
        let temporary = tempdir().expect("temporary data directory");
        let root = temporary.path();
        let db_path = root.join("alice/matrix-sdk-state.sqlite3");
        let wal_path = root.join("alice/matrix-sdk-state.sqlite3-wal");
        let shm_path = root.join("alice/matrix-sdk-state.sqlite3-shm");

        let run_stage = |mode: &str| {
            std::process::Command::new(std::env::current_exe().expect("current test binary"))
                .arg("--exact")
                .arg("protected_profile::rejects_readonly_encrypted_wal_databases_clean_and_with_hot_wal")
                .env("TUNGSTN_TEST_RO_WAL_MODE", mode)
                .env("TUNGSTN_TEST_RO_WAL_ROOT", root)
                .status()
                .expect("spawn isolated ro-wal stage")
        };

        assert!(run_stage(seed_mode).success());
        let _ = std::fs::remove_file(&shm_path);
        std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o400))
            .expect("chmod 0400 db");
        if wal_path.exists() {
            std::fs::set_permissions(&wal_path, std::fs::Permissions::from_mode(0o400))
                .expect("chmod 0400 wal");
        }

        assert!(run_stage("expect_readonly").success());
        assert!(
            !shm_path.exists(),
            "read-only WAL check must not create a stray -shm file ({seed_mode})"
        );

        let _ = std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o600));
        if wal_path.exists() {
            let _ = std::fs::set_permissions(&wal_path, std::fs::Permissions::from_mode(0o600));
        }
    }
}
