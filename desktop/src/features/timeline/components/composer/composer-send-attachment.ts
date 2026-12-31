import { onCoreEvent } from "@/core/bridge/events";
import { trackAttachmentUpload } from "@/core/platform/desktop-updates";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomUploadedAttachment } from "@/generated/bindings";
import {
    arrayBufferToBase64,
    attachmentMimeType,
    type AttachmentUploadProgressState,
} from "./composer-attachments";

interface PrepareComposerAttachmentArgs {
    file: File;
    signal?: AbortSignal;
    onProgress?: (progress: AttachmentUploadProgressState) => void;
}

interface ComposerAttachmentArgs {
    clientId: string;
    roomId: string;
}

interface UploadComposerAttachmentArgs extends ComposerAttachmentArgs {
    file: File;
    threadRootId?: string;
    signal?: AbortSignal;
    skipMetadataStripping?: boolean;
    onProgress?: (progress: AttachmentUploadProgressState) => void;
}

interface SendComposerUploadedAttachmentArgs extends ComposerAttachmentArgs {
    attachment: RoomUploadedAttachment;
    replyToEventId: string | null;
    caption?: string | null;
    formattedCaption?: string | null;
    mentionedUserIds?: string[];
    onMessageSent?: () => void;
    openTimeline: (
        clientId: string,
        roomId: string,
        options: { forceRefresh: boolean },
    ) => Promise<unknown>;
}

async function refreshTimelineForEvent(
    eventId: string,
    clientId: string,
    roomId: string,
    openTimeline: SendComposerUploadedAttachmentArgs["openTimeline"],
): Promise<void> {
    if (eventId) {
        await openTimeline(clientId, roomId, { forceRefresh: true });
    }
}

export async function prepareComposerAttachment({
    file,
    signal,
    onProgress,
}: PrepareComposerAttachmentArgs): Promise<roomBridge.PreparedAttachmentPreview | null> {
    signal?.throwIfAborted();
    const uploadId = signal || onProgress ? crypto.randomUUID() : undefined;
    const cancel = () => {
        if (uploadId) void roomBridge.cancelAttachmentUpload(uploadId).catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const unlistenProgress = uploadId && onProgress
        ? onCoreEvent((event) => {
            if (
                event.domain === "AttachmentUploadProgress"
                && event.payload.progress.uploadId === uploadId
            ) {
                const { phase, bytesSent, totalBytes } = event.payload.progress;
                onProgress({ phase, bytesSent, totalBytes });
            }
        })
        : null;
    try {
        const mimeType = attachmentMimeType(file);
        const prepared = await roomBridge.prepareAttachmentFile(file, mimeType, uploadId, signal);
        signal?.throwIfAborted();
        return prepared;
    } finally {
        unlistenProgress?.();
        signal?.removeEventListener("abort", cancel);
    }
}

export async function uploadComposerAttachment({
    clientId,
    roomId,
    file,
    signal,
    threadRootId,
    skipMetadataStripping,
    onProgress,
}: UploadComposerAttachmentArgs): Promise<RoomUploadedAttachment> {
    signal?.throwIfAborted();
    const uploadId = signal || onProgress ? crypto.randomUUID() : undefined;
    const cancel = () => {
        if (uploadId) void roomBridge.cancelAttachmentUpload(uploadId).catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const unlistenProgress = uploadId && onProgress
        ? onCoreEvent((event) => {
            if (
                event.domain === "AttachmentUploadProgress"
                && event.payload.progress.uploadId === uploadId
            ) {
                const { phase, bytesSent, totalBytes } = event.payload.progress;
                onProgress({ phase, bytesSent, totalBytes });
            }
        })
        : null;
    const finished = trackAttachmentUpload();
    try {
        const filename = file.name.trim() || "attachment";
        const mimeType = attachmentMimeType(file);
        const bypass = skipMetadataStripping === true;
        const threadArg = threadRootId === undefined ? [] : [threadRootId];
        const nativeUpload = bypass
            ? await roomBridge.uploadAttachmentFile(
                clientId,
                roomId,
                file,
                filename,
                mimeType,
                uploadId,
                threadRootId,
                { skipMetadataStripping: true },
            )
            : await roomBridge.uploadAttachmentFile(
                clientId,
                roomId,
                file,
                filename,
                mimeType,
                uploadId,
                ...threadArg,
            );
        signal?.throwIfAborted();
        if (nativeUpload !== null) return nativeUpload;

        const dataBase64 = arrayBufferToBase64(await file.arrayBuffer());
        signal?.throwIfAborted();
        if (bypass) {
            return await roomBridge.uploadAttachment(
                clientId,
                roomId,
                filename,
                mimeType,
                dataBase64,
                uploadId,
                threadRootId,
                { skipMetadataStripping: true },
            );
        }
        return await roomBridge.uploadAttachment(
            clientId,
            roomId,
            filename,
            mimeType,
            dataBase64,
            uploadId,
            ...threadArg,
        );
    } finally {
        unlistenProgress?.();
        finished();
        signal?.removeEventListener("abort", cancel);
    }
}

export async function sendComposerUploadedAttachment({
    clientId,
    roomId,
    attachment,
    replyToEventId,
    caption,
    formattedCaption,
    mentionedUserIds,
    onMessageSent,
    openTimeline,
}: SendComposerUploadedAttachmentArgs): Promise<string> {
    const hasCaptionOptions = Boolean(caption?.trim() || formattedCaption?.trim() || mentionedUserIds?.length);
    const eventId = hasCaptionOptions
        ? await roomBridge.sendUploadedAttachment(
            clientId,
            roomId,
            attachment,
            replyToEventId,
            {
                caption: caption ?? null,
                formattedCaption: formattedCaption ?? null,
                mentionedUserIds: mentionedUserIds ?? [],
            },
        )
        : await roomBridge.sendUploadedAttachment(
            clientId,
            roomId,
            attachment,
            replyToEventId,
        );
    onMessageSent?.();
    await refreshTimelineForEvent(eventId, clientId, roomId, openTimeline);
    return eventId;
}
