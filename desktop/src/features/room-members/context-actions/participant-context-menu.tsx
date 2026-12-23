import { type KeyboardEvent, type ReactElement, type ReactNode, useRef } from "react";
import { Ban, Copy, HeadphoneOff, MessageCircle, MicOff, ScreenShare, ShieldCheck, Undo2, Video, Volume2, VolumeX } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  UserContextMenuContext,
  type RemoteCaptureAudioMenuContext,
  type VoiceParticipantMenuContext,
} from "@/components/user-context-menu";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Slider } from "@/components/ui/slider";
import { IgnoreUserDialog } from "@/features/ignored-users";
import { PowerLevelTagIcon } from "../components/power-level-tag-icon";
import {
  type ParticipantMenuTarget,
  useParticipantContextActions,
} from "./participant-context-actions";

export type { RemoteCaptureAudioMenuContext, VoiceParticipantMenuContext };

function VolumeSliderMenuItem({
  label,
  adjustLabel,
  volumePercent,
  disabled,
  icon,
  onVolumeChange,
}: {
  label: string;
  adjustLabel: string;
  volumePercent: number;
  disabled?: boolean;
  icon: ReactNode;
  onVolumeChange: (volumePercent: number) => void;
}) {
  const volumeItemRef = useRef<HTMLDivElement>(null);
  const focusVolumeSlider = () => {
    volumeItemRef.current
      ?.querySelector<HTMLElement>('[role="slider"]')
      ?.focus();
  };
  const handleVolumeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      focusVolumeSlider();
      return;
    }
    let nextVolume: number | null = null;
    if (event.key === "ArrowLeft") nextVolume = volumePercent - 1;
    if (event.key === "ArrowRight") nextVolume = volumePercent + 1;
    if (event.key === "Home") nextVolume = 0;
    if (event.key === "End") nextVolume = 100;
    if (nextVolume === null) return;
    event.preventDefault();
    event.stopPropagation();
    onVolumeChange(Math.min(100, Math.max(0, nextVolume)));
  };

  return (
    <ContextMenuItem
      ref={volumeItemRef}
      disabled={disabled}
      className="block px-2 py-1.5"
      aria-label={adjustLabel}
      onKeyDown={handleVolumeKeyDown}
      onSelect={(event) => event.preventDefault()}
    >
      <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        <span>{label}</span>
        <span className="ml-auto tabular-nums">{volumePercent}%</span>
      </div>
      <Slider
        aria-label={label}
        min={0}
        max={100}
        step={1}
        value={[volumePercent]}
        disabled={disabled}
        onValueChange={(values) => onVolumeChange(values[0] ?? volumePercent)}
      />
    </ContextMenuItem>
  );
}

