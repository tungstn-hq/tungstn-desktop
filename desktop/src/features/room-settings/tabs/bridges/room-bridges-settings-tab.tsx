import { ExternalLink, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type {
  RoomBridgeReference,
  RoomBridgeStateEvent,
} from "@/core/types";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import type { RoomSettingsContext } from "../../context/room-settings-context";

function referenceName(reference: RoomBridgeReference | null): string | null {
  if (!reference) return null;
  return reference.display_name ?? reference.id;
}

function bridgeUrl(event: RoomBridgeStateEvent): string | null {
  return (
    event.channel?.external_url
    ?? event.network?.external_url
    ?? event.protocol?.external_url
    ?? null
  );
}

export function RoomBridgesSettingsTab({
  bridgeState,
  bridgeStateError,
  isLoadingBridgeState,
  reloadBridgeState,
}: RoomSettingsContext) {
  const { t } = useTranslation();
  const bridges = bridgeState?.events ?? [];

  return (
    <div className="space-y-10">
      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isLoadingBridgeState}
          onClick={() => void reloadBridgeState()}
        >
          <RefreshCw className="h-4 w-4" />
          {t("common.refresh", { defaultValue: "Refresh" })}
        </Button>
      </div>

      {bridgeStateError && (
        <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {bridgeStateError}
        </div>
      )}

      {isLoadingBridgeState && !bridgeState && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.bridges.loading", { defaultValue: "Loading bridges..." })}
        </p>
      )}

      {!isLoadingBridgeState && bridges.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.bridges.empty", {
            defaultValue: "This room has no bridge state events.",
          })}
        </p>
      )}

      {bridges.map((bridge) => {
        const protocolName =
          referenceName(bridge.protocol)
          ?? t("roomSettings.bridges.unknownProtocol", {
            defaultValue: "Unknown protocol",
          });
        const channelLabel =
          referenceName(bridge.channel)
          ?? (bridge.state_key
            || t("roomSettings.bridges.unknownChannel", {
              defaultValue: "Unknown channel",
            }));
        const url = bridgeUrl(bridge);
        const metadataEntries: Array<{ label: string; value: string | null }> = [
          {
            label: t("roomSettings.bridges.network", { defaultValue: "Network" }),
            value: referenceName(bridge.network),
          },
          {
            label: t("roomSettings.bridges.manager", { defaultValue: "Manager" }),
            value: bridge.bridgebot,
          },
          {
            label: t("roomSettings.bridges.creator", { defaultValue: "Creator" }),
            value: bridge.creator,
          },
          {
            label: t("roomSettings.bridges.eventType", { defaultValue: "State event" }),
            value: bridge.event_type,
          },
        ];
        const metadataRows = metadataEntries.filter(
          (row): row is { label: string; value: string } => Boolean(row.value),
        );

        return (
          <SettingsPanel
            key={`${bridge.event_type}:${bridge.state_key}`}
            heading={(
              <SettingsPanelHeading
                title={protocolName}
                description={channelLabel}
              />
            )}
            action={url ? (
              <Button asChild variant="outline" size="sm">
                <a href={url} target="_blank" rel="noreferrer noopener">
                  <ExternalLink className="h-4 w-4" />
                  {t("roomSettings.bridges.open", { defaultValue: "Open" })}
                </a>
              </Button>
            ) : undefined}
          >
            {metadataRows.length > 0 && (
              <dl className="space-y-1">
                {metadataRows.map((row) => (
                  <div key={row.label} className="flex items-start justify-between gap-4 py-1.5">
                    <dt className="text-sm font-medium text-foreground">{row.label}</dt>
                    <dd className="max-w-[28rem] break-words text-right text-sm text-muted-foreground">
                      {row.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </SettingsPanel>
        );
      })}
    </div>
  );
}
