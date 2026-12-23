// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useClientStore } from "@/stores/client-store";
import { EventNavigationHost, NavigationHistoryControls, openFocusedEvent, openMatrixEventLink, traverseHistory, returnFromEventNavigation, useEventNavigation, useNavigationStore } from "@/features/navigation";
import { CoreCommandError } from "@/core/bridge/common";
import { useMessageSearchState } from "./use-message-search-state";
import type { SearchResult } from "@/core/types";
import { TextMessage } from "../../../renderers/text-message";
import { useChatThread } from "./use-chat-thread";
import { useThreadReader } from "../../../state/thread-reader";
import type { TimelinePanelHandle } from "../../messages/timeline-panel";
import { useResolvedEventNavigation } from "./use-event-navigation";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), focus: vi.fn(), open: vi.fn() }));
vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(), resolveEventNavigation: mocks.resolve,
}));
vi.mock("@/features/user-info-popover", () => ({ useUserInfoPopover: () => ({ open: vi.fn() }) }));
vi.mock("@/core/bridge/preferences", () => ({ getPreference: vi.fn(async () => null) }));
let node: HTMLDivElement;
let root: Root;
let search: ReturnType<typeof useMessageSearchState>;
function Search() {
  search = useMessageSearchState({ clientId: "a", roomId: "!source:example.org" });
  return null;
}
function NavigationHost() { return <><NavigationHistoryControls /><EventNavigationHost /></>; }
function settlePending() {
  const navigation = useNavigationStore.getState();
  navigation.settle(navigation.revision, navigation.pending!.destination);
}
function seedSource() {
  const { destination, clientId } = useNavigationStore.getState();
  useNavigationStore.setState({ entries: [{ clientId: clientId!, destination }], cursor: 0 });
}
beforeEach(async () => {
  mocks.resolve.mockReset(); mocks.focus.mockReset(); mocks.open.mockReset();
  useClientStore.setState({ activeClientId: "a", clientIds: ["a"], isLoggedIn: true });
  useNavigationStore.setState({ clientId: "a", destination: { kind: "inbox" }, pending: null, revision: 1 });
  seedSource();
  useEventNavigation.setState({ request: null, returning: null });
  node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  await act(async () => root.render(<Search />));
});

const resolved = (scope: "thread" | "room" = "thread") => ({
  view: { clientId: "a", roomId: "!old:example.org", scope: scope === "thread" ? { kind: "thread", root_event_id: "$root" } : { kind: "room" } },
  eventId: "$reply", displayEventId: "$reply", via: ["one.example.org", "two.example.org"],
});

