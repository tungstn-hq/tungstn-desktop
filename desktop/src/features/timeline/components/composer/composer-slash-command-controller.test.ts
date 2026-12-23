import { describe, expect, it, vi } from "vitest";
import {
  defaultSlashCommandController,
  FreeTextSlashCommandParameter,
  SlashCommandComposerController,
  StaticSlashCommandRegistry,
  type SlashCommand,
  type SlashCommandDraft,
} from "./composer-slash-commands";

function fakeCommand(): SlashCommand {
  return {
    id: "fake",
    name: "fake",
    description: "Fake command",
    behavior: "execute",
    parameters: [
      new FreeTextSlashCommandParameter({
        id: "value",
        label: "value",
        required: true,
      }),
    ],
    searchLabels: ["fake"],
    parse: (draft: SlashCommandDraft) => {
      const value = draft.parameters[0]?.value.trim() ?? "";
      if (!value) return { ok: false, message: "value is required." };
      return { ok: true, value: { kind: "gif", query: value } };
    },
    execute: vi.fn().mockResolvedValue({ successMessage: "fake executed" }),
  };
}

function optionalCommand(): SlashCommand {
  return {
    id: "optional",
    name: "optional",
    description: "Optional command",
    behavior: "composer-mode",
    parameters: [
      new FreeTextSlashCommandParameter({
        id: "query",
        label: "search",
        placeholder: "search",
        required: false,
        variadic: true,
      }),
    ],
    searchLabels: ["optional"],
    parse: (draft: SlashCommandDraft) => ({
      ok: true,
      value: { kind: "gif", query: draft.parameters[0]?.value.trim() ?? "" },
    }),
  };
}

