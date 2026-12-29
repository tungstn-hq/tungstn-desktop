import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import { cn } from "@/lib/utils";
import { changeDraft, clearSubmittedDraft, draftKey, flushDraft, loadDraft, recoverDraft, useDraftStore } from "../../../state/draft-store";

export function useDraftEditor(clientId: string, roomId: string, threadRootId?: string) {
    const draftEntry = useDraftStore((state) => state.entries[draftKey(clientId, roomId, threadRootId)]);
    const text = draftEntry?.draft.text ?? "";
    const cursorPosition = draftEntry?.draft.cursorPosition ?? text.length;
    const setText = useCallback((value: string, cursorPosition = value.length) => {
        changeDraft(clientId, roomId, { text: value, cursorPosition }, threadRootId);
    }, [clientId, roomId, threadRootId]);
    return { draftEntry, text, cursorPosition, setText };
}

export function useComposerDraft(clientId: string, roomId: string, onClearReply: () => void) {
    const { draftEntry, text, cursorPosition, setText } = useDraftEditor(clientId, roomId);
    const onMessageAccepted = useCallback(() => {
        if (clearSubmittedDraft(clientId, roomId, draftEntry?.editRevision ?? 0)) onClearReply();
    }, [clientId, roomId, draftEntry?.editRevision, onClearReply]);
    const onReplyAccepted = useCallback(() => {
        const current = useDraftStore.getState().entries[draftKey(clientId, roomId)];
        if (current?.editRevision === (draftEntry?.editRevision ?? 0)) onClearReply();
    }, [clientId, roomId, draftEntry?.editRevision, onClearReply]);
    useEffect(() => {
        void loadDraft(clientId, roomId);
        return () => { void flushDraft(clientId, roomId); };
    }, [clientId, roomId]);
    return { text, cursorPosition, setText, onMessageAccepted, onReplyAccepted };
}

export function ComposerDraftStatus({ clientId, roomId, threadRootId }: { clientId: string; roomId: string; threadRootId?: string }) {
    const { t } = useTranslation();
    const error = useDraftStore((state) => state.entries[draftKey(clientId, roomId, threadRootId)]?.error ?? false);
    const handoff = useDraftStore((state) => state.entries[draftKey(clientId, roomId, threadRootId)]?.draft.submission);
    if (!error) return null;
    return <StatusPanel
        size="compact"
        variant="warning"
        className={cn("mb-1.5", threadRootId && "sm:grid-cols-[minmax(0,1fr)]")}
        action={<>
            <Button size="xs" variant="outline" onClick={() => { void flushDraft(clientId, roomId, threadRootId); }}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>
            {!handoff && <Button size="xs" variant="ghost" onClick={() => { void recoverDraft(clientId, roomId, threadRootId).catch(() => undefined); }}>{t("timeline.composer.recoverDraft", { defaultValue: "Start a new saved draft" })}</Button>}
        </>}
    >
        {t("timeline.composer.draftSaveFailed", { defaultValue: "Draft could not be saved securely. Keep this window open and retry." })}
    </StatusPanel>;
}
