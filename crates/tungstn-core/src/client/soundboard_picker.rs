//! Space-aware soundboard picker projection derived from `matrix-sdk` and `matrix-sdk-ui`.
//!
//! Resolves joined room/Space soundboard packs against the user's `SpaceRailSnapshot` and
//! `SpaceRoomFilter` graph entirely on the Rust side so zero Matrix hierarchy logic leaks to the
//! desktop frontend.

use std::collections::{HashMap, HashSet, VecDeque};

use matrix_sdk::{Room as MatrixRoom, RoomState, ruma::OwnedRoomId};
use tungstn_ipc_types::{
    RoomMembership, SoundboardPack, SoundboardPackScope, SoundboardPickerCatalog,
    SoundboardPickerRoomGroup, SoundboardPickerRoomKind, SoundboardPickerSection,
    SoundboardPickerSectionKind, SoundboardPickerSound, SpaceRailSnapshot, SpaceRoomFilter,
    SpaceSummary,
};

use crate::{
    client::{
        ClientManager,
        runtime::parent_space_ids_from_filters,
        soundboard::{
            collect_personal_packs, collect_subscribed_packs, fetch_account_data_best_effort,
            fetch_soundboard_rooms_best_effort, filter_non_vault_refs, observe_vault_rooms,
        },
    },
    error::Result,
    media::validated_mxc,
    room::{RoomHandle, soundboard::read_local_room_soundboard_packs},
    soundboard::{
        PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE, parse_personal_soundboard_rooms,
        parse_soundboard_room_refs,
    },
    soundboard_defaults::{
        BUILTIN_SOUNDBOARD_ROOM_ID, DEFAULT_SOUNDBOARD_PACK_DISPLAY_NAME, builtin_soundboard_packs,
    },
};

const VOIP_ROOM_TYPE: &str = "org.matrix.msc3417.call";

#[derive(Debug, Clone)]
struct PickerRoomMeta {
    room_id: String,
    display_name: String,
    avatar_url: Option<String>,
    room_kind: SoundboardPickerRoomKind,
    is_encrypted: bool,
    is_space: bool,
}

#[derive(Debug, Clone)]
struct PickerRoomSource {
    meta: PickerRoomMeta,
    packs: Vec<SoundboardPack>,
}

#[derive(Debug, Clone, Copy)]
enum SpacePlacement<'a> {
    RootSpace(&'a str),
    ChildOfSpace { root_id: &'a str, child_rank: usize },
}

fn picker_room_kind(room: &MatrixRoom) -> SoundboardPickerRoomKind {
    if room.is_space() {
        SoundboardPickerRoomKind::Space
    } else if room
        .room_type()
        .as_ref()
        .is_some_and(|room_type| room_type.as_str() == VOIP_ROOM_TYPE)
    {
        SoundboardPickerRoomKind::Voice
    } else {
        SoundboardPickerRoomKind::Text
    }
}

async fn room_meta_for_picker(room: &MatrixRoom) -> PickerRoomMeta {
    let display_name = room
        .display_name()
        .await
        .map(|name| name.to_string())
        .ok()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| room.room_id().to_string());
    let avatar_url = room
        .avatar_url()
        .and_then(|url| validated_mxc(url.as_str()).map(str::to_owned));
    let is_space = room.is_space();
    PickerRoomMeta {
        room_id: room.room_id().to_string(),
        display_name,
        avatar_url,
        room_kind: picker_room_kind(room),
        is_encrypted: !is_space && room.encryption_state().is_encrypted(),
        is_space,
    }
}

fn merge_room_packs(target: &mut Vec<SoundboardPack>, incoming: Vec<SoundboardPack>) {
    let mut existing_keys: HashSet<String> =
        target.iter().map(|pack| pack.pack_key.clone()).collect();
    for pack in incoming {
        if existing_keys.insert(pack.pack_key.clone()) {
            target.push(pack);
        }
    }
    target.sort_by(|left, right| left.pack_key.cmp(&right.pack_key));
}

fn collect_allowed_local_mxcs(
    active_room_id: &str,
    direct_parent_space_ids: &HashSet<String>,
    room_sources: &[PickerRoomSource],
) -> HashSet<String> {
    let mut allowed = HashSet::new();
    for source in room_sources {
        let is_active = source.meta.room_id == active_room_id;
        let is_direct_parent = direct_parent_space_ids.contains(&source.meta.room_id);
        if !is_active && !is_direct_parent {
            continue;
        }
        for pack in &source.packs {
            for item in &pack.sounds {
                if item.url.is_empty() {
                    continue;
                }
                if is_active || !item.has_encrypted_file {
                    allowed.insert(item.url.clone());
                }
            }
        }
    }
    allowed
}

fn project_packs_to_sounds(
    active_room_id: &str,
    direct_parent_space_ids: &HashSet<String>,
    allowed_local_mxcs: &HashSet<String>,
    packs: &[SoundboardPack],
    allow_encrypted_in_active_room: bool,
) -> Vec<SoundboardPickerSound> {
    let mut seen = HashSet::new();
    let mut sounds = Vec::new();
    for pack in packs {
        for item in &pack.sounds {
            // Strict-E2EE clips are strictly room-only: never expose or play them outside
            // their owning room.
            if item.has_encrypted_file
                && (!allow_encrypted_in_active_room || pack.room_id != active_room_id)
            {
                continue;
            }
            let dedupe_key = (
                pack.room_id.as_str(),
                pack.pack_key.as_str(),
                item.shortcode.as_str(),
            );
            if !seen.insert(dedupe_key) {
                continue;
            }
            let is_local_allowed = pack.room_id == active_room_id
                || (!item.has_encrypted_file
                    && (direct_parent_space_ids.contains(&pack.room_id)
                        || allowed_local_mxcs.contains(&item.url)));
            sounds.push(SoundboardPickerSound {
                room_id: pack.room_id.clone(),
                pack_key: pack.pack_key.clone(),
                pack_display_name: pack.display_name.clone(),
                scope: pack.scope,
                item: item.clone(),
                is_external: !is_local_allowed,
            });
        }
    }
    sounds
}

struct SpaceBucket<'a> {
    summary: &'a SpaceSummary,
    rail_index: usize,
    is_active_context: bool,
    direct_sounds: Vec<SoundboardPickerSound>,
    child_rooms: Vec<(usize, SoundboardPickerRoomGroup)>,
}

fn coalesce_room_sources(room_sources: Vec<PickerRoomSource>) -> Vec<PickerRoomSource> {
    let mut index_by_room: HashMap<String, usize> = HashMap::new();
    let mut merged: Vec<PickerRoomSource> = Vec::with_capacity(room_sources.len());
    for source in room_sources {
        if let Some(&idx) = index_by_room.get(&source.meta.room_id) {
            merge_room_packs(&mut merged[idx].packs, source.packs);
        } else {
            let idx = merged.len();
            index_by_room.insert(source.meta.room_id.clone(), idx);
            merged.push(source);
        }
    }
    merged
}

