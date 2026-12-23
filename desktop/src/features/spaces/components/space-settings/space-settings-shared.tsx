import { useTranslation } from "react-i18next";

export function LoadingNotice() {
  const { t } = useTranslation();
  return (
    <p className="text-sm text-muted-foreground">
      {t("spaceSettings.loading", { defaultValue: "Loading space settings..." })}
    </p>
  );
}

export function ErrorNotice({ message }: { message: string }) {
  return (
    <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {message}
    </div>
  );
}
