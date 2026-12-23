import { describe, expect, it } from "vitest";
import {
  createLinuxSidecarAudioEnvironment,
  mergePulsePropOverride,
} from "./linux-audio-env";

describe("linux-audio-env", () => {
  it("returns an empty environment object on non-Linux platforms", () => {
    for (const platform of ["win32", "darwin", "freebsd"] as const) {
      expect(
        createLinuxSidecarAudioEnvironment({
          platform,
          hostPid: 1234,
          instanceId: "0123456789abcdef0123456789abcdef",
          existingPulsePropOverride: 'filter.want="echo-cancel"',
        }),
      ).toEqual({});
    }
  });

  it("emits exact Linux sidecar audio tagging environment variables", () => {
    const instanceId = "0123456789abcdef0123456789abcdef";
    expect(
      createLinuxSidecarAudioEnvironment({
        platform: "linux",
        hostPid: 4242,
        instanceId,
      }),
    ).toEqual({
      TUNGSTN_AUDIO_HOST_PID: "4242",
      TUNGSTN_AUDIO_INSTANCE_ID: instanceId,
      PULSE_PROP_OVERRIDE:
        `application.name="Tungstn" application.id="chat.tungstn" media.role="Communication" tungstn.instance_id="${instanceId}"`,
    });
  });

  it("preserves non-conflicting PULSE_PROP_OVERRIDE entries while replacing conflicting keys", () => {
    const instanceId = "fedcba9876543210fedcba9876543210";
    const existing = [
      'filter.want="echo-cancel"',
      'application.name="Old App Name"',
      "media.role=Music",
      "custom.spaced = \"value with spaces and \\\"quotes\\\"\"",
      "single.quoted='keep this value'",
      "tungstn.instance_id=stale-id-1",
      'application.id="org.example.old"',
      'tungstn.instance_id="stale id 2"',
    ].join("  ");

    const env = createLinuxSidecarAudioEnvironment({
      platform: "linux",
      hostPid: 777,
      instanceId,
      existingPulsePropOverride: existing,
    });

    expect(env.TUNGSTN_AUDIO_HOST_PID).toBe("777");
    expect(env.TUNGSTN_AUDIO_INSTANCE_ID).toBe(instanceId);
    expect(env.PULSE_PROP_OVERRIDE).toBe(
      [
        'filter.want="echo-cancel"',
        'custom.spaced = "value with spaces and \\"quotes\\""',
        "single.quoted='keep this value'",
        'application.name="Tungstn"',
        'application.id="chat.tungstn"',
        'media.role="Communication"',
        `tungstn.instance_id="${instanceId}"`,
      ].join(" "),
    );
  });

  it("escapes quotes, backslashes, and control characters for pa_proplist_from_string", () => {
    expect(
      mergePulsePropOverride("  existing.key=keep  ", [
        ["quoted.val", 'say "hi" \\ bye'],
        ["multiline.val", "line1\nline2\r\t"],
      ]),
    ).toBe(
      'existing.key=keep quoted.val="say \\"hi\\" \\\\ bye" multiline.val="line1\\nline2\\r\\t"',
    );
  });

  it("handles blank existing values and replaces single-quoted conflicting entries cleanly", () => {
    expect(
      mergePulsePropOverride("   \t\n  ", [["application.name", "Tungstn"]]),
    ).toBe('application.name="Tungstn"');

    expect(
      mergePulsePropOverride(
        "application.name='Old \\'Quoted\\' Name' keep.me=yes",
        [["application.name", "Tungstn"]],
      ),
    ).toBe('keep.me=yes application.name="Tungstn"');
  });
});