fn build_soundboard_picker_catalog(
    active_room_id: &str,
    rail_snapshot: &SpaceRailSnapshot,
    rail_filters: &[SpaceRoomFilter],
    direct_parent_space_ids: &HashSet<String>,
    room_sources: Vec<PickerRoomSource>,
    personal_packs: Vec<SoundboardPack>,
    builtin_packs: Vec<SoundboardPack>,
) -> SoundboardPickerCatalog {
    let room_sources = coalesce_room_sources(room_sources);
    let allowed_local_mxcs =
        collect_allowed_local_mxcs(active_room_id, direct_parent_space_ids, &room_sources);

    let filter_rooms_by_space: HashMap<&str, &[String]> = rail_filters
        .iter()
        .map(|filter| (filter.space_id.as_str(), filter.room_ids.as_slice()))
        .collect();

    // First register every joined root space in exact rail order so no root space can be
    // absorbed as a child of another root space even in cyclic or overlapping graphs.
    let mut placement_by_room_id: HashMap<&str, SpacePlacement<'_>> = HashMap::new();
    let mut space_buckets: HashMap<&str, SpaceBucket<'_>> = HashMap::new();

    for (rail_index, group) in rail_snapshot.groups.iter().enumerate() {
        if group.parent.membership != RoomMembership::Joined {
            continue;
        }
        let root_id = group.parent.space_id.as_str();
        placement_by_room_id.insert(root_id, SpacePlacement::RootSpace(root_id));
        space_buckets.insert(
            root_id,
            SpaceBucket {
                summary: &group.parent,
                rail_index,
                is_active_context: root_id == active_room_id,
                direct_sounds: Vec::new(),
                child_rooms: Vec::new(),
            },
        );
    }

    // Map every descendant of each root space (direct rooms, direct subspaces, and deeper
    // recursive descendants exposed by `SpaceService` filters) to their top-level siderail Space
    // in exact rail order. Shared rooms break ties by the first Space in `SpaceRailSnapshot`.
    for group in &rail_snapshot.groups {
        if group.parent.membership != RoomMembership::Joined {
            continue;
        }
        let root_id = group.parent.space_id.as_str();
        let mut next_rank = 0usize;
        let mut visited_spaces: HashSet<&str> = HashSet::from([root_id]);
        let mut pending_spaces: VecDeque<&str> = VecDeque::new();

        if let Some(direct_ids) = filter_rooms_by_space.get(root_id) {
            for descendant_id in *direct_ids {
                let id = descendant_id.as_str();
                if id == root_id {
                    continue;
                }
                placement_by_room_id
                    .entry(id)
                    .or_insert(SpacePlacement::ChildOfSpace {
                        root_id,
                        child_rank: next_rank,
                    });
                next_rank += 1;
                if filter_rooms_by_space.contains_key(id)
                    && !space_buckets.contains_key(id)
                    && visited_spaces.insert(id)
                {
                    pending_spaces.push_back(id);
                }
            }
        }

        for child_space in &group.children {
            if child_space.membership != RoomMembership::Joined {
                continue;
            }
            let child_space_id = child_space.space_id.as_str();
            if child_space_id == root_id {
                continue;
            }
            placement_by_room_id
                .entry(child_space_id)
                .or_insert(SpacePlacement::ChildOfSpace {
                    root_id,
                    child_rank: next_rank,
                });
            next_rank += 1;
            if visited_spaces.insert(child_space_id) {
                pending_spaces.push_back(child_space_id);
            }
        }

        while let Some(space_id) = pending_spaces.pop_front() {
            let Some(sub_ids) = filter_rooms_by_space.get(space_id) else {
                continue;
            };
            for descendant_id in *sub_ids {
                let id = descendant_id.as_str();
                if id == root_id {
                    continue;
                }
                placement_by_room_id
                    .entry(id)
                    .or_insert(SpacePlacement::ChildOfSpace {
                        root_id,
                        child_rank: next_rank,
                    });
                next_rank += 1;
                if filter_rooms_by_space.contains_key(id)
                    && !space_buckets.contains_key(id)
                    && visited_spaces.insert(id)
                {
                    pending_spaces.push_back(id);
                }
            }
        }
    }

    // Mark the parent space of the active voice room as the active context even if the active
    // room itself has no sounds yet (e.g. sibling rooms or the space itself do).
    if let Some(SpacePlacement::RootSpace(root_id) | SpacePlacement::ChildOfSpace { root_id, .. }) =
        placement_by_room_id.get(active_room_id).copied()
        && let Some(bucket) = space_buckets.get_mut(root_id)
    {
        bucket.is_active_context = true;
    }

    let mut standalone_space_sections: Vec<SoundboardPickerSection> = Vec::new();
    let mut standalone_room_sections: Vec<SoundboardPickerSection> = Vec::new();

    for source in room_sources {
        let sounds = project_packs_to_sounds(
            active_room_id,
            direct_parent_space_ids,
            &allowed_local_mxcs,
            &source.packs,
            true,
        );
        if sounds.is_empty() {
            continue;
        }

        match placement_by_room_id
            .get(source.meta.room_id.as_str())
            .copied()
        {
            Some(SpacePlacement::RootSpace(root_id)) => {
                if let Some(bucket) = space_buckets.get_mut(root_id) {
                    bucket.direct_sounds.extend(sounds);
                }
            }
            Some(SpacePlacement::ChildOfSpace {
                root_id,
                child_rank,
            }) => {
                if let Some(bucket) = space_buckets.get_mut(root_id) {
                    let is_active_room = source.meta.room_id == active_room_id;
                    if is_active_room {
                        bucket.is_active_context = true;
                    }
                    bucket.child_rooms.push((
                        child_rank,
                        SoundboardPickerRoomGroup {
                            room_id: source.meta.room_id,
                            display_name: source.meta.display_name,
                            avatar_url: source.meta.avatar_url,
                            room_kind: source.meta.room_kind,
                            is_encrypted: source.meta.is_encrypted,
                            is_active_room,
                            sounds,
                        },
                    ));
                }
            }
            None => {
                let is_active_context = source.meta.room_id == active_room_id;
                if source.meta.is_space {
                    standalone_space_sections.push(SoundboardPickerSection {
                        id: format!("space:{}", source.meta.room_id),
                        kind: SoundboardPickerSectionKind::Space,
                        source_id: Some(source.meta.room_id),
                        display_name: source.meta.display_name,
                        avatar_url: source.meta.avatar_url,
                        room_kind: Some(SoundboardPickerRoomKind::Space),
                        is_encrypted: false,
                        is_active_context,
                        sounds,
                        rooms: Vec::new(),
                    });
                } else {
                    standalone_room_sections.push(SoundboardPickerSection {
                        id: format!("room:{}", source.meta.room_id),
                        kind: SoundboardPickerSectionKind::Room,
                        source_id: Some(source.meta.room_id),
                        display_name: source.meta.display_name,
                        avatar_url: source.meta.avatar_url,
                        room_kind: Some(source.meta.room_kind),
                        is_encrypted: source.meta.is_encrypted,
                        is_active_context,
                        sounds,
                        rooms: Vec::new(),
                    });
                }
            }
        }
    }

    let mut ordered_space_buckets: Vec<SpaceBucket<'_>> = space_buckets
        .into_values()
        .filter(|bucket| !bucket.direct_sounds.is_empty() || !bucket.child_rooms.is_empty())
        .collect();
    ordered_space_buckets.sort_by(|left, right| {
        right
            .is_active_context
            .cmp(&left.is_active_context)
            .then_with(|| left.rail_index.cmp(&right.rail_index))
            .then_with(|| {
                left.summary
                    .display_name
                    .to_lowercase()
                    .cmp(&right.summary.display_name.to_lowercase())
            })
            .then_with(|| left.summary.space_id.cmp(&right.summary.space_id))
    });

    let mut space_sections: Vec<SoundboardPickerSection> = ordered_space_buckets
        .into_iter()
        .map(|mut bucket| {
            bucket
                .child_rooms
                .sort_by(|(left_rank, left), (right_rank, right)| {
                    right
                        .is_active_room
                        .cmp(&left.is_active_room)
                        .then_with(|| left_rank.cmp(right_rank))
                        .then_with(|| {
                            left.display_name
                                .to_lowercase()
                                .cmp(&right.display_name.to_lowercase())
                        })
                        .then_with(|| left.room_id.cmp(&right.room_id))
                });
            SoundboardPickerSection {
                id: format!("space:{}", bucket.summary.space_id),
                kind: SoundboardPickerSectionKind::Space,
                source_id: Some(bucket.summary.space_id.clone()),
                display_name: bucket.summary.display_name.clone(),
                avatar_url: bucket.summary.avatar_url.clone(),
                room_kind: Some(SoundboardPickerRoomKind::Space),
                is_encrypted: false,
                is_active_context: bucket.is_active_context,
                sounds: bucket.direct_sounds,
                rooms: bucket
                    .child_rooms
                    .into_iter()
                    .map(|(_, room_group)| room_group)
                    .collect(),
            }
        })
        .collect();

    standalone_space_sections.sort_by(|left, right| {
        right
            .is_active_context
            .cmp(&left.is_active_context)
            .then_with(|| {
                left.display_name
                    .to_lowercase()
                    .cmp(&right.display_name.to_lowercase())
            })
            .then_with(|| left.id.cmp(&right.id))
    });
    space_sections.extend(standalone_space_sections);

    standalone_room_sections.sort_by(|left, right| {
        right
            .is_active_context
            .cmp(&left.is_active_context)
            .then_with(|| {
                left.display_name
                    .to_lowercase()
                    .cmp(&right.display_name.to_lowercase())
            })
            .then_with(|| left.id.cmp(&right.id))
    });

    // Place the active context section (whether Space or standalone Room) first, followed by
    // remaining Spaces in siderail order, then remaining standalone Rooms.
    let mut sections = Vec::new();
    let mut active_sections = Vec::new();
    let mut other_space_sections = Vec::new();
    let mut other_room_sections = Vec::new();

    for section in space_sections {
        if section.is_active_context {
            active_sections.push(section);
        } else {
            other_space_sections.push(section);
        }
    }
    for section in standalone_room_sections {
        if section.is_active_context {
            active_sections.push(section);
        } else {
            other_room_sections.push(section);
        }
    }

    sections.extend(active_sections);
    sections.extend(other_space_sections);
    sections.extend(other_room_sections);

    // Personal vault sounds sit below room/space sections and above the built-in default set.
    let personal_sounds = project_packs_to_sounds(
        active_room_id,
        direct_parent_space_ids,
        &allowed_local_mxcs,
        &personal_packs,
        false,
    );
    if !personal_sounds.is_empty() {
        sections.push(SoundboardPickerSection {
            id: "personal".to_owned(),
            kind: SoundboardPickerSectionKind::Personal,
            source_id: None,
            display_name: "Personal".to_owned(),
            avatar_url: None,
            room_kind: None,
            is_encrypted: false,
            is_active_context: false,
            sounds: personal_sounds,
            rooms: Vec::new(),
        });
    }

    // Built-in default soundboard pack ALWAYS appears at the bottom.
    let builtin_display_name = builtin_packs
        .first()
        .and_then(|pack| pack.display_name.clone())
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_SOUNDBOARD_PACK_DISPLAY_NAME.to_owned());
    let builtin_sounds = project_packs_to_sounds(
        active_room_id,
        direct_parent_space_ids,
        &allowed_local_mxcs,
        &builtin_packs,
        false,
    );
    if !builtin_sounds.is_empty() {
        sections.push(SoundboardPickerSection {
            id: "built_in".to_owned(),
            kind: SoundboardPickerSectionKind::BuiltIn,
            source_id: Some(BUILTIN_SOUNDBOARD_ROOM_ID.to_owned()),
            display_name: builtin_display_name,
            avatar_url: None,
            room_kind: None,
            is_encrypted: false,
            is_active_context: false,
            sounds: builtin_sounds,
            rooms: Vec::new(),
        });
    }

    SoundboardPickerCatalog {
        room_id: active_room_id.to_owned(),
        sections,
    }
}

