use matrix_sdk::ruma::{OwnedRoomAliasId, RoomAliasId};

pub(crate) fn alt_aliases_with(
    alias: OwnedRoomAliasId,
    mut alt_aliases: Vec<OwnedRoomAliasId>,
) -> Vec<OwnedRoomAliasId> {
    if !alt_aliases.iter().any(|existing| existing == &alias) {
        alt_aliases.push(alias);
    }
    alt_aliases.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    alt_aliases
}

pub(crate) fn alt_aliases_without(
    alias: &RoomAliasId,
    alt_aliases: Vec<OwnedRoomAliasId>,
) -> Vec<OwnedRoomAliasId> {
    let alias = alias.as_str();
    alt_aliases
        .into_iter()
        .filter(|existing| existing.as_str() != alias)
        .collect()
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{owned_room_alias_id, room_alias_id};

    use super::{alt_aliases_with, alt_aliases_without};

    #[test]
    fn alt_aliases_with_deduplicates_and_sorts_aliases() {
        let aliases = alt_aliases_with(
            owned_room_alias_id!("#a:example.org"),
            vec![
                owned_room_alias_id!("#z:example.org"),
                owned_room_alias_id!("#a:example.org"),
            ],
        );

        assert_eq!(
            aliases,
            vec![
                owned_room_alias_id!("#a:example.org"),
                owned_room_alias_id!("#z:example.org"),
            ]
        );
    }

    #[test]
    fn alt_aliases_without_removes_requested_alias() {
        let aliases = alt_aliases_without(
            room_alias_id!("#a:example.org"),
            vec![
                owned_room_alias_id!("#a:example.org"),
                owned_room_alias_id!("#z:example.org"),
            ],
        );

        assert_eq!(aliases, vec![owned_room_alias_id!("#z:example.org")]);
    }
}