describe("SlashCommandComposerController", () => {
  it("uses an injected registry for command completion and parsing", () => {
    const command = fakeCommand();
    const controller = new SlashCommandComposerController(new StaticSlashCommandRegistry([command]));

    expect(controller.listCommands()).toEqual([command]);
    expect(controller.completeCommand("/fa", { start: 0, end: 3 }, "fake")).toEqual({
      value: "/fake ",
      cursorPosition: 6,
      selection: { start: 6, end: 6 },
      targetParameterId: "value",
      autocomplete: null,
    });
    expect(controller.parse("/fake hello")).toEqual({
      ok: true,
      value: { kind: "gif", query: "hello" },
    });
  });

  it("completes an exactly typed command into its first parameter", () => {
    const controller = new SlashCommandComposerController(new StaticSlashCommandRegistry([optionalCommand()]));

    expect(controller.completeTypedCommand("/optional", 9)).toEqual({
      value: "/optional ",
      cursorPosition: 10,
      selection: { start: 10, end: 10 },
      targetParameterId: "query",
      autocomplete: null,
    });
    expect(controller.completeTypedCommand("/optional nope", 14)).toBeNull();
    expect(controller.completeTypedCommand("hello /optional", 15)).toBeNull();
  });

  it("returns parameter navigation actions without touching React state", () => {
    const controller = new SlashCommandComposerController(new StaticSlashCommandRegistry([fakeCommand()]));

    expect(controller.advanceParameter("/fake ", 6)).toEqual({
      action: "select",
      cursorPosition: 6,
      selection: { start: 6, end: 6 },
      targetParameterId: "value",
      autocomplete: null,
    });
    expect(controller.advanceParameter("/fake hello", 11)).toEqual({ action: "submit" });
  });

  it("updates a parameter by id without exposing range splices to the UI", () => {
    const controller = new SlashCommandComposerController(new StaticSlashCommandRegistry([optionalCommand()]));

    expect(controller.updateParameter("/optional ", "query", "cats", 4)).toEqual({
      value: "/optional cats",
      cursorPosition: 14,
      selection: { start: 14, end: 14 },
      targetParameterId: "query",
      autocomplete: null,
    });
    expect(controller.updateParameter("/optional cats", "query", "dogs", 2)).toEqual({
      value: "/optional dogs",
      cursorPosition: 12,
      selection: { start: 12, end: 12 },
      targetParameterId: "query",
      autocomplete: null,
    });
    expect(controller.updateParameter("/optional cats", "query", "cats and dogs", 13)).toEqual({
      value: "/optional cats and dogs",
      cursorPosition: 23,
      selection: { start: 23, end: 23 },
      targetParameterId: "query",
      autocomplete: null,
    });
    expect(controller.updateParameter("/optional cats", "query", "cats ", 5)).toEqual({
      value: "/optional cats ",
      cursorPosition: 15,
      selection: { start: 15, end: 15 },
      targetParameterId: "query",
      autocomplete: null,
    });
    expect(controller.getDraft("/optional cats ")?.parameters[0]).toMatchObject({
      value: "cats ",
      start: 10,
      end: 15,
    });
    expect(controller.updateParameter("/optional ", "missing", "cats", 4)).toBeNull();
  });

  it("focuses an empty optional parameter instead of treating it as complete", () => {
    const controller = new SlashCommandComposerController(new StaticSlashCommandRegistry([optionalCommand()]));

    expect(controller.advanceParameter("/optional ", 10)).toEqual({
      action: "select",
      cursorPosition: 10,
      selection: { start: 10, end: 10 },
      targetParameterId: "query",
      autocomplete: null,
    });
  });

  it("handles two-parameter /kick and /ban separator insertion, advancing, and submission", () => {
    expect(defaultSlashCommandController.updateParameter("/kick @alice:example.org", "reason", "spamming", 8)).toEqual({
      value: "/kick @alice:example.org spamming",
      cursorPosition: 33,
      selection: { start: 33, end: 33 },
      targetParameterId: "reason",
      autocomplete: null,
    });

    expect(defaultSlashCommandController.updateParameter("/ban @alice:example.org", "reason", "abuse", 5)).toEqual({
      value: "/ban @alice:example.org abuse",
      cursorPosition: 29,
      selection: { start: 29, end: 29 },
      targetParameterId: "reason",
      autocomplete: null,
    });

    expect(defaultSlashCommandController.advanceParameter("/kick @alice:example.org", 24)).toEqual({
      action: "edit",
      edit: {
        value: "/kick @alice:example.org ",
        cursorPosition: 25,
        selection: { start: 25, end: 25 },
        targetParameterId: "reason",
        autocomplete: null,
      },
    });

    expect(defaultSlashCommandController.advanceParameter("/ban @alice:example.org", 23)).toEqual({
      action: "edit",
      edit: {
        value: "/ban @alice:example.org ",
        cursorPosition: 24,
        selection: { start: 24, end: 24 },
        targetParameterId: "reason",
        autocomplete: null,
      },
    });

    expect(defaultSlashCommandController.advanceParameter("/kick @alice:example.org spamming", 33)).toEqual({
      action: "submit",
    });
    expect(defaultSlashCommandController.advanceParameter("/ban @alice:example.org abuse", 29)).toEqual({
      action: "submit",
    });
  });

  it("parses multiline /kick, /ban, and /me commands and rejects parameter-shifting raw updates", () => {
    expect(defaultSlashCommandController.parse("/kick @alice:example.org line 1\nline 2")).toEqual({
      ok: true,
      value: { kind: "kick", userId: "@alice:example.org", reason: "line 1\nline 2" },
    });
    expect(defaultSlashCommandController.parse("/ban @alice:example.org\nspamming")).toEqual({
      ok: true,
      value: { kind: "ban", userId: "@alice:example.org", reason: "spamming" },
    });
    expect(defaultSlashCommandController.parse("/me dances\nand sings")).toEqual({
      ok: true,
      value: { kind: "me", body: "dances\nand sings" },
    });

    expect(
      defaultSlashCommandController.updateParameter(
        "/kick @troll:example.org @victim:example.org was harassed",
        "userId",
        "",
        0,
      ),
    ).toBeNull();
    expect(defaultSlashCommandController.updateParameter("/kick ", "reason", "spam", 4)).toBeNull();
  });

  it("does not auto-complete typed /kick or /ban when room permissions deny them", () => {
    const denied = {
      can_ban: false,
      can_change_roles: false,
      can_change_visibility: false,
      can_edit_avatar: false,
      can_edit_children: false,
      can_edit_emoticons: false,
      can_edit_name: false,
      can_edit_topic: false,
      can_enable_e2ee: false,
      can_invite: false,
      can_kick: false,
      can_redact_others: false,
      can_send_message: true,
      can_upgrade_room: false,
    };

    expect(defaultSlashCommandController.completeTypedCommand("/kick", 5, denied)).toBeNull();
    expect(defaultSlashCommandController.completeTypedCommand("/ban", 4, denied)).toBeNull();
    expect(defaultSlashCommandController.completeTypedCommand("/me", 3, denied)).toMatchObject({
      value: "/me ",
      targetParameterId: "action",
    });
    expect(defaultSlashCommandController.completeTypedCommand("/ban", 4, { ...denied, can_ban: true })).toMatchObject({
      value: "/ban @",
      targetParameterId: "userId",
    });
  });
});
