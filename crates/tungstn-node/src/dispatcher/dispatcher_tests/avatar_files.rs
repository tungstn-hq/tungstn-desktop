use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::commands::{
    profile::routing::{SET_AVATAR_FILE, SET_MEMBER_CARD_BACKGROUND_FILE, SET_PROFILE_BANNER_FILE},
    rooms::routing::SET_ROOM_AVATAR_FILE,
    spaces::routing::SET_SPACE_AVATAR_FILE,
};
use crate::dispatcher::dispatch;

#[tokio::test]
async fn private_avatar_file_commands_validate_the_staged_file_before_domain_lookup() {
    let (state, data_dir) = test_state("avatar-file-commands");
    let staged_job = data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&staged_job).expect("create staged avatar dir");
    let staged_path = staged_job.join("avatar-image");
    std::fs::write(&staged_path, [0_u8, 1, 2]).expect("write staged avatar fixture");
    let outside_path = data_dir.join("avatar-image");
    std::fs::write(&outside_path, [0_u8, 1, 2]).expect("write outside avatar fixture");

    for (command, target_args) in command_targets() {
        for path in [
            "invalid\0path".to_owned(),
            staged_job
                .join("missing.webp")
                .to_string_lossy()
                .into_owned(),
            outside_path.to_string_lossy().into_owned(),
            data_dir.to_string_lossy().into_owned(),
        ] {
            let error = dispatch(&state, command, avatar_file_args(target_args.clone(), path))
                .await
                .expect_err("invalid staged path should fail");
            assert!(matches!(error.kind, ErrorKind::InvalidArguments));
            assert_eq!(
                error.message, "Staged upload file is unavailable",
                "{command}"
            );
        }

        let error = dispatch(
            &state,
            command,
            avatar_file_args(target_args, staged_path.to_string_lossy().into_owned()),
        )
        .await
        .expect_err("valid file should reach the missing-client domain lookup");
        assert!(
            !matches!(error.kind, ErrorKind::InvalidArguments),
            "{command} should read the staged file before domain lookup"
        );
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

fn command_targets() -> [(&'static str, Value); 5] {
    [
        (SET_AVATAR_FILE, json!({ "clientId": "missing-client" })),
        (
            SET_PROFILE_BANNER_FILE,
            json!({ "clientId": "missing-client" }),
        ),
        (
            SET_MEMBER_CARD_BACKGROUND_FILE,
            json!({ "clientId": "missing-client", "animated": true }),
        ),
        (
            SET_ROOM_AVATAR_FILE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
            }),
        ),
        (
            SET_SPACE_AVATAR_FILE,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
            }),
        ),
    ]
}

fn avatar_file_args(mut target_args: Value, path: String) -> Value {
    target_args["path"] = Value::String(path);
    target_args["mimeType"] = Value::String("image/webp".to_owned());
    target_args
}
