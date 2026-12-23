const CORE_SPACE: &str = include_str!("../../src/space.rs");
const CORE_DIRECTORY: &str = include_str!("../../src/client/space_directory.rs");
const CORE_RAIL: &str = include_str!("../../src/client/space_rail.rs");
const CORE_LINKS: &str = include_str!("../../src/client/space_rail/links.rs");
const CORE_FILTERS: &str = include_str!("../../src/client/space_rail/filters.rs");
const CORE_ROOMS: &str = include_str!("../../src/client/rooms.rs");
const CORE_SOUNDBOARD_PICKER: &str = include_str!("../../src/client/soundboard_picker.rs");
const IPC_SPACE: &str = include_str!("../../../tungstn-ipc-types/src/space.rs");
const NODE_SPACES: &str = include_str!("../../../tungstn-node/src/commands/spaces.rs");

#[test]
fn hierarchy_display_has_no_raw_matrix_fallback() {
    for (name, source) in [
        ("tungstn-core space", CORE_SPACE),
        ("tungstn-core rooms", CORE_ROOMS),
        ("tungstn-core directory", CORE_DIRECTORY),
        ("tungstn-core rail", CORE_RAIL),
        ("tungstn-core local child state", CORE_LINKS),
        ("tungstn-core navigation filters", CORE_FILTERS),
        ("tungstn-core soundboard picker", CORE_SOUNDBOARD_PICKER),
        ("tungstn-node spaces", NODE_SPACES),
    ] {
        assert!(
            !source.contains("get_hierarchy"),
            "{name} must not issue raw Matrix hierarchy requests"
        );
        assert!(
            !source.contains("send_state_event_raw(\"m.space.child\""),
            "{name} must not mutate space children outside SDK UI"
        );
    }
    assert!(CORE_LINKS.contains("get_state_events_static::<SpaceChildEventContent>"));
    for source in [
        CORE_SPACE,
        CORE_DIRECTORY,
        CORE_RAIL,
        CORE_FILTERS,
        CORE_ROOMS,
        CORE_SOUNDBOARD_PICKER,
        NODE_SPACES,
    ] {
        assert!(
            !source.contains("SpaceChildEventContent"),
            "typed child state belongs to the local rail reader"
        );
    }
}

#[test]
fn ipc_exposes_only_sdk_ui_space_projections() {
    for legacy_name in [
        "SpaceChildSummary",
        "SpaceHierarchyEntry",
        "SpaceHierarchyRequest",
        "SpaceHierarchyPage",
        "child_room_ids",
        "child_space_ids",
    ] {
        assert!(
            !IPC_SPACE.contains(legacy_name),
            "legacy hierarchy contract {legacy_name} must remain removed"
        );
    }
}
