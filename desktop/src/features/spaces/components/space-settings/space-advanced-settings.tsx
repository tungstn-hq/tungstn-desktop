import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowUpCircle, Clipboard, GitBranch, History } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import * as roomBridge from "@/core/bridge/rooms";
import type {
  RoomVersionsCapability,
  RoomVersionStability,
  SpaceSettingsState,
  SpaceSummary,
} from "@/core/types";
import { useClipboardCopy } from "@/hooks/use-clipboard-copy";
import { spaceAddress } from "@/lib/matrix-address";
import { roomVersionStability, shouldRecommendRoomVersionUpgrade } from "@/lib/room-upgrades";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  canUpgradeSpace,
  defaultSpacePermissions,
  recommendedSpaceUpgradeVersion,
  spaceUpgradeDisabledReason,
  type SpaceUpgradeDisabledReason,
} from "../../model/space-settings";

function stabilityLabel(stability: RoomVersionStability): string {
  if (stability === "Stable") return "Stable";
  if (stability === "Unstable") return "Unstable";
  return "Unknown";
}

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
  const availableVersions = roomVersionsCapability?.available ?? [];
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
  const unknownLabel = t("common.status.unknown", { defaultValue: "Unknown" });
  const noneLabel = t("common.status.none", { defaultValue: "None" });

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

  const protocolFacts: Array<{
    key: string;
    label: string;
    value: string;
    copied?: boolean;
    onCopy?: () => void;
  }> = [
    {
      key: "address",
      label: t("spaceSettings.advanced.address", { defaultValue: "Full address" }),
      value: address,
      copied: copiedField === "address",
      onCopy: () => void copy("address", address),
    },
    {
      key: "spaceId",
      label: t("spaceSettings.contents.spaceId", { defaultValue: "Space ID" }),
      value: space.space_id,
      copied: copiedField === "spaceId",
      onCopy: () => void copy("spaceId", space.space_id),
    },
    {
      key: "roomVersion",
      label: t("spaceSettings.advanced.roomVersion", { defaultValue: "Room version" }),
      value: roomVersion ?? unknownLabel,
    },
    {
      key: "stability",
      label: t("spaceSettings.advanced.roomVersionStability", { defaultValue: "Version stability" }),
      value: stability === "Unknown" ? unknownLabel : stability,
    },
    {
      key: "predecessor",
      label: t("spaceSettings.advanced.predecessor", { defaultValue: "Predecessor" }),
      value: settings?.upgrade.predecessor_room_id ?? space.upgrade.predecessor_room_id ?? noneLabel,
    },
    {
      key: "replacement",
      label: t("spaceSettings.advanced.replacement", { defaultValue: "Replacement" }),
      value: settings?.upgrade.successor_room_id ?? space.upgrade.successor_room_id ?? noneLabel,
    },
    {
      key: "roomType",
      label: t("spaceSettings.advanced.roomType", { defaultValue: "Room type" }),
      value: settings?.room_type ?? "m.space",
    },
    {
      key: "joinRule",
      label: t("spaceSettings.visibility.fields.joinRule", { defaultValue: "Join rule" }),
      value: settings?.join_rule_raw ?? "invite",
    },
    {
      key: "guestAccess",
      label: t("spaceSettings.advanced.guestAccess", { defaultValue: "Guest access" }),
      value: settings?.guest_access_raw ?? "forbidden",
    },
    {
      key: "historyVisibility",
      label: t("spaceSettings.visibility.fields.historyVisibility", { defaultValue: "History visibility" }),
      value: settings?.history_visibility_raw ?? "shared",
    },
    {
      key: "canonicalAlias",
      label: t("spaceSettings.visibility.fields.canonicalAlias", { defaultValue: "Canonical alias" }),
      value: settings?.canonical_alias ?? t("common.status.notSet", { defaultValue: "Not set" }),
    },
    {
      key: "altAliases",
      label: t("spaceSettings.advanced.altAliases", { defaultValue: "Alternative aliases" }),
      value: settings?.alt_aliases.length ? settings.alt_aliases.join(", ") : noneLabel,
    },
  ];

  const permissionFacts = [
    {
      key: "editName",
      label: t("spaceSettings.permissions.editName", { defaultValue: "Edit name" }),
      value: yesNo(permissions.can_edit_name),
    },
    {
      key: "editTopic",
      label: t("spaceSettings.permissions.editTopic", { defaultValue: "Edit topic" }),
      value: yesNo(permissions.can_edit_topic),
    },
    {
      key: "editAvatar",
      label: t("spaceSettings.permissions.editAvatar", { defaultValue: "Edit media" }),
      value: yesNo(permissions.can_edit_avatar),
    },
    {
      key: "changeVisibility",
      label: t("spaceSettings.permissions.changeVisibility", { defaultValue: "Change access" }),
      value: yesNo(permissions.can_change_visibility),
    },
    {
      key: "editChildren",
      label: t("spaceSettings.permissions.editChildren", { defaultValue: "Edit contents" }),
      value: yesNo(permissions.can_edit_children),
    },
    {
      key: "invite",
      label: t("spaceSettings.permissions.invite", { defaultValue: "Invite members" }),
      value: yesNo(permissions.can_invite),
    },
    {
      key: "upgrade",
      label: t("spaceSettings.permissions.upgrade", { defaultValue: "Upgrade space" }),
      value: yesNo(permissions.can_upgrade_room),
    },
  ];

  return (
    <div className="space-y-10">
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

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("spaceSettings.advanced.version.title", { defaultValue: "Room version" })}
            description={t("spaceSettings.advanced.version.current", {
              defaultValue: "Current: {{version}}",
              version: roomVersion ?? unknownLabel,
            })}
          />
        )}
      >
        <dl className="space-y-1">
          <div className="flex items-start justify-between gap-4 py-1.5">
            <dt className="text-sm font-medium text-foreground">
              {t("spaceSettings.advanced.version.default", { defaultValue: "Homeserver default" })}
            </dt>
            <dd className="text-right text-sm text-muted-foreground">
              {roomVersionsCapability?.default_version ?? unknownLabel}
            </dd>
          </div>
          <div className="flex items-start justify-between gap-4 py-1.5">
            <dt className="text-sm font-medium text-foreground">
              {t("spaceSettings.advanced.version.available", { defaultValue: "Available versions" })}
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
            title={t("spaceSettings.advanced.upgrade.title", { defaultValue: "Upgrade" })}
            description={targetVersion
              ? t("spaceSettings.advanced.upgrade.target", {
                  defaultValue: "Target: room version {{version}}",
                  version: targetVersion,
                })
              : t("spaceSettings.advanced.upgrade.noTarget", {
                  defaultValue: "No upgrade target is currently recommended.",
                })}
          />
        )}
      >
        {replacementSpaceId && (
          <div className="rounded-lg bg-success/10 px-3 py-2 text-sm text-success">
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
      </SettingsPanel>

      {(predecessorSpaceId || successorSpaceId) && (
        <SettingsPanel
          heading={(
            <SettingsPanelHeading
              title={t("spaceSettings.advanced.history.title", { defaultValue: "Upgrade history" })}
            />
          )}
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
        </SettingsPanel>
      )}

      <TooltipProvider>
        <SettingsPanel
          heading={(
            <SettingsPanelHeading
              title={t("spaceSettings.advanced.identifiers.title", {
                defaultValue: "Identifiers and protocol state",
              })}
              description={t("spaceSettings.advanced.identifiers.description", {
                defaultValue: "Matrix identifiers and current state values for this space.",
              })}
            />
          )}
        >
          <dl className="space-y-1">
            {protocolFacts.map((fact) => (
              <div
                key={fact.key}
                className="flex items-start justify-between gap-4 py-2"
              >
                <dt className="text-sm font-medium text-foreground">{fact.label}</dt>
                <dd className="flex min-w-0 max-w-[28rem] items-center justify-end gap-2 text-right text-sm text-muted-foreground">
                  <span className="min-w-0 break-all">{fact.value}</span>
                  {fact.onCopy && (
                    <Tooltip open={fact.copied}>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          onClick={fact.onCopy}
                          aria-label={t("spaceSettings.advanced.copyField", {
                            defaultValue: "Copy {{label}}",
                            label: fact.label,
                          })}
                        >
                          <Clipboard className="h-4 w-4" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{copiedLabel}</TooltipContent>
                    </Tooltip>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </SettingsPanel>
      </TooltipProvider>

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("spaceSettings.advanced.permissions", { defaultValue: "Your permissions" })}
          />
        )}
      >
        <dl className="grid gap-x-8 gap-y-1 sm:grid-cols-2">
          {permissionFacts.map((fact) => (
            <div
              key={fact.key}
              className="flex items-center justify-between gap-4 py-1.5"
            >
              <dt className="text-sm font-medium text-foreground">{fact.label}</dt>
              <dd className="text-right text-sm text-muted-foreground">{fact.value}</dd>
            </div>
          ))}
        </dl>
      </SettingsPanel>
    </div>
  );
}
