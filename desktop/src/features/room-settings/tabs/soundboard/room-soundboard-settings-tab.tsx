import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Loader2, Music2, RotateCcw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  RoomSoundboardPolicy,
  SoundboardEntranceRef,
  SoundboardPack,
} from "@/core/types";
import {
  SoundboardEntrancePicker,
  SoundboardPackManager,
  collectEligibleEntranceOptions,
  entranceRefKey,
  soundboardRoomStateKey,
  useSoundboardStore,
  type SoundboardUploadSubmitPayload,
} from "@/features/soundboard";
import {
  SettingsControlRow,
  SettingsPanel,
  SettingsPanelHeading,
  SettingsToggleRow,
} from "@/shared/settings-shell";
import type { RoomSettingsContext } from "../../context/room-settings-context";

const DEFAULT_POLICY: RoomSoundboardPolicy = {
  enabled: true,
  allow_external_sounds: true,
  play_power_level: 0,
  version: 1,
};

function clampPowerLevel(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function policySignature(policy: RoomSoundboardPolicy): string {
  return `${policy.enabled}|${policy.allow_external_sounds}|${policy.play_power_level}|${policy.version}`;
}

export function RoomSoundboardSettingsTab({ room }: RoomSettingsContext) {
  const { t } = useTranslation();
  const enabledSwitchId = useId();
  const externalSwitchId = useId();
  const powerLevelInputId = useId();
  const entrancePickerId = useId();

  const roomKey = soundboardRoomStateKey(room.client_id, room.room_id);
  const roomState = useSoundboardStore((state) => state.roomStateByKey[roomKey]);
  const loadingRoom = useSoundboardStore(
    (state) => state.loadingRoomByKey[roomKey] === true,
  );
  const accountState = useSoundboardStore(
    (state) => state.accountStateByClient[room.client_id],
  );
  const loadingAccount = useSoundboardStore(
    (state) => state.loadingAccountByClient[room.client_id] === true,
  );

  const loadRoomSoundboardState = useSoundboardStore(
    (state) => state.loadRoomSoundboardState,
  );
  const loadAccountSoundboardState = useSoundboardStore(
    (state) => state.loadAccountSoundboardState,
  );
  const setRoomPolicy = useSoundboardStore((state) => state.setRoomPolicy);
  const createRoomPack = useSoundboardStore((state) => state.createRoomPack);
  const updateRoomPack = useSoundboardStore((state) => state.updateRoomPack);
  const deleteRoomPack = useSoundboardStore((state) => state.deleteRoomPack);
  const addRoomSound = useSoundboardStore((state) => state.addRoomSound);
  const updateRoomSound = useSoundboardStore((state) => state.updateRoomSound);
  const deleteRoomSound = useSoundboardStore((state) => state.deleteRoomSound);
  const subscribePack = useSoundboardStore((state) => state.subscribePack);
  const unsubscribePack = useSoundboardStore((state) => state.unsubscribePack);
  const setPreferences = useSoundboardStore((state) => state.setPreferences);

  const [policyDraft, setPolicyDraft] = useState<RoomSoundboardPolicy>(
    roomState?.policy ?? DEFAULT_POLICY,
  );
  const policyDirtyRef = useRef(false);
  const lastSyncedRoomKeyRef = useRef(roomKey);
  const lastSyncedPolicySigRef = useRef<string | null>(
    roomState?.policy ? policySignature(roomState.policy) : null,
  );
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [savingEntrance, setSavingEntrance] = useState(false);
  const [entranceError, setEntranceError] = useState<string | null>(null);
  const [accountLoadError, setAccountLoadError] = useState<string | null>(null);

  // Load room soundboard state once per (client_id, room_id).
  useEffect(() => {
    void loadRoomSoundboardState(room.client_id, room.room_id).catch((err) => {
      setPolicyError(err instanceof Error ? err.message : String(err));
    });
  }, [loadRoomSoundboardState, room.client_id, room.room_id]);

  // Independently load account soundboard state once per client_id if not yet loaded.
  useEffect(() => {
    let active = true;
    setAccountLoadError(null);
    const snapshot = useSoundboardStore.getState();
    if (
      !snapshot.accountStateByClient[room.client_id]
      && !snapshot.loadingAccountByClient[room.client_id]
    ) {
      void loadAccountSoundboardState(room.client_id)
        .then(() => {
          if (active) {
            setAccountLoadError(null);
          }
        })
        .catch((err) => {
          if (!active) return;
          setAccountLoadError(err instanceof Error ? err.message : String(err));
        });
    }
    return () => {
      active = false;
    };
  }, [loadAccountSoundboardState, room.client_id]);

  // Sync draft when switching rooms or when server policy values change while not dirty.
  const incomingPolicy = roomState?.policy ?? null;
  const incomingPolicySig = incomingPolicy
    ? policySignature(incomingPolicy)
    : null;
  useEffect(() => {
    const roomChanged = lastSyncedRoomKeyRef.current !== roomKey;
    if (roomChanged) {
      lastSyncedRoomKeyRef.current = roomKey;
      policyDirtyRef.current = false;
      const next = incomingPolicy ?? DEFAULT_POLICY;
      lastSyncedPolicySigRef.current = incomingPolicySig;
      setPolicyDraft(next);
      return;
    }
    if (
      !policyDirtyRef.current
      && incomingPolicy
      && incomingPolicySig !== lastSyncedPolicySigRef.current
    ) {
      lastSyncedPolicySigRef.current = incomingPolicySig;
      setPolicyDraft(incomingPolicy);
    }
  }, [incomingPolicy, incomingPolicySig, roomKey]);

  const updatePolicyDraft = (
    updater: (prev: RoomSoundboardPolicy) => RoomSoundboardPolicy,
  ) => {
    policyDirtyRef.current = true;
    setPolicyDraft(updater);
  };

  const canEditPolicy = roomState?.can_edit_policy === true;
  const effectivePolicy = roomState?.policy ?? DEFAULT_POLICY;
  const normalizedPolicyDraft: RoomSoundboardPolicy = {
    ...policyDraft,
    play_power_level: clampPowerLevel(policyDraft.play_power_level),
  };
  const isPolicyDirty =
    policySignature(normalizedPolicyDraft) !== policySignature(effectivePolicy);

  const handleSavePolicy = async () => {
    if (!canEditPolicy || !isPolicyDirty) return;
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      const saved = await setRoomPolicy(
        room.client_id,
        room.room_id,
        normalizedPolicyDraft,
      );
      policyDirtyRef.current = false;
      lastSyncedPolicySigRef.current = policySignature(saved);
      setPolicyDraft(saved);
      toast.success(
        t("roomSettings.soundboard.policySaved", {
          defaultValue: "Saved room soundboard policy.",
        }),
      );
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleCancelPolicy = () => {
    policyDirtyRef.current = false;
    lastSyncedPolicySigRef.current = policySignature(effectivePolicy);
    setPolicyDraft(effectivePolicy);
    setPolicyError(null);
  };

  const handleSubscribeToggle = async (
    pack: SoundboardPack,
    subscribed: boolean,
  ) => {
    if (subscribed) {
      await subscribePack(room.client_id, pack.room_id, pack.pack_key);
    } else {
      await unsubscribePack(room.client_id, pack.room_id, pack.pack_key);
    }
  };

  const entranceOptions = useMemo(
    () =>
      collectEligibleEntranceOptions({
        roomId: room.room_id,
        allowExternalSounds: effectivePolicy.allow_external_sounds,
        roomPacks: roomState?.packs,
        parentSpacePacks: roomState?.parent_space_packs,
        personalPacks: accountState?.personal_packs,
        subscribedPacks: accountState?.subscribed_packs,
        builtinPacks: accountState?.builtin_packs,
      }),
    [
      accountState?.builtin_packs,
      accountState?.personal_packs,
      accountState?.subscribed_packs,
      effectivePolicy.allow_external_sounds,
      room.room_id,
      roomState?.packs,
      roomState?.parent_space_packs,
    ],
  );

  const defaultEntranceLabel = useMemo(() => {
    const defaultRef = accountState?.preferences.default_entrance ?? null;
    if (!defaultRef) {
      return null;
    }
    const targetKey = entranceRefKey(defaultRef);
    const allPacks = [
      ...(roomState?.packs ?? []),
      ...(roomState?.parent_space_packs ?? []),
      ...(accountState?.personal_packs ?? []),
      ...(accountState?.subscribed_packs ?? []),
      ...(accountState?.builtin_packs ?? []),
    ];
    for (const pack of allPacks) {
      for (const item of pack.sounds) {
        if (
          entranceRefKey({
            room_id: pack.room_id,
            pack_key: pack.pack_key,
            shortcode: item.shortcode,
          }) === targetKey
        ) {
          return item.body?.trim() || item.shortcode;
        }
      }
    }
    return defaultRef.shortcode;
  }, [
    accountState?.builtin_packs,
    accountState?.personal_packs,
    accountState?.preferences.default_entrance,
    accountState?.subscribed_packs,
    roomState?.packs,
    roomState?.parent_space_packs,
  ]);

  const roomEntranceValue =
    accountState?.preferences.room_entrances[room.room_id] ?? null;

  const emptyRoomEntranceLabel = defaultEntranceLabel
    ? t("roomSettings.soundboard.entrance.useDefaultNamed", {
        defaultValue: "Use Default ({{name}})",
        name: defaultEntranceLabel,
      })
    : t("roomSettings.soundboard.entrance.useDefault", {
        defaultValue: "Use Default",
      });

  const handleRoomEntranceChange = async (
    nextRef: SoundboardEntranceRef | null,
  ) => {
    if (!accountState) {
      return;
    }
    const currentPrefs = accountState.preferences;
    const nextRoomEntrances = { ...currentPrefs.room_entrances };
    if (nextRef === null) {
      delete nextRoomEntrances[room.room_id];
    } else {
      nextRoomEntrances[room.room_id] = nextRef;
    }
    setSavingEntrance(true);
    setEntranceError(null);
    try {
      await setPreferences(room.client_id, {
        ...currentPrefs,
        room_entrances: nextRoomEntrances,
      });
    } catch (err) {
      setEntranceError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEntrance(false);
    }
  };

  const handleRetryAccountLoad = () => {
    setAccountLoadError(null);
    void loadAccountSoundboardState(room.client_id)
      .then(() => {
        setAccountLoadError(null);
      })
      .catch((err) => {
        setAccountLoadError(err instanceof Error ? err.message : String(err));
      });
  };

  return (
    <div className="space-y-10">
      <SettingsPanel
        data-slot="room-soundboard-policy-card"
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.soundboard.policyHeading", {
              defaultValue: "Moderation Policy",
            })}
            description={
              canEditPolicy
                ? t("roomSettings.soundboard.policyEditableHint", {
                    defaultValue:
                      "Control who can trigger soundboard clips and whether external packs are allowed in this room.",
                  })
                : t("roomSettings.soundboard.policyReadOnlyHint", {
                    defaultValue:
                      "You do not have permission to change soundboard moderation settings in this room.",
                  })
            }
          />
        )}
      >
        {policyError ? (
          <div
            role="alert"
            className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            {policyError}
          </div>
        ) : null}

        <div className="space-y-1">
          <SettingsToggleRow
            id={enabledSwitchId}
            title={t("roomSettings.soundboard.fields.enabled", {
              defaultValue: "Enable soundboard in this room",
            })}
            description={t("roomSettings.soundboard.fields.enabledHint", {
              defaultValue:
                "When disabled, voice participants cannot broadcast soundboard audio in calls.",
            })}
            checked={policyDraft.enabled}
            disabled={!canEditPolicy || savingPolicy}
            switchAriaLabel={t("roomSettings.soundboard.fields.enabled", {
              defaultValue: "Enable soundboard in this room",
            })}
            onCheckedChange={(checked) =>
              updatePolicyDraft((prev) => ({ ...prev, enabled: checked }))
            }
          />

          <SettingsToggleRow
            id={externalSwitchId}
            title={t("roomSettings.soundboard.fields.allowExternal", {
              defaultValue: "Allow external sounds",
            })}
            description={t("roomSettings.soundboard.fields.allowExternalHint", {
              defaultValue:
                "Allow personal and subscribed soundboard clips in addition to room and parent Space packs.",
            })}
            checked={policyDraft.allow_external_sounds}
            disabled={!canEditPolicy || savingPolicy || !policyDraft.enabled}
            switchAriaLabel={t("roomSettings.soundboard.fields.allowExternal", {
              defaultValue: "Allow external sounds",
            })}
            onCheckedChange={(checked) =>
              updatePolicyDraft((prev) => ({
                ...prev,
                allow_external_sounds: checked,
              }))
            }
          />

          <SettingsControlRow
            htmlFor={powerLevelInputId}
            title={t("roomSettings.soundboard.fields.playPowerLevel", {
              defaultValue: "Minimum power level to play",
            })}
            description={t("roomSettings.soundboard.fields.playPowerLevelHint", {
              defaultValue: "0 allows all room members to trigger sounds.",
            })}
          >
            <Input
              id={powerLevelInputId}
              aria-describedby={`${powerLevelInputId}-description`}
              type="number"
              min={0}
              step={1}
              disabled={!canEditPolicy || savingPolicy}
              value={policyDraft.play_power_level}
              onChange={(event) => {
                const parsed = Number(event.currentTarget.value);
                updatePolicyDraft((prev) => ({
                  ...prev,
                  play_power_level: Number.isFinite(parsed)
                    ? parsed
                    : prev.play_power_level,
                }));
              }}
            />
          </SettingsControlRow>
        </div>

        {canEditPolicy && (
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="ghost"
              disabled={!isPolicyDirty || savingPolicy}
              onClick={handleCancelPolicy}
            >
              <X className="h-4 w-4" aria-hidden="true" />
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
            <Button
              type="button"
              disabled={!isPolicyDirty || savingPolicy}
              onClick={() => {
                void handleSavePolicy();
              }}
            >
              {savingPolicy ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="h-4 w-4" aria-hidden="true" />
              )}
              {t("roomSettings.soundboard.savePolicy", {
                defaultValue: "Save Policy",
              })}
            </Button>
          </div>
        )}
      </SettingsPanel>

      <SettingsPanel
        data-slot="room-soundboard-entrance-card"
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.soundboard.entrance.heading", {
              defaultValue: "Your Entrance Sound for This Room",
            })}
            description={t("roomSettings.soundboard.entrance.description", {
              defaultValue:
                "Choose a room-specific clip to play when you join this call, or follow your account default.",
            })}
          />
        )}
        action={(
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-slot="soundboard-entrance-clear-button"
            disabled={
              roomEntranceValue === null
              || loadingRoom
              || loadingAccount
              || !accountState
              || savingEntrance
            }
            onClick={() => {
              void handleRoomEntranceChange(null);
            }}
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            {t("roomSettings.soundboard.entrance.useDefault", {
              defaultValue: "Use Default",
            })}
          </Button>
        )}
      >
        {accountLoadError ? (
          <div
            role="alert"
            data-slot="room-soundboard-account-error"
            className="flex flex-wrap items-center justify-between gap-2 break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <span>
              {t("roomSettings.soundboard.entrance.accountLoadError", {
                defaultValue:
                  "Could not load your soundboard preferences: {{error}}",
                error: accountLoadError,
              })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loadingAccount}
              onClick={handleRetryAccountLoad}
            >
              {t("common.actions.retry", { defaultValue: "Retry" })}
            </Button>
          </div>
        ) : null}

        {entranceError ? (
          <div
            role="alert"
            className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            {entranceError}
          </div>
        ) : null}

        <SettingsControlRow
          htmlFor={entrancePickerId}
          title={(
            <span className="flex items-center gap-2">
              <Music2 className="h-4 w-4" aria-hidden="true" />
              {t("roomSettings.soundboard.entrance.pickerAria", {
                defaultValue: "Entrance sound for this room",
              })}
            </span>
          )}
          description={
            !effectivePolicy.allow_external_sounds
              ? t("roomSettings.soundboard.entrance.externalRestrictedHint", {
                  defaultValue:
                    "External sounds are disabled in this room. Only clips from this room or its parent Space are available.",
                })
              : undefined
          }
        >
          <SoundboardEntrancePicker
            id={entrancePickerId}
            ariaDescribedBy={
              !effectivePolicy.allow_external_sounds
                ? `${entrancePickerId}-description`
                : undefined
            }
            clientId={room.client_id}
            roomId={room.room_id}
            value={roomEntranceValue}
            options={entranceOptions}
            emptyOptionLabel={emptyRoomEntranceLabel}
            disabled={loadingRoom || loadingAccount || !accountState}
            saving={savingEntrance}
            showClearButton={false}
            dataSlot="room-soundboard-entrance-picker"
            ariaLabel={t("roomSettings.soundboard.entrance.pickerAria", {
              defaultValue: "Entrance sound for this room",
            })}
            onChange={handleRoomEntranceChange}
          />
        </SettingsControlRow>
      </SettingsPanel>

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.soundboard.packsHeading", {
              defaultValue: "Room Soundboard Packs",
            })}
            description={t("roomSettings.soundboard.packsDescription", {
              defaultValue:
                "Sounds uploaded here are available to everyone in this room's calls.",
            })}
          />
        )}
      >
        <SoundboardPackManager
          clientId={room.client_id}
          roomId={room.room_id}
          scope="room"
          isEncryptedRoom={roomState?.is_encrypted_room === true}
          packs={roomState?.packs ?? []}
          inheritedPacks={roomState?.parent_space_packs ?? []}
          canEdit={Boolean(roomState?.can_edit)}
          loading={loadingRoom}
          subscribedRefs={accountState?.subscribed_refs ?? []}
          onSubscribeToggle={handleSubscribeToggle}
          onCreatePack={async (displayName, attribution) => {
            await createRoomPack(
              room.client_id,
              room.room_id,
              displayName,
              null,
              null,
              attribution,
            );
          }}
          onUpdatePack={async (packKey, displayName, attribution) => {
            await updateRoomPack(
              room.client_id,
              room.room_id,
              packKey,
              displayName,
              null,
              null,
              attribution,
            );
          }}
          onDeletePack={async (packKey) => {
            await deleteRoomPack(room.client_id, room.room_id, packKey);
          }}
          onAddSound={async (packKey, payload: SoundboardUploadSubmitPayload) => {
            if (!payload.audioBytes) return;
            await addRoomSound(
              room.client_id,
              room.room_id,
              packKey,
              payload.shortcode,
              payload.body,
              payload.audioBytes,
              payload.emoji,
              payload.emojiUrl,
              payload.volume,
              payload.durationMs,
              payload.encryptAudio,
            );
          }}
          onUpdateSound={async (
            packKey,
            payload: SoundboardUploadSubmitPayload,
          ) => {
            await updateRoomSound(
              room.client_id,
              room.room_id,
              packKey,
              payload.shortcode,
              payload.body,
              payload.audioBytes,
              payload.emoji,
              payload.clearEmoji,
              payload.emojiUrl,
              payload.clearEmojiUrl,
              payload.volume,
              payload.durationMs,
              payload.encryptAudio,
            );
          }}
          onDeleteSound={async (packKey, shortcode) => {
            await deleteRoomSound(room.client_id, room.room_id, packKey, shortcode);
          }}
        />
      </SettingsPanel>
    </div>
  );
}
