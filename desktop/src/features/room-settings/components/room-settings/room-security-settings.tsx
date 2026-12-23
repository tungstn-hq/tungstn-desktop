import { AlertTriangle, LockKeyhole } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import * as roomBridge from "@/core/bridge/rooms";
import type { Permissions, RoomSummary, RoomVersionsCapability } from "@/core/types";
import { roomAddress } from "@/lib/matrix-address";
import { roomVersionStability, shouldRecommendRoomVersionUpgrade } from "@/lib/room-upgrades";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";

interface RoomSecuritySettingsProps {
  onReloadRoom: () => Promise<void>;
  permissions: Permissions | null;
  room: RoomSummary;
  roomVersionsCapability: RoomVersionsCapability | null;
}

export function RoomSecuritySettings({
  onReloadRoom,
  permissions,
  room,
  roomVersionsCapability,
}: RoomSecuritySettingsProps) {
  const { t } = useTranslation();
  const [isEnablingEncryption, setIsEnablingEncryption] = useState(false);
  const [encryptionError, setEncryptionError] = useState<string | null>(null);
  const stability = roomVersionStability(room.room_version, roomVersionsCapability);
  const shouldRecommendUpgrade = shouldRecommendRoomVersionUpgrade({
    roomVersion: room.room_version,
    capability: roomVersionsCapability,
    canUpgrade: permissions?.can_upgrade_room ?? false,
  });
  const facts = [
    { label: t("roomSettings.security.facts.address", { defaultValue: "Room address" }), value: roomAddress(room) },
    { label: t("roomSettings.security.facts.roomId", { defaultValue: "Room ID" }), value: room.room_id },
    {
      label: t("roomSettings.security.facts.roomVersion", { defaultValue: "Room version" }),
      value: room.room_version ?? t("common.status.unknown", { defaultValue: "Unknown" }),
    },
    {
      label: t("roomSettings.security.facts.roomVersionStability", { defaultValue: "Version stability" }),
      value: stability === "Unknown"
        ? t("common.status.unknown", { defaultValue: "Unknown" })
        : stability,
    },
    {
      label: t("roomSettings.security.facts.predecessor", { defaultValue: "Predecessor" }),
      value: room.upgrade.predecessor_room_id ?? t("common.status.none", { defaultValue: "None" }),
    },
    {
      label: t("roomSettings.security.facts.replacement", { defaultValue: "Replacement" }),
      value: room.upgrade.successor_room_id ?? t("common.status.none", { defaultValue: "None" }),
    },
    {
      label: t("roomSettings.security.facts.encryption", { defaultValue: "Encryption" }),
      value: room.is_encrypted
        ? t("common.status.enabled", { defaultValue: "Enabled" })
        : t("common.status.disabled", { defaultValue: "Disabled" }),
    },
    {
      label: t("roomSettings.security.facts.directMessage", { defaultValue: "Direct Message" }),
      value: room.is_direct
        ? t("common.values.yes", { defaultValue: "Yes" })
        : t("common.values.no", { defaultValue: "No" }),
    },
    { label: t("roomSettings.security.facts.members", { defaultValue: "Members" }), value: String(room.member_count) },
  ];
  const canEnableEncryption = !room.is_encrypted && (permissions?.can_enable_e2ee ?? false);

  const handleEnableEncryption = async () => {
    if (!canEnableEncryption || isEnablingEncryption) return;
    setIsEnablingEncryption(true);
    setEncryptionError(null);
    try {
      await roomBridge.enableRoomEncryption(room.client_id, room.room_id);
      await onReloadRoom();
    } catch (error) {
      setEncryptionError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsEnablingEncryption(false);
    }
  };

  return (
    <div className="space-y-10">
      {shouldRecommendUpgrade && (
        <div className="flex items-start gap-3 rounded-xl border border-warning/25 bg-warning/10 px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div>
            <div className="font-medium text-foreground">
              {t("roomSettings.security.versionUpgrade.title", { defaultValue: "Upgrade recommended" })}
            </div>
            <p className="mt-1 text-muted-foreground">
              {t("roomSettings.security.versionUpgrade.description", {
                defaultValue: "This room uses an unstable room version and you have permission to upgrade it.",
              })}
            </p>
          </div>
        </div>
      )}

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.security.encryption.title", { defaultValue: "Encryption" })}
            description={room.is_encrypted
              ? t("roomSettings.security.encryption.enabledDescription", {
                  defaultValue: "End-to-end encryption is enabled for this room.",
                })
              : t("roomSettings.security.encryption.disabledDescription", {
                  defaultValue: "End-to-end encryption can be enabled, but it cannot be disabled afterwards.",
                })}
          />
        )}
      >

        {encryptionError && (
          <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {encryptionError}
          </div>
        )}

        {!room.is_encrypted && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/25 bg-warning/10 px-3 py-3 text-sm">
            <div className="min-w-0 text-muted-foreground">
              {permissions
                ? t("roomSettings.security.encryption.irreversible", {
                    defaultValue: "This change is irreversible and future messages will require room keys.",
                  })
                : t("roomSettings.security.encryption.permissionsLoading", {
                    defaultValue: "Permissions are still loading.",
                  })}
            </div>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  disabled={!canEnableEncryption || isEnablingEncryption}
                >
                  <LockKeyhole className="h-4 w-4" />
                  {isEnablingEncryption
                    ? t("common.actions.saving", { defaultValue: "Saving..." })
                    : t("roomSettings.security.encryption.enable", {
                        defaultValue: "Enable encryption",
                      })}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {t("roomSettings.security.encryption.confirmTitle", {
                      defaultValue: "Enable encryption?",
                    })}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {t("roomSettings.security.encryption.confirmDescription", {
                      defaultValue:
                        "Encryption cannot be turned off for this room. Members will need room keys to read future encrypted messages.",
                    })}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>
                    {t("common.actions.cancel", { defaultValue: "Cancel" })}
                  </AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleEnableEncryption()}>
                    {t("roomSettings.security.encryption.confirmAction", {
                      defaultValue: "Enable encryption",
                    })}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        )}
      </SettingsPanel>

      <dl className="space-y-1">
        {facts.map((fact) => (
          <div
            key={fact.label}
            className="flex items-start justify-between gap-4 py-2"
          >
            <dt className="text-sm font-medium text-foreground">{fact.label}</dt>
            <dd className="max-w-[28rem] break-words text-right text-sm text-muted-foreground">{fact.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
