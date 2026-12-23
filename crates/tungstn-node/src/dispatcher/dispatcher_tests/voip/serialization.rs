use serde_json::json;
use tungstn_ipc_types::{
    DirectCallEligibility, RoomSoundboardPolicy, VoipAudioSessionConfig, VoipE2eeAuthority,
    VoipE2eeStatus, VoipJoinResult, VoipMediaSessionLifecycle, VoipMediaSessionSnapshot,
    VoipVoiceConnectionStats,
};

#[test]
fn response_types_preserve_serialization_contracts() {
    let connection_stats = VoipVoiceConnectionStats {
        session_id: "session".to_owned(),
        latency_ms: Some(42),
        packet_loss_percent: Some(1.25),
    };
    let connection_stats_json = json!({
        "session_id": "session",
        "latency_ms": 42,
        "packet_loss_percent": 1.25
    });
    assert_eq!(
        serde_json::to_value(&connection_stats).expect("connection stats should serialize"),
        connection_stats_json
    );
    assert_eq!(
        serde_json::from_value::<VoipVoiceConnectionStats>(connection_stats_json)
            .expect("connection stats should deserialize"),
        connection_stats
    );

    let unavailable_connection_stats = VoipVoiceConnectionStats {
        session_id: "session".to_owned(),
        latency_ms: None,
        packet_loss_percent: None,
    };
    let unavailable_connection_stats_json = json!({
        "session_id": "session",
        "latency_ms": null,
        "packet_loss_percent": null
    });
    assert_eq!(
        serde_json::to_value(&unavailable_connection_stats)
            .expect("unavailable connection stats should serialize"),
        unavailable_connection_stats_json
    );
    assert_eq!(
        serde_json::from_value::<VoipVoiceConnectionStats>(unavailable_connection_stats_json)
            .expect("unavailable connection stats should deserialize"),
        unavailable_connection_stats
    );

    let e2ee_status = VoipE2eeStatus {
        client_id: "client".to_owned(),
        room_id: "!room:example.org".to_owned(),
        session_id: "session".to_owned(),
        enabled: true,
        has_setup: true,
        e2ee_required: true,
        verification_required: false,
        key_id: Some("key".to_owned()),
        key_index: 2,
        authority: Some(VoipE2eeAuthority {
            user_id: "@authority:example.org".to_owned(),
            device_id: "DEVICE".to_owned(),
        }),
        error_message: None,
    };
    let expected_status = json!({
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
    assert_eq!(
        serde_json::to_value(&e2ee_status).expect("E2EE status should serialize"),
        expected_status
    );

    let eligibility = DirectCallEligibility {
        client_id: "client".to_owned(),
        room_id: "!room:example.org".to_owned(),
        is_direct: true,
        direct_target_user_ids: vec!["@target:example.org".to_owned()],
        joined_member_user_ids: vec![
            "@self:example.org".to_owned(),
            "@target:example.org".to_owned(),
        ],
        eligible: true,
        ineligible_reason: None,
    };
    assert_eq!(
        serde_json::to_value(eligibility).expect("eligibility should serialize"),
        json!({
            "client_id": "client",
            "room_id": "!room:example.org",
            "is_direct": true,
            "direct_target_user_ids": ["@target:example.org"],
            "joined_member_user_ids": ["@self:example.org", "@target:example.org"],
            "eligible": true,
            "ineligible_reason": null
        })
    );

    let join_result = VoipJoinResult {
        session_id: "session".to_owned(),
        call_member_event_id: "$member".to_owned(),
        livekit_server_url: "wss://livekit.example.org".to_owned(),
        e2ee_status,
        media: VoipMediaSessionSnapshot {
            session_id: "session".to_owned(),
            generation: 1,
            revision: 3,
            lifecycle: VoipMediaSessionLifecycle::Joined,
            audio: VoipAudioSessionConfig::default(),
            audio_devices: Vec::new(),
            participants: Vec::new(),
            screen_share: None,
            can_publish_data: true,
            soundboard_policy: RoomSoundboardPolicy::default(),
            initial_key_share_completed: false,
            has_non_msc4577_peers: false,
        },
    };
    assert_eq!(
        serde_json::to_value(join_result).expect("join result should serialize"),
        json!({
            "session_id": "session",
            "call_member_event_id": "$member",
            "livekit_server_url": "wss://livekit.example.org",
            "e2ee_status": expected_status,
            "media": {
                "session_id": "session",
                "generation": 1,
                "revision": 3,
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
        })
    );
}
