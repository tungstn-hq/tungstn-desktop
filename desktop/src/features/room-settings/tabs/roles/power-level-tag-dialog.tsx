import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { normalizeHexColor } from "@/components/ui/color-picker";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPanel } from "@/components/ui/status-panel";
import * as roomBridge from "@/core/bridge/rooms";
import { discardUploadGrant } from "@/core/platform/upload-files";
import type { PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput } from "@/core/types";
import { useUsernameViewerPolicy, validHex } from "@/features/profile";
import { ADMIN_POWER_LEVEL, MODERATOR_POWER_LEVEL } from "@/features/room-members";
import type { EmojiPickerSelection } from "@/shared/emoji-picker";
import {
  MAX_ROLE_ICON_UPLOAD_BYTES,
  isSupportedRasterImageFile,
  selectPortableEmoticonMxcUrl,
} from "@/shared/emoticons";
import { useEffectiveEmoticonPacks } from "@/shared/use-custom-emoji-entries";
import { PowerLevelTagColorField } from "./power-level-tag-color-field";
import { PowerLevelTagIconPicker } from "./power-level-tag-icon-picker";
import {
  RolePreviewStrip,
  applyRolePreviewCssVars,
  resolveRolePreviewColors,
} from "./power-level-tag-preview";

const MIN_POWER_LEVEL = -9007199254740991;
const MAX_POWER_LEVEL = 9007199254740991;
const MAX_QUICK_FILL_CHIPS = 4;
const NAME_COUNTER_THRESHOLD = 48;
const MAX_ROLE_NAME_LENGTH = 64;

export interface PowerLevelTagDialogProps {
  open: boolean;
  clientId: string;
  roomId: string;
  editingTag: PowerLevelTag | null;
  initialLevel?: number | null;
  existingLevels: readonly number[];
  suggestedLevels: readonly number[];
  chatBackgrounds?: readonly string[];
  resolveReturnFocus: () => HTMLElement | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (originalLevel: number | null, nextTag: PowerLevelTagInput) => Promise<void>;
}

interface PowerLevelTagDialogBodyProps
  extends Omit<PowerLevelTagDialogProps, "open" | "chatBackgrounds" | "resolveReturnFocus"> {
  chatBackgrounds: readonly string[];
  busyRef: MutableRefObject<boolean>;
}

function parseLevelInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_POWER_LEVEL || value > MAX_POWER_LEVEL) {
    return null;
  }
  return value;
}