impl ClientManager {
    /// Build the space-aware soundboard picker catalog for an active voice room.
    ///
    /// Scans all joined non-vault rooms and Spaces (fetching fresh state for the active room and
    /// its direct parent Spaces, and reading local synced state with zero network requests for
    /// all other joined rooms/Spaces), resolves parent Space groupings using `SpaceRailObserver`
    /// and `matrix-sdk-ui` space filters, enforces strict room-only scoping for E2EE clips, and
    /// places the built-in default set at the bottom.
    pub async fn get_soundboard_picker_catalog(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<SoundboardPickerCatalog> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();

        let personal_raw =
            fetch_account_data_best_effort(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await
                .unwrap_or_default();
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        self.sync_session_hidden_vault_rooms(&session, &personal_rooms);
        let vault_room_set: HashSet<String> = personal_rooms.room_ids.iter().cloned().collect();

        let vault_resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let personal_packs = collect_personal_packs(&session, &vault_resolution)
            .await
            .unwrap_or_default();

        let rooms_raw = fetch_soundboard_rooms_best_effort(&session)
            .await
            .unwrap_or_default();
        let subscribed_refs =
            filter_non_vault_refs(parse_soundboard_room_refs(&rooms_raw), &vault_room_set);
        let subscribed_room_set: HashSet<&str> = subscribed_refs
            .iter()
            .map(|pack_ref| pack_ref.room_id.as_str())
            .collect();

        // Exclude mirror rooms created by sharing our own personal packs (unless it is the active
        // room or explicitly subscribed) so personal sounds are not duplicated as standalone rooms.
        let own_shared_mirror_rooms: HashSet<String> = personal_packs
            .iter()
            .filter_map(|pack| pack.shared_room_id.clone())
            .collect();

        let (rail_snapshot, rail_filters) = match runtime.space_rail_snapshot_and_filters().await {
            Ok(context) => context,
            Err(error) => {
                tracing::debug!(
                    client_id = %session.id,
                    room_id,
                    %error,
                    "Failed to read space rail context for soundboard picker; falling back to flat rooms"
                );
                (
                    SpaceRailSnapshot {
                        client_id: session.id.clone(),
                        generation: 0,
                        revision: 0,
                        groups: Vec::new(),
                        provisional_parents: Vec::new(),
                        badge_snapshot: tungstn_ipc_types::SpaceRailBadgeSnapshot {
                            client_id: session.id.clone(),
                            generation: 0,
                            revision: 0,
                            badges: tungstn_ipc_types::SpaceRailBadges::default(),
                        },
                    },
                    Vec::new(),
                )
            }
        };

        let mut direct_parent_spaces: Vec<(String, MatrixRoom)> = Vec::new();
        let mut direct_parent_space_ids: HashSet<String> = HashSet::new();
        for parent_id in parent_space_ids_from_filters(&rail_filters, room_id) {
            let Ok(owned) = OwnedRoomId::try_from(parent_id.as_str()) else {
                continue;
            };
            let Some(space_room) = session.known_room(&owned).filter(|room| {
                room.state() == RoomState::Joined
                    && room.is_space()
                    && !session.is_hidden_vault_room(room.room_id())
            }) else {
                continue;
            };
            if direct_parent_space_ids.insert(parent_id.clone()) {
                direct_parent_spaces.push((parent_id, space_room));
            }
        }

        let mut packs_by_room: HashMap<String, Vec<SoundboardPack>> = HashMap::new();
        let mut meta_by_room: HashMap<String, PickerRoomMeta> = HashMap::new();

        // 1. Freshly load the active voice room's packs (with local fallback inside `.packs()`).
        if let Ok(active_owned) = OwnedRoomId::try_from(room_id)
            && let Some(active_room) = session.known_room(&active_owned).filter(|room| {
                room.state() == RoomState::Joined && !session.is_hidden_vault_room(room.room_id())
            })
        {
            let handle = RoomHandle::from_matrix_room(&session.id, active_room.clone());
            if let Ok(packs) = handle.soundboard().packs(SoundboardPackScope::Room).await
                && !packs.is_empty()
            {
                meta_by_room.insert(room_id.to_owned(), room_meta_for_picker(&active_room).await);
                packs_by_room.insert(room_id.to_owned(), packs);
            }
        }

        // 2. Freshly load direct parent Spaces of the active voice room.
        for (parent_id, space_room) in direct_parent_spaces {
            let handle = RoomHandle::from_matrix_room(&session.id, space_room.clone());
            if let Ok(packs) = handle
                .soundboard()
                .packs(SoundboardPackScope::ParentSpace)
                .await
                && !packs.is_empty()
            {
                meta_by_room.insert(parent_id.clone(), room_meta_for_picker(&space_room).await);
                merge_room_packs(packs_by_room.entry(parent_id).or_default(), packs);
            }
        }

        // 3. Scan all remaining joined non-vault rooms and Spaces strictly from local state store
        // (zero network requests).
        for joined_room in session.client.joined_rooms() {
            let joined_id = joined_room.room_id().to_string();
            if session.is_hidden_vault_room(joined_room.room_id())
                || vault_room_set.contains(&joined_id)
            {
                continue;
            }
            if joined_id == room_id || direct_parent_space_ids.contains(&joined_id) {
                continue;
            }
            if own_shared_mirror_rooms.contains(&joined_id)
                && !subscribed_room_set.contains(joined_id.as_str())
            {
                continue;
            }
            let scope = if subscribed_room_set.contains(joined_id.as_str()) {
                SoundboardPackScope::Subscribed
            } else {
                SoundboardPackScope::Room
            };
            let Ok(packs) = read_local_room_soundboard_packs(&joined_room, scope, false).await
            else {
                continue;
            };
            if packs.iter().all(|pack| pack.sounds.is_empty()) {
                continue;
            }
            meta_by_room
                .entry(joined_id.clone())
                .or_insert(room_meta_for_picker(&joined_room).await);
            merge_room_packs(packs_by_room.entry(joined_id).or_default(), packs);
        }

        // 4. Backfill any explicitly subscribed pack that hasn't populated the local state store yet.
        let missing_subscribed_refs: Vec<_> = subscribed_refs
            .into_iter()
            .filter(|pack_ref| {
                !packs_by_room
                    .get(&pack_ref.room_id)
                    .is_some_and(|packs| packs.iter().any(|p| p.pack_key == pack_ref.pack_key))
            })
            .collect();
        if !missing_subscribed_refs.is_empty() {
            for pack in collect_subscribed_packs(&session, &missing_subscribed_refs).await {
                if pack.sounds.is_empty() {
                    continue;
                }
                let pack_room_id = pack.room_id.clone();
                if !meta_by_room.contains_key(&pack_room_id)
                    && let Ok(owned) = OwnedRoomId::try_from(pack_room_id.as_str())
                    && let Some(room) = session.known_room(&owned).filter(|room| {
                        room.state() == RoomState::Joined
                            && !session.is_hidden_vault_room(room.room_id())
                    })
                {
                    meta_by_room.insert(pack_room_id.clone(), room_meta_for_picker(&room).await);
                }
                if meta_by_room.contains_key(&pack_room_id) {
                    merge_room_packs(packs_by_room.entry(pack_room_id).or_default(), vec![pack]);
                }
            }
        }

        let room_sources = packs_by_room
            .into_iter()
            .filter_map(|(source_room_id, packs)| {
                let meta = meta_by_room.remove(&source_room_id)?;
                Some(PickerRoomSource { meta, packs })
            })
            .collect();

        Ok(build_soundboard_picker_catalog(
            room_id,
            &rail_snapshot,
            &rail_filters,
            &direct_parent_space_ids,
            room_sources,
            personal_packs,
            builtin_soundboard_packs(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use tungstn_ipc_types::{
        RoomMembership, RoomUpgradeRelation, SoundboardItem, SoundboardPack, SoundboardPackScope,
        SoundboardPickerRoomKind, SoundboardPickerSectionKind, SpaceRailBadgeSnapshot,
        SpaceRailBadges, SpaceRailGroup, SpaceRailSnapshot, SpaceRoomFilter, SpaceSummary,
    };

    use super::{PickerRoomMeta, PickerRoomSource, build_soundboard_picker_catalog};

    fn make_space(id: &str, name: &str, avatar: Option<&str>) -> SpaceSummary {
        SpaceSummary {
            client_id: "client-1".to_owned(),
            space_id: id.to_owned(),
            display_name: name.to_owned(),
            order: None,
            avatar_url: avatar.map(ToOwned::to_owned),
            banner_url: None,
            topic: None,
            permalink: None,
            room_version: None,
            upgrade: RoomUpgradeRelation::default(),
            membership: RoomMembership::Joined,
        }
    }

    fn make_rail_snapshot(groups: Vec<SpaceRailGroup>) -> SpaceRailSnapshot {
        SpaceRailSnapshot {
            client_id: "client-1".to_owned(),
            generation: 1,
            revision: 1,
            groups,
            provisional_parents: Vec::new(),
            badge_snapshot: SpaceRailBadgeSnapshot {
                client_id: "client-1".to_owned(),
                generation: 1,
                revision: 1,
                badges: SpaceRailBadges::default(),
            },
        }
    }

    fn make_filter(space_id: &str, room_ids: &[&str]) -> SpaceRoomFilter {
        SpaceRoomFilter {
            client_id: "client-1".to_owned(),
            space_id: space_id.to_owned(),
            room_ids: room_ids.iter().map(|id| (*id).to_owned()).collect(),
        }
    }

    fn make_sound(shortcode: &str, url: &str, encrypted: bool) -> SoundboardItem {
        SoundboardItem {
            shortcode: shortcode.to_owned(),
            url: url.to_owned(),
            body: Some(shortcode.to_owned()),
            mimetype: Some("audio/ogg".to_owned()),
            size: Some(1024),
            duration_ms: Some(1200),
            emoji: Some("🔊".to_owned()),
            emoji_url: None,
            volume: 1.0,
            sha256: Some(format!("base64:{shortcode}")),
            has_encrypted_file: encrypted,
        }
    }

    fn make_pack(
        room_id: &str,
        pack_key: &str,
        scope: SoundboardPackScope,
        display_name: &str,
        sounds: Vec<SoundboardItem>,
    ) -> SoundboardPack {
        SoundboardPack {
            room_id: room_id.to_owned(),
            pack_key: pack_key.to_owned(),
            scope,
            display_name: Some(display_name.to_owned()),
            avatar_url: None,
            attribution: None,
            shared_room_id: None,
            can_edit: false,
            sounds,
            raw_content_bytes: 256,
        }
    }

    fn make_source(
        room_id: &str,
        display_name: &str,
        avatar_url: Option<&str>,
        room_kind: SoundboardPickerRoomKind,
        is_encrypted: bool,
        packs: Vec<SoundboardPack>,
    ) -> PickerRoomSource {
        PickerRoomSource {
            meta: PickerRoomMeta {
                room_id: room_id.to_owned(),
                display_name: display_name.to_owned(),
                avatar_url: avatar_url.map(ToOwned::to_owned),
                room_kind,
                is_encrypted,
                is_space: room_kind == SoundboardPickerRoomKind::Space,
            },
            packs,
        }
    }

    #[test]
    fn groups_child_rooms_under_parent_space_siderail_and_omits_empty_spaces() {
        let space_a = make_space("!spaceA:ex", "Alpha Space", Some("mxc://ex/alpha"));
        let space_b = make_space("!spaceB:ex", "Beta Space", Some("mxc://ex/beta"));
        let space_empty = make_space("!spaceEmpty:ex", "Empty Space", None);

        let snapshot = make_rail_snapshot(vec![
            SpaceRailGroup {
                parent: space_a,
                children: Vec::new(),
            },
            SpaceRailGroup {
                parent: space_empty,
                children: Vec::new(),
            },
            SpaceRailGroup {
                parent: space_b,
                children: Vec::new(),
            },
        ]);

        let filters = vec![
            make_filter("!spaceA:ex", &["!roomA1:ex", "!roomA2:ex"]),
            make_filter("!spaceEmpty:ex", &["!roomEmpty:ex"]),
            make_filter("!spaceB:ex", &["!voiceB:ex", "!siblingB:ex"]),
        ];

        // Active voice room is `!voiceB:ex` inside Beta Space.
        let direct_parents = HashSet::from(["!spaceB:ex".to_owned()]);
        let room_sources = vec![
            make_source(
                "!spaceB:ex",
                "Beta Space",
                Some("mxc://ex/beta"),
                SoundboardPickerRoomKind::Space,
                false,
                vec![make_pack(
                    "!spaceB:ex",
                    "default",
                    SoundboardPackScope::ParentSpace,
                    "Beta Pack",
                    vec![make_sound("beta_horn", "mxc://ex/beta_horn", false)],
                )],
            ),
            make_source(
                "!siblingB:ex",
                "Chill Room",
                None,
                SoundboardPickerRoomKind::Text,
                false,
                vec![make_pack(
                    "!siblingB:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Chill",
                    vec![make_sound("chill", "mxc://ex/chill", false)],
                )],
            ),
            make_source(
                "!voiceB:ex",
                "Voice Lobby",
                None,
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!voiceB:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Lobby",
                    vec![make_sound("oof", "mxc://ex/oof", false)],
                )],
            ),
            make_source(
                "!roomA1:ex",
                "Alpha Voice",
                None,
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!roomA1:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Alpha Voice Pack",
                    vec![make_sound("alpha_clap", "mxc://ex/alpha_clap", false)],
                )],
            ),
            make_source(
                "!standalone:ex",
                "Solo Hangout",
                Some("mxc://ex/solo"),
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!standalone:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Solo",
                    vec![make_sound("solo_drum", "mxc://ex/solo_drum", false)],
                )],
            ),
        ];

