import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import {
  checkThreadFile,
  clearThreadFilePreview,
  removeThreadFile,
  sendThreadFileItem,
  type ThreadFile,
} from "../../state/thread-files";
import { ComposerAttachmentTray } from "./composer-attachment-tray";

export function ThreadFilePreview({ item, ready, available = ready, focus }: {
  item: ThreadFile;
  ready: boolean;
  available?: boolean;
  focus: () => void;
}) {
  const { t } = useTranslation();
  const busy = item.phase === "submitting" || item.phase === "checking" || item.phase === "unknown";
  const send = () => { focus(); void sendThreadFileItem(item, t); };
  const sendWithoutMetadata = () => {
    focus();
    void sendThreadFileItem(item, t, { skipMetadataStripping: true });
  };
  const unavailable = !available && (item.phase === "preview" || item.phase === "failed");
  return <div className="mb-1.5 min-w-0 w-full space-y-1.5">
    <ComposerAttachmentTray state={{ attachments: [item.attachment], isSending: busy, isUploading: item.phase === "uploading",
      canCancelUpload: true, canRetry: ready }}
      actions={{
        onRemove: () => { removeThreadFile(item); focus(); },
        onRetryUpload: send,
        onClearPreview: () => clearThreadFilePreview(item),
        onUploadWithoutMetadataStripping: sendWithoutMetadata,
      }} />
    {item.attachment.error && <StatusPanel size="compact" role="alert" variant="warning">{item.attachment.error}</StatusPanel>}
    {unavailable && <StatusPanel size="compact" role="status" variant="warning">
      {t("timeline.thread.fileUnavailable", { defaultValue: "The original thread is unavailable. Your file is still here." })}
    </StatusPanel>}
    {(item.phase === "unknown" || item.phase === "checking") && <StatusPanel size="compact" role="status" variant="warning"
      className="sm:grid-cols-[minmax(0,1fr)]"
      action={<Button size="xs" variant="outline" disabled={item.phase === "checking"} onClick={() => { focus(); void checkThreadFile(item, t); }}>
        {t("timeline.thread.checkDelivery", { defaultValue: "Check delivery" })}
      </Button>}>
      {t("timeline.thread.fileUnconfirmed", { defaultValue: "File delivery is unconfirmed. Check again after reconnecting." })}
    </StatusPanel>}
  </div>;
}