function PowerLevelTagDialogBody({
  clientId,
  roomId,
  editingTag,
  initialLevel = null,
  existingLevels,
  suggestedLevels,
  chatBackgrounds,
  busyRef,
  onOpenChange,
  onSubmit,
}: PowerLevelTagDialogBodyProps) {
  const { t } = useTranslation();

  const nameId = useId();
  const levelId = useId();
  const levelErrorId = useId();

  const [name, setName] = useState(() => editingTag?.name ?? "");
  const [levelText, setLevelText] = useState(() => {
    const nextLevel = editingTag?.level ?? initialLevel;
    return nextLevel !== null && nextLevel !== undefined ? String(nextLevel) : "";
  });
  const [color, setColor] = useState(() => editingTag?.color ?? "");
  const [icon, setIcon] = useState<PowerLevelTagIcon | null>(() => editingTag?.icon ?? null);
  const [customEmojiShortcode, setCustomEmojiShortcode] = useState<string | null>(null);
  const [iconSource, setIconSource] = useState<"initial" | "emoji" | "upload">("initial");
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const previewRootRef = useRef<HTMLDivElement | null>(null);
  const committedColorRef = useRef<string | null>(
    validHex((editingTag?.color ?? "").trim()) ? (editingTag?.color ?? "").trim().toUpperCase() : null,
  );
  const chatBackgroundsRef = useRef<readonly string[]>(chatBackgrounds);
  const mountedRef = useRef(true);
  const uploadTokenRef = useRef(0);
  const uploadingRef = useRef(false);
  const savingRef = useRef(false);

  const { emojiEntries: loadedEmojiEntries } = useEffectiveEmoticonPacks({
    clientId,
    roomId,
    enabled: Boolean(clientId),
  });

  const selectableCustomEmojiEntries = useMemo(
    () => loadedEmojiEntries.filter((entry) => selectPortableEmoticonMxcUrl(entry.emoticon) !== null),
    [loadedEmojiEntries],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadTokenRef.current += 1;
      uploadingRef.current = false;
      savingRef.current = false;
      busyRef.current = false;
    };
  }, [busyRef]);

  useEffect(() => {
    uploadTokenRef.current += 1;
    uploadingRef.current = false;
    busyRef.current = savingRef.current;
    setUploading(false);

    setName(editingTag?.name ?? "");
    const nextLevel = editingTag?.level ?? initialLevel;
    setLevelText(nextLevel !== null && nextLevel !== undefined ? String(nextLevel) : "");
    const initialColor = editingTag?.color ?? "";
    setColor(initialColor);
    committedColorRef.current = validHex(initialColor.trim())
      ? initialColor.trim().toUpperCase()
      : null;
    setIcon(editingTag?.icon ?? null);
    setCustomEmojiShortcode(null);
    setIconSource("initial");
    setColorPickerOpen(false);
    setEmojiPickerOpen(false);
    setError(null);
  }, [busyRef, clientId, editingTag, initialLevel, roomId]);

  const parsedLevel = parseLevelInput(levelText);
  const invalidLevel = levelText.trim().length > 0 && parsedLevel === null;
  const duplicateLevel =
    parsedLevel !== null
    && existingLevels.some((existing) => existing === parsedLevel && existing !== editingTag?.level);
  const levelHasError = duplicateLevel || invalidLevel;

  const trimmedColor = color.trim();
  const validFullHex = validHex(trimmedColor) ? trimmedColor.toUpperCase() : null;
  const normalizedColor = trimmedColor.length > 0 ? normalizeHexColor(trimmedColor) : null;
  const invalidColor = trimmedColor.length > 0 && normalizedColor === null;
  const busy = saving || uploading;

  useLayoutEffect(() => {
    committedColorRef.current = validFullHex;
    chatBackgroundsRef.current = chatBackgrounds;
    busyRef.current = busy;
  }, [busy, busyRef, chatBackgrounds, validFullHex]);

  useEffect(() => {
    if (busy) {
      setColorPickerOpen(false);
      setEmojiPickerOpen(false);
    }
  }, [busy]);

  const matchedCustomEmoji = useMemo(() => {
    if (icon?.kind !== "image" || iconSource === "upload") return null;
    return (
      selectableCustomEmojiEntries.find(
        (entry) =>
          selectPortableEmoticonMxcUrl(entry.emoticon) === icon.mxc
          || entry.emoticon.url === icon.mxc
          || entry.emoticon.image?.url === icon.mxc
          || entry.emoticon.repair_url === icon.mxc,
      ) ?? null
    );
  }, [icon, iconSource, selectableCustomEmojiEntries]);

  const resolvedCustomEmojiShortcode =
    icon?.kind === "image" && iconSource !== "upload"
      ? (customEmojiShortcode ?? matchedCustomEmoji?.emoticon.shortcode ?? null)
      : null;

  const quickFillLevels = useMemo(() => {
    const taken = new Set(existingLevels.filter((level) => level !== editingTag?.level));
    const result: number[] = [];
    for (const suggested of suggestedLevels) {
      if (taken.has(suggested) || result.includes(suggested)) continue;
      result.push(suggested);
      if (result.length >= MAX_QUICK_FILL_CHIPS) break;
    }
    return result;
  }, [editingTag?.level, existingLevels, suggestedLevels]);

  const previewColors = useMemo(
    () => resolveRolePreviewColors(validFullHex, chatBackgrounds),
    [chatBackgrounds, validFullHex],
  );

  const contrastFooterNote = previewColors.adjustedForContrast
    ? t("roomSettings.roleNames.color.contrastNote", {
        defaultValue: "Chat usernames auto-adjust slightly for contrast.",
      })
    : undefined;

  const applyCommittedColor = useCallback((nextColor: string) => {
    const nextTrimmed = nextColor.trim();
    committedColorRef.current = validHex(nextTrimmed) ? nextTrimmed.toUpperCase() : null;
    setColor(nextColor);
    setError(null);
  }, []);

  const handleColorPreviewChange = useCallback((previewHex: string | null) => {
    const targetHex = previewHex ?? committedColorRef.current;
    applyRolePreviewCssVars(
      previewRootRef.current,
      targetHex,
      chatBackgroundsRef.current,
    );
  }, []);

  const handleColorPickerOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (busy && nextOpen) return;
      setColorPickerOpen(nextOpen);
      if (nextOpen) setEmojiPickerOpen(false);
    },
    [busy],
  );

  const handleEmojiPickerOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (busy && nextOpen) return;
      setEmojiPickerOpen(nextOpen);
      if (nextOpen) setColorPickerOpen(false);
    },
    [busy],
  );

  const handleEmojiSelect = useCallback(
    (_value: string, selection: EmojiPickerSelection) => {
      uploadTokenRef.current += 1;
      if (selection.kind === "native") {
        setIcon({ kind: "emoji", value: selection.value });
        setCustomEmojiShortcode(null);
        setIconSource("emoji");
        setEmojiPickerOpen(false);
        setError(null);
        return;
      }
      if (selection.mxcUrl) {
        setIcon({
          kind: "image",
          mxc: selection.mxcUrl,
          width: selection.entry?.emoticon.width ?? null,
          height: selection.entry?.emoticon.height ?? null,
          mimetype: selection.entry?.emoticon.mime ?? null,
        });
        setCustomEmojiShortcode(selection.shortcode);
        setIconSource("emoji");
        setEmojiPickerOpen(false);
        setError(null);
      }
    },
    [],
  );

  const handleClearIcon = useCallback(() => {
    uploadTokenRef.current += 1;
    setIcon(null);
    setCustomEmojiShortcode(null);
    setIconSource("initial");
    setError(null);
  }, []);

  async function handleFileSelect(file: File | null) {
    if (!file) return;
    if (!mountedRef.current || savingRef.current || uploadingRef.current) {
      discardUploadGrant(file);
      return;
    }
    if (file.size <= 0 || !isSupportedRasterImageFile(file)) {
      discardUploadGrant(file);
      setError(t("roomSettings.roleNames.errors.invalidIconType", {
        defaultValue: "Role icons must be PNG, JPEG, WebP, GIF, BMP, or TIFF images.",
      }));
      return;
    }
    if (file.size > MAX_ROLE_ICON_UPLOAD_BYTES) {
      discardUploadGrant(file);
      setError(t("roomSettings.roleNames.errors.iconTooLarge", {
        defaultValue: "Role icon images cannot exceed 8 MiB.",
      }));
      return;
    }
    const token = ++uploadTokenRef.current;
    uploadingRef.current = true;
    busyRef.current = true;
    setUploading(true);
    setError(null);
    try {
      const mimeType = file.type || "application/octet-stream";
      const mxc = await roomBridge.uploadPowerLevelTagIconFile(clientId, roomId, file);
      if (!mountedRef.current || uploadTokenRef.current !== token) return;
      setIcon({ kind: "image", mxc, width: null, height: null, mimetype: mimeType });
      setCustomEmojiShortcode(null);
      setIconSource("upload");
    } catch (cause) {
      discardUploadGrant(file);
      if (!mountedRef.current || uploadTokenRef.current !== token) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && uploadTokenRef.current === token) {
        uploadingRef.current = false;
        busyRef.current = savingRef.current;
        setUploading(false);
      }
    }
  }

  async function handleSave() {
    if (busy || savingRef.current || uploadingRef.current) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("roomSettings.roleNames.errors.emptyName", { defaultValue: "Enter a role name." }));
      return;
    }
    if (parsedLevel === null) {
      setError(t("roomSettings.roleNames.errors.invalidLevel", {
        defaultValue: "Enter a whole number power level.",
      }));
      return;
    }
    if (duplicateLevel) {
      setError(t("roomSettings.roleNames.errors.duplicateLevel", {
        defaultValue: "Level {{level}} already has a role name.",
        level: parsedLevel,
      }));
      return;
    }
    if (invalidColor) {
      setError(t("roomSettings.roleNames.errors.invalidColor", {
        defaultValue: "Enter a 6-digit hex color, such as #30A46C.",
      }));
      return;
    }

    savingRef.current = true;
    busyRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await onSubmit(editingTag?.level ?? null, {
        level: parsedLevel,
        name: trimmedName,
        color: normalizedColor,
        icon,
      });
      if (mountedRef.current) {
        onOpenChange(false);
      }
    } catch (cause) {
      if (mountedRef.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) {
        busyRef.current = uploadingRef.current;
        setSaving(false);
      }
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void handleSave();
  }

  function quickFillLabel(level: number): string {
    if (level === ADMIN_POWER_LEVEL) {
      return t("roomSettings.roleNames.quickFill.admin", {
        defaultValue: "{{level}} · Admin",
        level,
      });
    }
    if (level === MODERATOR_POWER_LEVEL) {
      return t("roomSettings.roleNames.quickFill.mod", {
        defaultValue: "{{level}} · Mod",
        level,
      });
    }
    if (level === 0) {
      return t("roomSettings.roleNames.quickFill.default", {
        defaultValue: "{{level}} · Default",
        level,
      });
    }
    return String(level);
  }

  const dialogTitle = editingTag
    ? t("roomSettings.roleNames.editTitle", { defaultValue: "Edit role" })
    : t("roomSettings.roleNames.addTitle", { defaultValue: "Add role" });

  let levelInlineError: string | null = null;
  if (duplicateLevel && parsedLevel !== null) {
    levelInlineError = t("roomSettings.roleNames.errors.duplicateLevel", {
      defaultValue: "Level {{level}} already has a role name.",
      level: parsedLevel,
    });
  } else if (invalidLevel) {
    levelInlineError = t("roomSettings.roleNames.errors.invalidLevel", {
      defaultValue: "Enter a whole number power level.",
    });
  }

  return (
    <>
      <DialogHeader className="mb-0 shrink-0 pb-0 pl-6 pr-12 pt-6">
        <DialogTitle className="text-xl font-semibold tracking-tight">
          {dialogTitle}
        </DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          {t("roomSettings.roleNames.dialogDescription", {
            defaultValue:
              "Customize how a power level appears in chat and the member list. Permissions stay unchanged.",
          })}
        </DialogDescription>
      </DialogHeader>

      <form onSubmit={handleFormSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <RolePreviewStrip
            ref={previewRootRef}
            clientId={clientId}
            name={name}
            color={validFullHex}
            icon={icon}
            chatBackgrounds={chatBackgrounds}
          />

          <div className="space-y-2.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={nameId}>
                    {t("roomSettings.roleNames.fields.name", { defaultValue: "Role name" })}
                  </Label>
                  {name.length >= NAME_COUNTER_THRESHOLD && (
                    <span
                      data-slot="role-name-counter"
                      className="text-xs text-muted-foreground tabular-nums"
                    >
                      {name.length}/{MAX_ROLE_NAME_LENGTH}
                    </span>
                  )}
                </div>
                <Input
                  id={nameId}
                  maxLength={MAX_ROLE_NAME_LENGTH}
                  disabled={busy}
                  value={name}
                  placeholder={t("roomSettings.roleNames.fields.namePlaceholder", {
                    defaultValue: "Helper",
                  })}
                  onChange={(event) => {
                    setName(event.currentTarget.value);
                    setError(null);
                  }}
                />
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor={levelId}>
                  {t("roomSettings.roleNames.fields.level", { defaultValue: "Power level" })}
                </Label>
                <Input
                  id={levelId}
                  type="number"
                  step={1}
                  inputMode="numeric"
                  disabled={busy}
                  aria-invalid={levelHasError}
                  aria-describedby={levelInlineError ? levelErrorId : undefined}
                  value={levelText}
                  className="font-mono tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                  onWheel={(event) => event.currentTarget.blur()}
                  onChange={(event) => {
                    setLevelText(event.currentTarget.value);
                    setError(null);
                  }}
                />
              </div>
            </div>

            {levelInlineError && (
              <p id={levelErrorId} role="alert" className="text-xs text-destructive">
                {levelInlineError}
              </p>
            )}

            {quickFillLevels.length > 0 && (
              <div
                data-slot="role-level-suggestions"
                className="flex flex-wrap items-center gap-1.5"
              >
                <span className="text-xs text-muted-foreground">
                  {t("roomSettings.roleNames.quickFill.label", { defaultValue: "Quick fill:" })}
                </span>
                {quickFillLevels.map((suggested) => {
                  const isCurrent = parsedLevel === suggested;
                  return (
                    <Button
                      key={suggested}
                      type="button"
                      size="xs"
                      variant={isCurrent ? "secondary" : "outline"}
                      disabled={busy}
                      aria-pressed={isCurrent}
                      data-slot="role-level-chip"
                      className="font-mono tabular-nums"
                      onClick={() => {
                        setLevelText(String(suggested));
                        setError(null);
                      }}
                    >
                      {quickFillLabel(suggested)}
                    </Button>
                  );
                })}
              </div>
            )}
          </div>

          <PowerLevelTagColorField
            color={color}
            validFullHex={validFullHex}
            invalidColor={invalidColor}
            busy={busy}
            pickerOpen={colorPickerOpen}
            contrastFooterNote={contrastFooterNote}
            onPickerOpenChange={handleColorPickerOpenChange}
            onColorChange={applyCommittedColor}
            onPreviewChange={handleColorPreviewChange}
          />

          <PowerLevelTagIconPicker
            clientId={clientId}
            icon={icon}
            customEmojiShortcode={resolvedCustomEmojiShortcode}
            selectableCustomEmojiEntries={selectableCustomEmojiEntries}
            emojiPickerOpen={emojiPickerOpen}
            onEmojiPickerOpenChange={handleEmojiPickerOpenChange}
            busy={busy}
            uploading={uploading}
            onEmojiSelect={handleEmojiSelect}
            onImageFileSelect={handleFileSelect}
            onClear={handleClearIcon}
            onPickerError={setError}
          />

          {error && (
            <StatusPanel variant="error" size="compact">
              {error}
            </StatusPanel>
          )}
        </div>

        <DialogFooter variant="separated" className="shrink-0">
          <DialogClose asChild>
            <Button type="button" variant="ghost" disabled={busy}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </DialogClose>
          <Button
            type="submit"
            disabled={busy || duplicateLevel || invalidLevel || invalidColor}
          >
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                {t("common.actions.saving", { defaultValue: "Saving..." })}
              </>
            ) : (
              t("common.actions.save", { defaultValue: "Save" })
            )}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

