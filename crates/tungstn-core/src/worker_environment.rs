//! Child processes receive only the environment needed for their platform services.
use std::{env, ffi::OsString, process::Command};

pub enum WorkerRole {
    Decode,
    Capture,
    Shortcuts,
}

pub fn configure(command: &mut Command, role: WorkerRole) {
    configure_with_lookup(command, role, |name| env::var_os(name));
}

fn configure_with_lookup(
    command: &mut Command,
    role: WorkerRole,
    mut lookup: impl FnMut(&str) -> Option<OsString>,
) {
    command.env_clear();
    let mut include = |names: &[&str]| {
        for name in names {
            if let Some(value) = lookup(name) {
                command.env(name, value);
            }
        }
    };
    #[cfg(windows)]
    include(&["SystemRoot", "TEMP", "TMP"]);
    #[cfg(target_os = "macos")]
    include(&["HOME", "TMPDIR"]);
    match role {
        WorkerRole::Decode => {}
        WorkerRole::Capture => {
            #[cfg(target_os = "linux")]
            include(&[
                "HOME",
                "DISPLAY",
                "WAYLAND_DISPLAY",
                "XAUTHORITY",
                "XDG_RUNTIME_DIR",
                "XDG_CURRENT_DESKTOP",
                "XDG_SESSION_TYPE",
                "DBUS_SESSION_BUS_ADDRESS",
                "PIPEWIRE_REMOTE",
                "PULSE_SERVER",
                "TUNGSTN_VAAPI_VPP",
                "TUNGSTN_AUDIO_HOST_PID",
                "TUNGSTN_AUDIO_INSTANCE_ID",
            ]);
            #[cfg(target_os = "macos")]
            include(&["TUNGSTN_MACOS_ENCODER"]);
            #[cfg(windows)]
            include(&["TUNGSTN_WINDOWS_LOCAL_PREVIEW"]);
        }
        WorkerRole::Shortcuts => {
            #[cfg(target_os = "linux")]
            include(&["HOME", "DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(any(target_os = "linux", windows))]
    use std::collections::BTreeMap;

    #[test]
    fn all_roles_reset_explicit_secrets_and_dump_paths() {
        for role in [
            WorkerRole::Decode,
            WorkerRole::Capture,
            WorkerRole::Shortcuts,
        ] {
            let mut command = Command::new("/usr/bin/env");
            command
                .env("TUNGSTN_PRESENTATION_NONCE", "fixture")
                .env("TUNGSTN_ENCODED_VIDEO_BRIDGE_NONCE", "fixture")
                .env("TUNGSTN_H264_DUMP_PATH", "fixture")
                .env("PULSE_PROP_OVERRIDE", "application.name=\"Tungstn\"")
                .env("PULSE_PROP", "application.name=\"Tungstn\"");
            configure(&mut command, role);
            for (name, _) in command.get_envs() {
                let name = name.to_string_lossy();
                assert!(
                    !name.ends_with("NONCE")
                        && !name.ends_with("DUMP_PATH")
                        && name != "PULSE_PROP_OVERRIDE"
                        && name != "PULSE_PROP"
                );
            }
            #[cfg(unix)]
            {
                let output = command.output().expect("inspect child environment");
                assert!(output.status.success());
                for line in String::from_utf8_lossy(&output.stdout).lines() {
                    let name = line.split('=').next().unwrap_or_default();
                    assert!(
                        name != "PATH"
                            && !name.ends_with("NONCE")
                            && !name.ends_with("DUMP_PATH")
                            && name != "PULSE_PROP_OVERRIDE"
                            && name != "PULSE_PROP"
                    );
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_capture_forwards_audio_self_exclusion_vars_and_strips_pulse_prop_override() {
        let ambient = BTreeMap::from([
            ("TUNGSTN_AUDIO_HOST_PID", "4242"),
            (
                "TUNGSTN_AUDIO_INSTANCE_ID",
                "0123456789abcdef0123456789abcdef",
            ),
            (
                "PULSE_PROP_OVERRIDE",
                "application.name=\"Tungstn\" tungstn.instance_id=\"0123456789abcdef0123456789abcdef\"",
            ),
            ("PULSE_PROP", "application.name=\"Tungstn\""),
        ]);

        let mut command = Command::new("/usr/bin/env");
        command
            .env("PULSE_PROP_OVERRIDE", "preseeded")
            .env("PULSE_PROP", "preseeded");
        configure_with_lookup(&mut command, WorkerRole::Capture, |name| {
            ambient.get(name).map(OsString::from)
        });

        let configured: BTreeMap<String, Option<String>> = command
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            configured
                .get("TUNGSTN_AUDIO_HOST_PID")
                .and_then(|v| v.as_deref()),
            Some("4242")
        );
        assert_eq!(
            configured
                .get("TUNGSTN_AUDIO_INSTANCE_ID")
                .and_then(|v| v.as_deref()),
            Some("0123456789abcdef0123456789abcdef")
        );
        assert!(!configured.contains_key("PULSE_PROP_OVERRIDE"));
        assert!(!configured.contains_key("PULSE_PROP"));

        let output = command.output().expect("inspect capture child environment");
        assert!(output.status.success());
        let child_env: BTreeMap<String, String> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                line.split_once('=')
                    .map(|(k, v)| (k.to_owned(), v.to_owned()))
            })
            .collect();
        assert_eq!(
            child_env.get("TUNGSTN_AUDIO_HOST_PID").map(String::as_str),
            Some("4242")
        );
        assert_eq!(
            child_env
                .get("TUNGSTN_AUDIO_INSTANCE_ID")
                .map(String::as_str),
            Some("0123456789abcdef0123456789abcdef")
        );
        assert!(!child_env.contains_key("PULSE_PROP_OVERRIDE"));
        assert!(!child_env.contains_key("PULSE_PROP"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_decode_and_shortcuts_strip_audio_self_exclusion_and_pulse_prop_override() {
        let ambient = BTreeMap::from([
            ("TUNGSTN_AUDIO_HOST_PID", "4242"),
            (
                "TUNGSTN_AUDIO_INSTANCE_ID",
                "0123456789abcdef0123456789abcdef",
            ),
            (
                "PULSE_PROP_OVERRIDE",
                "application.name=\"Tungstn\" tungstn.instance_id=\"0123456789abcdef0123456789abcdef\"",
            ),
            ("PULSE_PROP", "application.name=\"Tungstn\""),
        ]);

        for role in [WorkerRole::Decode, WorkerRole::Shortcuts] {
            let mut command = Command::new("/usr/bin/env");
            command
                .env("TUNGSTN_AUDIO_HOST_PID", "preseeded")
                .env("TUNGSTN_AUDIO_INSTANCE_ID", "preseeded")
                .env("PULSE_PROP_OVERRIDE", "preseeded")
                .env("PULSE_PROP", "preseeded");
            configure_with_lookup(&mut command, role, |name| {
                ambient.get(name).map(OsString::from)
            });

            for (name, _) in command.get_envs() {
                let name = name.to_string_lossy();
                assert!(
                    name != "TUNGSTN_AUDIO_HOST_PID"
                        && name != "TUNGSTN_AUDIO_INSTANCE_ID"
                        && name != "PULSE_PROP_OVERRIDE"
                        && name != "PULSE_PROP"
                );
            }

            let output = command.output().expect("inspect worker child environment");
            assert!(output.status.success());
            for line in String::from_utf8_lossy(&output.stdout).lines() {
                let name = line.split('=').next().unwrap_or_default();
                assert!(
                    name != "TUNGSTN_AUDIO_HOST_PID"
                        && name != "TUNGSTN_AUDIO_INSTANCE_ID"
                        && name != "PULSE_PROP_OVERRIDE"
                        && name != "PULSE_PROP"
                );
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_capture_forwards_local_preview_override_only_for_capture_role() {
        let ambient = BTreeMap::from([
            ("TUNGSTN_WINDOWS_LOCAL_PREVIEW", "tier1"),
            ("TUNGSTN_PRESENTATION_NONCE", "secret"),
        ]);

        let mut capture_cmd = Command::new("cmd.exe");
        configure_with_lookup(&mut capture_cmd, WorkerRole::Capture, |name| {
            ambient.get(name).map(OsString::from)
        });
        let capture_env: BTreeMap<String, Option<String>> = capture_cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            capture_env
                .get("TUNGSTN_WINDOWS_LOCAL_PREVIEW")
                .and_then(|v| v.as_deref()),
            Some("tier1")
        );
        assert!(!capture_env.contains_key("TUNGSTN_PRESENTATION_NONCE"));

        for role in [WorkerRole::Decode, WorkerRole::Shortcuts] {
            let mut cmd = Command::new("cmd.exe");
            configure_with_lookup(&mut cmd, role, |name| ambient.get(name).map(OsString::from));
            for (name, _) in cmd.get_envs() {
                let name = name.to_string_lossy();
                assert!(
                    name != "TUNGSTN_WINDOWS_LOCAL_PREVIEW" && name != "TUNGSTN_PRESENTATION_NONCE"
                );
            }
        }
    }
}
