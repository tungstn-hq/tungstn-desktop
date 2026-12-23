import type { TFunction } from "i18next";
import { Hash, LockOpen, Network, Volume2, type LucideIcon } from "lucide-react";
import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ChoiceCardButton } from "@/components/ui/choice-card-button";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { RoomType, RoomVisibility } from "@/core/types";
import { RoomType as RoomTypeValue } from "@/core/types";
import { cn } from "@/lib/utils";
import {
  CREATE_OPTIONS,
  canEnableE2eeForCreate,
  parseMatrixAddress,
  type VisibilityOption,
} from "./add-room-dialog.model";

export interface CreateFieldErrorMessages {
  name?: string;
  alias?: string;
}

export interface CreateRoomViewHandle {
  focusField: (field: "name" | "alias") => void;
}

interface CreateRoomViewProps {
  roomType: RoomType;
  visibility: RoomVisibility;
  enableE2ee: boolean;
  name: string;
  topic: string;
  roomAliasName: string;
  roomAliasServerName: string | null;
  visibleVisibilityOptions: readonly VisibilityOption[];
  fieldErrors: CreateFieldErrorMessages;
  isSubmitting: boolean;
  autoFocusInput: boolean;
  onRoomTypeChange: (nextType: RoomType) => void;
  onVisibilityChange: (value: RoomVisibility) => void;
  onEnableE2eeChange: (value: boolean) => void;
  onNameChange: (value: string) => void;
  onTopicChange: (value: string) => void;
  onRoomAliasNameChange: (value: string) => void;
  onSubmit: () => void;
}

function getRoomTypeInputIcon(roomType: RoomType): LucideIcon {
  if (roomType === RoomTypeValue.VoipRoom) return Volume2;
  if (roomType === RoomTypeValue.Space) return Network;
  return Hash;
}

function getScrollBehavior(): ScrollBehavior {
  if (
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return "auto";
  }
  return "smooth";
}

function getCreateOptionCopy(
  t: TFunction,
  roomType: RoomType,
): { label: string; description: string } {
  if (roomType === RoomTypeValue.VoipRoom) {
    return {
      label: t("roomList.addRoom.options.type.voiceChat.label", { defaultValue: "Voice Chat" }),
      description: t("roomList.addRoom.options.type.voiceChat.description", {
        defaultValue: "Dedicated room for voice calls.",
      }),
    };
  }
  if (roomType === RoomTypeValue.Space) {
    return {
      label: t("roomList.addRoom.options.type.space.label", { defaultValue: "Space" }),
      description: t("roomList.addRoom.options.type.space.description", {
        defaultValue: "Group related text and voice rooms together.",
      }),
    };
  }
  return {
    label: t("roomList.addRoom.options.type.textChat.label", { defaultValue: "Text Chat" }),
    description: t("roomList.addRoom.options.type.textChat.description", {
      defaultValue: "Messages, files, and persistent history.",
    }),
  };
}

function getVisibilityOptionCopy(
  t: TFunction,
  visibility: RoomVisibility,
): { label: string; description: string } {
  if (visibility === "Restricted") {
    return {
      label: t("roomList.addRoom.options.visibility.restricted.label", { defaultValue: "Restricted" }),
      description: t("roomList.addRoom.options.visibility.restricted.description", {
        defaultValue: "Members of this parent space can join.",
      }),
    };
  }
  if (visibility === "Public") {
    return {
      label: t("roomList.addRoom.options.visibility.public.label", { defaultValue: "Public" }),
      description: t("roomList.addRoom.options.visibility.public.description", {
        defaultValue: "Listed in the public directory.",
      }),
    };
  }
  return {
    label: t("roomList.addRoom.options.visibility.private.label", { defaultValue: "Private" }),
    description: t("roomList.addRoom.options.visibility.private.description", {
      defaultValue: "Invite-only and hidden from the public directory.",
    }),
  };
}