        let personal_packs = vec![make_pack(
            "!vault:ex",
            "mine",
            SoundboardPackScope::Personal,
            "My Clips",
            vec![make_sound("my_clip", "mxc://ex/my_clip", false)],
        )];
        let builtin_packs = vec![make_pack(
            "!builtin:tungstn.invalid",
            "tungstn",
            SoundboardPackScope::BuiltIn,
            "Tungstn",
            vec![make_sound(
                "quack",
                "mxc://builtin.tungstn.invalid/quack",
                false,
            )],
        )];

        let catalog = build_soundboard_picker_catalog(
            "!voiceB:ex",
            &snapshot,
            &filters,
            &direct_parents,
            room_sources,
            personal_packs,
            builtin_packs,
        );

        let section_ids: Vec<&str> = catalog.sections.iter().map(|s| s.id.as_str()).collect();
        // Active parent Space (Beta) first -> Alpha Space -> Solo standalone room -> Personal -> Built-in last!
        // Empty Space is omitted completely!
        assert_eq!(
            section_ids,
            vec![
                "space:!spaceB:ex",
                "space:!spaceA:ex",
                "room:!standalone:ex",
                "personal",
                "built_in",
            ]
        );

        let beta = &catalog.sections[0];
        assert_eq!(beta.kind, SoundboardPickerSectionKind::Space);
        assert_eq!(beta.display_name, "Beta Space");
        assert_eq!(beta.avatar_url.as_deref(), Some("mxc://ex/beta"));
        assert!(beta.is_active_context);
        // Direct Space sound is non-external.
        assert_eq!(beta.sounds.len(), 1);
        assert!(!beta.sounds[0].is_external);
        // Active voice room sub-heading sorts before sibling room!
        let beta_room_ids: Vec<&str> = beta.rooms.iter().map(|r| r.room_id.as_str()).collect();
        assert_eq!(beta_room_ids, vec!["!voiceB:ex", "!siblingB:ex"]);
        assert!(beta.rooms[0].is_active_room);
        assert!(!beta.rooms[0].sounds[0].is_external);
        // Sibling room under the same space is still external under room policy.
        assert!(!beta.rooms[1].is_active_room);
        assert!(beta.rooms[1].sounds[0].is_external);