function VoiceParticipantContextActions({
  voice,
}: {
  voice: VoiceParticipantMenuContext;
}) {
  const { t } = useTranslation();
  if (!voice.available) return null;

  if (voice.kind === "self") {
    return (
      <>
        <ContextMenuCheckboxItem
          checked={voice.muted}
          disabled={voice.disabled}
          onCheckedChange={(checked) => voice.setMuted(checked === true)}
        >
          <MicOff />
          {t("voice.participants.actions.mute", { defaultValue: "Mute" })}
        </ContextMenuCheckboxItem>
        <ContextMenuCheckboxItem
          checked={voice.deafened}
          disabled={voice.disabled}
          onCheckedChange={(checked) => voice.setDeafened(checked === true)}
        >
          <HeadphoneOff />
          {t("voice.participants.actions.deafen", { defaultValue: "Deafen" })}
        </ContextMenuCheckboxItem>
      </>
    );
  }

  const volumeLabel = t("voice.participants.volume", { defaultValue: "Volume" });
  const captureAudio = voice.captureAudio?.available ? voice.captureAudio : null;
  const captureVolumeLabel = t("voice.participants.streamVolume", {
    defaultValue: "Stream volume",
  });
  const captureAudioIcon = captureAudio?.sourceKind === "camera"
    ? <Video className="size-4" aria-hidden="true" />
    : <ScreenShare className="size-4" aria-hidden="true" />;

  return (
    <>
      <VolumeSliderMenuItem
        label={volumeLabel}
        adjustLabel={t("voice.participants.volumeAdjust", {
          defaultValue: "Volume, {{value}}%, press Enter to adjust",
          value: voice.volumePercent,
        })}
        volumePercent={voice.volumePercent}
        disabled={voice.disabled}
        icon={<Volume2 className="size-4" aria-hidden="true" />}
        onVolumeChange={voice.setVolumePercent}
      />
      {captureAudio ? (
        <VolumeSliderMenuItem
          label={captureVolumeLabel}
          adjustLabel={t("voice.participants.streamVolumeAdjust", {
            defaultValue: "Stream volume, {{value}}%, press Enter to adjust",
            value: captureAudio.volumePercent,
          })}
          volumePercent={captureAudio.volumePercent}
          disabled={voice.disabled}
          icon={captureAudioIcon}
          onVolumeChange={captureAudio.setVolumePercent}
        />
      ) : null}
      <ContextMenuCheckboxItem
        checked={voice.muted}
        disabled={voice.disabled}
        onCheckedChange={(checked) => voice.setMuted(checked === true)}
      >
        <VolumeX />
        {t("voice.participants.actions.mute", { defaultValue: "Mute" })}
      </ContextMenuCheckboxItem>
      {captureAudio ? (
        <ContextMenuCheckboxItem
          checked={captureAudio.muted}
          disabled={voice.disabled}
          onCheckedChange={(checked) => captureAudio.setMuted(checked === true)}
        >
          <VolumeX />
          {t("voice.participants.actions.muteStream", { defaultValue: "Mute stream" })}
        </ContextMenuCheckboxItem>
      ) : null}
      {voice.onSetSoundboardMuted ? (
        <ContextMenuCheckboxItem
          checked={voice.soundboardMuted === true}
          disabled={voice.disabled}
          onCheckedChange={(checked) => voice.onSetSoundboardMuted?.(checked === true)}
        >
          <VolumeX />
          {t("voice.participants.actions.muteSoundboard", {
            defaultValue: "Mute soundboard",
          })}
        </ContextMenuCheckboxItem>
      ) : null}
    </>
  );
}