it.each([false, true])("routes a received Matrix link through the resolver (formatted=%s)", async (formatted) => {
  const address = "https://matrix.to/#/%21old%3Aexample.org/%24reply?via=one.example.org&via=two.example.org";
  mocks.resolve.mockResolvedValue(resolved());
  await act(async () => root.render(<TextMessage clientId="a" roomId="!source:example.org" eventId="$source"
    body={address} formattedBody={formatted ? `<a href="${address}"><strong>Old reply</strong></a>` : null}
    format={formatted ? "org.matrix.custom.html" : null} autoplayGifs={false} collapseImagesByDefault={false}
    previewMedia={false} previewUrls={false} roomEmoticonMap={new Map()} mentionedUserIds={[]} roomMention={false} />));
  const anchor = node.querySelector<HTMLAnchorElement>("a")!;
  expect(anchor).not.toBeNull();
  await act(async () => (anchor.querySelector("strong") ?? anchor).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("a", address, null);
  expect(useEventNavigation.getState().request).toMatchObject({ status: "ready", result: resolved() });
  expect(useNavigationStore.getState().pending).toMatchObject({ exactTarget: "event", destination: { roomId: "!old:example.org" } });
});

it.each([
  "matrix:roomid/old:example.org/e/reply?via=one.example.org",
  "matrix:room/alias:example.org/event/reply?via=one.example.org",
  "matrix:r/alias:example.org/e/reply",
  "matrix:event/reply/roomid/old:example.org",
  "matrix:e/reply/room/alias:example.org",
  "matrix:event/reply/r/alias:example.org",
  "https://matrix.to/#/%24reply/%21old%3Aexample.org?via=one.example.org",
  "https://matrix.to/#/$reply/%23alias:example.org",
])("routes a plain event address through the resolver: %s", async (uri) => {
  mocks.resolve.mockResolvedValue(resolved());
  await act(async () => root.render(<TextMessage clientId="a" roomId="!source:example.org" eventId="$uri" body={uri}
    formattedBody={null} autoplayGifs={false} collapseImagesByDefault={false} previewMedia={false} previewUrls={false}
    roomEmoticonMap={new Map()} mentionedUserIds={[]} roomMention={false} />));
  await act(async () => node.querySelector<HTMLAnchorElement>("a")!.click());
  expect(mocks.resolve).toHaveBeenCalledWith("a", uri, null);
});

it.each([
  "matrix:room/alias:example.org", "matrix:r/alias:example.org", "matrix:roomid/old:example.org",
  "matrix:user/alice:example.org", "https://matrix.to/#/@alice:example.org", "https://matrix.to/#/!old:example.org",
])("keeps existing non-event links out of the exact opener: %s", (address) => {
  expect(openMatrixEventLink(address, "a")).toBe(false);
  expect(mocks.resolve).not.toHaveBeenCalled();
});

it("keeps an unavailable target in place and offers retry without silently choosing another account", async () => {
  mocks.resolve.mockRejectedValueOnce(new CoreCommandError({ kind: "Crypto", code: null, httpStatusCode: null,
    matrixErrorCode: null, message: "Internal key detail" })).mockResolvedValueOnce(resolved());
  useClientStore.setState({ clientIds: ["a", "b"] });
  await act(async () => { root.render(<NavigationHost />); openFocusedEvent("a", "!old:example.org", "$reply"); });
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("The encryption keys for this message are not available yet");
  expect(node.textContent).not.toContain("Internal key detail");
  expect(useClientStore.getState().activeClientId).toBe("a");
  expect(useNavigationStore.getState().pending).toBeNull();
  expect(Array.from(node.querySelectorAll("button")).some((button) => button.textContent === "Open with b")).toBe(true);
  await act(async () => Array.from(node.querySelectorAll("button")).find((button) => button.textContent === "Retry")!.click());
  expect(useEventNavigation.getState().request?.status).toBe("ready");
});

it("does not let an older link overwrite a later search destination", async () => {
  let finish!: (value: unknown) => void;
  mocks.resolve.mockReturnValueOnce(new Promise((done) => { finish = done; })).mockResolvedValueOnce(resolved("room"));
  await act(async () => openFocusedEvent("a", "https://matrix.to/#/!other:example.org/$other", null));
  await act(async () => search.handleResultClick({ roomId: "!old:example.org", eventId: "$reply" } as SearchResult));
  await act(async () => finish({ ...resolved(), view: { ...resolved().view, roomId: "!other:example.org" } }));
  expect(useEventNavigation.getState().request?.result).toEqual(resolved("room"));
});

it("lets a manually selected thread supersede a resolving notification in the same room", async () => {
  let finish!: (value: unknown) => void;
  mocks.resolve.mockReturnValue(new Promise((done) => { finish = done; }));
  let open!: ReturnType<typeof useChatThread>["open"];
  function Room() {
    const panel = useRef<TimelinePanelHandle>(null);
    open = useChatThread("a", "!old:example.org", 7, true, panel, [], true, () => true).open;
    return null;
  }
  await act(async () => {
    root.render(<Room />);
    openFocusedEvent("a", "!old:example.org", "$reply", undefined, "notification");
  });
  await act(async () => open("$chosen", document.createElement("button")));
  await act(async () => finish(resolved()));
  expect(useEventNavigation.getState().request).toBeNull();
  expect(useThreadReader.getState().reader?.target.scope.root_event_id).toBe("$chosen");
});

it("uses another account only after its explicit account button is activated", async () => {
  mocks.resolve.mockRejectedValueOnce(new Error("Not joined")).mockResolvedValueOnce({ ...resolved(), view: { ...resolved().view, clientId: "b" } });
  useClientStore.setState({ clientIds: ["a", "b"] });
  await act(async () => { root.render(<NavigationHost />); openFocusedEvent("a", "!old:example.org", "$reply"); });
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("unavailable for this account");
  expect(node.textContent).not.toContain("encryption keys");
  expect(useClientStore.getState().activeClientId).toBe("a");
  await act(async () => Array.from(node.querySelectorAll("button")).find((button) => button.textContent === "Open with b")!.click());
  expect(mocks.resolve).toHaveBeenLastCalledWith("b", "!old:example.org", "$reply");
  expect(useEventNavigation.getState().request).toMatchObject({ clientId: "b", status: "ready" });
  expect(useNavigationStore.getState().clientId).toBe("b");
});

it("returns a link's source reply to its original thread instead of highlighting it in main", async () => {
  mocks.resolve.mockResolvedValue(resolved());
  const thread = vi.fn();
  const pane = document.createElement("aside"); pane.dataset.threadRootId = "$source-root";
  const link = document.createElement("a"); link.dataset.timelineRemoteEventId = "$source-reply"; pane.append(link);
  useNavigationStore.setState({ destination: { kind: "room", roomId: "!source:example.org", context: { spaceId: null, otherRooms: true } } });
  seedSource();
  await act(async () => openFocusedEvent("a", "!old:example.org", "$reply", link));
  await act(async () => settlePending());
  await act(async () => returnFromEventNavigation());
  const revision = useNavigationStore.getState().revision;
  function Source() {
    useResolvedEventNavigation({ clientId: "a", roomId: "!source:example.org", generation: 12, ready: true,
      openThread: thread, focusMain: mocks.focus, clearFocus: mocks.open });
    return null;
  }
  await act(async () => {
    useNavigationStore.getState().settle(revision, useNavigationStore.getState().pending!.destination);
    root.render(<Source />);
  });
  expect(thread).toHaveBeenCalledExactlyOnceWith("$source-root", "$source-reply", revision);
  expect(mocks.focus).not.toHaveBeenCalled();
});

it("opens the confirmed thread for a thread-scoped resolution", async () => {
  mocks.resolve.mockResolvedValue(resolved());
  const thread = vi.fn();
  function Destination() {
    useResolvedEventNavigation({ clientId: "a", roomId: "!old:example.org", generation: 7, ready: true,
      openThread: thread, focusMain: mocks.focus, clearFocus: mocks.open });
    return null;
  }
  await act(async () => openFocusedEvent("a", "!old:example.org", "$reply"));
  const revision = useNavigationStore.getState().revision;
  await act(async () => {
    useNavigationStore.getState().settle(revision, useNavigationStore.getState().pending!.destination);
    root.render(<Destination />);
  });
  expect(thread).toHaveBeenCalledExactlyOnceWith("$root", "$reply", revision);
  expect(mocks.focus).not.toHaveBeenCalled();
});

it("returns keyboard focus to the invoking search row", async () => {
  mocks.resolve.mockResolvedValue(resolved());
  const origin = document.createElement("div"); origin.tabIndex = 0; origin.dataset.searchEventId = "$reply"; document.body.append(origin);
  try {
    await act(async () => { root.render(<NavigationHost />); openFocusedEvent("a", "!old:example.org", "$reply", origin); });
    await act(async () => settlePending());
    const back = node.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!;
    back.focus();
    await act(async () => back.click());
    await act(async () => useNavigationStore.getState().settle(useNavigationStore.getState().revision, { kind: "inbox" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(origin));
  } finally { origin.remove(); }
});

it("returns a pointer-clicked link to the same descendant anchor after its source room remounts", async () => {
  const address = "https://matrix.to/#/!old:example.org/$reply";
  mocks.resolve.mockResolvedValue(resolved());
  useNavigationStore.setState({ destination: { kind: "room", roomId: "!source:example.org", context: { spaceId: null, otherRooms: true } } });
  seedSource();
  function Source() {
    return <><NavigationHost /><div tabIndex={0} data-timeline-remote-event-id="$source">
      <TextMessage clientId="a" roomId="!source:example.org" eventId="$source" body={`${address} ${address}`}
        formattedBody={`<a href="${address}">First link</a> and <a href="${address}">Second link</a>`} format="org.matrix.custom.html"
        autoplayGifs={false} collapseImagesByDefault={false} previewMedia={false} previewUrls={false}
        roomEmoticonMap={new Map()} mentionedUserIds={[]} roomMention={false} />
    </div></>;
  }
  await act(async () => root.render(<Source />));
  const sourceLink = node.querySelectorAll<HTMLAnchorElement>("a")[1]!;
  expect(document.activeElement).not.toBe(sourceLink);
  await act(async () => sourceLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  expect(useEventNavigation.getState().request?.origin).toMatchObject({ linkHref: address, linkOrdinal: 1 });
  await act(async () => { settlePending(); root.render(<NavigationHost />); });
  expect(sourceLink.isConnected).toBe(false);
  await act(async () => node.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click());
  await act(async () => {
    root.render(<Source />);
    useNavigationStore.getState().settle(useNavigationStore.getState().revision, useNavigationStore.getState().pending!.destination);
  });
  const remountedLink = node.querySelectorAll<HTMLAnchorElement>("a")[1]!;
  await vi.waitFor(() => expect(document.activeElement).toBe(remountedLink));
  expect(document.activeElement).not.toBe(node.querySelector("[data-timeline-remote-event-id]"));
});
afterEach(async () => { await act(async () => root.unmount()); node.remove(); });

it("resolves a search event before selecting a destination and drops it after an account switch", async () => {
  let finish!: (value: unknown) => void;
  mocks.resolve.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await act(async () => search.handleResultClick({ roomId: "!old:example.org", eventId: "$reply" } as SearchResult));
  expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("a", "!old:example.org", "$reply");
  expect(mocks.focus).not.toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
  await act(async () => {
    useClientStore.setState({ activeClientId: "b", clientIds: ["a", "b"] });
    finish({ view: { clientId: "a", roomId: "!old:example.org", scope: { kind: "thread", root_event_id: "$root" } }, eventId: "$reply", displayEventId: "$reply", via: ["example.org"] });
  });
  expect(useNavigationStore.getState().pending?.destination).not.toMatchObject({ kind: "room", roomId: "!old:example.org" });
});

it("restores the source account before a same-ID room and prunes it after sign-out", async () => {
  const destination = { kind: "room" as const, roomId: "!old:example.org", context: { spaceId: null, otherRooms: true } };
  useNavigationStore.setState({ destination });
  seedSource();
  useClientStore.setState({ clientIds: ["a", "b"] });
  mocks.resolve.mockResolvedValue({ ...resolved("room"), view: { ...resolved("room").view, clientId: "b" } });
  await act(async () => openFocusedEvent("b", destination.roomId, "$reply", undefined, "notification"));
  await act(async () => settlePending());
  expect(useNavigationStore.getState().entries.map(e => [e.clientId, e.eventId])).toEqual([["a", undefined], ["b", "$reply"]]);
  await act(async () => traverseHistory(-1));
  expect(useClientStore.getState().activeClientId).toBe("a");
  expect(useNavigationStore.getState().pending?.destination).toEqual(destination);
  await act(async () => settlePending());
  await act(async () => traverseHistory(1));
  expect(useClientStore.getState().activeClientId).toBe("b");
  await act(async () => settlePending());
  await act(async () => useClientStore.setState({ clientIds: ["b"] }));
  expect(useNavigationStore.getState().entries.map(e => e.clientId)).toEqual(["b"]);
  expect(useNavigationStore.getState().cursor).toBe(0);
});

it("ignores an exact resolver finishing after Back and retains the forward branch on failure", async () => {
  await act(async () => useNavigationStore.getState().request({ kind: "otherRooms" }));
  await act(async () => settlePending());
  let finish!: (result: unknown) => void;
  mocks.resolve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await act(async () => openFocusedEvent("a", "!old:example.org", "$reply"));
  await act(async () => traverseHistory(-1));
  await act(async () => settlePending());
  await act(async () => finish(resolved()));
  expect(useEventNavigation.getState().request).toBeNull();
  mocks.resolve.mockRejectedValue(new Error("Unavailable"));
  await act(async () => openFocusedEvent("a", "!old:example.org", "$missing"));
  expect(useEventNavigation.getState().request?.status).toBe("failed");
  expect(useNavigationStore.getState().entries.map(e => e.destination.kind)).toEqual(["inbox", "otherRooms"]);
  expect(useNavigationStore.getState().cursor).toBe(0);
});
