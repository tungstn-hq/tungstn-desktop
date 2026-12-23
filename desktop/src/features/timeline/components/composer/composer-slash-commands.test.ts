import { describe, expect, it, vi } from "vitest";
import {
  formatSlashCommandUsage,
  getSlashCommandDefinition,
  getSlashCommandDraft,
  isIgnoredUserSlashCommandCandidate,
  parseIgnoredUserSlashCommand,
  parseSlashCommand,
} from "./composer-slash-commands";

describe("ignored user slash commands", () => {
  it("defines ignored-user commands with Matrix MXID parameters", () => {
    const ignoreCommand = getSlashCommandDefinition("ignore");
    const unignoreCommand = getSlashCommandDefinition("unignore");

    expect(ignoreCommand).toMatchObject({
      name: "ignore",
      description: "Ignore a Matrix user",
      behavior: "execute",
    });
    expect(ignoreCommand?.parameters[0]).toMatchObject({
      id: "userId",
      label: "Matrix MXID",
      placeholder: "Matrix MXID",
      type: "mxid",
      required: true,
      autocomplete: "room-members",
    });
    expect(unignoreCommand?.parameters[0]).toMatchObject({
      id: "userId",
      type: "mxid",
      required: true,
    });
    expect(ignoreCommand ? formatSlashCommandUsage(ignoreCommand) : null).toBe("/ignore Matrix MXID");
  });

  it("defines GIF as a composer-mode command", () => {
    expect(getSlashCommandDefinition("gif")).toMatchObject({
      name: "gif",
      description: "Search GIFs",
      behavior: "composer-mode",
    });
  });

  it("parses ignore and unignore commands", () => {
    expect(parseIgnoredUserSlashCommand("/ignore @alice:example.org")).toEqual({
      kind: "ignore",
      userId: "@alice:example.org",
    });
    expect(parseIgnoredUserSlashCommand("/unignore @bob:example.org")).toEqual({
      kind: "unignore",
      userId: "@bob:example.org",
    });
  });

  it("rejects invalid or extra arguments", () => {
    expect(parseIgnoredUserSlashCommand("/ignore alice")).toBeNull();
    expect(parseIgnoredUserSlashCommand("/ignore @alice:example.org extra")).toBeNull();
    expect(parseIgnoredUserSlashCommand("hello /ignore @alice:example.org")).toBeNull();
  });

  it("tracks parameter ranges and validation state in command drafts", () => {
    expect(getSlashCommandDraft("/ignore @alice:example.org")?.parameters[0]).toMatchObject({
      value: "@alice:example.org",
      start: 8,
      end: 26,
      validation: { state: "valid", message: null },
    });

    expect(getSlashCommandDraft("/ignore ")?.parameters[0]).toMatchObject({
      value: "",
      start: 8,
      end: 8,
      validation: {
        state: "missing",
        message: "Matrix MXID is required.",
      },
    });

    expect(getSlashCommandDraft("/ignore alice")?.parameters[0]).toMatchObject({
      value: "alice",
      validation: {
        state: "invalid",
        message: "Enter a Matrix user ID like @alice:example.org.",
      },
    });
  });

  it("detects candidates so invalid commands are not sent as messages", () => {
    expect(isIgnoredUserSlashCommandCandidate("/ignore alice")).toBe(true);
    expect(isIgnoredUserSlashCommandCandidate("/unignore")).toBe(true);
    expect(isIgnoredUserSlashCommandCandidate("/join invalid")).toBe(true);
    expect(isIgnoredUserSlashCommandCandidate("/invite @alice:example.org")).toBe(false);
  });
});

