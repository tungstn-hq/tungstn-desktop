import type { TFunction } from "i18next";
import { ArrowUpCircle, GitBranch, History } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomVersionStability } from "@/core/types";
import { openConversation } from "@/features/navigation";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import { useRoomStore } from "@/stores/room-store";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import {
  canUpgradeRoom,
  recommendedRoomUpgradeVersion,
  roomUpgradeDisabledReason,
  type RoomUpgradeDisabledReason,
} from "../../model/room-advanced-settings";

function stabilityLabel(stability: RoomVersionStability): string {
  if (stability === "Stable") return "Stable";
  if (stability === "Unstable") return "Unstable";
  return "Unknown";
}

function disabledReasonLabel(reason: RoomUpgradeDisabledReason, t: TFunction): string {
  if (reason === "already-replaced") {
    return t("roomSettings.advanced.upgrade.disabled.already-replaced", {
      defaultValue: "This room already has a replacement.",
    });
  }
  if (reason === "already-default") {
    return t("roomSettings.advanced.upgrade.disabled.already-default", {
      defaultValue: "This room is already on the homeserver default version.",
    });
  }
  if (reason === "capability-loading") {
    return t("roomSettings.advanced.upgrade.disabled.capability-loading", {
      defaultValue: "Room version capability is still loading.",
    });
  }
  if (reason === "permissions-loading") {
    return t("roomSettings.advanced.upgrade.disabled.permissions-loading", {
      defaultValue: "Permissions are still loading.",
    });
  }
  return t("roomSettings.advanced.upgrade.disabled.permission-denied", {
    defaultValue: "You do not have permission to upgrade this room.",
  });
}

export function RoomAdvancedSettingsTab(context: RoomSettingsContext) {
  const { capabilities, close, reloadRoom, reloadSpaces, room } = context;
  const { t } = useTranslation();
  const rooms = useRoomStore((state) => state.rooms);
  const [isUpgrading, setIsUpgrading] = useState(false);
  const [replacementRoomId, setReplacementRoomId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const targetVersion = recommendedRoomUpgradeVersion(context);
  const disabledReason = roomUpgradeDisabledReason(context);
  const availableVersions = capabilities.roomVersions?.available ?? [];
  const { predecessor_room_id: predecessorId, successor_room_id: successorId } = room.upgrade;
  const canOpenRoom = (roomId: string) => rooms.some((entry) =>
    entry.client_id === room.client_id && entry.room_id === roomId
    && (entry.membership === "Joined" || entry.membership === "Invited"),
  );

  const openRoom = (roomId: string) => {
    openConversation(room.client_id, roomId, undefined, "room");
    close();
  };

  const handleUpgrade = async () => {
    if (!targetVersion || !canUpgradeRoom(context) || isUpgrading) return;
    setIsUpgrading(true);
    setError(null);
    try {
      const replacement = await roomBridge.upgradeRoom(
        room.client_id,
        room.room_id,
        targetVersion,
      );
      setReplacementRoomId(replacement);
      await reloadRoom();
      await reloadSpaces();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsUpgrading(false);
    }
  };

  return (
    <div className="space-y-10">
      {error && (
        <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.advanced.version.title", { defaultValue: "Room version" })}
            description={t("roomSettings.advanced.version.current", {
              defaultValue: "Current: {{version}}",
              version: room.room_version ?? "Unknown",
            })}
          />
        )}
      >
        <dl className="space-y-1">
          <div className="flex items-start justify-between gap-4 py-1.5">
            <dt className="text-sm font-medium text-foreground">
              {t("roomSettings.advanced.version.default", { defaultValue: "Homeserver default" })}
            </dt>
            <dd className="text-right text-sm text-muted-foreground">
              {capabilities.roomVersions?.default_version ?? "Unknown"}
            </dd>
          </div>
          <div className="flex items-start justify-between gap-4 py-1.5">
            <dt className="text-sm font-medium text-foreground">
              {t("roomSettings.advanced.version.available", { defaultValue: "Available versions" })}
            </dt>
            <dd className="text-right text-sm text-muted-foreground">
              {availableVersions.length}
            </dd>
          </div>
        </dl>
        {availableVersions.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {availableVersions.slice(0, 8).map((version) => (
              <span
                key={version.version}
                className="rounded-md border border-border/70 bg-background px-2 py-1 text-xs text-muted-foreground"
              >
                {version.version} · {stabilityLabel(version.stability)}
              </span>
            ))}
          </div>
        )}
      </SettingsPanel>

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.advanced.upgrade.title", { defaultValue: "Upgrade" })}
            description={targetVersion
              ? t("roomSettings.advanced.upgrade.target", {
                  defaultValue: "Target: room version {{version}}",
                  version: targetVersion,
                })
              : t("roomSettings.advanced.upgrade.noTarget", {
                  defaultValue: "No upgrade target is currently recommended.",
                })}
          />
        )}
      >
        {replacementRoomId && (
          <div className="rounded-lg bg-success/10 px-3 py-2 text-sm text-success-foreground">
            {t("roomSettings.advanced.upgrade.replacementCreated", {
              defaultValue: "Replacement room created: {{roomId}}",
              roomId: replacementRoomId,
            })}
          </div>
        )}
        {disabledReason && (
          <p className="text-sm text-muted-foreground">
            {disabledReasonLabel(disabledReason, t)}
          </p>
        )}
        <Button
          type="button"
          disabled={!canUpgradeRoom(context) || isUpgrading}
          onClick={() => void handleUpgrade()}
        >
          <ArrowUpCircle className="h-4 w-4" />
          {isUpgrading
            ? t("roomSettings.advanced.upgrade.upgrading", { defaultValue: "Upgrading..." })
            : t("roomSettings.advanced.upgrade.action", { defaultValue: "Upgrade room" })}
        </Button>
      </SettingsPanel>

      {(predecessorId || successorId) && (
        <SettingsPanel
          heading={(
            <SettingsPanelHeading
              title={t("roomSettings.advanced.history.title", { defaultValue: "Upgrade history" })}
            />
          )}
        >
          {predecessorId && (
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
              <div className="flex min-w-0 items-center gap-2">
                <History className="h-4 w-4 shrink-0" />
                <span className="break-all">
                  {t("roomSettings.advanced.history.predecessor", {
                    defaultValue: "Replaces {{roomId}}",
                    roomId: predecessorId,
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canOpenRoom(predecessorId)}
                onClick={() => openRoom(predecessorId)}
              >
                {t("roomSettings.advanced.history.openPredecessor", { defaultValue: "Open" })}
              </Button>
            </div>
          )}
          {successorId && (
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
              <div className="flex min-w-0 items-center gap-2">
                <GitBranch className="h-4 w-4 shrink-0" />
                <span className="break-all">
                  {t("roomSettings.advanced.history.successor", {
                    defaultValue: "Replacement: {{roomId}}",
                    roomId: successorId,
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canOpenRoom(successorId)}
                onClick={() => openRoom(successorId)}
              >
                {t("roomSettings.advanced.history.openSuccessor", { defaultValue: "Open" })}
              </Button>
            </div>
          )}
        </SettingsPanel>
      )}
    </div>
  );
}
