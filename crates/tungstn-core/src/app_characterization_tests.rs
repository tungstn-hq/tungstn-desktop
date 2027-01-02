use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{App, AppServices, config::PreferenceValue, error::Result};

struct TestDataDir(PathBuf);

impl TestDataDir {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!(
            "tungstn-core-app-characterization-tests-{}",
            Uuid::new_v4()
        )))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDataDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn from_parts_preserves_supplied_service_identities_without_lifecycle_work() -> Result<()> {
    let data_dir = TestDataDir::new();
    let services = AppServices::open(data_dir.path().to_path_buf())?;

    let clients = services.clients.clone();
    let preferences = services.preferences.clone();
    let media_cache = services.media_cache.clone();
    let emoji_healing = services.emoji_healing.clone();
    let store = services.store.clone();
    let events = services.events.clone();
    let search = services.search.clone();
    let foreground_gate = services.foreground_gate.clone();
    let background_budget = services.background_budget.clone();
    let timeline_mgr = services.timeline_mgr.clone();
    let voip = services.voip.clone();

    let persisted_sessions = b"assembly must not restore this session state";
    std::fs::write(store.sessions_path(), persisted_sessions)?;

    let app = App::from_parts(services);

    assert!(Arc::ptr_eq(app.clients(), &clients));
    assert!(Arc::ptr_eq(app.preferences(), &preferences));
    assert!(Arc::ptr_eq(app.media_cache(), &media_cache));
    assert!(Arc::ptr_eq(app.emoji_healing(), &emoji_healing));
    assert!(Arc::ptr_eq(app.store(), &store));
    assert!(Arc::ptr_eq(app.events(), &events));
    assert!(Arc::ptr_eq(app.search(), &search));
    assert!(Arc::ptr_eq(app.foreground_gate(), &foreground_gate));
    assert!(Arc::ptr_eq(app.background_budget(), &background_budget));
    assert!(Arc::ptr_eq(app.timelines(), &timeline_mgr));
    assert!(Arc::ptr_eq(app.voip(), &voip));

    assert!(app.clients().client_ids().is_empty());
    assert_eq!(
        std::fs::read(app.store().sessions_path())?,
        persisted_sessions
    );

    Ok(())
}

#[test]
fn new_composes_available_services_with_shared_cross_cutting_dependencies() -> Result<()> {
    let data_dir = TestDataDir::new();
    let app = App::new(data_dir.path().to_path_buf())?;

    assert!(Arc::ptr_eq(app.events(), &app.clients().events));
    assert!(Arc::ptr_eq(app.search(), &app.clients().search));
    assert!(Arc::ptr_eq(
        app.background_budget(),
        app.search().background_budget()
    ));
    assert!(Arc::ptr_eq(
        app.foreground_gate(),
        app.timelines().foreground_gate()
    ));
    assert!(Arc::ptr_eq(
        app.foreground_gate(),
        app.background_budget().foreground_gate()
    ));

    assert_eq!(
        app.preferences().get("characterization.missing"),
        PreferenceValue::Null
    );
    assert!(!app.media_cache().has("mxc://example.org/missing"));

    let emoji_stats = app.clients().get_emoji_cache_stats();
    assert_eq!(emoji_stats.cached_count, 0);
    assert_eq!(emoji_stats.total_size_bytes, 0);
    assert!(
        app.emoji_healing()
            .get("client", "!room:example.org", "emoji")
            .is_none()
    );
    assert!(!app.timelines().is_open("client", "!room:example.org"));
    assert!(
        app.voip()
            .get_room_voice_e2ee_status("client", "!room:example.org")
            .is_err()
    );

    let _app_events = app.events().subscribe();

    Ok(())
}

#[test]
fn new_owns_expected_data_paths_and_bootstrap_artifacts() -> Result<()> {
    let data_dir = TestDataDir::new();
    let app = App::new(data_dir.path().to_path_buf())?;

    assert_eq!(app.store().root(), data_dir.path());
    assert_eq!(app.clients().data_dir, data_dir.path());
    assert_eq!(app.clients().sessions_path, app.store().sessions_path());

    assert!(app.store().media_cache_dir().is_dir());
    assert!(
        app.store()
            .search_index_path()
            .parent()
            .is_some_and(Path::is_dir)
    );
    assert!(app.store().search_index_path().is_file());

    assert!(!app.store().preferences_path().exists());
    assert!(!app.store().emoji_healing_path().exists());
    assert!(!app.store().sessions_path().exists());
    assert!(!app.store().gif_search_credentials_path().exists());

    Ok(())
}

#[test]
fn new_does_not_restore_or_rewrite_persisted_sessions() -> Result<()> {
    let data_dir = TestDataDir::new();
    std::fs::create_dir_all(data_dir.path())?;

    let sessions_path = data_dir.path().join("sessions.json");
    let persisted_sessions = b"intentionally malformed session state";
    std::fs::write(&sessions_path, persisted_sessions)?;

    let app = App::new(data_dir.path().to_path_buf())?;

    assert!(app.clients().client_ids().is_empty());
    assert_eq!(std::fs::read(&sessions_path)?, persisted_sessions);

    Ok(())
}

#[test]
fn malformed_preferences_fail_without_replacing_user_state_or_bootstrapping_search() -> Result<()> {
    let data_dir = TestDataDir::new();
    std::fs::create_dir_all(data_dir.path())?;

    let preferences_path = data_dir.path().join("preferences.json");
    let invalid_preferences = b"{ definitely-not-valid-json";
    std::fs::write(&preferences_path, invalid_preferences)?;

    let result = App::new(data_dir.path().to_path_buf());

    assert!(result.is_err());
    assert_eq!(std::fs::read(&preferences_path)?, invalid_preferences);
    assert!(!data_dir.path().join("search").exists());
    assert!(!data_dir.path().join("sessions.json").exists());

    Ok(())
}