describe("room join slash command", () => {
  it("defines join with a Matrix room/space address parameter", () => {
    const joinCommand = getSlashCommandDefinition("join");

    expect(joinCommand).toMatchObject({
      name: "join",
      description: "Join a room or space",
      behavior: "execute",
    });
    expect(joinCommand?.parameters[0]).toMatchObject({
      id: "roomAddress",
      label: "#room:server",
      placeholder: "#room:server or !id:server",
      type: "room-address",
      required: true,
      initialText: "",
    });
    expect(joinCommand ? formatSlashCommandUsage(joinCommand) : null).toBe("/join #room:server");
  });

  it("parses room IDs, canonical aliases, matrix.to links, matrix: URIs, and explicit via routing", () => {
    expect(parseSlashCommand("/join !room:example.org")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "!room:example.org" },
    });
    expect(parseSlashCommand("/join !room-reference-hash")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "!room-reference-hash" },
    });
    expect(parseSlashCommand("/join !abc?via=resident.example")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "!abc?via=resident.example" },
    });
    expect(parseSlashCommand("/join #room:example.org")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "#room:example.org" },
    });
    expect(parseSlashCommand("/join #老虎:example.org")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "#老虎:example.org" },
    });
    expect(parseSlashCommand("/join !space:origin.example?via=resident.example&via=alt.example")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "!space:origin.example?via=resident.example&via=alt.example" },
    });
    expect(parseSlashCommand("/join #space:origin.example?via=resident.example")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "#space:origin.example?via=resident.example" },
    });
    expect(parseSlashCommand("/join https://matrix.to/#/!space:origin.example?via=resident.example")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "https://matrix.to/#/!space:origin.example?via=resident.example" },
    });
    expect(parseSlashCommand("/join https://matrix.to/#/%23alias%3Aexample.org/%24event?via=one.test")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "https://matrix.to/#/%23alias%3Aexample.org/%24event?via=one.test" },
    });
    expect(parseSlashCommand("/join matrix:r/tungstn:matrix.org")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "matrix:r/tungstn:matrix.org" },
    });
    expect(parseSlashCommand("/join matrix:roomid/room:example.org/e/old?via=first.example")).toEqual({
      ok: true,
      value: { kind: "join", roomAddress: "matrix:roomid/room:example.org/e/old?via=first.example" },
    });
  });

  it("rejects invalid room addresses, user IDs, and extra arguments", () => {
    expect(parseSlashCommand("/join room")).toMatchObject({
      ok: false,
      message: "Enter #room:server, !id:server, or a Matrix link.",
    });
    expect(parseSlashCommand("/join @alice:example.org")).toMatchObject({
      ok: false,
      message: "That's a user ID — enter #room:server, !id:server, or a Matrix link.",
    });
    expect(parseSlashCommand("/join !room:example.org extra")).toEqual({
      ok: false,
      message: "Unexpected text: extra",
    });
    expect(parseSlashCommand("hello /join !room:example.org")).toBeNull();
  });

  it("distinguishes missing, incomplete, invalid, and valid room address states in command drafts", () => {
    expect(getSlashCommandDraft("/join !room:example.org")?.parameters[0]).toMatchObject({
      value: "!room:example.org",
      start: 6,
      end: 23,
      validation: { state: "valid", message: null },
    });

    expect(getSlashCommandDraft("/join ")?.parameters[0]).toMatchObject({
      value: "",
      start: 6,
      end: 6,
      validation: {
        state: "missing",
        message: "#room:server is required.",
      },
    });

    expect(getSlashCommandDraft("/join #japanese_anime")?.parameters[0]).toMatchObject({
      value: "#japanese_anime",
      validation: {
        state: "incomplete",
      },
    });

    expect(getSlashCommandDraft("/join !abc")?.parameters[0]).toMatchObject({
      value: "!abc",
      validation: {
        state: "incomplete",
      },
    });

    expect(getSlashCommandDraft("/join https://matrix.to/#/")?.parameters[0]).toMatchObject({
      value: "https://matrix.to/#/",
      validation: {
        state: "incomplete",
      },
    });

    expect(getSlashCommandDraft("/join room")?.parameters[0]).toMatchObject({
      value: "room",
      validation: {
        state: "invalid",
        message: "Enter #room:server, !id:server, or a Matrix link.",
      },
    });
  });

  it("submits join non-blockingly through context.submitRoomJoin without returning a raw-ID toast", async () => {
    const command = getSlashCommandDefinition("join");
    const parsed = parseSlashCommand("/join !room:example.org");
    const submitRoomJoin = vi.fn(() => ({}));

    expect(command?.execute).toBeDefined();
    if (!command?.execute || !parsed?.ok) throw new Error("Expected executable join command");

    await expect(command.execute({
      clientId: "client",
      roomId: "!current:example.org",
      banRoomUser: vi.fn(async () => undefined),
      confirmLeaveRoom: vi.fn(),
      ignoreUser: vi.fn(async () => undefined),
      kickRoomUser: vi.fn(async () => undefined),
      sendEmoteMessage: vi.fn(async () => undefined),
      submitRoomJoin,
      unignoreUser: vi.fn(async () => undefined),
    }, parsed.value)).resolves.toEqual({});
    expect(submitRoomJoin).toHaveBeenCalledWith("!room:example.org");
  });
});

