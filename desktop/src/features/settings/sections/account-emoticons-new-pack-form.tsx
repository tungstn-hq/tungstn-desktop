import { useTranslation } from "react-i18next";
import { EmoticonNewPackForm } from "@/shared/emoticon-new-pack-form";
import type { PackUsageOption } from "@/shared/emoticons";

export type AccountPackUsage = PackUsageOption;

export function NewAccountPackForm({
  name,
  usage,
  file,
  busy,
  onNameChange,
  onUsageChange,
  onFileChange,
  onError,
  onCreate,
  onCancel,
}: {
  name: string;
  usage: AccountPackUsage;
  file: File | null;
  busy: boolean;
  onNameChange: (value: string) => void;
  onUsageChange: (value: AccountPackUsage) => void;
  onFileChange: (value: File | null) => void;
  onError?: (value: string | null) => void;
  onCreate: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();

  return (
    <EmoticonNewPackForm
      name={name}
      usage={usage}
      file={file}
      busy={busy}
      packNamePlaceholder={t("settings.account.emoticons.personalPacks.packNamePlaceholder", {
        defaultValue: "Pack name",
      })}
      createLabel={t("settings.account.emoticons.personalPacks.createPack", {
        defaultValue: "Create Pack",
      })}
      onNameChange={onNameChange}
      onUsageChange={onUsageChange}
      onFileChange={onFileChange}
      onError={onError}
      onCreate={onCreate}
      onCancel={onCancel}
    />
  );
}
