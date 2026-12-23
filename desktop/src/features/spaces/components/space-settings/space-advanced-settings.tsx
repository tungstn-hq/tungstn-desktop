import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowUpCircle, GitBranch, History } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomVersionsCapability, SpaceSettingsState, SpaceSummary } from "@/core/types";
import { useClipboardCopy } from "@/hooks/use-clipboard-copy";
import { spaceAddress } from "@/lib/matrix-address";
import { roomVersionStability, shouldRecommendRoomVersionUpgrade } from "@/lib/room-upgrades";
import { SettingsSubsection } from "@/shared/settings-shell";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  canUpgradeSpace,
  defaultSpacePermissions,
  recommendedSpaceUpgradeVersion,
  spaceUpgradeDisabledReason,
  type SpaceUpgradeDisabledReason,
} from "../../model/space-settings";
import { SpaceFact, SpaceFactRow } from "./space-settings-shared";

function disabledReasonLabel(reason: SpaceUpgradeDisabledReason, t: TFunction): string {
  if (reason === "already-replaced") {
    return t("spaceSettings.advanced.upgrade.disabled.already-replaced", {
      defaultValue: "This space already has a replacement.",
    });
  }
  if (reason === "already-default") {
    return t("spaceSettings.advanced.upgrade.disabled.already-default", {
      defaultValue: "This space is already on the homeserver default room version.",
    });
  }
  if (reason === "capability-loading") {
    return t("spaceSettings.advanced.upgrade.disabled.capability-loading", {
      defaultValue: "Room version capability is still loading.",
    });
  }
  if (reason === "settings-loading") {
    return t("spaceSettings.advanced.upgrade.disabled.settings-loading", {
      defaultValue: "Space settings are still loading.",
    });
  }
  return t("spaceSettings.advanced.upgrade.disabled.permission-denied", {
    defaultValue: "You do not have permission to upgrade this space.",
  });
}