        // Standalone room has direct sounds and no sub-headings.
        let solo = &catalog.sections[2];
        assert_eq!(solo.kind, SoundboardPickerSectionKind::Room);
        assert_eq!(solo.display_name, "Solo Hangout");
        assert_eq!(solo.avatar_url.as_deref(), Some("mxc://ex/solo"));
        assert_eq!(solo.sounds.len(), 1);
        assert!(solo.rooms.is_empty());
        assert!(solo.sounds[0].is_external);

        // Built-in default set is last.
        let builtin = catalog.sections.last().expect("builtin section");
        assert_eq!(builtin.kind, SoundboardPickerSectionKind::BuiltIn);
        assert_eq!(builtin.display_name, "Tungstn");
    }

    #[test]
    fn resolves_nested_subspace_rooms_to_top_level_parent_space() {
        let root_space = make_space("!root:ex", "Gaming Guild", Some("mxc://ex/guild"));
        let sub_space = make_space("!sub:ex", "Raid Subspace", Some("mxc://ex/raid"));

        let snapshot = make_rail_snapshot(vec![SpaceRailGroup {
            parent: root_space,
            children: vec![sub_space],
        }]);
        let filters = vec![
            make_filter("!root:ex", &["!sub:ex"]),
            make_filter("!sub:ex", &["!deepVoice:ex"]),
        ];

        let catalog = build_soundboard_picker_catalog(
            "!other:ex",
            &snapshot,
            &filters,
            &HashSet::new(),
            vec![make_source(
                "!deepVoice:ex",
                "Boss Voice",
                None,
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!deepVoice:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Boss Pack",
                    vec![make_sound("wipe", "mxc://ex/wipe", false)],
                )],
            )],
            Vec::new(),
            Vec::new(),
        );

        assert_eq!(catalog.sections.len(), 1);
        let section = &catalog.sections[0];
        assert_eq!(section.id, "space:!root:ex");
        assert_eq!(section.display_name, "Gaming Guild");
        assert_eq!(section.avatar_url.as_deref(), Some("mxc://ex/guild"));
        assert!(section.sounds.is_empty());
        assert_eq!(section.rooms.len(), 1);
        assert_eq!(section.rooms[0].room_id, "!deepVoice:ex");
        assert_eq!(section.rooms[0].display_name, "Boss Voice");
    }

    #[test]
    fn strictly_scopes_e2ee_sounds_to_their_own_room_and_hides_empty_e2ee_only_spaces() {
        let secret_space = make_space("!secretSpace:ex", "Secret Space", None);
        let snapshot = make_rail_snapshot(vec![SpaceRailGroup {
            parent: secret_space,
            children: Vec::new(),
        }]);
        let filters = vec![make_filter("!secretSpace:ex", &["!secretRoom:ex"])];

        let source = make_source(
            "!secretRoom:ex",
            "Secret Room",
            None,
            SoundboardPickerRoomKind::Voice,
            true,
            vec![make_pack(
                "!secretRoom:ex",
                "default",
                SoundboardPackScope::Room,
                "Encrypted Pack",
                vec![make_sound("whisper", "mxc://ex/whisper", true)],
            )],
        );

        // From a different active room: E2EE sound is excluded and Secret Space is omitted!
        let from_other_room = build_soundboard_picker_catalog(
            "!otherVoice:ex",
            &snapshot,
            &filters,
            &HashSet::new(),
            vec![source.clone()],
            Vec::new(),
            Vec::new(),
        );
        assert!(from_other_room.sections.is_empty());

        // From its own room: E2EE sound IS included under Secret Space -> Secret Room sub-heading!
        let from_own_room = build_soundboard_picker_catalog(
            "!secretRoom:ex",
            &snapshot,
            &filters,
            &HashSet::from(["!secretSpace:ex".to_owned()]),
            vec![source],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(from_own_room.sections.len(), 1);
        assert_eq!(from_own_room.sections[0].id, "space:!secretSpace:ex");
        assert_eq!(from_own_room.sections[0].rooms.len(), 1);
        assert_eq!(from_own_room.sections[0].rooms[0].sounds.len(), 1);
        assert!(
            from_own_room.sections[0].rooms[0].sounds[0]
                .item
                .has_encrypted_file
        );
        assert!(!from_own_room.sections[0].rooms[0].sounds[0].is_external);
    }

    #[test]
    fn multi_pack_room_merges_distinct_packs_and_deduplicates_identical_pack_shortcodes() {
        let space = make_space("!space:ex", "Guild", Some("mxc://ex/guild"));
        let snapshot = make_rail_snapshot(vec![SpaceRailGroup {
            parent: space,
            children: Vec::new(),
        }]);
        let filters = vec![make_filter("!space:ex", &["!voice:ex"])];

        // Same room supplied across multiple packs AND duplicate room sources:
        // - Distinct pack_key with same shortcode ("horn") is preserved.
        // - Duplicate (room_id, pack_key, shortcode) is deduplicated.
        // - Duplicate PickerRoomSource for the same room_id merges without creating duplicate sub-headings.
        let source_primary = make_source(
            "!voice:ex",
            "Voice Lobby",
            None,
            SoundboardPickerRoomKind::Voice,
            false,
            vec![
                make_pack(
                    "!voice:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Default Pack",
                    vec![
                        make_sound("horn", "mxc://ex/horn_default", false),
                        make_sound("horn", "mxc://ex/horn_dup_ignored", false),
                    ],
                ),
                make_pack(
                    "!voice:ex",
                    "memes",
                    SoundboardPackScope::Room,
                    "Meme Pack",
                    vec![
                        make_sound("horn", "mxc://ex/horn_meme", false),
                        make_sound("bonk", "mxc://ex/bonk", false),
                    ],
                ),
            ],
        );
        let source_duplicate = make_source(
            "!voice:ex",
            "Voice Lobby",
            None,
            SoundboardPickerRoomKind::Voice,
            false,
            vec![
                make_pack(
                    "!voice:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Stale Default Pack",
                    vec![make_sound("stale", "mxc://ex/stale", false)],
                ),
                make_pack(
                    "!voice:ex",
                    "sfx",
                    SoundboardPackScope::Room,
                    "SFX Pack",
                    vec![make_sound("ding", "mxc://ex/ding", false)],
                ),
            ],
        );

        let catalog = build_soundboard_picker_catalog(
            "!voice:ex",
            &snapshot,
            &filters,
            &HashSet::from(["!space:ex".to_owned()]),
            vec![source_primary, source_duplicate],
            Vec::new(),
            Vec::new(),
        );

        assert_eq!(catalog.sections.len(), 1);
        let rooms = &catalog.sections[0].rooms;
        assert_eq!(rooms.len(), 1);
        assert_eq!(rooms[0].room_id, "!voice:ex");
        let keys: Vec<(&str, &str, &str)> = rooms[0]
            .sounds
            .iter()
            .map(|s| {
                (
                    s.pack_key.as_str(),
                    s.item.shortcode.as_str(),
                    s.item.url.as_str(),
                )
            })
            .collect();
        assert_eq!(
            keys,
            vec![
                ("default", "horn", "mxc://ex/horn_default"),
                ("memes", "horn", "mxc://ex/horn_meme"),
                ("memes", "bonk", "mxc://ex/bonk"),
                ("sfx", "ding", "mxc://ex/ding"),
            ]
        );
    }

    #[test]
    fn shared_room_in_multiple_spaces_uses_space_rail_order_tie_breaking() {
        let space_z = make_space("!spaceZ:ex", "Zeta Space", Some("mxc://ex/zeta"));
        let space_a = make_space("!spaceA:ex", "Alpha Space", Some("mxc://ex/alpha"));
        let filters = vec![
            make_filter("!spaceZ:ex", &["!shared:ex"]),
            make_filter("!spaceA:ex", &["!shared:ex"]),
        ];
        let shared_source = make_source(
            "!shared:ex",
            "Shared Lounge",
            None,
            SoundboardPickerRoomKind::Voice,
            false,
            vec![make_pack(
                "!shared:ex",
                "default",
                SoundboardPackScope::Room,
                "Shared",
                vec![make_sound("ping", "mxc://ex/ping", false)],
            )],
        );

        // When Zeta precedes Alpha in SpaceRailSnapshot, Zeta claims `!shared:ex`.
        let snapshot_z_first = make_rail_snapshot(vec![
            SpaceRailGroup {
                parent: space_z.clone(),
                children: Vec::new(),
            },
            SpaceRailGroup {
                parent: space_a.clone(),
                children: Vec::new(),
            },
        ]);
        let catalog_z = build_soundboard_picker_catalog(
            "!other:ex",
            &snapshot_z_first,
            &filters,
            &HashSet::new(),
            vec![shared_source.clone()],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(catalog_z.sections.len(), 1);
        assert_eq!(catalog_z.sections[0].id, "space:!spaceZ:ex");
        assert_eq!(catalog_z.sections[0].rooms.len(), 1);
        assert_eq!(catalog_z.sections[0].rooms[0].room_id, "!shared:ex");

        // Reversing rail order flips placement to Alpha Space.
        let snapshot_a_first = make_rail_snapshot(vec![
            SpaceRailGroup {
                parent: space_a,
                children: Vec::new(),
            },
            SpaceRailGroup {
                parent: space_z,
                children: Vec::new(),
            },
        ]);
        let catalog_a = build_soundboard_picker_catalog(
            "!other:ex",
            &snapshot_a_first,
            &filters,
            &HashSet::new(),
            vec![shared_source],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(catalog_a.sections.len(), 1);
        assert_eq!(catalog_a.sections[0].id, "space:!spaceA:ex");
        assert_eq!(catalog_a.sections[0].rooms.len(), 1);
        assert_eq!(catalog_a.sections[0].rooms[0].room_id, "!shared:ex");
    }

    #[test]
    fn active_standalone_room_is_prioritized_before_spaces_and_other_rooms_sort_alphabetically() {
        let space_z = make_space("!spaceZ:ex", "Zeta Space", None);
        let space_a = make_space("!spaceA:ex", "Alpha Space", None);
        let snapshot = make_rail_snapshot(vec![
            SpaceRailGroup {
                parent: space_z,
                children: Vec::new(),
            },
            SpaceRailGroup {
                parent: space_a,
                children: Vec::new(),
            },
        ]);
        let filters = vec![
            make_filter("!spaceZ:ex", &["!zRoom:ex"]),
            make_filter("!spaceA:ex", &["!aRoom:ex"]),
        ];

        let room_sources = vec![
            make_source(
                "!zRoom:ex",
                "Z Room",
                None,
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!zRoom:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Z",
                    vec![make_sound("z", "mxc://ex/z", false)],
                )],
            ),
            make_source(
                "!aRoom:ex",
                "A Room",
                None,
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!aRoom:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "A",
                    vec![make_sound("a", "mxc://ex/a", false)],
                )],
            ),
            make_source(
                "!soloActive:ex",
                "Zebra Active Voice",
                Some("mxc://ex/zebra"),
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!soloActive:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Active",
                    vec![make_sound("live", "mxc://ex/live", false)],
                )],
            ),
            make_source(
                "!soloBravo:ex",
                "bravo Room",
                None,
                SoundboardPickerRoomKind::Text,
                false,
                vec![make_pack(
                    "!soloBravo:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Bravo",
                    vec![make_sound("bravo", "mxc://ex/bravo", false)],
                )],
            ),
            make_source(
                "!soloAlpha:ex",
                "Alpha Room",
                None,
                SoundboardPickerRoomKind::Text,
                false,
                vec![make_pack(
                    "!soloAlpha:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Alpha",
                    vec![make_sound("alpha", "mxc://ex/alpha", false)],
                )],
            ),
        ];
        let builtin_packs = vec![make_pack(
            "!builtin:tungstn.invalid",
            "tungstn",
            SoundboardPackScope::BuiltIn,
            "Tungstn",
            vec![make_sound(
                "quack",
                "mxc://builtin.tungstn.invalid/quack",
                false,
            )],
        )];

        let catalog = build_soundboard_picker_catalog(
            "!soloActive:ex",
            &snapshot,
            &filters,
            &HashSet::new(),
            room_sources,
            Vec::new(),
            builtin_packs,
        );

        let ids: Vec<&str> = catalog.sections.iter().map(|s| s.id.as_str()).collect();
        // Active standalone room first -> Spaces in exact rail order (Zeta, then Alpha) ->
        // Remaining standalone rooms alphabetically (Alpha Room, then bravo Room) ->
        // Personal omitted when empty -> BuiltIn always at the bottom.
        assert_eq!(
            ids,
            vec![
                "room:!soloActive:ex",
                "space:!spaceZ:ex",
                "space:!spaceA:ex",
                "room:!soloAlpha:ex",
                "room:!soloBravo:ex",
                "built_in",
            ]
        );
        assert!(catalog.sections[0].is_active_context);
        assert_eq!(catalog.sections[0].kind, SoundboardPickerSectionKind::Room);
        assert!(catalog.sections[0].rooms.is_empty());
        assert!(!catalog.sections[0].sounds[0].is_external);
        assert_eq!(
            catalog.sections.last().expect("builtin").kind,
            SoundboardPickerSectionKind::BuiltIn
        );
    }

    #[test]
    fn active_room_in_space_without_direct_space_sounds_promotes_parent_space_with_child_groups() {
        let space_a = make_space("!spaceA:ex", "Alpha Space", Some("mxc://ex/alpha"));
        let space_b = make_space("!spaceB:ex", "Beta Space", Some("mxc://ex/beta"));
        let snapshot = make_rail_snapshot(vec![
            SpaceRailGroup {
                parent: space_a,
                children: Vec::new(),
            },
            SpaceRailGroup {
                parent: space_b,
                children: Vec::new(),
            },
        ]);
        let filters = vec![
            make_filter("!spaceA:ex", &["!roomA:ex"]),
            make_filter("!spaceB:ex", &["!voiceB:ex", "!siblingB:ex"]),
        ];

        // Beta Space has NO direct space-level packs, AND active room `!voiceB:ex` has NO sounds
        // either — only `!siblingB:ex` inside Beta Space has sounds.
        // Beta Space must still be promoted as the active context above Alpha Space, with only
        // `!siblingB:ex` listed under `rooms` (omitting empty `!voiceB:ex`).
        let catalog_empty_active = build_soundboard_picker_catalog(
            "!voiceB:ex",
            &snapshot,
            &filters,
            &HashSet::from(["!spaceB:ex".to_owned()]),
            vec![
                make_source(
                    "!roomA:ex",
                    "Alpha Voice",
                    None,
                    SoundboardPickerRoomKind::Voice,
                    false,
                    vec![make_pack(
                        "!roomA:ex",
                        "default",
                        SoundboardPackScope::Room,
                        "Alpha",
                        vec![make_sound("a_clip", "mxc://ex/a_clip", false)],
                    )],
                ),
                make_source(
                    "!siblingB:ex",
                    "Beta Lounge",
                    None,
                    SoundboardPickerRoomKind::Text,
                    false,
                    vec![make_pack(
                        "!siblingB:ex",
                        "default",
                        SoundboardPackScope::Room,
                        "Beta Lounge",
                        vec![make_sound("b_clip", "mxc://ex/b_clip", false)],
                    )],
                ),
            ],
            Vec::new(),
            Vec::new(),
        );

        assert_eq!(
            catalog_empty_active
                .sections
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>(),
            vec!["space:!spaceB:ex", "space:!spaceA:ex"]
        );
        let beta = &catalog_empty_active.sections[0];
        assert!(beta.is_active_context);
        assert!(beta.sounds.is_empty());
        assert_eq!(beta.rooms.len(), 1);
        assert_eq!(beta.rooms[0].room_id, "!siblingB:ex");
        assert!(!beta.rooms[0].is_active_room);
        assert!(beta.rooms[0].sounds[0].is_external);
    }

    #[test]
    fn personal_and_builtin_sounds_classify_external_matching_allowed_local_mxcs() {
        let parent_space = make_space("!parent:ex", "Parent Space", None);
        let snapshot = make_rail_snapshot(vec![SpaceRailGroup {
            parent: parent_space,
            children: Vec::new(),
        }]);
        let filters = vec![make_filter("!parent:ex", &["!voice:ex"])];
        let direct_parents = HashSet::from(["!parent:ex".to_owned()]);

        let room_sources = vec![
            make_source(
                "!voice:ex",
                "Voice",
                None,
                SoundboardPickerRoomKind::Voice,
                false,
                vec![make_pack(
                    "!voice:ex",
                    "default",
                    SoundboardPackScope::Room,
                    "Room Pack",
                    vec![make_sound("room_local", "mxc://ex/shared_room_mxc", false)],
                )],
            ),
            make_source(
                "!parent:ex",
                "Parent Space",
                None,
                SoundboardPickerRoomKind::Space,
                false,
                vec![make_pack(
                    "!parent:ex",
                    "default",
                    SoundboardPackScope::ParentSpace,
                    "Space Pack",
                    vec![
                        make_sound("space_local", "mxc://ex/shared_space_mxc", false),
                        make_sound("space_enc", "mxc://ex/space_enc_mxc", true),
                    ],
                )],
            ),
        ];

        let personal_packs = vec![make_pack(
            "!vault:ex",
            "mine",
            SoundboardPackScope::Personal,
            "My Clips",
            vec![
                make_sound("reused_room", "mxc://ex/shared_room_mxc", false),
                make_sound("reused_space", "mxc://ex/shared_space_mxc", false),
                make_sound("reused_space_enc", "mxc://ex/space_enc_mxc", false),
                make_sound("external_personal", "mxc://ex/personal_only", false),
                make_sound("invalid_personal_enc", "mxc://ex/vault_enc", true),
            ],
        )];
        let builtin_packs = vec![make_pack(
            "!builtin:tungstn.invalid",
            "tungstn",
            SoundboardPackScope::BuiltIn,
            "Tungstn",
            vec![
                make_sound("builtin_overlap", "mxc://ex/shared_room_mxc", false),
                make_sound("quack", "mxc://builtin.tungstn.invalid/quack", false),
            ],
        )];

        let catalog = build_soundboard_picker_catalog(
            "!voice:ex",
            &snapshot,
            &filters,
            &direct_parents,
            room_sources,
            personal_packs,
            builtin_packs,
        );

        let personal = catalog
            .sections
            .iter()
            .find(|s| s.kind == SoundboardPickerSectionKind::Personal)
            .expect("personal section");
        let personal_flags: Vec<(&str, bool)> = personal
            .sounds
            .iter()
            .map(|s| (s.item.shortcode.as_str(), s.is_external))
            .collect();
        // Encrypted personal clip is strictly omitted; parent space encrypted MXC is NOT in
        // allowed_local_mxcs (matching voip/room_session.rs); plaintext overlaps with active room
        // or direct parent space are non-external.
        assert_eq!(
            personal_flags,
            vec![
                ("reused_room", false),
                ("reused_space", false),
                ("reused_space_enc", true),
                ("external_personal", true),
            ]
        );

        let builtin = catalog
            .sections
            .iter()
            .find(|s| s.kind == SoundboardPickerSectionKind::BuiltIn)
            .expect("builtin section");
        let builtin_flags: Vec<(&str, bool)> = builtin
            .sounds
            .iter()
            .map(|s| (s.item.shortcode.as_str(), s.is_external))
            .collect();
        assert_eq!(
            builtin_flags,
            vec![("builtin_overlap", false), ("quack", true)]
        );
    }

    #[test]
    fn resolves_deeply_nested_subspace_chain_and_subspace_own_packs_without_cycles() {
        let root_space = make_space("!root:ex", "Mega Guild", Some("mxc://ex/mega"));
        let sub1 = make_space("!sub1:ex", "Division 1", Some("mxc://ex/sub1"));
        let snapshot = make_rail_snapshot(vec![SpaceRailGroup {
            parent: root_space,
            children: vec![sub1],
        }]);
        // Non-pre-flattened chain with a cycle (!sub2 -> !sub1) and depth-2 room `!deepVoice:ex`.
        let filters = vec![
            make_filter("!root:ex", &["!sub1:ex"]),
            make_filter("!sub1:ex", &["!sub2:ex"]),
            make_filter("!sub2:ex", &["!deepVoice:ex", "!sub1:ex"]),
        ];

        let catalog = build_soundboard_picker_catalog(
            "!deepVoice:ex",
            &snapshot,
            &filters,
            &HashSet::from(["!sub2:ex".to_owned()]),
            vec![
                make_source(
                    "!sub2:ex",
                    "Squad 2",
                    Some("mxc://ex/sub2"),
                    SoundboardPickerRoomKind::Space,
                    false,
                    vec![make_pack(
                        "!sub2:ex",
                        "default",
                        SoundboardPackScope::ParentSpace,
                        "Squad 2 Pack",
                        vec![make_sound("rally", "mxc://ex/rally", false)],
                    )],
                ),
                make_source(
                    "!deepVoice:ex",
                    "Boss Comms",
                    None,
                    SoundboardPickerRoomKind::Voice,
                    false,
                    vec![make_pack(
                        "!deepVoice:ex",
                        "default",
                        SoundboardPackScope::Room,
                        "Boss Pack",
                        vec![make_sound("wipe", "mxc://ex/wipe", false)],
                    )],
                ),
            ],
            Vec::new(),
            Vec::new(),
        );

        assert_eq!(catalog.sections.len(), 1);
        let section = &catalog.sections[0];
        assert_eq!(section.id, "space:!root:ex");
        assert_eq!(section.display_name, "Mega Guild");
        assert_eq!(section.avatar_url.as_deref(), Some("mxc://ex/mega"));
        assert!(section.is_active_context);
        // Active room sorts before the nested subspace sub-heading.
        assert_eq!(
            section
                .rooms
                .iter()
                .map(|r| (r.room_id.as_str(), r.room_kind, r.is_active_room))
                .collect::<Vec<_>>(),
            vec![
                ("!deepVoice:ex", SoundboardPickerRoomKind::Voice, true),
                ("!sub2:ex", SoundboardPickerRoomKind::Space, false),
            ]
        );
        assert!(!section.rooms[0].sounds[0].is_external);
        assert!(!section.rooms[1].sounds[0].is_external);
    }
}
