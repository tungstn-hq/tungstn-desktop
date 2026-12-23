import { AlertTriangle } from "lucide-react";
import type { RoomHistoryVisibility, RoomJoinRule } from "@/core/types";

export function roomAccessWarnings({
  canonicalAlias,
  historyVisibility,
  isEncrypted,
  joinRule,
  originalJoinRule,
  t,
}: {
  canonicalAlias: string;
  historyVisibility: RoomHistoryVisibility;
  isEncrypted: boolean;
  joinRule: RoomJoinRule;
  originalJoinRule: RoomJoinRule;
  t: (key: string, options: { defaultValue: string }) => string;
}): string[] {
  const warnings: string[] = [];
  if (joinRule === "Public" && historyVisibility === "WorldReadable") {
    warnings.push(
      t("roomSettings.access.warnings.publicWorldReadable", {
        defaultValue: "Anyone who can find this room will be able to read its history.",
      }),
    );
  }
  if (isEncrypted && joinRule === "Public" && originalJoinRule !== "Public") {
    warnings.push(
      t("roomSettings.access.warnings.encryptedPublic", {
        defaultValue: "Encrypted rooms should usually stay private unless every member expects public access.",
      }),
    );
  }
  if (joinRule === "Public" && !canonicalAlias) {
    warnings.push(
      t("roomSettings.access.warnings.publicWithoutAlias", {
        defaultValue: "Public rooms are easier to share and discover when a canonical alias is set.",
      }),
    );
  }
  return warnings;
}

export function ErrorNotice({ message }: { message: string }) {
  return (
    <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {message}
    </div>
  );
}

export function WarningNotice({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-warning/25 bg-warning/10 px-4 py-3 text-sm">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <div className="text-muted-foreground">{message}</div>
    </div>
  );
}

export function ProtocolValue({ label }: { label: string }) {
  return <span className="block text-xs text-muted-foreground">{label}</span>;
}
