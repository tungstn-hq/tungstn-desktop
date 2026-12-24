//! Each stage runs in an isolated child process with its own SQLite extension registry, as does
//! the desktop sidecar.
use aws_lc_rs::{aead, hkdf};
use matrix_sdk_base::crypto::{OlmMachineBuilder, store::CryptoStore};
use matrix_sdk_sqlite::SqliteCryptoStore;
use tempfile::tempdir;
use tungstn_core::{App, search::SearchIndexService};
use zeroize::Zeroizing;

fn seal_sessions_fixture(master: &[u8; 32], plaintext: &[u8]) -> Vec<u8> {
    const MAGIC: &[u8] = b"TGSSESS1";
    let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, b"Tungstn desktop storage v1");
    let prk = salt.extract(master);
    let info: [&[u8]; 2] = [b"sessions AEAD", b""];
    let mut key_bytes = [0u8; 32];
    prk.expand(&info, hkdf::HKDF_SHA256)
        .expect("expand session key")
        .fill(&mut key_bytes)
        .expect("fill session key");
    let cipher = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes).expect("session cipher key"),
    );
    let nonce = [0x42u8; 12];
    let mut payload = plaintext.to_vec();
    cipher
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(MAGIC),
            &mut payload,
        )
        .expect("seal session fixture");
    let mut output = Vec::with_capacity(MAGIC.len() + nonce.len() + payload.len());
    output.extend_from_slice(MAGIC);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&payload);
    output
}

fn seal_gif_credentials_fixture(master: &[u8; 32], plaintext: &[u8]) -> Vec<u8> {
    const MAGIC: &[u8] = b"TGSGIFK1";
    let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, b"Tungstn desktop storage v1");
    let prk = salt.extract(master);
    let info: [&[u8]; 2] = [b"gif search credentials AEAD", b""];
    let mut key_bytes = [0u8; 32];
    prk.expand(&info, hkdf::HKDF_SHA256)
        .expect("expand gif credentials key")
        .fill(&mut key_bytes)
        .expect("fill gif credentials key");
    let cipher = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes).expect("gif cipher key"),
    );
    let nonce = [0x24u8; 12];
    let mut payload = plaintext.to_vec();
    cipher
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(MAGIC),
            &mut payload,
        )
        .expect("seal gif credentials fixture");
    let mut output = Vec::with_capacity(MAGIC.len() + nonce.len() + payload.len());
    output.extend_from_slice(MAGIC);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&payload);
    output
}

async fn verify_encrypted_profile(root: std::path::PathBuf, expected_identity: &str) {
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
        Some(b"encrypted-device-secret".to_vec())
    );
    let restored_identity = format!(
        "{:?}",
        restored
            .load_account()
            .await
            .expect("load encrypted Olm account")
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
        .expect("reopen encrypted crypto db");
    let crypto_journal: String = crypto_conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .expect("read crypto journal mode");
    assert!(crypto_journal.eq_ignore_ascii_case("wal"));
    drop(crypto_conn);
    assert_eq!(
        connection
            .query_row(
                "SELECT value FROM search_meta WHERE key = 'fixture'",
                [],
                |row| row.get::<_, String>(0)
            )
            .expect("search record"),
        "decrypted-message-fixture"
    );
    let found: String = connection
        .query_row(
            "SELECT body FROM indexed_events_fts WHERE indexed_events_fts MATCH 'protected'",
            [],
            |row| row.get(0),
        )
        .expect("query encrypted full-text index");
    assert_eq!(found, "device protected search fixture");
}