function CommonParticipantContextActions({
  target,
  actions,
}: {
  target: ParticipantMenuTarget;
  actions: ReturnType<typeof useParticipantContextActions>;
}) {
  const { t } = useTranslation();
  const roleChange = target.roleChange;
  const assignableOptions = roleChange?.options.filter((option) => option.level !== null) ?? [];
  let directMessageLabel: string = t("timeline.members.actions.openDm", {
    defaultValue: "Open DM",
  });
  if (actions.directMessagePending) {
    directMessageLabel = t("timeline.members.status.openingDm", {
      defaultValue: "Opening DM…",
    });
  }
  let ignoreAction: ReactNode = null;
  if (actions.isOtherUser) {
    ignoreAction = actions.isIgnored ? (
      <ContextMenuItem
        disabled={actions.actionsDisabled}
        onSelect={() => void actions.unignore()}
      >
        <Undo2 />
        {t("ignoredUsers.actions.unignoreUser", { defaultValue: "Unignore user" })}
      </ContextMenuItem>
    ) : (
      <ContextMenuItem
        variant="destructive"
        disabled={actions.actionsDisabled}
        onSelect={() => actions.setIgnoreDialogOpen(true)}
      >
        <Ban />
        {t("ignoredUsers.actions.ignoreUser", { defaultValue: "Ignore user" })}
      </ContextMenuItem>
    );
  }

  return (
    <>
      {actions.isOtherUser ? (
        <ContextMenuItem
          disabled={actions.actionsDisabled}
          onSelect={() => void actions.openDirectMessage()}
        >
          <MessageCircle />
          {directMessageLabel}
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem onSelect={actions.copyUserMxid}>
        <Copy />
        {t("timeline.members.actions.copyUserMxid", { defaultValue: "Copy User MXID" })}
      </ContextMenuItem>
      {roleChange && assignableOptions.length > 0 ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuSub>
            <ContextMenuSubTrigger disabled={actions.actionsDisabled}>
              <ShieldCheck />
              {t("timeline.members.actions.changeRole", { defaultValue: "Change role" })}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="min-w-44">
              <ContextMenuRadioGroup value={String(roleChange.currentLevel)}>
                {assignableOptions.map((option) => {
                  const optionLevel = option.level!;
                  return (
                    <ContextMenuRadioItem
                      key={option.key}
                      value={String(optionLevel)}
                      disabled={actions.actionsDisabled || optionLevel === roleChange.currentLevel}
                      onSelect={() => void actions.requestRoleChange(option)}
                    >
                      <PowerLevelTagIcon
                        clientId={target.clientId}
                        tag={option}
                        showBuiltInFallback
                        className="size-4"
                      />
                      <span className="truncate">{option.name}</span>
                    </ContextMenuRadioItem>
                  );
                })}
              </ContextMenuRadioGroup>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </>
      ) : null}
      {actions.isOtherUser ? (
        <>
          <ContextMenuSeparator />
          {ignoreAction}
        </>
      ) : null}
    </>
  );
}

export function ParticipantContextMenu({
  children,
  target,
  voice,
}: {
  children: ReactElement;
  target: ParticipantMenuTarget;
  voice?: VoiceParticipantMenuContext;
}): ReactNode {
  return (
    <ContextMenu>
      <UserContextMenuContext.Provider value={null}>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      </UserContextMenuContext.Provider>
      <ParticipantMenuContents target={target} voice={voice} />
    </ContextMenu>
  );
}

export function ParticipantMenuContents({ target, voice }: {
  target: ParticipantMenuTarget;
  voice?: VoiceParticipantMenuContext;
}) {
  const { t } = useTranslation();
  const actions = useParticipantContextActions(target);
  const person = target.displayName || target.userId;
  return (
    <>
      <ContextMenuContent className="w-56">
        {voice?.available ? (
          <>
            <VoiceParticipantContextActions voice={voice} />
            <ContextMenuSeparator />
          </>
        ) : null}
        <CommonParticipantContextActions target={target} actions={actions} />
      </ContextMenuContent>
      <IgnoreUserDialog
        open={actions.ignoreDialogOpen}
        pending={actions.ignorePending}
        target={{ userId: target.userId, displayName: target.displayName }}
        onOpenChange={(open) => {
          if (!actions.ignorePending) actions.setIgnoreDialogOpen(open);
        }}
        onConfirm={() => void actions.confirmIgnore()}
      />
      <Dialog
        open={actions.pendingEqualPromotion !== null}
        onOpenChange={(open) => {
          if (!open && !actions.rolePending) actions.setPendingEqualPromotion(null);
        }}
      >
        <DialogContent className="w-[min(26rem,95vw)]">
          <DialogHeader>
            <DialogTitle>
              {t("roomPeople.promoteEqualTitle", {
                defaultValue: "Promote {{person}} to your level?",
                person,
              })}
            </DialogTitle>
            <DialogDescription>
              {t("roomPeople.promoteEqualWarning", {
                defaultValue:
                  "Giving {{person}} the {{role}} role matches your own power level. You will not be able to lower their role or remove them afterward.",
                person,
                role: actions.pendingEqualPromotion?.option.name ?? "",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" disabled={actions.rolePending}>
                {t("common.actions.cancel", { defaultValue: "Cancel" })}
              </Button>
            </DialogClose>
            <Button
              disabled={actions.rolePending}
              onClick={() => void actions.confirmEqualPromotion()}
            >
              {actions.rolePending
                ? t("common.actions.saving", { defaultValue: "Saving..." })
                : t("roomPeople.applyRole", { defaultValue: "Apply role" })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