function PowerLevelTagDialogWithViewerBackgrounds(
  props: Omit<PowerLevelTagDialogBodyProps, "chatBackgrounds">,
) {
  const viewerPolicy = useUsernameViewerPolicy();
  return (
    <PowerLevelTagDialogBody
      {...props}
      chatBackgrounds={viewerPolicy.backgrounds.timeline}
    />
  );
}

export function PowerLevelTagDialog({
  open,
  chatBackgrounds,
  resolveReturnFocus,
  onOpenChange,
  ...bodyProps
}: PowerLevelTagDialogProps) {
  const busyRef = useRef(false);

  useEffect(() => {
    if (!open) busyRef.current = false;
  }, [open]);

  let dialogBody: ReactNode = null;
  if (open) {
    if (chatBackgrounds !== undefined) {
      dialogBody = (
        <PowerLevelTagDialogBody
          {...bodyProps}
          chatBackgrounds={chatBackgrounds}
          busyRef={busyRef}
          onOpenChange={onOpenChange}
        />
      );
    } else {
      dialogBody = (
        <PowerLevelTagDialogWithViewerBackgrounds
          {...bodyProps}
          busyRef={busyRef}
          onOpenChange={onOpenChange}
        />
      );
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busyRef.current) onOpenChange(next); }}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] max-w-md flex-col overflow-hidden p-0"
        onCloseAutoFocus={(event) => {
          const target = resolveReturnFocus();
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        {dialogBody}
      </DialogContent>
    </Dialog>
  );
}

