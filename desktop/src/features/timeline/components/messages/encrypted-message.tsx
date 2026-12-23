import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { TimelineEventData } from "@/core/types";
import { openSecuritySetup } from "@/features/verification";
import { encryptedMessageCopy } from "./encrypted-message-copy";

interface EncryptedMessageProps {
  clientId: string;
  content: Extract<TimelineEventData["content"], { type: "Encrypted" }>;
}

export function EncryptedMessage({ clientId, content }: EncryptedMessageProps) {
  const { t } = useTranslation();
  const descriptionId = useId();
  const copy = encryptedMessageCopy(content, t);
  return (
    <div className="space-y-1 text-sm" data-encrypted-message="true">
      <p className="font-medium text-foreground">{copy.title}</p>
      <p id={descriptionId} className="text-muted-foreground">{copy.description}</p>
      {copy.actionLabel && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-auto min-h-8 max-w-full whitespace-normal py-1"
          aria-describedby={descriptionId}
          onClick={(event) => openSecuritySetup(clientId, "overview", false, event.currentTarget)}
        >
          {copy.actionLabel}
        </Button>
      )}
    </div>
  );
}