export function SpaceAdvancedSettings({
  close,
  reloadSettings,
  reloadSpaces,
  space,
  settings,
}: {
  close: () => void;
  reloadSettings: () => Promise<void>;
  reloadSpaces: () => Promise<void>;
  space: SpaceSummary;
  settings: SpaceSettingsState | null;
}) {
  const { t } = useTranslation();
  const spaces = useSpaceStore((state) => state.spaces);
  const setActiveRoom = useRoomStore((state) => state.setActiveRoom);
  const setActiveSpace = useSpaceStore((state) => state.setActiveSpace);
  const { copiedValue: copiedField, copy: copyText } = useClipboardCopy<string>(space, 1400);
  const [roomVersionsCapability, setRoomVersionsCapability] = useState<RoomVersionsCapability | null>(null);
  const [isUpgrading, setIsUpgrading] = useState(false);
  const [replacementSpaceId, setReplacementSpaceId] = useState<string | null>(null);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const address = settings?.permalink ?? spaceAddress(space);
  const permissions = settings?.permissions ?? defaultSpacePermissions;
  const roomVersion = settings?.room_version ?? space.room_version;
  const stability = roomVersionStability(roomVersion, roomVersionsCapability);
  const predecessorSpaceId = settings?.upgrade.predecessor_room_id ?? space.upgrade.predecessor_room_id;
  const successorSpaceId = settings?.upgrade.successor_room_id ?? space.upgrade.successor_room_id;
  const predecessorSpace = predecessorSpaceId
    ? spaces.find((entry) => entry.client_id === space.client_id && entry.space_id === predecessorSpaceId) ?? null
    : null;
  const successorSpace = successorSpaceId
    ? spaces.find((entry) => entry.client_id === space.client_id && entry.space_id === successorSpaceId) ?? null
    : null;
  const shouldRecommendUpgrade = shouldRecommendRoomVersionUpgrade({
    roomVersion,
    capability: roomVersionsCapability,
    canUpgrade: permissions.can_upgrade_room,
  });
  const targetVersion = recommendedSpaceUpgradeVersion({
    capability: roomVersionsCapability,
    settings,
    space,
  });
  const disabledReason = spaceUpgradeDisabledReason({
    capability: roomVersionsCapability,
    settings,
    space,
  });
  const canUpgrade = canUpgradeSpace({
    capability: roomVersionsCapability,
    settings,
    space,
  });
  const yesNo = (value: boolean) =>
    value
      ? t("common.values.yes", { defaultValue: "Yes" })
      : t("common.values.no", { defaultValue: "No" });

  useEffect(() => {
    let cancelled = false;

    roomBridge
      .getRoomVersionsCapability(space.client_id)
      .then((capability) => {
        if (!cancelled) setRoomVersionsCapability(capability);
      })
      .catch(() => {
        if (!cancelled) setRoomVersionsCapability(null);
      });

    return () => {
      cancelled = true;
    };
  }, [space.client_id]);

  const copy = (field: string, value: string) => copyText(value, field);

  const copiedLabel = t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" });

  const handleUpgrade = async () => {
    if (!targetVersion || !canUpgrade || isUpgrading) return;

    setIsUpgrading(true);
    setUpgradeError(null);
    try {
      const replacement = await roomBridge.upgradeRoom(
        space.client_id,
        space.space_id,
        targetVersion,
      );
      setReplacementSpaceId(replacement);
      await reloadSettings();
      await reloadSpaces();
    } catch (e) {
      setUpgradeError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsUpgrading(false);
    }
  };

  const openSpace = (spaceId: string) => {
    setActiveRoom(null);
    setActiveSpace(spaceId);
    close();
  };

  return (
    <div className="space-y-6">
      {shouldRecommendUpgrade && (
        <div className="flex items-start gap-3 rounded-xl border border-warning/25 bg-warning/10 px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div>
            <div className="font-medium text-foreground">
              {t("spaceSettings.advanced.versionUpgrade.title", { defaultValue: "Upgrade recommended" })}
            </div>
            <p className="mt-1 text-muted-foreground">
              {t("spaceSettings.advanced.versionUpgrade.description", {
                defaultValue: "This space uses an unstable room version and you have permission to upgrade it.",
              })}
            </p>
          </div>
        </div>
      )}

      <SettingsSubsection
        title={t("spaceSettings.advanced.upgrade.title", { defaultValue: "Upgrade" })}
        description={targetVersion
          ? t("spaceSettings.advanced.upgrade.target", {
              defaultValue: "Target: room version {{version}}",
              version: targetVersion,
            })
          : t("spaceSettings.advanced.upgrade.noTarget", {
              defaultValue: "No upgrade target is currently recommended.",
            })}
        icon={<ArrowUpCircle className="h-4 w-4" />}
      >
        {replacementSpaceId && (
          <div className="rounded-lg bg-success/10 px-3 py-2 text-sm text-success-foreground">
            {t("spaceSettings.advanced.upgrade.replacementCreated", {
              defaultValue: "Replacement space created: {{spaceId}}",
              spaceId: replacementSpaceId,
            })}
          </div>
        )}
        {upgradeError && (
          <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {upgradeError}
          </div>
        )}
        {disabledReason && (
          <p className="text-sm text-muted-foreground">
            {disabledReasonLabel(disabledReason, t)}
          </p>
        )}
        <Button
          type="button"
          disabled={!canUpgrade || isUpgrading}
          onClick={() => void handleUpgrade()}
        >
          <ArrowUpCircle className="h-4 w-4" />
          {isUpgrading
            ? t("spaceSettings.advanced.upgrade.upgrading", { defaultValue: "Upgrading..." })
            : t("spaceSettings.advanced.upgrade.action", { defaultValue: "Upgrade space" })}
        </Button>
      </SettingsSubsection>

      {(predecessorSpaceId || successorSpaceId) && (
        <SettingsSubsection
          divided
          title={t("spaceSettings.advanced.history.title", { defaultValue: "Upgrade history" })}
          icon={<History className="h-4 w-4" />}
        >
          {predecessorSpaceId && (
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
              <div className="flex min-w-0 items-center gap-2">
                <History className="h-4 w-4 shrink-0" />
                <span className="break-all">
                  {t("spaceSettings.advanced.history.predecessor", {
                    defaultValue: "Replaces {{spaceId}}",
                    spaceId: predecessorSpaceId,
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!predecessorSpace}
                onClick={() => predecessorSpace && openSpace(predecessorSpace.space_id)}
              >
                {t("spaceSettings.advanced.history.openPredecessor", { defaultValue: "Open" })}
              </Button>
            </div>
          )}
          {successorSpaceId && (
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
              <div className="flex min-w-0 items-center gap-2">
                <GitBranch className="h-4 w-4 shrink-0" />
                <span className="break-all">
                  {t("spaceSettings.advanced.history.successor", {
                    defaultValue: "Replacement: {{spaceId}}",
                    spaceId: successorSpaceId,
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!successorSpace}
                onClick={() => successorSpace && openSpace(successorSpace.space_id)}
              >
                {t("spaceSettings.advanced.history.openSuccessor", { defaultValue: "Open" })}
              </Button>
            </div>
          )}
        </SettingsSubsection>
      )}

      <TooltipProvider>
        <SettingsSubsection divided>
          <SpaceFactRow
            label={t("spaceSettings.advanced.address", { defaultValue: "Full address" })}
            value={address}
            copied={copiedField === "address"}
            copiedLabel={copiedLabel}
            onCopy={() => void copy("address", address)}
          />
          <SpaceFactRow
            label={t("spaceSettings.contents.spaceId", { defaultValue: "Space ID" })}
            value={space.space_id}
            copied={copiedField === "spaceId"}
            copiedLabel={copiedLabel}
            onCopy={() => void copy("spaceId", space.space_id)}
          />
          <SpaceFactRow
            label={t("spaceSettings.advanced.roomVersion", { defaultValue: "Room version" })}
            value={roomVersion ?? t("common.status.unknown", { defaultValue: "Unknown" })}
          />
          <SpaceFactRow
            label={t("spaceSettings.advanced.roomVersionStability", { defaultValue: "Version stability" })}
            value={stability === "Unknown" ? t("common.status.unknown", { defaultValue: "Unknown" }) : stability}
          />
          <SpaceFactRow
            label={t("spaceSettings.advanced.predecessor", { defaultValue: "Predecessor" })}
            value={settings?.upgrade.predecessor_room_id ?? space.upgrade.predecessor_room_id ?? t("common.status.none", { defaultValue: "None" })}
          />
          <SpaceFactRow
            label={t("spaceSettings.advanced.replacement", { defaultValue: "Replacement" })}
            value={settings?.upgrade.successor_room_id ?? space.upgrade.successor_room_id ?? t("common.status.none", { defaultValue: "None" })}
          />
          <SpaceFactRow
            label={t("spaceSettings.advanced.roomType", { defaultValue: "Room type" })}
            value={settings?.room_type ?? "m.space"}
          />
          <SpaceFactRow
            label={t("spaceSettings.visibility.fields.joinRule", { defaultValue: "Join rule" })}
            value={settings?.join_rule_raw ?? "invite"}
          />
          <SpaceFactRow
            label={t("spaceSettings.visibility.fields.guestAccess", { defaultValue: "Guest access" })}
            value={settings?.guest_access_raw ?? "forbidden"}
          />
          <SpaceFactRow
            label={t("spaceSettings.visibility.fields.historyVisibility", { defaultValue: "History visibility" })}
            value={settings?.history_visibility_raw ?? "shared"}
          />
          <SpaceFactRow
            label={t("spaceSettings.visibility.fields.canonicalAlias", { defaultValue: "Canonical alias" })}
            value={settings?.canonical_alias ?? t("common.status.notSet", { defaultValue: "Not set" })}
          />
          <SpaceFactRow
            label={t("spaceSettings.advanced.altAliases", { defaultValue: "Alternative aliases" })}
            value={settings?.alt_aliases.length ? settings.alt_aliases.join(", ") : t("common.status.none", { defaultValue: "None" })}
          />
        </SettingsSubsection>
      </TooltipProvider>

      <SettingsSubsection
        divided
        title={t("spaceSettings.advanced.permissions", { defaultValue: "Your permissions" })}
      >
        <dl className="grid gap-3 sm:grid-cols-2">
          <SpaceFact label={t("spaceSettings.permissions.editName", { defaultValue: "Edit name" })} value={yesNo(permissions.can_edit_name)} />
          <SpaceFact label={t("spaceSettings.permissions.editTopic", { defaultValue: "Edit topic" })} value={yesNo(permissions.can_edit_topic)} />
          <SpaceFact label={t("spaceSettings.permissions.editAvatar", { defaultValue: "Edit media" })} value={yesNo(permissions.can_edit_avatar)} />
          <SpaceFact label={t("spaceSettings.permissions.changeVisibility", { defaultValue: "Change access" })} value={yesNo(permissions.can_change_visibility)} />
          <SpaceFact label={t("spaceSettings.permissions.editChildren", { defaultValue: "Edit contents" })} value={yesNo(permissions.can_edit_children)} />
          <SpaceFact label={t("spaceSettings.permissions.invite", { defaultValue: "Invite members" })} value={yesNo(permissions.can_invite)} />
          <SpaceFact label={t("spaceSettings.permissions.upgrade", { defaultValue: "Upgrade room" })} value={yesNo(permissions.can_upgrade_room)} />
        </dl>
      </SettingsSubsection>
    </div>
  );
}
