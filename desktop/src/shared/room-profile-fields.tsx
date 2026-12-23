import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

interface RoomProfileFieldsProps {
  name: string;
  topic: string;
  canEditName: boolean;
  canEditTopic: boolean;
  onNameChange: (name: string) => void;
  onTopicChange: (topic: string) => void;
}

export function RoomProfileFields({
  name, topic, canEditName, canEditTopic, onNameChange, onTopicChange,
}: RoomProfileFieldsProps) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 space-y-8">
      <label className="block space-y-3">
        <span className="block text-lg font-semibold text-foreground">
          {t("roomProfile.name", { defaultValue: "Name" })}
        </span>
        <Input value={name} disabled={!canEditName} onChange={(event) => onNameChange(event.target.value)} />
      </label>
      <label className="block space-y-3">
        <span className="block text-lg font-semibold text-foreground">
          {t("roomProfile.topic", { defaultValue: "Topic" })}
        </span>
        <Textarea
          className="min-w-0 resize-y wrap-anywhere"
          rows={4}
          value={topic}
          disabled={!canEditTopic}
          onChange={(event) => onTopicChange(event.target.value)}
        />
      </label>
    </div>
  );
}

interface RoomProfileActionsProps {
  dirty: boolean;
  canSave: boolean;
  busy: boolean;
  saving: boolean;
  onSave: () => Promise<void>;
  onCancel: () => void;
}

function focusProfileField(button: HTMLButtonElement) {
  const editor = button.closest("[data-room-profile-editor]");
  const field = editor?.querySelector<HTMLElement>("input:not([type=file]):enabled, textarea:enabled, button:enabled");
  field?.focus({ preventScroll: true });
}

export function RoomProfileActions({ dirty, canSave, busy, saving, onSave, onCancel }: RoomProfileActionsProps) {
  const { t } = useTranslation();
  return (
    <div className="sticky bottom-4 z-10 flex flex-wrap justify-end gap-2 bg-background py-2">
      <Button type="button" variant="ghost" disabled={!dirty || busy} onClick={(event) => {
        onCancel();
        focusProfileField(event.currentTarget);
      }}>
        {t("common.actions.cancel", { defaultValue: "Cancel" })}
      </Button>
      <Button type="button" disabled={!canSave || busy} onClick={(event) => {
        const button = event.currentTarget;
        void onSave().finally(() => requestAnimationFrame(() => {
          if (!button.isConnected || (document.activeElement !== document.body && document.activeElement !== button)) return;
          if (button.disabled) focusProfileField(button);
          else button.focus({ preventScroll: true });
        }));
      }}>
        {saving
          ? t("common.status.savingEllipsis", { defaultValue: "Saving..." })
          : t("common.actions.saveChanges", { defaultValue: "Save changes" })}
      </Button>
    </div>
  );
}
