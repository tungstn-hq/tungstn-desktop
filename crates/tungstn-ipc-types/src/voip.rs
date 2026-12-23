//! Shared VoIP wire contracts.
//!
//! Rust owns the MatrixRTC and LiveKit media pipelines. This module contains only the
//! non-secret payloads exchanged with Electron.

use serde::{Deserialize, Serialize};

use crate::VoipMediaSessionSnapshot;

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct DirectCallEligibility {
    pub client_id: String,
    pub room_id: String,
    pub is_direct: bool,
    pub direct_target_user_ids: Vec<String>,
    pub joined_member_user_ids: Vec<String>,
    pub eligible: bool,
    pub ineligible_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RtcCallIntent {
    Audio,
    Video,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipE2eeAuthority {
    pub user_id: String,
    pub device_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipRoomParticipant {
    pub user_id: String,
    pub device_id: String,
    pub member_id: String,
    pub participant_identity_hints: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipFocusSource {
    OwnHomeserver,
    ActiveCallMember,
}

/// Non-secret focus resolution plan inspected before minting or sending an OpenID token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipFocusResolution {
    /// Canonical HTTPS origin of the target focus (e.g. `https://livekit-jwt.call.matrix.org`).
    pub focus_origin: String,
    /// Validated public HTTPS focus URL without userinfo, query, or fragment.
    pub focus_url: String,
    /// Canonical HTTPS origin of the account's own homeserver focus, if discovered.
    pub own_focus_origin: Option<String>,
    pub source: VoipFocusSource,
    /// Matrix user ID of the active participant advertising this focus, when `source` is `ActiveCallMember`.
    pub source_user_id: Option<String>,
    /// Matrix server name associated with the focus source.
    pub source_server_name: Option<String>,
    /// Whether explicit local user consent is required before minting/sending an OpenID token.
    pub requires_consent: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipE2eeStatus {
    pub client_id: String,
    pub room_id: String,
    pub session_id: String,
    pub enabled: bool,
    pub has_setup: bool,
    pub e2ee_required: bool,
    pub verification_required: bool,
    pub key_id: Option<String>,
    /// Active sender-key slot. The key material never crosses the native IPC boundary.
    pub key_index: u8,
    pub authority: Option<VoipE2eeAuthority>,
    pub error_message: Option<String>,
}

/// Non-secret result returned after Rust has connected the native LiveKit session.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipJoinResult {
    pub session_id: String,
    pub call_member_event_id: String,
    /// LiveKit endpoint URL used for this connection. The access token never crosses IPC.
    pub livekit_server_url: String,
    pub e2ee_status: VoipE2eeStatus,
    pub media: VoipMediaSessionSnapshot,
}

/// An ICE candidate exchanged during direct call signaling (m.call.candidates).
///
/// Mirrors the ruma `Candidate` struct but uses `u32` instead of `UInt` for
/// simpler portable wire-contract serialization.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct IceCandidate {
    pub candidate: String,
    pub sdp_mid: Option<String>,
    pub sdp_m_line_index: Option<u32>,
}

#[cfg(test)]
mod tests {
    use serde::{Serialize, de::DeserializeOwned};
    use serde_json::{Value, json};

    use super::{
        DirectCallEligibility, IceCandidate, RtcCallIntent, VoipE2eeAuthority, VoipE2eeStatus,
        VoipFocusResolution, VoipJoinResult,
    };

    fn assert_round_trip<T>(wire: Value)
    where
        T: Serialize + DeserializeOwned,
    {
        let decoded =
            serde_json::from_value::<T>(wire.clone()).expect("deserialize VoIP wire type");
        assert_eq!(
            serde_json::to_value(decoded).expect("serialize VoIP wire type"),
            wire
        );
    }

    #[test]
    fn rtc_call_intent_preserves_every_variant_and_legacy_map_input() {
        for wire in [json!("Audio"), json!("Video")] {
            assert_round_trip::<RtcCallIntent>(wire);
        }

        for (wire, expected) in [
            (json!({ "Audio": null }), RtcCallIntent::Audio),
            (json!({ "Video": null }), RtcCallIntent::Video),
        ] {
            let legacy = serde_json::from_value::<RtcCallIntent>(wire)
                .expect("deserialize legacy call intent");
            assert_eq!(legacy, expected);
            assert_eq!(
                serde_json::to_value(legacy).expect("serialize call intent"),
                serde_json::to_value(expected).expect("serialize expected intent")
            );
        }
    }

    #[test]
    fn direct_call_eligibility_round_trips_optional_reason_contract() {
        for wire in [
            json!({
                "client_id": "client",
                "room_id": "!room:example.org",
                "is_direct": true,
                "direct_target_user_ids": ["@target:example.org"],
                "joined_member_user_ids": [
                    "@self:example.org",
                    "@target:example.org"
                ],
                "eligible": true,
                "ineligible_reason": null
            }),
            json!({
                "client_id": "client",
                "room_id": "!group:example.org",
                "is_direct": false,
                "direct_target_user_ids": [],
                "joined_member_user_ids": [
                    "@self:example.org",
                    "@one:example.org",
                    "@two:example.org"
                ],
                "eligible": false,
                "ineligible_reason": "Room is not a direct call"
            }),
        ] {
            assert_round_trip::<DirectCallEligibility>(wire);
        }
    }

    #[test]
    fn e2ee_status_and_join_result_round_trip_nested_contracts() {
        assert_round_trip::<VoipE2eeAuthority>(json!({
            "user_id": "@authority:example.org",
            "device_id": "DEVICE"
        }));

        let ready_status = json!({
            "client_id": "client",
            "room_id": "!room:example.org",
            "session_id": "session",
            "enabled": true,
            "has_setup": true,
            "e2ee_required": true,
            "verification_required": false,
            "key_id": "key",
            "key_index": 2,
            "authority": {
                "user_id": "@authority:example.org",
                "device_id": "DEVICE"
            },
            "error_message": null
        });
        assert_round_trip::<VoipE2eeStatus>(ready_status.clone());
        assert_round_trip::<VoipE2eeStatus>(json!({
            "client_id": "client",
            "room_id": "!room:example.org",
            "session_id": "session",
            "enabled": false,
            "has_setup": false,
            "e2ee_required": false,
            "verification_required": true,
            "key_id": null,
            "key_index": 0,
            "authority": null,
            "error_message": "Verification required"
        }));
        assert_round_trip::<VoipJoinResult>(json!({
            "session_id": "session",
            "call_member_event_id": "$member",
            "livekit_server_url": "wss://livekit.example.org",
            "e2ee_status": ready_status,
            "media": {
                "session_id": "session",
                "generation": 1,
                "revision": 1,
                "lifecycle": "joined",
                "audio": {
                    "input_device_id": null,
                    "output_device_id": null,
                    "processing": {
                        "echo_cancellation": true,
                        "noise_suppression": true,
                        "automatic_gain_control": true
                    },
                    "microphone_muted": false,
                    "deafened": false
                },
                "audio_devices": [],
                "participants": [],
                "screen_share": null,
                "can_publish_data": true,
                "soundboard_policy": {
                    "version": 1,
                    "enabled": true,
                    "allow_external_sounds": true,
                    "play_power_level": 0
                },
                "initial_key_share_completed": false,
                "has_non_msc4577_peers": false
            }
        }));
    }

    #[test]
    fn ice_candidates_round_trip_optional_fields() {
        let full_candidate = json!({
            "candidate": "candidate:1 1 UDP 2122252543 192.0.2.1 3478 typ host",
            "sdp_mid": "audio",
            "sdp_m_line_index": 0
        });
        for wire in [
            full_candidate.clone(),
            json!({
                "candidate": "",
                "sdp_mid": null,
                "sdp_m_line_index": null
            }),
        ] {
            assert_round_trip::<IceCandidate>(wire);
        }

        let mut oversized_media_line_index = full_candidate;
        oversized_media_line_index["sdp_m_line_index"] = json!(4_294_967_296_u64);
        assert!(
            serde_json::from_value::<IceCandidate>(oversized_media_line_index)
                .expect_err("media line index must remain a u32")
                .is_data()
        );
    }

    #[test]
    fn focus_resolution_round_trips_external_and_local_plans() {
        for wire in [
            json!({
                "focus_origin": "https://livekit-jwt.call.matrix.org",
                "focus_url": "https://livekit-jwt.call.matrix.org",
                "own_focus_origin": "https://livekit.tungstn.io",
                "source": "active_call_member",
                "source_user_id": "@garboetlr:matrix.org",
                "source_server_name": "matrix.org",
                "requires_consent": true
            }),
            json!({
                "focus_origin": "https://livekit.tungstn.io",
                "focus_url": "https://livekit.tungstn.io/livekit/jwt",
                "own_focus_origin": "https://livekit.tungstn.io",
                "source": "own_homeserver",
                "source_user_id": null,
                "source_server_name": "matrix.tungstn.io",
                "requires_consent": false
            }),
        ] {
            assert_round_trip::<VoipFocusResolution>(wire);
        }
    }
}