#[tokio::test]
async fn persists_and_reopens_encrypted_sdk_identity_and_search_pools() {
    let key = Zeroizing::new([0x82; 32]);
    if let Ok(mode) = std::env::var("TUNGSTN_TEST_PROTECTED_MODE") {
        let root: std::path::PathBuf = std::env::var_os("TUNGSTN_TEST_PROTECTED_ROOT")
            .expect("protected root")
            .into();
        match mode.as_str() {
            "seed" => {
                let app = App::open_protected(root.clone(), key).expect("open protected profile");
                let account = root.join("alice");
                let crypto = SqliteCryptoStore::open(&account, None)
                    .await
                    .expect("open encrypted SDK store");
                crypto
                    .set_custom_value("identity-fixture", b"encrypted-device-secret".to_vec())
                    .await
                    .expect("store identity fixture");
                let machine = OlmMachineBuilder::new(
                    matrix_sdk::ruma::user_id!("@alice:example.org"),
                    "G".into(),
                )
                .with_crypto_store(crypto)
                .build()
                .await
                .expect("seed SDK device");
                std::fs::write(
                    root.join("expected-identity.txt"),
                    format!("{:?}", machine.identity_keys()),
                )
                .expect("write identity fixture");
                drop(machine);
                let conn = rusqlite::Connection::open(app.search().path()).expect("open search db");
                conn.execute(
                    "INSERT INTO search_meta VALUES ('fixture', 'decrypted-message-fixture')",
                    [],
                )
                .expect("write search value");
                conn.execute_batch(
                    "INSERT INTO indexed_events(rowid,client_id,room_id,event_id,sender_id,origin_server_ts,event_type,body,indexed_at_ms)
                     VALUES (42,'alice','!r','$e','@s',1,'m.room.message','device protected search fixture',1);
                     INSERT INTO indexed_events_fts(rowid,body) SELECT rowid,body FROM indexed_events;",
                )
                .expect("create indexed event");
                drop(conn);
                let sealed = seal_sessions_fixture(
                    &[0x82; 32],
                    br#"[{"client_id":"alice","homeserver_url":"https://example.org","user_id":"@alice:example.org","device_id":"G","access_token":"private-token-fixture","refresh_token":null}]"#,
                );
                std::fs::write(root.join("sessions.json"), sealed).expect("write sealed sessions");
                let sealed_gif = seal_gif_credentials_fixture(
                    &[0x82; 32],
                    br#"{"version":1,"accounts":{"alice":{"bound_api_base_url":"https://api.klipy.com/v2","api_key":"klipy-protected-fixture-key"}}}"#,
                );
                std::fs::write(root.join("gif-search-credentials.enc"), sealed_gif)
                    .expect("write sealed gif credentials");
                return;
            }
            "verify" => {
                let expected_identity = std::fs::read_to_string(root.join("expected-identity.txt"))
                    .expect("read expected identity");
                verify_encrypted_profile(root, &expected_identity).await;
                return;
            }
            other => panic!("unexpected protected mode {other}"),
        }
    }
    let temporary = tempdir().expect("temporary data directory");
    let root = temporary.path();
    let account = root.join("alice");
    let search_file = root.join("search/search-index.sqlite3");
    let sessions = root.join("sessions.json");
    let gif_credentials = root.join("gif-search-credentials.enc");
    let unrelated = root.join("chromium/cache/matrix-sdk-crypto.sqlite3");
    std::fs::create_dir_all(unrelated.parent().expect("fixture directory"))
        .expect("create fixture directory");
    std::fs::write(&unrelated, b"other active database").expect("create unrelated database");

    let run_stage = |mode: &str| {
        std::process::Command::new(std::env::current_exe().expect("current test binary"))
            .arg("--exact")
            .arg("protected_profile::persists_and_reopens_encrypted_sdk_identity_and_search_pools")
            .env("TUNGSTN_TEST_PROTECTED_MODE", mode)
            .env("TUNGSTN_TEST_PROTECTED_ROOT", root)
            .status()
            .expect("start isolated protected stage")
    };

    assert!(run_stage("seed").success());
    assert_eq!(
        std::fs::read(unrelated).expect("read unrelated fixture"),
        b"other active database"
    );
    assert!(run_stage("verify").success());
    for (file, secret) in [
        (sessions, "private-token-fixture"),
        (gif_credentials, "klipy-protected-fixture-key"),
        (
            account.join("matrix-sdk-crypto.sqlite3"),
            "encrypted-device-secret",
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
async fn rejects_plaintext_databases_and_sessions_without_mutation() {
    if let Ok(mode) = std::env::var("TUNGSTN_TEST_PLAIN_REJECT_MODE") {
        let root: std::path::PathBuf = std::env::var_os("TUNGSTN_TEST_PLAIN_REJECT_ROOT")
            .expect("plain reject root")
            .into();
        let Err(err) = App::open_protected(root, Zeroizing::new([0x82; 32])) else {
            panic!("plaintext {mode} must fail closed");
        };
        assert!(
            matches!(
                err,
                tungstn_core::error::CoreError::StorageProtection(
                    tungstn_core::error::StorageProtectionError::KeyMismatch
                )
            ),
            "expected KeyMismatch for plaintext {mode}, got {err:?}"
        );
        return;
    }

    let run_reject = |mode: &str, root: &std::path::Path| {
        std::process::Command::new(std::env::current_exe().expect("current test binary"))
            .arg("--exact")
            .arg("protected_profile::rejects_plaintext_databases_and_sessions_without_mutation")
            .env("TUNGSTN_TEST_PLAIN_REJECT_MODE", mode)
            .env("TUNGSTN_TEST_PLAIN_REJECT_ROOT", root)
            .status()
            .expect("spawn plaintext rejection stage")
    };

    // Plaintext sessions.json fails closed without modifying the file.
    {
        let dir = tempdir().expect("tempdir");
        let sessions = dir.path().join("sessions.json");
        let raw = br#"[{"client_id":"alice"}]"#;
        std::fs::write(&sessions, raw).expect("write plaintext sessions");
        assert!(run_reject("sessions", dir.path()).success());
        assert_eq!(std::fs::read(&sessions).expect("reread sessions"), raw);
    }

    // Plaintext gif-search-credentials.enc fails closed without modifying the file.
    {
        let dir = tempdir().expect("tempdir");
        let creds = dir.path().join("gif-search-credentials.enc");
        let raw = br#"{"version":1,"accounts":{"alice":{"bound_api_base_url":"https://api.klipy.com/v2","api_key":"plaintext-key"}}}"#;
        std::fs::write(&creds, raw).expect("write plaintext gif credentials");
        assert!(run_reject("gif-credentials", dir.path()).success());
        assert_eq!(std::fs::read(&creds).expect("reread gif credentials"), raw);
    }

    // Plaintext SQLite search database fails closed without modifying the file.
    {
        let dir = tempdir().expect("tempdir");
        let search_file = dir.path().join("search/search-index.sqlite3");
        drop(SearchIndexService::open(&search_file).expect("create plaintext search db"));
        let before = std::fs::read(&search_file).expect("read plaintext search db");
        assert!(before.starts_with(b"SQLite format 3\0"));
        assert!(run_reject("search", dir.path()).success());
        assert_eq!(
            std::fs::read(&search_file).expect("reread plaintext search db"),
            before
        );
    }

    // Plaintext SDK crypto database fails closed without modifying the file or unrelated paths.
    {
        let dir = tempdir().expect("tempdir");
        let account = dir.path().join("alice");
        let crypto = SqliteCryptoStore::open(&account, None)
            .await
            .expect("create plaintext crypto db");
        drop(crypto);
        let crypto_file = account.join("matrix-sdk-crypto.sqlite3");
        let before = std::fs::read(&crypto_file).expect("read plaintext crypto db");
        assert!(before.starts_with(b"SQLite format 3\0"));
        let unrelated = dir.path().join("chromium/cache/matrix-sdk-crypto.sqlite3");
        std::fs::create_dir_all(unrelated.parent().expect("unrelated dir")).expect("mkdir");
        std::fs::write(&unrelated, b"other active database").expect("write unrelated");
        assert!(run_reject("crypto", dir.path()).success());
        assert_eq!(
            std::fs::read(&crypto_file).expect("reread plaintext crypto db"),
            before
        );
        assert_eq!(
            std::fs::read(&unrelated).expect("reread unrelated"),
            b"other active database"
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
                let sealed = seal_sessions_fixture(
                    &key_b,
                    br#"[{"client_id":"bob","homeserver_url":"https://example.org","user_id":"@bob:example.org","device_id":"B","access_token":"tok","refresh_token":null}]"#,
                );
                std::fs::write(root.join("sessions.json"), sealed)
                    .expect("write key-B sessions into profile");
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
