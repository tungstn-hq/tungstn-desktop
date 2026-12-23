import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus, Star } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import * as profileBridge from "@/core/bridge/profile";
import { discardUploadGrant } from "@/core/platform/upload-files";
import { EmoticonUsage, type AccountEmoticonState } from "@/core/types";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { EmoticonPacksEmptyState } from "@/shared/emoticon-pack-controls";
import { notifyEmoticonPacksChanged, usageLabel } from "@/shared/emoticons";
import type { PACK_USAGE_OPTIONS } from "@/shared/emoticons";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { useClientStore } from "@/stores/client-store";
import { EmojiDownloadSettings, EmojiRepairSettings } from "./account-emoji-device-settings";
import { NewAccountPackForm } from "./account-emoticons-new-pack-form";
import { AccountPackCard } from "./account-emoticons-pack-card";

export function AccountEmoticonsSettingsSection() {
    const selectedClientId = useClientStore((state) => state.activeClientId) ?? "";
    return <AccountEmoticonsSettings key={selectedClientId} selectedClientId={selectedClientId} />;
}

function AccountEmoticonsSettings({ selectedClientId }: { selectedClientId: string }) {
    const { t } = useTranslation();
    const [state, setState] = useState<AccountEmoticonState | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [isCreatingPack, setIsCreatingPack] = useState(false);
    const [newPackName, setNewPackName] = useState("");
    const [newPackUsage, setNewPackUsage] = useState<typeof PACK_USAGE_OPTIONS[number]>(EmoticonUsage.All);
    const [newPackFile, setNewPackFile] = useState<File | null>(null);
    const newPackFileRef = useRef<File | null>(null);
    newPackFileRef.current = newPackFile;

    useEffect(() => () => {
        if (newPackFileRef.current) discardUploadGrant(newPackFileRef.current);
    }, []);

    const reload = useCallback(async (options?: { silent?: boolean }) => {
        if (!selectedClientId) return;
        const silent = options?.silent ?? false;
        if (!silent) setIsLoading(true);
        setError(null);
        try {
            setState(await profileBridge.getAccountEmoticonState(selectedClientId));
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            if (!silent) setIsLoading(false);
        }
    }, [selectedClientId]);

    const silentReload = useCallback(() => reload({ silent: true }), [reload]);

    useEffect(() => {
        void reload();
    }, [reload]);

    const sortedOwnedPacks = useMemo(
        () => [...(state?.owned_packs ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
        [state?.owned_packs],
    );
    const globalPacks = state?.global_packs ?? [];

    const handleCreatePack = async () => {
        const trimmedName = newPackName.trim();
        if (!trimmedName || !selectedClientId) return;
        setBusyKey("create-pack");
        setError(null);
        try {
            if (newPackFile) {
                await profileBridge.createAccountEmoticonPackFile(
                    selectedClientId,
                    trimmedName,
                    newPackUsage,
                    newPackFile,
                );
            } else {
                await profileBridge.createAccountEmoticonPack(
                    selectedClientId,
                    trimmedName,
                    newPackUsage,
                    undefined,
                    undefined,
                );
            }
            setIsCreatingPack(false);
            setNewPackName("");
            setNewPackUsage(EmoticonUsage.All);
            setNewPackFile(null);
            notifyEmoticonPacksChanged();
            await silentReload();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusyKey(null);
        }
    };

    const handleRemoveFavorite = async (roomId: string, stateKey: string) => {
        setBusyKey(`global:${roomId}:${stateKey}`);
        setError(null);
        try {
            await profileBridge.removeGlobalEmoticonPack(selectedClientId, roomId, stateKey);
            notifyEmoticonPacksChanged();
            await silentReload();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusyKey(null);
        }
    };

    return (
        <div className="space-y-10">
            <SettingsCard
                setting={settings.account.personalEmojiPacks}
                description={t("settings.account.emoticons.personalPacks.description", {
                    defaultValue: "Create and edit your personal emoji packs.",
                })}
            >
                {error ? (
                    <div role="alert" className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
                        {error}
                    </div>
                ) : null}

                {!isCreatingPack && (
                    <Button type="button" onClick={() => setIsCreatingPack(true)} disabled={busyKey !== null}>
                        <Plus className="h-4 w-4" />
                        {t("settings.account.emoticons.personalPacks.newPack", { defaultValue: "New Pack" })}
                    </Button>
                )}
                {isCreatingPack && (
                    <NewAccountPackForm
                        name={newPackName}
                        usage={newPackUsage}
                        file={newPackFile}
                        busy={busyKey === "create-pack"}
                        onNameChange={setNewPackName}
                        onUsageChange={setNewPackUsage}
                        onFileChange={setNewPackFile}
                        onError={setError}
                        onCreate={() => { void handleCreatePack(); }}
                        onCancel={() => {
                            if (newPackFile) discardUploadGrant(newPackFile);
                            setIsCreatingPack(false);
                            setNewPackName("");
                            setNewPackUsage(EmoticonUsage.All);
                            setNewPackFile(null);
                        }}
                    />
                )}

                {isLoading && state === null ? (
                    <p className="text-sm text-muted-foreground">
                        {t("settings.account.emoticons.personalPacks.loading", {
                            defaultValue: "Loading personal emoji packs…",
                        })}
                    </p>
                ) : null}
                {!isLoading && sortedOwnedPacks.length === 0 ? (
                    <EmoticonPacksEmptyState>
                        {t("settings.account.emoticons.personalPacks.empty", {
                            defaultValue: "No personal emoji packs yet.",
                        })}
                    </EmoticonPacksEmptyState>
                ) : null}
                {sortedOwnedPacks.length > 0 && (
                    <div className="space-y-4">
                        {sortedOwnedPacks.map((pack) => (
                            <AccountPackCard
                                key={pack.state_key}
                                clientId={selectedClientId}
                                pack={pack}
                                busyKey={busyKey}
                                setBusyKey={setBusyKey}
                                onChanged={silentReload}
                                onError={setError}
                            />
                        ))}
                    </div>
                )}
            </SettingsCard>

            <EmojiDownloadSettings clientId={selectedClientId} favoritePacks={state?.global_packs} />
            <EmojiRepairSettings clientId={selectedClientId} />

            <SettingsCard
                setting={settings.account.favoriteEmojiPacks}
                description={t("settings.account.emoticons.favoritePacks.description", {
                    defaultValue: "These are room or space packs you marked as globally available.",
                })}
            >
                {globalPacks.length > 0 && (
                    <div
                        className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card"
                        data-settings-group
                    >
                        {globalPacks.map((entry) => {
                            const avatarSrc = entry.pack.avatar_url
                                ? scopedMediaUrl(selectedClientId, entry.pack.avatar_url)
                                : null;
                            const itemCount = entry.pack.emoticons?.length;
                            const itemBusy = busyKey === `global:${entry.room_id}:${entry.pack.state_key}`;
                            return (
                                <div
                                    key={`${entry.room_id}:${entry.pack.state_key}`}
                                    className="flex min-w-0 flex-wrap items-center justify-between gap-4 px-5 py-3.5"
                                >
                                    <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
                                        {avatarSrc ? (
                                            <img
                                                src={avatarSrc}
                                                alt={entry.pack.name}
                                                className="h-10 w-10 shrink-0 rounded-xl border border-border/60 bg-muted/40 object-contain p-0.5"
                                            />
                                        ) : (
                                            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border/60 bg-accent text-sm font-semibold text-foreground">
                                                {entry.pack.name.slice(0, 1).toUpperCase()}
                                            </div>
                                        )}
                                        <div className="min-w-0 space-y-0.5">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="truncate text-sm font-medium text-foreground">{entry.pack.name}</span>
                                                {typeof itemCount === "number" && (
                                                    <Badge variant="secondary" className="text-xs font-normal">
                                                        {t("emoticons.pack.itemCount", {
                                                            defaultValue_one: "{{count}} emoji",
                                                            defaultValue: "{{count}} emoji",
                                                            count: itemCount,
                                                        })}
                                                    </Badge>
                                                )}
                                                {entry.pack.usage && (
                                                    <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                                                        {usageLabel(entry.pack.usage)}
                                                    </Badge>
                                                )}
                                            </div>
                                            <div className="break-all text-xs text-muted-foreground">
                                                {t("settings.account.emoticons.favoritePacks.source", {
                                                    defaultValue: "Source: {{source}}",
                                                    source: entry.room_name || entry.room_id,
                                                })}
                                            </div>
                                        </div>
                                    </div>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        onClick={() => { void handleRemoveFavorite(entry.room_id, entry.pack.state_key); }}
                                        disabled={itemBusy || busyKey !== null}
                                    >
                                        {t("common.actions.remove", { defaultValue: "Remove" })}
                                    </Button>
                                </div>
                            );
                        })}
                    </div>
                )}
                {!isLoading && globalPacks.length === 0 && (
                    <EmoticonPacksEmptyState className="flex items-center gap-2.5">
                        <Star className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>
                            {t("settings.account.emoticons.favoritePacks.empty", {
                                defaultValue: "No favorite packs yet. Open a room's Emoticons settings and star a pack to use it everywhere.",
                            })}
                        </span>
                    </EmoticonPacksEmptyState>
                )}
            </SettingsCard>
        </div>
    );
}
