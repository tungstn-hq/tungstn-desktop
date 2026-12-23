// Synthetic Electron fixture. No Matrix account or network connection is used.
import { createElement, createRef, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { LexicalComposerEditor } from "@/features/timeline/components/composer/lexical-composer-editor";
import { InlineMessageEditComposer } from "@/features/timeline/components/messages/inline-message-edit-composer";
import { useComposerSendFlow } from "@/features/timeline/components/composer/hooks/use-composer-send-flow";
import { useTimelineMessageEditing } from "@/features/timeline/components/chat/hooks/use-timeline-message-editing";
import { TextMessage } from "@/features/timeline/renderers/text-message";
import { renderMessageBody } from "@/features/timeline/renderers/text/message-body-renderer";
import { cleanComposerPaste } from "@/features/timeline/model/url-cleanup/composer-url-cleanup";
import { cleanTrackingUrl } from "@/features/timeline/model/url-cleanup/clean-tracking-url";
import { DEFAULT_URL_CLEANUP_POLICY as on, DISABLED_URL_CLEANUP_POLICY as off } from "@/features/timeline/model/url-cleanup/policy";
import { useUrlCleanupPolicy } from "@/features/timeline/model/url-cleanup/use-url-cleanup-policy";
import { commitPreference } from "@/core/preferences/preference-commits";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { copyTimelineEventJsonToClipboard } from "@/features/timeline/model/timeline-event-json";
import { getSelectionOffsets, readEditorText } from "@/features/timeline/components/composer/composer-editor-dom";

const dirty = "https://example.org/page?id=42&utm_source=chat#section";
const clean = "https://example.org/page?id=42#section";
const clientId = "qualification-account";
const roomId = "!synthetic:example.org";
const map = new Map();
const noop = () => {};
const event = {
  remote_event_id: "$synthetic", sender_id: "@author:example.org", is_remote: true,
  local_send_state: null, status: "Synced", is_redacted: false, mentioned_user_ids: [],
  content: { type: "Text", body: dirty, formatted_body: null, format: null },
  raw_json: { content: { msgtype: "m.text", body: dirty } },
};
const record = { previews: [], opens: [], sends: [], edits: [] };
let loadPreference;
const pendingPreference = new Promise((resolve) => { loadPreference = resolve; });
const preferences = new Map();
window.electronAPI = {
  openExternal: async (url) => { record.opens.push(url); },
  writeClipboardText: window.qualificationNative.writeClipboardText,
  coreCommands: {
    get_preference: ({ key }) => preferences.has(key) ? preferences.get(key) : pendingPreference,
    set_preference: async ({ key, value }) => { preferences.set(key, value); },
    fetch_url_preview: async ({ url }) => {
      record.previews.push(url);
      return { url, title: "Synthetic preview", description: null, image_url: null, site_name: "Example", author_name: null };
    },
    send_message_edit: async (args) => { record.edits.push(args); return "$edited"; },
    get_room_members: async () => [],
  },
};
let changeDraft;
let saveDraft;
let setEditing;
const editorRef = createRef();

function Fixture() {
  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  const [editing, edit] = useState(false);
  const timelinePanelRef = useRef(null);
  const { policy } = useUrlCleanupPolicy(clientId);
  const flow = useComposerSendFlow({
    text, setText, setCursorPosition: setCursor, members: [], loadMembers: async () => [],
    customEmoji: map, replyingToEventId: "$reply", clientId, roomId, typingIndicatorsEnabled: false,
    sendMessage: async (body, options) => { record.sends.push({ body, ...options }); return "$local-echo"; },
    setEmojiPickerOpen: noop, setGifPickerOpen: noop, onClearReply: noop, onScrollToBottom: noop, editorRef,
  });
  const edits = useTimelineMessageEditing({
    clientId, roomId, events: [event], hitEnd: true, ownUserId: event.sender_id,
    onClearReply: noop, openTimeline: async () => {}, sendSafeCustomEmoji: map, timelinePanelRef,
  });
  changeDraft = (value) => { setText(value); setCursor(value.length); };
  saveDraft = flow.handleSend;
  setEditing = edit;
  return <>
    <section id="composer"><LexicalComposerEditor
      ref={editorRef} value={text} cursorPosition={cursor} maxLength={2000} urlCleanupPolicy={policy}
      roomEmoticonMap={map} mentionLabelMap={map} isEmpty={!text} isSingleLine={!text.includes("\n")}
      onValueChange={flow.handleEditorChange} onSubmit={() => { void flow.handleSend(); }} onPasteFiles={noop}
    /></section>
    <section id="received"><TextMessage
      clientId={clientId} roomId={roomId} eventId="$received" body={dirty} formattedBody={null} format={null}
      autoplayGifs={false} collapseImagesByDefault={false} previewMedia={false} previewUrls
      roomEmoticonMap={map} mentionedUserIds={[]} roomMention={false}
    /></section>
    {editing && <InlineMessageEditComposer
      clientId={clientId} event={event} emojiEntries={[]} members={[]} roomEmoticonMap={map} mentionLabelMap={map}
      onCancel={() => edit(false)} onSave={edits.handleSaveMessageEdit}
    />}
  </>;
}

const frame = () => new Promise(requestAnimationFrame);
const settle = async () => { await frame(); await frame(); };
const input = () => document.querySelector("#composer [contenteditable]");
const editorState = () => ({ value: readEditorText(input()), selection: getSelectionOffsets(input()) });
const mount = document.createElement("main");
document.body.append(mount);
createRoot(mount).render(createElement(Fixture));

async function profile() {
  const timing = (fn) => { const start = performance.now(); fn(); return performance.now() - start; };
  const cold = timing(() => cleanTrackingUrl("https://example.org/cold?utm_source=chat", on));
  const urlTimes = Array.from({ length: 1000 }, (_, i) => timing(() => cleanTrackingUrl(`https://example.org/p?id=${i}&utm_source=x`, on)));
  const paste = Array.from({ length: 20 }, (_, i) => `https://example.org/p?id=${i}&utm_source=paste`).join(" ");
  const pasteMs = timing(() => cleanComposerPaste("🙂 ", paste, 3, 3, 2000, on));
  const timeline = document.createElement("div");
  timeline.style.cssText = "height:400px;overflow:auto;width:600px";
  document.body.append(timeline);
  const rows = Array.from({ length: 600 }, (_, i) => ({
    cachePrefix: "qualification", eventId: `$row${i}`, body: `A synthetic message ${i}: https://example.org/p?id=${i}&utm_source=timeline#section`,
    formattedBody: null, fallbackEmoticonHtml: null,
    mentionCtx: { selfUserId: null, mentionedUserIds: [], roomMention: false },
  }));
  const render = (row, policy) => {
    const result = renderMessageBody({ ...row, urlCleanupPolicy: policy });
    return result.kind === "rich" ? result.html : result.body;
  };
  const batches = [];
  for (const policy of [off, on]) {
    timeline.replaceChildren();
    const durations = [];
    for (let start = 0; start < rows.length; start += 20) {
      await frame();
      durations.push(timing(() => {
        const html = rows.slice(start, start + 20).map((row) => `<p>${render(row, policy)}</p>`).join("");
        timeline.insertAdjacentHTML("beforeend", html);
        timeline.scrollTop = timeline.scrollHeight;
      }));
    }
    batches.push({ enabled: policy.enabled, totalMs: durations.reduce((a, b) => a + b, 0), maxBatchMs: Math.max(...durations) });
  }
  const cached = [];
  for (let i = 0; i < 60; i += 1) {
    await frame();
    cached.push(timing(() => {
      timeline.scrollTop = i * 150;
      rows.slice(i * 8, i * 8 + 20).forEach((row) => render(row, on));
    }));
  }
  const renderedTimeline = document.createElement("div");
  renderedTimeline.style.cssText = timeline.style.cssText;
  document.body.append(renderedTimeline);
  const timelineRoot = createRoot(renderedTimeline);
  const components = [];
  const noMentions = [];
  for (const enabled of [false, true]) {
    flushSync(() => timelineRoot.render(null));
    await commitPreference({ key: preferenceKeys.accountPrivacyUrlTrackingCleanup(clientId), value: enabled });
    await settle();
    const children = rows.map((row) => createElement(TextMessage, {
      key: row.eventId, clientId, roomId, eventId: `$component-${row.eventId}`, body: row.body,
      formattedBody: null, format: null, autoplayGifs: false, collapseImagesByDefault: false,
      previewMedia: false, previewUrls: false, roomEmoticonMap: map, mentionedUserIds: noMentions, roomMention: false,
    }));
    const durations = [];
    for (let end = 20; end <= children.length; end += 20) {
      await frame();
      durations.push(timing(() => {
        flushSync(() => timelineRoot.render(children.slice(0, end)));
        renderedTimeline.scrollTop = renderedTimeline.scrollHeight;
      }));
    }
    components.push({ enabled, totalMs: durations.reduce((a, b) => a + b, 0), maxBatchMs: Math.max(...durations) });
  }
  timelineRoot.unmount();
  return { uniqueUrlMs: cold, maxUrlMs: Math.max(...urlTimes), totalUrlMs: urlTimes.reduce((a, b) => a + b, 0), pasteMs, timeline: batches, components, maxCachedScrollMs: Math.max(...cached), nodeAvailable: typeof process !== "undefined" };
}

window.qualification = {
  dirty, clean, record, event, settle, editorState, profile,
  resolvePreference: async (enabled) => { loadPreference(enabled); await settle(); },
  toggle: async (enabled) => { await commitPreference({ key: preferenceKeys.accountPrivacyUrlTrackingCleanup(clientId), value: enabled }); await settle(); },
  draft: async (value) => { changeDraft(value); await settle(); editorRef.current.selectRange(value.length, value.length); },
  paste: async (value, inline = false) => {
    const target = inline ? document.querySelector("[data-inline-message-edit] [contenteditable]") : input();
    const data = new DataTransfer(); data.setData("text/plain", value);
    target.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    await settle();
    return inline ? readEditorText(target) : editorState();
  },
  send: async () => { await saveDraft(); await settle(); },
  edit: async () => { setEditing(true); await settle(); },
  copyJson: () => copyTimelineEventJsonToClipboard(event),
};
