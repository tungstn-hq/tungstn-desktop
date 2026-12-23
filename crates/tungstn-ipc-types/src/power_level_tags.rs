//! Power-level tag DTOs exposed across the IPC boundary.

use serde::{Deserialize, Serialize};

/// Display icon attached to a power-level tag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PowerLevelTagIcon {
    Emoji {
        value: String,
    },
    Image {
        mxc: String,
        width: Option<u32>,
        height: Option<u32>,
        mimetype: Option<String>,
    },
}

/// Named, optionally coloured and decorated label for one numeric Matrix power level.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct PowerLevelTag {
    pub level: i64,
    pub name: String,
    pub color: Option<String>,
    pub icon: Option<PowerLevelTagIcon>,
}

/// Editor payload for saving a power-level tag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct PowerLevelTagInput {
    pub level: i64,
    pub name: String,
    pub color: Option<String>,
    pub icon: Option<PowerLevelTagIcon>,
}

/// Source state event from which a room's power-level tags were read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum PowerLevelTagSource {
    None,
    Cinny,
    Msc3949,
}

/// Room-scoped power-level tag state and edit capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPowerLevelTags {
    pub source: PowerLevelTagSource,
    pub tags: Vec<PowerLevelTag>,
    pub can_edit: bool,
}

#[cfg(test)]
mod wire_contract_tests {
    use serde::{Serialize, de::DeserializeOwned};
    use serde_json::{Value, json};

    use super::{
        PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput, PowerLevelTagSource,
        RoomPowerLevelTags,
    };

    fn assert_round_trip<T>(wire: Value)
    where
        T: Serialize + DeserializeOwned,
    {
        let decoded: T = serde_json::from_value(wire.clone()).expect("wire value should decode");
        assert_eq!(
            serde_json::to_value(decoded).expect("wire value should encode"),
            wire
        );
    }

    #[test]
    fn power_level_tag_sources_preserve_variant_spellings() {
        for wire in [json!("None"), json!("Cinny"), json!("Msc3949")] {
            assert_round_trip::<PowerLevelTagSource>(wire);
        }
    }

    #[test]
    fn power_level_tag_icons_preserve_tagged_wire_shapes() {
        for wire in [
            json!({
                "kind": "emoji",
                "value": "🛠️"
            }),
            json!({
                "kind": "image",
                "mxc": "mxc://example.org/abc",
                "width": 152,
                "height": 152,
                "mimetype": "image/webp"
            }),
            json!({
                "kind": "image",
                "mxc": "mxc://example.org/minimal",
                "width": null,
                "height": null,
                "mimetype": null
            }),
        ] {
            assert_round_trip::<PowerLevelTagIcon>(wire);
        }
    }

    #[test]
    fn room_power_level_tags_and_inputs_round_trip() {
        assert_round_trip::<RoomPowerLevelTags>(json!({
            "source": "Cinny",
            "tags": [
                {
                    "level": 100,
                    "name": "Admin",
                    "color": "#e5484d",
                    "icon": {
                        "kind": "image",
                        "mxc": "mxc://example.org/abc",
                        "width": 152,
                        "height": 152,
                        "mimetype": "image/webp"
                    }
                },
                {
                    "level": 25,
                    "name": "Helper",
                    "color": null,
                    "icon": {
                        "kind": "emoji",
                        "value": "🛠️"
                    }
                }
            ],
            "can_edit": true
        }));

        assert_round_trip::<PowerLevelTag>(json!({
            "level": 50,
            "name": "Moderator",
            "color": "#30a46c",
            "icon": null
        }));

        assert_round_trip::<PowerLevelTagInput>(json!({
            "level": 50,
            "name": "Moderator",
            "color": "#30a46c",
            "icon": null
        }));
    }
}
