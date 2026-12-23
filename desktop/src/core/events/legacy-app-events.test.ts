import { assert, expect, expectTypeOf, it, vi } from "vitest";
import fixtures from "../../../../test-fixtures/legacy-app-events.json";
import { onCoreEvent } from "@/core/bridge/events";
import { handleTimelineEvent } from "@/core/events/handlers/timeline";
import { getNotificationAudioKind } from "@/core/events/notification-rules";
import type { AppEvent } from "@/core/types";
import type { AppEvent as RustAppEvent } from "@/generated/bindings";

const ipc = vi.hoisted(() => ({
  listen: vi.fn<(callback: (event: unknown) => void) => () => void>(),
}));
vi.mock("@/core/platform/electron-api", () => ({
  getElectronApi: () => ({ onCoreEvent: ipc.listen }),
}));

const preGenerationRoomUpdate = {
  domain: "TimelineUpdate",
  payload: { client_id: "reader", room_id: "!room:example.org", diffs: [{ op: "Clear" }] },
} satisfies AppEvent;

it("accepts older sidecar events at the renderer bridge", () => {
  // JSON imports widen strings. Check the shortcut discriminant before passing
  // the original payload fields through the generated TypeScript contract.
  const { state, ...status } = fixtures.GlobalShortcutsStatusChanged;
  assert(state === "Ready");
  expectTypeOf(preGenerationRoomUpdate).not.toExtend<RustAppEvent>();
  const events = [
    { domain: "GlobalShortcutsStatusChanged", payload: { ...status, state } },
    { domain: "CommandRequested", payload: fixtures.CommandRequested },
    { domain: "Notification", payload: fixtures.Notification },
    { domain: "RtcCallIncoming", payload: fixtures.RtcCallIncoming },
    { domain: "TimelineUpdate", payload: fixtures.TimelineUpdate },
    preGenerationRoomUpdate,
  ] satisfies AppEvent[];

  const received: AppEvent[] = [];
  const timeline = { applyDiffs: vi.fn(), applyThreadDiffs: vi.fn(), setPresence: vi.fn() };
  const audioKind = vi.fn();
  const unsubscribe = vi.fn();
  ipc.listen.mockReturnValue(unsubscribe);
  const stop = onCoreEvent(event => {
    received.push(event);
    handleTimelineEvent(event, timeline);
    if (event.domain === "Notification") audioKind(getNotificationAudioKind(event.payload));
  });
  const deliver = ipc.listen.mock.lastCall![0];
  for (const event of events) deliver(event);
  expect(received).toEqual(events);

  expect(timeline.applyDiffs.mock.calls).toEqual([
    ["reader", "!room:example.org", [], 7],
    ["reader", "!room:example.org", [{ op: "Clear" }], undefined],
  ]);
  expect(timeline.applyThreadDiffs).not.toHaveBeenCalled();
  expect(audioKind).toHaveBeenCalledExactlyOnceWith("mention");
  stop();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("delivers scoped thread diffs only with a generation", () => {
  const scope = { kind: "thread", root_event_id: "$thread" } as const;
  const missingGeneration = {
    domain: preGenerationRoomUpdate.domain,
    payload: { ...preGenerationRoomUpdate.payload, scope },
  };
  expectTypeOf(missingGeneration).not.toExtend<AppEvent>();
  const current = {
    domain: missingGeneration.domain,
    payload: { ...missingGeneration.payload, generation: 8 },
  } satisfies AppEvent;

  const timeline = { applyDiffs: vi.fn(), applyThreadDiffs: vi.fn(), setPresence: vi.fn() };
  const stop = onCoreEvent(event => { handleTimelineEvent(event, timeline); });
  const deliver = ipc.listen.mock.lastCall![0];
  deliver(missingGeneration);
  deliver(current);
  expect(timeline.applyThreadDiffs).toHaveBeenCalledExactlyOnceWith(
    { clientId: "reader", roomId: "!room:example.org", scope }, 8, [{ op: "Clear" }],
  );
  expect(timeline.applyDiffs).not.toHaveBeenCalled();
  stop();
});
