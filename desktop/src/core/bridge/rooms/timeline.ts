import {
  consumeUploadGrant,
  peekUploadGrant,
  registerUploadGrant,
} from "@/core/platform/upload-files";
import {
  commands,
  type ImageMetadataRemoval,
  type JsonValue,
  type SetWarmingContextResult,
  type WarmRoomIntentKind,
  type WarmRoomIntentResult,
  type WarmingCandidate,
  type WarmingCandidateKind,
} from "../../../generated/bindings";
import { getElectronApi } from "../../platform/electron-api";
import type {
  FullyReadMarkerMode,
  LocalSendFailureAction,
  LocalSendFailureResolutionResult,
  LocalSendFailureScope,
  MediaUploadConfig,
  ReactionExtraMetadata,
  RoomUploadedAttachment,
  ThreadReplyAction,
  TimelineReceiptType,
  TimelineEventData,
  TimelineEventReadReceiptsPage,
  TimelinePaginationOptions,
  TimelinePaginationReason,
  TimelinePaginationResult,
  TimelineSubscription,
  TimelineView,
} from "../../types";
import { invokeCore, rethrowCommandError, unwrap } from "../common";

export async function sendMessage(
  clientId: string,
  roomId: string,
  body: string,
  formattedBody?: string | null,
  replyToEventId?: string | null,
  mentionedUserIds: string[] = [],
  isEmote = false,
): Promise<string> {
  return unwrap(
    await commands.sendMessage(
      clientId,
      roomId,
      body,
      formattedBody ?? null,
      replyToEventId ?? null,
      mentionedUserIds,
      isEmote,
    ),
  );
}

export async function applyThreadReplyAction(view: TimelineView, generation: number, eventId: string, action: ThreadReplyAction) {
  unwrap(await commands.applyThreadReplyAction(view, generation, eventId, action));
}

export async function sendThreadMessage(
  view: TimelineView, generation: number, submissionId: string, body: string, formattedBody: string | null,
  replyToEventId: string | null, mentionedUserIds: string[], isEmote = false,
): Promise<void> {
  unwrap(await commands.sendThreadMessage(view, generation, submissionId, body, formattedBody, replyToEventId, mentionedUserIds, isEmote));
}

export async function sendThreadFile(view: TimelineView, submissionId: string, media: RoomUploadedAttachment, replyToEventId: string | null) {
  const { filename, mime_type, size, url, source_json, thread_file } = media;
  unwrap(await commands.sendThreadFile(view, submissionId, { filename, mime_type, size, url, source_json, thread_file }, replyToEventId));
}

export async function checkThreadSubmission(view: TimelineView, submissionId: string) {
  return unwrap(await commands.checkThreadSubmission(view, submissionId));
}

export async function recoverThreadMessage(
  view: TimelineView, transactionId: string, action: "retry" | "discard",
): Promise<void> {
  unwrap(await commands.recoverThreadMessage(view, transactionId, action));
}

export async function sendMessageEdit(
  clientId: string,
  roomId: string,
  targetEventId: string,
  body: string,
  formattedBody?: string | null,
  mentionedUserIds: string[] = [],
  previousMentionedUserIds: string[] = [],
): Promise<string> {
  return unwrap(
    await commands.sendMessageEdit(
      clientId,
      roomId,
      targetEventId,
      body,
      formattedBody ?? null,
      mentionedUserIds,
      previousMentionedUserIds,
    ),
  );
}

export interface UploadAttachmentOptions {
  skipMetadataStripping?: boolean;
}