export const CreateRoomView = forwardRef<CreateRoomViewHandle, CreateRoomViewProps>(
  function CreateRoomView(
    {
      roomType,
      visibility,
      enableE2ee,
      name,
      topic,
      roomAliasName,
      roomAliasServerName,
      visibleVisibilityOptions,
      fieldErrors,
      isSubmitting,
      autoFocusInput,
      onRoomTypeChange,
      onVisibilityChange,
      onEnableE2eeChange,
      onNameChange,
      onTopicChange,
      onRoomAliasNameChange,
      onSubmit,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const baseId = useId();
    const typeLabelId = `${baseId}-type-label`;
    const nameInputId = `${baseId}-name`;
    const nameErrorId = `${baseId}-name-error`;
    const topicInputId = `${baseId}-topic`;
    const visibilityLabelId = `${baseId}-visibility-label`;
    const aliasInputId = `${baseId}-alias`;
    const aliasHelpId = `${baseId}-alias-help`;
    const aliasErrorId = `${baseId}-alias-error`;
    const e2eeSwitchId = `${baseId}-e2ee`;
    const e2eeDescriptionId = `${baseId}-e2ee-description`;

    const typeRefs = useRef<Partial<Record<RoomType, HTMLButtonElement | null>>>({});
    const visibilityRefs = useRef<Partial<Record<RoomVisibility, HTMLButtonElement | null>>>({});
    const nameSectionRef = useRef<HTMLDivElement | null>(null);
    const nameInputRef = useRef<HTMLInputElement | null>(null);
    const aliasSectionRef = useRef<HTMLDivElement | null>(null);
    const aliasInputRef = useRef<HTMLInputElement | null>(null);
    const previousVisibilityRef = useRef<RoomVisibility>(visibility);

    useImperativeHandle(
      ref,
      () => ({
        focusField(field) {
          const section = field === "name" ? nameSectionRef.current : aliasSectionRef.current;
          const input = field === "name" ? nameInputRef.current : aliasInputRef.current;
          section?.scrollIntoView?.({
            block: "nearest",
            behavior: getScrollBehavior(),
          });
          input?.focus({ preventScroll: true });
        },
      }),
      [],
    );

    useEffect(() => {
      const previousVisibility = previousVisibilityRef.current;
      previousVisibilityRef.current = visibility;
      if (previousVisibility === "Public" || visibility !== "Public") return;

      const frameId = window.requestAnimationFrame(() => {
        aliasSectionRef.current?.scrollIntoView?.({
          block: "nearest",
          behavior: getScrollBehavior(),
        });
      });

      return () => {
        window.cancelAnimationFrame(frameId);
      };
    }, [visibility]);

    const isSpace = roomType === RoomTypeValue.Space;
    const canEnableE2ee = canEnableE2eeForCreate(roomType, visibility);
    const NameIcon = getRoomTypeInputIcon(roomType);
    const selectedCreateCopy = getCreateOptionCopy(t, roomType);
    const selectedVisibilityOption = visibleVisibilityOptions.find((option) => option.value === visibility)
      ?? visibleVisibilityOptions[0];
    const selectedVisibilityCopy = selectedVisibilityOption
      ? getVisibilityOptionCopy(t, selectedVisibilityOption.value)
      : null;

    let topicPlaceholder: string = t("roomList.addRoom.placeholders.topic", {
      defaultValue: "Optional topic",
    });
    if (roomType === RoomTypeValue.VoipRoom) {
      topicPlaceholder = t("roomList.addRoom.placeholders.voiceTopic", {
        defaultValue: "What is this voice room for?",
      });
    } else if (roomType === RoomTypeValue.Space) {
      topicPlaceholder = t("roomList.addRoom.placeholders.spaceTopic", {
        defaultValue: "Optional space summary",
      });
    }

    const nameLabel = isSpace
      ? t("roomList.addRoom.fields.spaceName", { defaultValue: "Space Name" })
      : t("roomList.addRoom.fields.channelName", { defaultValue: "Room Name" });
    const namePlaceholder = isSpace
      ? t("roomList.addRoom.placeholders.spaceName", { defaultValue: "Community" })
      : t("roomList.addRoom.placeholders.channelName", { defaultValue: "General" });
    const aliasLabel = isSpace
      ? t("roomList.addRoom.fields.spaceAddress", { defaultValue: "Space address" })
      : t("roomList.addRoom.fields.roomAddress", { defaultValue: "Room address" });
    const aliasPlaceholder = isSpace
      ? t("roomList.addRoom.placeholders.spaceAddress", { defaultValue: "my-space" })
      : t("roomList.addRoom.placeholders.roomAddress", { defaultValue: "my-room" });
    const aliasDescription = isSpace
      ? t("roomList.addRoom.fields.spaceAddressDescription", {
        defaultValue: "Public directory address for this space.",
      })
      : t("roomList.addRoom.fields.roomAddressDescription", {
        defaultValue: "Public directory address for this room.",
      });

    const handleFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter" && !isSubmitting) {
        event.preventDefault();
        onSubmit();
      }
    };

    const handleTypeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (currentIndex + 1) % CREATE_OPTIONS.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex = (currentIndex - 1 + CREATE_OPTIONS.length) % CREATE_OPTIONS.length;
      }
      if (nextIndex === null) return;
      event.preventDefault();
      const nextOption = CREATE_OPTIONS[nextIndex];
      if (!nextOption) return;
      onRoomTypeChange(nextOption.type);
      typeRefs.current[nextOption.type]?.focus();
    };

    const handleVisibilityKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (currentIndex + 1) % visibleVisibilityOptions.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex = (currentIndex - 1 + visibleVisibilityOptions.length) % visibleVisibilityOptions.length;
      }
      if (nextIndex === null) return;
      event.preventDefault();
      const nextOption = visibleVisibilityOptions[nextIndex];
      if (!nextOption) return;
      onVisibilityChange(nextOption.value);
      visibilityRefs.current[nextOption.value]?.focus();
    };

    return (
      <div className="space-y-4">
        <div className="space-y-2">
          <div
            id={typeLabelId}
            className="text-sm font-medium leading-none text-foreground"
          >
            {t("roomList.addRoom.fields.channelType", { defaultValue: "Type" })}
          </div>

          <div
            role="radiogroup"
            aria-labelledby={typeLabelId}
            className="grid grid-cols-3 gap-2"
          >
            {CREATE_OPTIONS.map((option, index) => {
              const Icon = option.icon;
              const checked = roomType === option.type;
              const optionCopy = getCreateOptionCopy(t, option.type);
              return (
                <ChoiceCardButton
                  key={option.type}
                  ref={(node) => {
                    typeRefs.current[option.type] = node;
                  }}
                  role="radio"
                  aria-checked={checked}
                  aria-pressed={undefined}
                  tabIndex={checked ? 0 : -1}
                  selected={checked}
                  disabled={isSubmitting}
                  className="min-w-0 flex-row items-center gap-2.5 rounded-xl px-3 py-2.5 data-[selected=false]:border-border/70 data-[selected=false]:bg-background/40"
                  onClick={() => onRoomTypeChange(option.type)}
                  onKeyDown={(event) => handleTypeKeyDown(event, index)}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-7 shrink-0 items-center justify-center rounded-lg",
                      checked
                        ? "bg-primary/15 text-primary"
                        : "bg-accent text-muted-foreground",
                    )}
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                    {optionCopy.label}
                  </span>
                </ChoiceCardButton>
              );
            })}
          </div>

          <p className="text-xs leading-relaxed text-muted-foreground">
            {selectedCreateCopy.description}
          </p>
        </div>

        <div className="space-y-4">
          <div ref={nameSectionRef} className="flex flex-col gap-2">
            <Label htmlFor={nameInputId}>
              {nameLabel}
            </Label>
            <InputGroup className="h-9 bg-input/30 shadow-sm">
              <InputGroupAddon align="inline-start" className="pl-3">
                <NameIcon aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                ref={nameInputRef}
                id={nameInputId}
                autoFocus={autoFocusInput}
                disabled={isSubmitting}
                value={name}
                aria-invalid={fieldErrors.name ? true : undefined}
                aria-describedby={fieldErrors.name ? nameErrorId : undefined}
                onChange={(event) => onNameChange(event.target.value)}
                onKeyDown={handleFieldKeyDown}
                className="select-text"
                placeholder={namePlaceholder}
              />
            </InputGroup>
            {fieldErrors.name && (
              <p id={nameErrorId} role="alert" className="text-xs leading-relaxed text-destructive">
                {fieldErrors.name}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-2">
              <Label htmlFor={topicInputId}>
                {t("roomList.addRoom.fields.topic", { defaultValue: "Topic" })}
              </Label>
              <span className="text-xs text-muted-foreground">
                {t("roomList.addRoom.fields.optional", { defaultValue: "Optional" })}
              </span>
            </div>
            <Input
              id={topicInputId}
              disabled={isSubmitting}
              value={topic}
              onChange={(event) => onTopicChange(event.target.value)}
              onKeyDown={handleFieldKeyDown}
              className="select-text"
              placeholder={topicPlaceholder}
            />
          </div>
        </div>

        <section className="space-y-3.5 border-t border-border/70 pt-4">
          <div className="space-y-2">
            <div
              id={visibilityLabelId}
              className="text-sm font-medium leading-none text-foreground"
            >
              {t("roomList.addRoom.access.title", { defaultValue: "Privacy & Access" })}
            </div>

            <div
              role="radiogroup"
              aria-labelledby={visibilityLabelId}
              className={cn(
                "grid w-full items-center gap-1 rounded-xl bg-muted/60 p-1",
                visibleVisibilityOptions.length === 3 ? "grid-cols-3" : "grid-cols-2",
              )}
            >
              {visibleVisibilityOptions.map((option, index) => {
                const Icon = option.icon;
                const selected = visibility === option.value;
                const optionCopy = getVisibilityOptionCopy(t, option.value);
                return (
                  <Button
                    key={option.value}
                    ref={(node) => {
                      visibilityRefs.current[option.value] = node;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    size="sm"
                    variant={selected ? "secondary" : "ghost"}
                    disabled={isSubmitting}
                    className={cn(
                      "h-8 w-full min-w-0 rounded-lg px-3 text-xs",
                      selected && "ring-1 ring-border",
                    )}
                    onClick={() => onVisibilityChange(option.value)}
                    onKeyDown={(event) => handleVisibilityKeyDown(event, index)}
                  >
                    <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                    <span className="truncate">{optionCopy.label}</span>
                  </Button>
                );
              })}
            </div>

            {selectedVisibilityCopy && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {selectedVisibilityCopy.description}
              </p>
            )}
          </div>

          {visibility === "Public" && (
            <div ref={aliasSectionRef} className="flex flex-col gap-2">
              <Label htmlFor={aliasInputId}>
                {aliasLabel}
              </Label>
              <InputGroup className="h-9 bg-input/30 shadow-sm">
                <InputGroupAddon align="inline-start" className="pl-3 pr-0">
                  <InputGroupText>#</InputGroupText>
                </InputGroupAddon>
                <InputGroupInput
                  ref={aliasInputRef}
                  id={aliasInputId}
                  disabled={isSubmitting}
                  value={roomAliasName}
                  aria-invalid={fieldErrors.alias ? true : undefined}
                  aria-describedby={fieldErrors.alias ? aliasErrorId : aliasHelpId}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(event) => onRoomAliasNameChange(parseMatrixAddress(event.target.value).localPart)}
                  onKeyDown={handleFieldKeyDown}
                  className="select-text px-1"
                  placeholder={aliasPlaceholder}
                />
                {roomAliasServerName && (
                  <InputGroupAddon align="inline-end" className="pl-0 pr-3">
                    <InputGroupText>:{roomAliasServerName}</InputGroupText>
                  </InputGroupAddon>
                )}
              </InputGroup>
              {fieldErrors.alias ? (
                <p id={aliasErrorId} role="alert" className="text-xs leading-relaxed text-destructive">
                  {fieldErrors.alias}
                </p>
              ) : (
                <p id={aliasHelpId} className="text-xs leading-relaxed text-muted-foreground">
                  {aliasDescription}
                </p>
              )}
            </div>
          )}

          {!isSpace && canEnableE2ee && (
            <div className="flex min-w-0 items-start justify-between gap-4 border-t border-border/55 pt-3.5">
              <div className="min-w-0 flex-1 space-y-1">
                <label
                  htmlFor={e2eeSwitchId}
                  className={cn(
                    "block text-sm font-medium",
                    isSubmitting ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer text-foreground",
                  )}
                >
                  {t("roomList.addRoom.encryption.title", { defaultValue: "Enable Encryption" })}
                </label>
                <p id={e2eeDescriptionId} className="text-xs leading-relaxed text-muted-foreground">
                  {t("roomList.addRoom.encryption.description", {
                    defaultValue: "Recommended for private rooms. Can't be disabled later.",
                  })}
                </p>
              </div>
              <Switch
                id={e2eeSwitchId}
                aria-describedby={e2eeDescriptionId}
                className="mt-0.5"
                checked={enableE2ee}
                disabled={isSubmitting}
                onCheckedChange={onEnableE2eeChange}
              />
            </div>
          )}

          {!isSpace && !canEnableE2ee && (
            <div className="flex items-center gap-2 border-t border-border/55 pt-3 text-xs text-muted-foreground">
              <LockOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t("roomList.addRoom.encryption.publicDisabled", {
                  defaultValue: "Public rooms aren't end-to-end encrypted.",
                })}
              </span>
            </div>
          )}
        </section>
      </div>
    );
  },
);