export function DeletePowerLevelTagDialog({
  tag,
  pending,
  resolveReturnFocus,
  onOpenChange,
  onConfirm,
}: {
  tag: PowerLevelTag | null;
  pending: boolean;
  resolveReturnFocus: () => HTMLElement | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={tag !== null} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] max-w-md flex-col overflow-hidden p-0"
        onCloseAutoFocus={(event) => {
          const target = resolveReturnFocus();
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogHeader className="mb-0 shrink-0 pb-5 pl-6 pr-12 pt-6">
          <DialogTitle className="text-xl font-semibold tracking-tight">
            {t("roomSettings.roleNames.deleteTitle", {
              defaultValue: "Remove role name “{{name}}”?",
              name: tag?.name ?? "",
            })}
          </DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            {t("roomSettings.roleNames.deleteDescription", {
              defaultValue:
                "This removes only the label for level {{level}}. Members keep their current power level and permissions.",
              level: tag?.level ?? 0,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter variant="separated" className="shrink-0">
          <DialogClose asChild>
            <Button type="button" variant="ghost" disabled={pending}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={() => void onConfirm()}
          >
            {pending ? (
              <>
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                {t("common.actions.saving", { defaultValue: "Saving..." })}
              </>
            ) : (
              t("roomSettings.roleNames.deleteConfirm", { defaultValue: "Remove name" })
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