export async function uploadAttachment(
  clientId: string,
  roomId: string,
  filename: string,
  mimeType: string,
  dataBase64: string,
  uploadId?: string,
  threadRootId?: string,
  options?: UploadAttachmentOptions,
): Promise<RoomUploadedAttachment> {
  const skipMetadataStripping = options?.skipMetadataStripping === true;
  if (uploadId || skipMetadataStripping) {
    try {
      return await invokeCore<RoomUploadedAttachment>("upload_attachment", {
        clientId,
        roomId,
        filename,
        mimeType,
        dataBase64,
        ...(uploadId ? { uploadId } : {}),
        ...(threadRootId !== undefined ? { threadRootId } : {}),
        ...(skipMetadataStripping ? { skipMetadataStripping: true } : {}),
      });
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  return unwrap(
    await commands.uploadAttachment(
      clientId,
      roomId,
      filename,
      mimeType,
      dataBase64,
      threadRootId,
    ),
  );
}

export async function getMediaUploadConfig(
  clientId: string,
): Promise<MediaUploadConfig> {
  return unwrap(await commands.getMediaUploadConfig(clientId));
}

export interface PreparedAttachmentPreview {
  mime_type: string;
  size: number;
  metadata_removal: ImageMetadataRemoval | null;
}

export async function prepareAttachmentFile(
  file: File,
  mimeType: string,
  uploadId?: string,
  signal?: AbortSignal,
): Promise<PreparedAttachmentPreview | null> {
  const electronApi = getElectronApi();
  if (!electronApi?.prepareAttachmentFile) return null;
  try {
    const grant = peekUploadGrant(file);
    const prepared = await electronApi.prepareAttachmentFile({
      ...grant,
      file,
      mimeType,
      uploadId,
    });
    if (!prepared) return null;
    if (!grant.grantId && prepared.grantId) {
      if (signal?.aborted) {
        void electronApi.discardUploadFile?.(prepared.grantId).catch(() => {});
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      registerUploadGrant(file, prepared.grantId);
    }
    return {
      mime_type: prepared.mime_type,
      size: prepared.size,
      metadata_removal: prepared.metadata_removal ?? null,
    };
  } catch (error) {
    rethrowCommandError(error);
  }
}

export async function uploadAttachmentFile(
  clientId: string,
  roomId: string,
  file: File,
  filename: string,
  mimeType: string,
  uploadId?: string,
  threadRootId?: string,
  options?: UploadAttachmentOptions,
): Promise<RoomUploadedAttachment | null> {
  const electronApi = getElectronApi();
  if (!electronApi?.uploadAttachmentFile) return null;
  try {
    const grant = peekUploadGrant(file);
    const uploaded = await electronApi.uploadAttachmentFile({
      ...grant,
      clientId,
      roomId,
      file,
      filename,
      mimeType,
      uploadId,
      threadRootId,
      ...(options?.skipMetadataStripping ? { skipMetadataStripping: true } : {}),
    });
    if (grant.grantId) consumeUploadGrant(file);
    return uploaded;
  } catch (error) {
    rethrowCommandError(error);
  }
}

export async function cancelAttachmentUpload(uploadId: string): Promise<void> {
  await getElectronApi()?.cancelAttachmentUpload?.(uploadId);
}

export async function sendUploadedAttachment(
  clientId: string,
  roomId: string,
  attachment: RoomUploadedAttachment,
  replyToEventId?: string | null,
  options: {
    caption?: string | null;
    formattedCaption?: string | null;
    mentionedUserIds?: string[];
  } = {},
): Promise<string> {
  if (attachment.thread_file) throw new Error("Thread file requires its original destination");
  return unwrap(
    await commands.sendUploadedAttachment(
      clientId,
      roomId,
      // Removed metadata is only for the local preview. Do not send it back to
      // the sidecar, the message builder, or command diagnostics.
      {
        filename: attachment.filename,
        mime_type: attachment.mime_type,
        size: attachment.size,
        url: attachment.url,
        source_json: attachment.source_json,
      },
      replyToEventId ?? null,
      options.caption ?? null,
      options.formattedCaption ?? null,
      options.mentionedUserIds ?? [],
    ),
  );
}

export async function retryLocalMessage(
  clientId: string,
  roomId: string,
  transactionId: string,
): Promise<void> {
  unwrap(await commands.retryLocalMessage(clientId, roomId, transactionId));
}

export async function discardLocalMessage(
  clientId: string,
  roomId: string,
  transactionId: string,
): Promise<void> {
  unwrap(await commands.discardLocalMessage(clientId, roomId, transactionId));
}

export async function resolveLocalSendFailure(
  clientId: string,
  roomId: string,
  transactionId: string,
  expectedFailureRevision: string,
  expectedIncidentKey: string | null,
  scope: LocalSendFailureScope,
  action: LocalSendFailureAction,
): Promise<LocalSendFailureResolutionResult> {
  return unwrap(
    await commands.resolveLocalSendFailure(
      clientId,
      roomId,
      transactionId,
      expectedFailureRevision,
      expectedIncidentKey,
      scope,
      action,
    ),
  );
}

export async function sendReaction(
  clientId: string,
  roomId: string,
  eventId: string,
  key: string,
): Promise<string> {
  return unwrap(await commands.sendReaction(clientId, roomId, eventId, key));
}

export async function redactEvent(
  clientId: string,
  roomId: string,
  eventId: string,
): Promise<void> {
  unwrap(await commands.redactEvent(clientId, roomId, eventId));
}

export async function sendTypingNotice(
  clientId: string,
  roomId: string,
  typing: boolean,
): Promise<void> {
  unwrap(await commands.sendTypingNotice(clientId, roomId, typing));
}

export async function sendTimelineReadReceipt(view: TimelineView, generation: number, eventId: string, receiptType: TimelineReceiptType) {
  unwrap(await commands.sendTimelineReadReceipt(view, generation, eventId, receiptType));
}

export async function getEventReadReceipts(
  view: TimelineView,
  generation: number,
  eventId: string,
  offset?: number | null,
  limit?: number | null,
): Promise<TimelineEventReadReceiptsPage> {
  return unwrap(
    await commands.getEventReadReceipts(view, generation, eventId, offset, limit),
  );
}

export async function sendFullyReadMarker(
  clientId: string,
  roomId: string,
  eventId: string,
  mode?: FullyReadMarkerMode,
): Promise<void> {
  unwrap(await commands.sendFullyReadMarker(clientId, roomId, eventId, mode));
}

type RoomMarkedAsReadListener = (clientId: string, roomId: string) => void;
const roomMarkedAsReadListeners = new Set<RoomMarkedAsReadListener>();

export function onRoomMarkedAsRead(listener: RoomMarkedAsReadListener): () => void {
  roomMarkedAsReadListeners.add(listener);
  return () => {
    roomMarkedAsReadListeners.delete(listener);
  };
}

export async function markRoomAsRead(
  clientId: string,
  roomId: string,
  receiptType: TimelineReceiptType,
): Promise<void> {
  unwrap(await commands.markRoomAsRead(clientId, roomId, receiptType));
  for (const listener of roomMarkedAsReadListeners) {
    listener(clientId, roomId);
  }
}

export async function setRoomMarkedUnread(
  clientId: string,
  roomId: string,
  unread: boolean,
): Promise<void> {
  unwrap(await commands.setRoomMarkedUnread(clientId, roomId, unread));
}

export async function openRoomTimeline(
  clientId: string,
  roomId: string,
  anchorEventId?: string,
  options?: { forceRefresh?: boolean },
): Promise<TimelineSubscription> {
  return unwrap(
    await commands.openRoomTimeline(
      clientId,
      roomId,
      anchorEventId ?? null,
      undefined,
      undefined,
      true,
      options?.forceRefresh === true ? true : undefined,
    ),
  );
}

export async function touchActiveRoomSubscription(
  clientId: string,
  roomId: string,
): Promise<void> {
  unwrap(await commands.touchActiveRoomSubscription(clientId, roomId));
}

export type {
  SetWarmingContextResult,
  WarmRoomIntentKind,
  WarmRoomIntentResult,
  WarmingCandidate,
  WarmingCandidateKind,
};

export interface SetWarmingContextParams {
  clientId: string;
  contextSeq: number;
  scopeKey: string;
  activeRoomId: string | null;
  candidates: WarmingCandidate[];
}

export async function warmRoomIntent(
  clientId: string,
  roomId: string,
  intent: WarmRoomIntentKind,
): Promise<WarmRoomIntentResult> {
  return unwrap(await commands.warmRoomIntent(clientId, roomId, intent));
}

export async function setWarmingContext(
  params: SetWarmingContextParams,
): Promise<SetWarmingContextResult> {
  return unwrap(
    await commands.setWarmingContext(
      params.clientId,
      params.contextSeq,
      params.scopeKey,
      params.activeRoomId,
      params.candidates,
    ),
  );
}

export async function listRoomPins(clientId: string, roomId: string) {
  return unwrap(await commands.listRoomPins(clientId, roomId));
}

export async function listMessageReactions(clientId: string, roomId: string, eventId: string, from: string | null) {
  return unwrap(await commands.listMessageReactions(clientId, roomId, eventId, from));
}

export async function setRoomPin(clientId: string, roomId: string, eventId: string, pinned: boolean) {
  return unwrap(await commands.setRoomPin(clientId, roomId, eventId, pinned));
}

export async function getRoomPinPreview(clientId: string, roomId: string, eventId: string) {
  return unwrap(await commands.getRoomPinPreview(clientId, roomId, eventId));
}

/** Read-only event preview wrapping core's general `room_event_preview` command. */
export async function getRoomEventPreview(clientId: string, roomId: string, eventId: string) {
  return unwrap(await commands.getRoomPinPreview(clientId, roomId, eventId));
}

export async function getRoomThreadCard(clientId: string, roomId: string, eventId: string) {
  return unwrap(await commands.getRoomThreadCard(clientId, roomId, eventId));
}

export async function listRoomThreads(clientId: string, roomId: string, from: string | null, loadedOnly = false) {
  return unwrap(await commands.listRoomThreads(clientId, roomId, from, loadedOnly));
}

export async function resolveThreadRoot(view: TimelineView, generation: number): Promise<TimelineEventData | null> {
  return unwrap(await commands.resolveThreadRoot(view, generation));
}

export async function openThreadTimeline(view: TimelineView, parentGeneration: number): Promise<TimelineSubscription> {
  return unwrap(await commands.openRoomTimeline(view.clientId, view.roomId, null, view.scope, parentGeneration, true));
}

export async function closeThreadTimeline(view: TimelineView, generation?: number): Promise<void> {
  unwrap(await commands.closeRoomTimeline(view.clientId, view.roomId, view.scope, generation));
}

export async function openRoomTimelineAroundEvent(
  clientId: string,
  roomId: string,
  eventId: string,
  numContextEvents?: number | null,
  scope?: TimelineView["scope"],
  parentGeneration?: number,
): Promise<TimelineSubscription> {
  return unwrap(
    await commands.openRoomTimelineAroundEvent(
      clientId,
      roomId,
      eventId,
      numContextEvents ?? null,
      scope,
      parentGeneration,
      true,
    ),
  );
}

export async function resolveEventNavigation(clientId: string, address: string, eventId: string | null) {
  return unwrap(await commands.resolveEventNavigation(clientId, address, eventId));
}

export async function unsubscribe(subscriptionId: string): Promise<void> {
  unwrap(await commands.unsubscribe(subscriptionId));
}

export async function closeRoomTimeline(
  clientId: string,
  roomId: string,
): Promise<void> {
  unwrap(await commands.closeRoomTimeline(clientId, roomId));
}

export async function fetchReplyDetails(
  clientId: string,
  roomId: string,
  replyingEventId: string,
): Promise<void> {
  unwrap(await commands.fetchReplyDetails(clientId, roomId, replyingEventId));
}

export async function getTimelineEventRawJson(
  clientId: string,
  roomId: string,
  eventId: string,
): Promise<JsonValue | null> {
  return unwrap(await commands.getTimelineEventRawJson(clientId, roomId, eventId));
}

let timelinePaginationRequestSequence = 0;

function timelinePaginationOptions(
  direction: "backward" | "forward",
  options: Partial<TimelinePaginationOptions> & {
    reason?: TimelinePaginationReason;
  } = {},
): TimelinePaginationOptions {
  timelinePaginationRequestSequence += 1;
  return {
    ...options,
    limit: options.limit ?? 20,
    requestId:
      options.requestId ??
      `${direction}-${Date.now()}-${timelinePaginationRequestSequence}`,
    reason: options.reason ?? "Wheel",
  };
}

export async function paginateBackward(
  clientId: string,
  roomId: string,
  options?: Partial<TimelinePaginationOptions> & {
    reason?: TimelinePaginationReason;
  },
): Promise<TimelinePaginationResult> {
  return unwrap(
    await commands.paginateBackward(
      clientId,
      roomId,
      timelinePaginationOptions("backward", options),
    ),
  );
}

export async function paginateForward(
  clientId: string,
  roomId: string,
  options?: Partial<TimelinePaginationOptions> & {
    reason?: TimelinePaginationReason;
  },
): Promise<TimelinePaginationResult> {
  return unwrap(
    await commands.paginateForward(
      clientId,
      roomId,
      timelinePaginationOptions("forward", options),
    ),
  );
}

export async function toggleReaction(
  clientId: string,
  roomId: string,
  eventId: string,
  key: string,
  metadata?: ReactionExtraMetadata,
): Promise<void> {
  if (metadata !== undefined) {
    unwrap(await commands.toggleReaction(clientId, roomId, eventId, key, metadata));
    return;
  }
  unwrap(await commands.toggleReaction(clientId, roomId, eventId, key));
}
