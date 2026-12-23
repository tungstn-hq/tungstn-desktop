import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { checkThreadSubmission } from "@/core/bridge/rooms";
import type { ArchivedThreadDraft } from "@/core/platform/local-drafts";
import { useClipboardCopy } from "@/hooks/use-clipboard-copy";
import type { ThreadTarget } from "../../state/thread-reader";

function ArchivedSubmission({ target, id, draft }: { target: ThreadTarget; id: string; draft?: ArchivedThreadDraft }) {
  const { t } = useTranslation();
  const [state, setState] = useState<"unknown" | "pending" | "accepted" | "unsent">("unknown");
  const { copiedValue, copy } = useClipboardCopy<boolean>(id);
  const submittedText = draft?.submission.gifUrl ?? draft?.text;
  async function check() {
    setState("pending");
    const { clientId, roomId, scope } = target;
    const outcome = await checkThreadSubmission({ clientId, roomId, scope }, id).catch(() => "unknown" as const);
    setState(outcome);
  }
  return <li className="space-y-1 border-t border-border py-2">
    {draft?.reply && <p className="break-all text-xs text-muted-foreground">
      {t("timeline.thread.savedReplyTarget", { defaultValue: "Reply to {{name}} · {{event}}",
        name: draft.reply.sender_name ?? draft.reply.sender_id, event: draft.reply.remote_event_id })}
    </p>}
    {draft ? <Textarea readOnly rows={2} className="min-h-10" value={submittedText} onFocus={(e) => e.currentTarget.select()}
      aria-label={t("timeline.thread.savedText", { defaultValue: "Saved message text" })} />
      : <p className="text-sm">{t("timeline.thread.archiveUnreadable", { defaultValue: "This saved submission could not be read. Its encrypted copy is retained." })}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <span role="status" className="text-xs text-muted-foreground">
        {state === "accepted" ? t("timeline.thread.submissionAccepted", { defaultValue: "Accepted by the send queue" })
          : state === "unsent" ? t("timeline.thread.submissionUnsent", { defaultValue: "Submission was not sent" })
          : t("timeline.thread.deliveryUnconfirmed", { defaultValue: "Delivery unconfirmed" })}
      </span>
      <Button size="sm" variant="outline" aria-busy={state === "pending"} aria-disabled={state === "pending"}
        onClick={() => { if (state !== "pending") void check(); }}>
        {t("timeline.thread.checkDelivery", { defaultValue: "Check delivery" })}
      </Button>
      {submittedText !== undefined && <Button size="sm" variant="ghost" onClick={() => { void copy(submittedText, true); }}>
        {copiedValue ? t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" })
          : t("common.actions.copy", { defaultValue: "Copy" })}
      </Button>}
    </div>
  </li>;
}

export function ArchivedThreadSubmissions({ target, drafts = [], unreadableIds = [] }: {
  target: ThreadTarget; drafts?: ArchivedThreadDraft[]; unreadableIds?: string[];
}) {
  const { t } = useTranslation();
  const total = drafts.length + unreadableIds.length;
  if (!total) return null;
  return <details className="mb-1 text-sm">
    <summary className="cursor-pointer rounded-sm text-muted-foreground focus-visible:outline-2">
      {t("timeline.thread.savedSubmissions", { defaultValue: "Saved submissions ({{total}})", total })}
    </summary>
    <ul className="max-h-36 overflow-y-auto">
      {drafts.map((draft) => <ArchivedSubmission key={draft.submission.id} target={target} id={draft.submission.id} draft={draft} />)}
      {unreadableIds.map((id) => <ArchivedSubmission key={id} target={target} id={id} />)}
    </ul>
  </details>;
}