it("recognizes /leave with no arguments and shows its usage for extra text", () => {
  expect(parseSlashCommand("/LeAvE ")).toEqual({ ok: true, value: { kind: "leave" } });
  for (const value of ["/leave another-room", "/leave\nextra"]) {
    expect(parseSlashCommand(value)).toEqual({ ok: false, message: "Usage: /leave" });
  }
});

describe("room moderation and emote slash commands", () => {
  it("defines /kick, /ban, and /me with expected parameters, usage, and permissions", () => {
    const kickCommand = getSlashCommandDefinition("kick");
    const banCommand = getSlashCommandDefinition("ban");
    const meCommand = getSlashCommandDefinition("me");

    expect(kickCommand).toMatchObject({
      id: "kick",
      name: "kick",
      description: "Kick a user from this room",
      behavior: "execute",
      requiredPermission: "can_kick",
    });
    expect(kickCommand?.parameters).toHaveLength(2);
    expect(kickCommand?.parameters[0]).toMatchObject({
      id: "userId",
      label: "Matrix MXID",
      type: "mxid",
      required: true,
      autocomplete: "room-members",
    });
    expect(kickCommand?.parameters[1]).toMatchObject({
      id: "reason",
      label: "reason",
      type: "free-text",
      required: false,
      variadic: true,
    });
    expect(kickCommand ? formatSlashCommandUsage(kickCommand) : null).toBe("/kick Matrix MXID [reason]");

    expect(banCommand).toMatchObject({
      id: "ban",
      name: "ban",
      description: "Ban a user from this room",
      behavior: "execute",
      requiredPermission: "can_ban",
    });
    expect(banCommand?.parameters).toHaveLength(2);
    expect(banCommand ? formatSlashCommandUsage(banCommand) : null).toBe("/ban Matrix MXID [reason]");

    expect(meCommand).toMatchObject({
      id: "me",
      name: "me",
      description: "Send an action message",
      behavior: "execute",
      searchLabels: ["me", "emote", "action"],
    });
    expect(meCommand?.requiredPermission).toBeUndefined();
    expect(meCommand?.parameters).toHaveLength(1);
    expect(meCommand?.parameters[0]).toMatchObject({
      id: "action",
      label: "action",
      type: "free-text",
      required: true,
      variadic: true,
    });
    expect(meCommand ? formatSlashCommandUsage(meCommand) : null).toBe("/me action");
  });

  it("parses /kick and /ban with optional multi-word reasons and rejects missing or invalid MXIDs", () => {
    expect(parseSlashCommand("/kick @alice:example.org")).toEqual({
      ok: true,
      value: { kind: "kick", userId: "@alice:example.org", reason: null },
    });
    expect(parseSlashCommand("/kick @alice:example.org   ")).toEqual({
      ok: true,
      value: { kind: "kick", userId: "@alice:example.org", reason: null },
    });
    expect(parseSlashCommand("/kick @alice:example.org repeated spam in room")).toEqual({
      ok: true,
      value: { kind: "kick", userId: "@alice:example.org", reason: "repeated spam in room" },
    });

    expect(parseSlashCommand("/ban @bob:example.org")).toEqual({
      ok: true,
      value: { kind: "ban", userId: "@bob:example.org", reason: null },
    });
    expect(parseSlashCommand("/ban @bob:example.org   ")).toEqual({
      ok: true,
      value: { kind: "ban", userId: "@bob:example.org", reason: null },
    });
    expect(parseSlashCommand("/ban @bob:example.org violating room rules")).toEqual({
      ok: true,
      value: { kind: "ban", userId: "@bob:example.org", reason: "violating room rules" },
    });

    expect(parseSlashCommand("/kick")).toEqual({ ok: false, message: "Matrix MXID is required." });
    expect(parseSlashCommand("/kick ")).toEqual({ ok: false, message: "Matrix MXID is required." });
    expect(parseSlashCommand("/kick alice")).toEqual({
      ok: false,
      message: "Enter a Matrix user ID like @alice:example.org.",
    });
    expect(parseSlashCommand("/ban")).toEqual({ ok: false, message: "Matrix MXID is required." });
    expect(parseSlashCommand("/ban bob spam")).toEqual({
      ok: false,
      message: "Enter a Matrix user ID like @alice:example.org.",
    });
  });

  it("parses /me action text and rejects missing or whitespace-only actions", () => {
    expect(parseSlashCommand("/me waves happily at everyone")).toEqual({
      ok: true,
      value: { kind: "me", body: "waves happily at everyone" },
    });
    expect(parseSlashCommand("/me")).toEqual({ ok: false, message: "action is required." });
    expect(parseSlashCommand("/me   ")).toEqual({ ok: false, message: "action is required." });
    expect(parseSlashCommand("hello /me waves")).toBeNull();
  });

  it("executes /kick, /ban, and /me through the slash command context", async () => {
    const kickRoomUser = vi.fn(async () => undefined);
    const banRoomUser = vi.fn(async () => undefined);
    const sendEmoteMessage = vi.fn(async () => undefined);
    const baseContext = {
      clientId: "client",
      roomId: "!current:example.org",
      banRoomUser,
      confirmLeaveRoom: vi.fn(),
      focusJoinedRoomOrSpace: vi.fn(async () => undefined),
      ignoreUser: vi.fn(async () => undefined),
      joinRoomByAddress: vi.fn(async () => "!joined:example.org"),
      kickRoomUser,
      previewRoomByAddress: vi.fn(),
      sendEmoteMessage,
      submitRoomJoin: vi.fn(() => ({})),
      unignoreUser: vi.fn(async () => undefined),
    };

    const kickCommand = getSlashCommandDefinition("kick");
    const parsedKick = parseSlashCommand("/kick @alice:example.org spamming links");
    if (!kickCommand?.execute || !parsedKick?.ok) throw new Error("Expected executable kick command");
    await expect(kickCommand.execute(baseContext, parsedKick.value)).resolves.toEqual({
      successMessage: "Kicked @alice:example.org",
    });
    expect(kickRoomUser).toHaveBeenCalledWith("client", "!current:example.org", "@alice:example.org", "spamming links");

    const parsedKickNoReason = parseSlashCommand("/kick @alice:example.org");
    if (!parsedKickNoReason?.ok) throw new Error("Expected valid kick command");
    await expect(kickCommand.execute(baseContext, parsedKickNoReason.value)).resolves.toEqual({
      successMessage: "Kicked @alice:example.org",
    });
    expect(kickRoomUser).toHaveBeenLastCalledWith("client", "!current:example.org", "@alice:example.org", null);

    const banCommand = getSlashCommandDefinition("ban");
    const parsedBan = parseSlashCommand("/ban @bob:example.org abuse");
    if (!banCommand?.execute || !parsedBan?.ok) throw new Error("Expected executable ban command");
    await expect(banCommand.execute(baseContext, parsedBan.value)).resolves.toEqual({
      successMessage: "Banned @bob:example.org",
    });
    expect(banRoomUser).toHaveBeenCalledWith("client", "!current:example.org", "@bob:example.org", "abuse");

    const meCommand = getSlashCommandDefinition("me");
    const parsedMe = parseSlashCommand("/me waves happily");
    if (!meCommand?.execute || !parsedMe?.ok) throw new Error("Expected executable me command");
    await expect(meCommand.execute(baseContext, parsedMe.value)).resolves.toEqual({
      draftHandled: true,
    });
    expect(sendEmoteMessage).toHaveBeenCalledWith("waves happily");
  });
});
