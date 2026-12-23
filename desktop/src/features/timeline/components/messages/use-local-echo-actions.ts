import { useCallback, useState } from "react";
import { recoverThreadMessage } from "@/core/bridge/rooms";
import type { TimelineEventData } from "@/core/types";
import { isDiscardableLocalMessage } from "@/features/timeline/state/timeline-local-message-state";
import {
    useTimelineDiscardLocalMessageAction,
    useTimelineRetryLocalMessageAction,
} from "@/features/timeline/state/timeline-store-access";

interface LocalEchoActionsArgs {
    clientId: string;
    roomId: string;
    event: TimelineEventData;
    isOwnEvent: boolean;
    undelivered: boolean;
}

export function useLocalEchoActions({
    clientId,
    roomId,
    event,
    isOwnEvent,
    undelivered,
}: LocalEchoActionsArgs) {
    const retryLocalMessage = useTimelineRetryLocalMessageAction();
    const discardLocalMessage = useTimelineDiscardLocalMessageAction();
    const [isRetrying, setIsRetrying] = useState(false);
    const [isDiscarding, setIsDiscarding] = useState(false);
    const [recoveryFailed, setRecoveryFailed] = useState(false);
    const root = event.thread_root_event_id;
    const recover = useCallback(async (action: "retry" | "discard") => {
        setRecoveryFailed(false);
        const txn = event.transaction_id!;
        if (!root) {
            if (action === "retry") await retryLocalMessage(clientId, roomId, txn);
            else await discardLocalMessage(clientId, roomId, txn);
            return;
        }
        try {
            await recoverThreadMessage({ clientId, roomId, scope: { kind: "thread", root_event_id: root } }, txn, action);
        } catch {
            setRecoveryFailed(true);
        }
    }, [clientId, roomId, root, event.transaction_id, retryLocalMessage, discardLocalMessage]);
    const canRetry = Boolean(
        undelivered
        && event.transaction_id
        && event.local_send_state
        && isOwnEvent,
    );
    const canDiscard = isOwnEvent && isDiscardableLocalMessage(event);

    const handleRetry = useCallback(async () => {
        if (!canRetry || isRetrying) return;
        setIsRetrying(true);
        try {
            await recover("retry");
        } finally {
            setIsRetrying(false);
        }
    }, [canRetry, isRetrying, recover]);

    const handleDiscard = useCallback(async () => {
        if (!canDiscard || isDiscarding) return;
        setIsDiscarding(true);
        try {
            await recover("discard");
        } finally {
            setIsDiscarding(false);
        }
    }, [canDiscard, isDiscarding, recover]);

    return {
        recoveryFailed,
        canDiscard,
        canRetry,
        handleDiscard,
        handleRetry,
        isDiscarding,
        isRetrying,
    };
}
