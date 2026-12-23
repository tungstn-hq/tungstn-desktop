import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import {
  Info,
  Loader2,
  Lock,
  Play,
  Scissors,
  Smile,
  Square,
  Upload,
  Volume2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import type { SoundboardItem } from "@/core/types";
import { cn } from "@/lib/utils";
import {
  FloatingEmojiPickerPopover,
  type EmojiPickerSelection,
} from "@/shared/emoji-picker";
import {
  selectPortableEmoticonMxcUrl,
  selectPreferredEmoticonUrl,
  type EffectiveEmoticonEntry,
} from "@/shared/emoticons";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import { useEffectiveEmoticonPacks } from "@/shared/use-custom-emoji-entries";
import {
  MAX_AUDIO_INPUT_FILE_BYTES,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_DURATION_SEC,
  MIN_TRIM_WINDOW_SEC,
  SOUNDBOARD_SHORTCODE_PATTERN,
  SOUNDBOARD_UPLOAD_ACCEPT,
  TRIM_WINDOW_MAX_SEC,
  displayNameFromFilename,
  encodeTrimmedAudioToWavWithinBudget,
  extractWaveformPeaks,
  sliceAndNormalizeAudioBuffer,
  slugifySoundboardShortcode,
} from "../audio/waveform-trimmer";

const QUICK_SOUND_EMOJIS = [
  "🔊",
  "🎉",
  "🔥",
  "😂",
  "👏",
  "🎺",
  "🥁",
  "💀",
  "✨",
  "🚀",
];

export const SOUNDBOARD_PRIVACY_DISCLOSURE_DEFAULT =
  "Soundboard clips are stored as authenticated Matrix media (like custom emoji) so they work across calls; in-call triggers are end-to-end encrypted. Do not upload private recordings.";

export const SOUNDBOARD_PRIVACY_DISCLOSURE_ENCRYPTED =
  "Encrypted audio clips are encrypted with Matrix attachment keys for this room only, decrypted in memory on playback, and cannot be subscribed to or played in other rooms.";

export interface SoundboardUploadSubmitPayload {
  shortcode: string;
  body: string;
  audioBytes: number[] | null;
  emoji: string | null;
  clearEmoji: boolean;
  emojiUrl: string | null;
  clearEmojiUrl: boolean;
  volume: number;
  durationMs: number | null;
  encryptAudio: boolean | null;
}

export interface SoundboardUploadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "create" | "edit";
  scope?: "personal" | "room" | "space";
  isEncryptedRoom?: boolean;
  clientId?: string;
  roomId?: string | null;
  customEmojiEntries?: readonly EffectiveEmoticonEntry[];
  packName?: string | null;
  existingShortcodes?: readonly string[];
  initialItem?: SoundboardItem | null;
  onSubmit: (payload: SoundboardUploadSubmitPayload) => Promise<void>;
}

interface LoadedAudioFile {
  name: string;
  rawBytes: Uint8Array | null;
  originalByteLength: number;
  decoded: AudioBuffer;
  peaks: number[];
  durationSec: number;
}

function createBrowserAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (typeof Ctor !== "function") return null;
  return new Ctor();
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function formatSeconds(sec: number): string {
  return `${Math.max(0, sec).toFixed(2)}s`;
}

export function SoundboardUploadDialog({
  open,
  onOpenChange,
  mode,
  scope = "personal",
  isEncryptedRoom = false,
  clientId,
  roomId = null,
  customEmojiEntries,
  packName,
  existingShortcodes = [],
  initialItem = null,
  onSubmit,
}: SoundboardUploadDialogProps) {
  const { t } = useTranslation();
  const displayNameId = useId();
  const shortcodeId = useId();
  const emojiId = useId();
  const normalizeSwitchId = useId();
  const encryptAudioSwitchId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewContextRef = useRef<AudioContext | null>(null);
  const previewSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const decodeRequestIdRef = useRef(0);
  const shortcodeManuallyEditedRef = useRef(false);

  const [body, setBody] = useState("");
  const [shortcode, setShortcode] = useState("");
  const [shortcodeManuallyEdited, setShortcodeManuallyEdited] = useState(false);
  const [emoji, setEmoji] = useState("");
  const [emojiUrl, setEmojiUrl] = useState<string | null>(null);
  const [customEmojiShortcode, setCustomEmojiShortcode] = useState<string | null>(null);
  const [customEmojiPreviewSource, setCustomEmojiPreviewSource] = useState<string | null>(null);
  const [volumePercent, setVolumePercent] = useState(100);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);

  const { emojiEntries: loadedEmojiEntries } = useEffectiveEmoticonPacks({
    clientId,
    roomId,
    enabled: open && customEmojiEntries === undefined && Boolean(clientId),
  });
  const selectableCustomEmojiEntries = useMemo(() => {
    const source = customEmojiEntries ?? loadedEmojiEntries;
    return source.filter((entry) => selectPortableEmoticonMxcUrl(entry.emoticon) !== null);
  }, [customEmojiEntries, loadedEmojiEntries]);

  const [loadedAudio, setLoadedAudio] = useState<LoadedAudioFile | null>(null);
  const [decoding, setDecoding] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [trimmerOpen, setTrimmerOpen] = useState(false);
  const [trimStartSec, setTrimStartSec] = useState(0);
  const [trimEndSec, setTrimEndSec] = useState(0);
  const [normalizeLoudness, setNormalizeLoudness] = useState(false);
  const [encryptAudio, setEncryptAudio] = useState(false);
  const [previewPlaying, setPreviewPlaying] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stopLocalPreview = useCallback(() => {
    const source = previewSourceRef.current;
    previewSourceRef.current = null;
    if (source) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Already stopped
      }
      try {
        source.disconnect();
      } catch {
        // Already disconnected
      }
    }
    const ctx = previewContextRef.current;
    previewContextRef.current = null;
    if (ctx) {
      void ctx.close().catch(() => undefined);
    }
    setPreviewPlaying(false);
  }, []);

  useEffect(() => {
    decodeRequestIdRef.current += 1;
    if (!open) {
      stopLocalPreview();
      setShowEmojiPicker(false);
      return;
    }

    setError(null);
    setDecoding(false);
    setSubmitting(false);
    setDragActive(false);
    setShowEmojiPicker(false);
    setLoadedAudio(null);
    setTrimmerOpen(false);
    setTrimStartSec(0);
    setTrimEndSec(0);
    setNormalizeLoudness(false);

    if (mode === "edit" && initialItem) {
      shortcodeManuallyEditedRef.current = true;
      setShortcodeManuallyEdited(true);
      setBody(initialItem.body ?? initialItem.shortcode);
      setShortcode(initialItem.shortcode);
      setEmoji(initialItem.emoji ?? "");
      setEmojiUrl(initialItem.emoji_url ?? null);
      setCustomEmojiShortcode(null);
      setCustomEmojiPreviewSource(null);
      const initialVol =
        typeof initialItem.volume === "number" && Number.isFinite(initialItem.volume)
          ? Math.round(Math.min(1, Math.max(0, initialItem.volume)) * 100)
          : 100;
      setVolumePercent(initialVol);
      setEncryptAudio(initialItem.has_encrypted_file === true);
    } else {
      shortcodeManuallyEditedRef.current = false;
      setShortcodeManuallyEdited(false);
      setBody("");
      setShortcode("");
      setEmoji("");
      setEmojiUrl(null);
      setCustomEmojiShortcode(null);
      setCustomEmojiPreviewSource(null);
      setVolumePercent(100);
      setEncryptAudio(false);
    }
  }, [open, mode, initialItem, stopLocalPreview]);

  useEffect(
    () => () => {
      decodeRequestIdRef.current += 1;
      stopLocalPreview();
    },
    [stopLocalPreview],
  );

  const handleLoadAudioFile = useCallback(
    async (file: File | null) => {
      if (!file) return;
      const requestId = decodeRequestIdRef.current + 1;
      decodeRequestIdRef.current = requestId;
      stopLocalPreview();
      setError(null);

      if (file.size === 0) {
        setLoadedAudio(null);
        setError(
          t("soundboard.upload.errors.emptyAudio", {
            defaultValue: "The selected audio file contains no playable audio.",
          }),
        );
        return;
      }

      if (file.size > MAX_AUDIO_INPUT_FILE_BYTES) {
        setLoadedAudio(null);
        setError(
          t("soundboard.upload.errors.inputTooLarge", {
            defaultValue:
              "Audio file exceeds the 16 MiB maximum input size.",
          }),
        );
        return;
      }

      setDecoding(true);

      let decodeCtx: AudioContext | null = null;
      try {
        const arrayBuffer = await file.arrayBuffer();
        if (decodeRequestIdRef.current !== requestId) return;
        const originalByteLength = arrayBuffer.byteLength;
        const candidateRawBytes =
          originalByteLength <= MAX_UPLOAD_BYTES
            ? new Uint8Array(arrayBuffer)
            : null;
        // MP4/M4A containers cannot be safely bounded on receive without full AAC
        // bitstream decoding; transparently re-encode locally selected `.m4a`/`.mp4`
        // files to bounded WAV/Opus instead of uploading raw `ftyp` bytes.
        const isIsoBmffMp4 =
          candidateRawBytes !== null
          && candidateRawBytes.byteLength >= 8
          && candidateRawBytes[4] === 0x66
          && candidateRawBytes[5] === 0x74
          && candidateRawBytes[6] === 0x79
          && candidateRawBytes[7] === 0x70;
        const rawBytes = isIsoBmffMp4 ? null : candidateRawBytes;
        decodeCtx = createBrowserAudioContext();
        if (!decodeCtx) {
          throw new Error(
            t("soundboard.upload.errors.audioContextUnavailable", {
              defaultValue: "Web Audio decoding is unavailable in this environment.",
            }),
          );
        }

        const decoded = await decodeCtx.decodeAudioData(
          rawBytes ? arrayBuffer.slice(0) : arrayBuffer,
        );
        if (decodeRequestIdRef.current !== requestId) return;
        const durationSec =
          decoded.duration > 0
            ? decoded.duration
            : decoded.length / Math.max(1, decoded.sampleRate);
        if (!Number.isFinite(durationSec) || durationSec <= 0) {
          throw new Error(
            t("soundboard.upload.errors.emptyAudio", {
              defaultValue: "The selected audio file contains no playable audio.",
            }),
          );
        }

        const peaks = extractWaveformPeaks(decoded, 64);
        const requiresTrim = durationSec > MAX_UPLOAD_DURATION_SEC;
        const initialEnd = requiresTrim
          ? Math.min(durationSec, TRIM_WINDOW_MAX_SEC)
          : durationSec;

        setLoadedAudio({
          name: file.name,
          rawBytes,
          originalByteLength,
          decoded,
          peaks,
          durationSec,
        });
        setTrimStartSec(0);
        setTrimEndSec(initialEnd);
        setTrimmerOpen(requiresTrim);

        if (mode === "create") {
          setBody((prev) =>
            prev.trim().length === 0 ? displayNameFromFilename(file.name) : prev,
          );
          if (!shortcodeManuallyEditedRef.current) {
            setShortcode(slugifySoundboardShortcode(file.name));
          }
        }
      } catch (decodeError) {
        if (decodeRequestIdRef.current !== requestId) return;
        setLoadedAudio(null);
        setError(
          decodeError instanceof Error
            ? decodeError.message
            : t("soundboard.upload.errors.decodeFailed", {
                defaultValue: "Could not decode this audio file.",
              }),
        );
      } finally {
        if (decodeCtx) {
          void decodeCtx.close().catch(() => undefined);
        }
        if (decodeRequestIdRef.current === requestId) {
          setDecoding(false);
        }
      }
    },
    [mode, stopLocalPreview, t],
  );

  const handleTrimRangeChange = useCallback(
    (values: number[]) => {
      if (!loadedAudio) return;
      const total = loadedAudio.durationSec;
      const minSpan = Math.min(MIN_TRIM_WINDOW_SEC, total);
      const rawStart = values[0] ?? trimStartSec;
      const rawEnd = values[1] ?? trimEndSec;

      let nextStart = Math.max(0, Math.min(total - minSpan, rawStart));
      let nextEnd = Math.max(nextStart + minSpan, Math.min(total, rawEnd));

      if (nextEnd - nextStart > TRIM_WINDOW_MAX_SEC) {
        const startMoved = Math.abs(rawStart - trimStartSec) >= Math.abs(rawEnd - trimEndSec);
        if (startMoved) {
          nextEnd = Math.min(total, nextStart + TRIM_WINDOW_MAX_SEC);
          nextStart = Math.max(0, nextEnd - TRIM_WINDOW_MAX_SEC);
        } else {
          nextStart = Math.max(0, nextEnd - TRIM_WINDOW_MAX_SEC);
          nextEnd = Math.min(total, nextStart + TRIM_WINDOW_MAX_SEC);
        }
      }

      setTrimStartSec(nextStart);
      setTrimEndSec(nextEnd);
    },
    [loadedAudio, trimEndSec, trimStartSec],
  );

  const isAudioTrimmed = useMemo(() => {
    if (!loadedAudio) return false;
    return (
      loadedAudio.durationSec > MAX_UPLOAD_DURATION_SEC
      || trimStartSec > 0.01
      || trimEndSec < loadedAudio.durationSec - 0.01
    );
  }, [loadedAudio, trimEndSec, trimStartSec]);

  const needsReencode = useMemo(() => {
    if (!loadedAudio) return false;
    return (
      isAudioTrimmed
      || normalizeLoudness
      || loadedAudio.rawBytes === null
      || loadedAudio.originalByteLength > MAX_UPLOAD_BYTES
    );
  }, [isAudioTrimmed, loadedAudio, normalizeLoudness]);

  const selectedDurationSec = useMemo(() => {
    if (!loadedAudio) return 0;
    return Math.max(0, trimEndSec - trimStartSec);
  }, [loadedAudio, trimEndSec, trimStartSec]);

  const handleTogglePreview = useCallback(() => {
    if (previewPlaying) {
      stopLocalPreview();
      return;
    }
    if (!loadedAudio) return;

    const ctx = createBrowserAudioContext();
    if (!ctx) return;

    try {
      const sliceMaxWindowSec = isAudioTrimmed
        ? TRIM_WINDOW_MAX_SEC
        : MAX_UPLOAD_DURATION_SEC;
      const sliced = sliceAndNormalizeAudioBuffer(
        loadedAudio.decoded,
        trimStartSec,
        trimEndSec,
        normalizeLoudness,
        sliceMaxWindowSec,
      );
      const frameCount = sliced.samples[0]?.length ?? 0;
      if (frameCount === 0) {
        void ctx.close().catch(() => undefined);
        return;
      }

      const playbackBuffer = ctx.createBuffer(
        sliced.samples.length,
        frameCount,
        sliced.sampleRate,
      );
      for (let ch = 0; ch < sliced.samples.length; ch += 1) {
        const channelSamples = sliced.samples[ch];
        if (channelSamples) {
          playbackBuffer.getChannelData(ch).set(channelSamples);
        }
      }

      const source = ctx.createBufferSource();
      const gainNode = ctx.createGain();
      gainNode.gain.value = Math.min(1, Math.max(0, volumePercent / 100));
      source.buffer = playbackBuffer;
      source.connect(gainNode);
      gainNode.connect(ctx.destination);
      source.onended = () => {
        if (previewSourceRef.current === source) {
          stopLocalPreview();
        }
      };

      previewContextRef.current = ctx;
      previewSourceRef.current = source;
      setPreviewPlaying(true);
      source.start(0);
    } catch {
      void ctx.close().catch(() => undefined);
      stopLocalPreview();
    }
  }, [
    isAudioTrimmed,
    loadedAudio,
    normalizeLoudness,
    previewPlaying,
    stopLocalPreview,
    trimEndSec,
    trimStartSec,
    volumePercent,
  ]);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragActive(false);
      const file = event.dataTransfer.files?.[0] ?? null;
      void handleLoadAudioFile(file);
    },
    [handleLoadAudioFile],
  );

  const normalizedShortcodes = useMemo(
    () => new Set(existingShortcodes.map((code) => code.toLowerCase())),
    [existingShortcodes],
  );

  const matchedCustomEmoji = useMemo(() => {
    if (!emojiUrl) return null;
    return (
      selectableCustomEmojiEntries.find(
        (entry) =>
          selectPortableEmoticonMxcUrl(entry.emoticon) === emojiUrl
          || entry.emoticon.url === emojiUrl
          || entry.emoticon.image?.url === emojiUrl
          || entry.emoticon.repair_url === emojiUrl,
      ) ?? null
    );
  }, [emojiUrl, selectableCustomEmojiEntries]);

  const customEmojiPreviewSrc = useMemo(() => {
    if (!emojiUrl) return null;
    const preferred = matchedCustomEmoji
      ? selectPreferredEmoticonUrl(matchedCustomEmoji.emoticon)
      : null;
    const source = customEmojiPreviewSource ?? preferred ?? emojiUrl;
    return scopedEmoticonUrl(clientId, source) ?? null;
  }, [clientId, customEmojiPreviewSource, emojiUrl, matchedCustomEmoji]);

  const customEmojiLabel = useMemo(() => {
    if (!emojiUrl) return null;
    const resolvedShortcode =
      customEmojiShortcode ?? matchedCustomEmoji?.emoticon.shortcode ?? null;
    if (resolvedShortcode) return `:${resolvedShortcode}:`;
    return t("soundboard.upload.customEmoji", {
      defaultValue: "Custom emoji",
    });
  }, [customEmojiShortcode, emojiUrl, matchedCustomEmoji, t]);

  const handleClearEmoji = useCallback(() => {
    setEmoji("");
    setEmojiUrl(null);
    setCustomEmojiShortcode(null);
    setCustomEmojiPreviewSource(null);
    setShowEmojiPicker(false);
  }, []);

  const handleSelectPresetEmoji = useCallback((preset: string) => {
    setEmoji(preset);
    setEmojiUrl(null);
    setCustomEmojiShortcode(null);
    setCustomEmojiPreviewSource(null);
    setShowEmojiPicker(false);
  }, []);

  const handleEmojiPickerSelect = useCallback(
    (_value: string, selection: EmojiPickerSelection) => {
      if (selection.kind === "native") {
        setEmoji(selection.value);
        setEmojiUrl(null);
        setCustomEmojiShortcode(null);
        setCustomEmojiPreviewSource(null);
        setShowEmojiPicker(false);
        return;
      }
      if (selection.mxcUrl) {
        setEmoji("");
        setEmojiUrl(selection.mxcUrl);
        setCustomEmojiShortcode(selection.shortcode);
        setCustomEmojiPreviewSource(
          selection.entry
            ? selectPreferredEmoticonUrl(selection.entry.emoticon)
            : selection.mxcUrl,
        );
        setShowEmojiPicker(false);
      }
    },
    [],
  );

  const handleSubmit = async () => {
    setError(null);
    const trimmedBody = body.trim();
    const trimmedShortcode = shortcode.trim();
    const trimmedEmoji = emoji.trim();
    const trimmedEmojiUrl = emojiUrl?.trim() || null;

    if (trimmedBody.length < 2 || trimmedBody.length > 32) {
      setError(
        t("soundboard.upload.errors.invalidName", {
          defaultValue: "Display name must be between 2 and 32 characters.",
        }),
      );
      return;
    }

    if (!SOUNDBOARD_SHORTCODE_PATTERN.test(trimmedShortcode)) {
      setError(
        t("soundboard.upload.errors.invalidShortcode", {
          defaultValue:
            "Shortcode may only contain letters, numbers, underscores, and hyphens (1-64 characters).",
        }),
      );
      return;
    }

    if (
      mode === "create"
      && normalizedShortcodes.has(trimmedShortcode.toLowerCase())
    ) {
      setError(
        t("soundboard.upload.errors.duplicateShortcode", {
          defaultValue: "A sound with this shortcode already exists in this pack.",
        }),
      );
      return;
    }

    if (mode === "create" && !loadedAudio) {
      setError(
        t("soundboard.upload.errors.audioRequired", {
          defaultValue: "Choose an audio file to upload.",
        }),
      );
      return;
    }

    let audioBytes: number[] | null = null;
    let durationMs: number | null = initialItem?.duration_ms ?? null;

    if (loadedAudio) {
      if (needsReencode || !loadedAudio.rawBytes) {
        const sliceMaxWindowSec = isAudioTrimmed
          ? TRIM_WINDOW_MAX_SEC
          : MAX_UPLOAD_DURATION_SEC;
        const sliced = sliceAndNormalizeAudioBuffer(
          loadedAudio.decoded,
          trimStartSec,
          trimEndSec,
          normalizeLoudness,
          sliceMaxWindowSec,
        );
        const encoded = encodeTrimmedAudioToWavWithinBudget(
          sliced.samples,
          sliced.sampleRate,
          MAX_UPLOAD_BYTES,
        );
        if (encoded.bytes.byteLength > MAX_UPLOAD_BYTES) {
          setError(
            t("soundboard.upload.errors.tooLarge", {
              defaultValue:
                "Audio clip still exceeds the 512 KiB limit. Try trimming to a shorter window.",
            }),
          );
          return;
        }
        audioBytes = Array.from(encoded.bytes);
        durationMs = encoded.durationMs;
      } else {
        if (loadedAudio.rawBytes.byteLength > MAX_UPLOAD_BYTES) {
          setError(
            t("soundboard.upload.errors.tooLarge", {
              defaultValue:
                "Audio clip still exceeds the 512 KiB limit. Try trimming to a shorter window.",
            }),
          );
          return;
        }
        audioBytes = Array.from(loadedAudio.rawBytes);
        durationMs = Math.round(loadedAudio.durationSec * 1000);
      }
    }

    const canToggleEncryptAudio = scope === "room" && isEncryptedRoom;

    stopLocalPreview();
    setShowEmojiPicker(false);
    setSubmitting(true);
    try {
      const hadInitialEmoji = Boolean(initialItem?.emoji);
      const hadInitialEmojiUrl = Boolean(initialItem?.emoji_url);
      let submittedEncryptAudio: boolean | null = null;
      if (canToggleEncryptAudio) {
        submittedEncryptAudio =
          mode === "edit" && audioBytes === null ? null : encryptAudio;
      }
      await onSubmit({
        shortcode: trimmedShortcode,
        body: trimmedBody,
        audioBytes,
        emoji: trimmedEmoji || null,
        clearEmoji: mode === "edit" && hadInitialEmoji && trimmedEmoji.length === 0,
        emojiUrl: trimmedEmojiUrl,
        clearEmojiUrl:
          mode === "edit" && hadInitialEmojiUrl && trimmedEmojiUrl === null,
        volume: Math.min(1, Math.max(0, volumePercent / 100)),
        durationMs,
        encryptAudio: submittedEncryptAudio,
      });
      onOpenChange(false);
    } catch (submitError) {
      setError(
        submitError instanceof Error ? submitError.message : String(submitError),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const dialogTitle =
    mode === "edit"
      ? t("soundboard.upload.editTitle", { defaultValue: "Edit Sound" })
      : t("soundboard.upload.createTitle", { defaultValue: "Add Sound" });

  const dialogDescription = packName
    ? t("soundboard.upload.packTargetDescription", {
        defaultValue: "Pack: {{packName}} (max 5.2s, 512 KiB)",
        packName,
      })
    : t("soundboard.upload.defaultDescription", {
        defaultValue: "Upload an audio clip (max 5.2s, 512 KiB).",
      });

  const hasEmoji = Boolean(emoji || emojiUrl);
  const encryptAudioHelpText =
    mode === "edit" && !loadedAudio
      ? t("soundboard.upload.encryptAudioEditRequiresFile", {
          defaultValue:
            "Choose a replacement audio file to change encryption mode.",
        })
      : t("soundboard.upload.encryptAudioHint", {
          defaultValue:
            "Encrypt the audio blob for members of this room only. Encrypted clips cannot be subscribed to or played in other rooms.",
        });
  const customEmojiPreviewIcon = customEmojiPreviewSrc ? (
    <img
      src={customEmojiPreviewSrc}
      alt=""
      aria-hidden="true"
      className="size-5 shrink-0 object-contain"
    />
  ) : (
    <Smile className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  );

  let dropzoneHeadline: string;
  if (loadedAudio) {
    dropzoneHeadline = loadedAudio.name;
  } else if (mode === "edit") {
    dropzoneHeadline = t("soundboard.upload.replaceAudioPrompt", {
      defaultValue: "Keep current audio or drop a replacement clip",
    });
  } else {
    dropzoneHeadline = t("soundboard.upload.dropAudioPrompt", {
      defaultValue: "Drop an audio file here (OGG, WebM, MP3, WAV)",
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>{dialogDescription}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive wrap-anywhere"
            >
              {error}
            </div>
          ) : null}

          <div
            onDragOver={(event) => {
              event.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            className={cn(
              "rounded-xl border border-dashed p-4 transition-colors",
              dragActive
                ? "border-primary bg-primary/5"
                : "border-border/80 bg-muted/20",
            )}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept={SOUNDBOARD_UPLOAD_ACCEPT}
              aria-label={t("soundboard.upload.fileInputLabel", {
                defaultValue: "Choose audio file",
              })}
              className="sr-only"
              disabled={decoding || submitting}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0] ?? null;
                void handleLoadAudioFile(file).finally(() => {
                  if (fileInputRef.current) fileInputRef.current.value = "";
                });
              }}
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="truncate text-sm font-medium text-foreground">
                  {dropzoneHeadline}
                </p>
                <p className="text-xs text-muted-foreground">
                  {loadedAudio
                    ? t("soundboard.upload.loadedAudioMeta", {
                        defaultValue: "{{duration}} total · {{size}} original",
                        duration: formatSeconds(loadedAudio.durationSec),
                        size: formatByteSize(loadedAudio.originalByteLength),
                      })
                    : t("soundboard.upload.limitsHint", {
                        defaultValue:
                          "Clips longer than 5.2s automatically open the 5.0s waveform trimmer.",
                      })}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                disabled={decoding || submitting}
                onClick={() => fileInputRef.current?.click()}
              >
                {decoding ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Upload className="size-4" aria-hidden="true" />
                )}
                {loadedAudio
                  ? t("soundboard.upload.changeFile", { defaultValue: "Change File" })
                  : t("soundboard.upload.chooseFile", { defaultValue: "Choose File" })}
              </Button>
            </div>

            {loadedAudio && (
              <div className="mt-4 space-y-3 border-t border-border/60 pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={submitting}
                      onClick={handleTogglePreview}
                    >
                      {previewPlaying ? (
                        <Square className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Play className="size-3.5" aria-hidden="true" />
                      )}
                      {previewPlaying
                        ? t("soundboard.upload.stopPreview", { defaultValue: "Stop" })
                        : t("soundboard.upload.previewClip", { defaultValue: "Preview" })}
                    </Button>
                    {loadedAudio.durationSec <= MAX_UPLOAD_DURATION_SEC && (
                      <Button
                        type="button"
                        size="sm"
                        variant={trimmerOpen ? "secondary" : "ghost"}
                        disabled={submitting}
                        onClick={() => setTrimmerOpen((prev) => !prev)}
                      >
                        <Scissors className="size-3.5" aria-hidden="true" />
                        {t("soundboard.upload.trimClip", { defaultValue: "Trim" })}
                      </Button>
                    )}
                  </div>
                  <span className="text-xs font-medium text-muted-foreground">
                    {formatSeconds(trimStartSec)} – {formatSeconds(trimEndSec)} (
                    {formatSeconds(selectedDurationSec)})
                  </span>
                </div>

                <div
                  data-slot="soundboard-waveform"
                  className="flex h-14 items-end gap-0.5 overflow-hidden rounded-lg bg-background/70 px-2 py-1.5 ring-1 ring-border/50"
                >
                  {loadedAudio.peaks.map((peak, index) => {
                    const ratio = index / Math.max(1, loadedAudio.peaks.length - 1);
                    const barSec = ratio * loadedAudio.durationSec;
                    const inSelection =
                      barSec >= trimStartSec - 0.01 && barSec <= trimEndSec + 0.01;
                    const heightPercent = Math.max(12, Math.round(peak * 100));
                    return (
                      <div
                        key={index}
                        style={{ height: `${heightPercent}%` }}
                        className={cn(
                          "min-w-0 flex-1 rounded-full transition-colors",
                          inSelection ? "bg-primary" : "bg-muted-foreground/30",
                        )}
                      />
                    );
                  })}
                </div>

                {trimmerOpen && (
                  <div className="space-y-2 rounded-lg bg-background/50 p-2.5 ring-1 ring-border/50">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        {t("soundboard.upload.trimWindowLabel", {
                          defaultValue: "Trim window (up to 5.0s)",
                        })}
                      </span>
                      <span>
                        {needsReencode
                          ? t("soundboard.upload.reencodeHint", {
                              defaultValue: "Will be exported within 512 KiB",
                            })
                          : t("soundboard.upload.directUploadHint", {
                              defaultValue: "Direct upload",
                            })}
                      </span>
                    </div>
                    <Slider
                      aria-label={t("soundboard.upload.trimRangeAria", {
                        defaultValue: "Trim audio range",
                      })}
                      min={0}
                      max={loadedAudio.durationSec}
                      step={0.05}
                      value={[trimStartSec, trimEndSec]}
                      onValueChange={handleTrimRangeChange}
                      thumbClassName="opacity-100"
                    />
                  </div>
                )}

                <div className="flex items-center justify-between gap-3">
                  <Label
                    htmlFor={normalizeSwitchId}
                    className="cursor-pointer text-xs font-normal text-muted-foreground"
                  >
                    {t("soundboard.upload.normalizeLoudness", {
                      defaultValue: "Normalize loudness (-14 LUFS / -1 dBFS)",
                    })}
                  </Label>
                  <Switch
                    id={normalizeSwitchId}
                    checked={normalizeLoudness}
                    disabled={submitting}
                    onCheckedChange={setNormalizeLoudness}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label htmlFor={displayNameId}>
                {t("soundboard.upload.fields.displayName", {
                  defaultValue: "Display Name",
                })}
              </Label>
              <Input
                id={displayNameId}
                value={body}
                maxLength={32}
                disabled={submitting}
                placeholder={t("soundboard.upload.placeholders.displayName", {
                  defaultValue: "Airhorn",
                })}
                onChange={(event) => {
                  const nextBody = event.currentTarget.value;
                  setBody(nextBody);
                  if (mode === "create" && !shortcodeManuallyEdited) {
                    setShortcode(
                      nextBody.trim().length > 0
                        ? slugifySoundboardShortcode(nextBody)
                        : "",
                    );
                  }
                }}
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor={shortcodeId}>
                {t("soundboard.upload.fields.shortcode", {
                  defaultValue: "Shortcode",
                })}
              </Label>
              <Input
                id={shortcodeId}
                value={shortcode}
                maxLength={64}
                disabled={mode === "edit" || submitting}
                placeholder={t("soundboard.upload.placeholders.shortcode", {
                  defaultValue: "airhorn",
                })}
                onChange={(event) => {
                  shortcodeManuallyEditedRef.current = true;
                  setShortcodeManuallyEdited(true);
                  setShortcode(event.currentTarget.value);
                }}
              />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor={emojiId}>
              {t("soundboard.upload.fields.emoji", {
                defaultValue: "Emoji (optional)",
              })}
            </Label>
            <div className="flex flex-wrap items-center gap-2">
              {emojiUrl && (
                <div
                  data-slot="soundboard-selected-custom-emoji"
                  className="inline-flex h-9 items-center gap-2 rounded-md border border-input bg-input/30 px-2.5 text-sm text-foreground"
                >
                  {customEmojiPreviewIcon}
                  <span className="max-w-36 truncate text-xs font-medium">
                    {customEmojiLabel}
                  </span>
                </div>
              )}
              {!emojiUrl && (
                <Input
                  id={emojiId}
                  value={emoji}
                  disabled={submitting}
                  placeholder="🔊"
                  className="w-24"
                  onChange={(event) => {
                    setEmoji(event.currentTarget.value);
                    setEmojiUrl(null);
                    setCustomEmojiShortcode(null);
                    setCustomEmojiPreviewSource(null);
                  }}
                />
              )}
              <FloatingEmojiPickerPopover
                open={showEmojiPicker}
                onOpenChange={setShowEmojiPicker}
                clientId={clientId}
                entries={selectableCustomEmojiEntries}
                onSelect={handleEmojiPickerSelect}
                trigger={
                  <Button
                    id={emojiUrl ? emojiId : undefined}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={submitting}
                    data-emoji-picker-button
                  >
                    <Smile className="size-3.5" aria-hidden="true" />
                    {showEmojiPicker
                      ? t("soundboard.upload.hideEmojiPicker", {
                          defaultValue: "Hide picker",
                        })
                      : t("soundboard.upload.chooseEmoji", {
                          defaultValue: "Choose emoji",
                        })}
                  </Button>
                }
              />
              {hasEmoji && (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  disabled={submitting}
                  aria-label={t("soundboard.upload.clearEmoji", {
                    defaultValue: "Clear emoji",
                  })}
                  onClick={handleClearEmoji}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              )}
            </div>

            <div className="flex flex-wrap gap-1">
              {QUICK_SOUND_EMOJIS.map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  size="sm"
                  variant={!emojiUrl && emoji === preset ? "secondary" : "ghost"}
                  disabled={submitting}
                  className="size-8 p-0 text-base"
                  onClick={() => handleSelectPresetEmoji(preset)}
                >
                  {preset}
                </Button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-sm">
              <Label className="inline-flex items-center gap-1.5">
                <Volume2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                {t("soundboard.upload.fields.clipVolume", {
                  defaultValue: "Clip Volume",
                })}
              </Label>
              <span className="text-xs font-medium tabular-nums text-muted-foreground">
                {volumePercent}%
              </span>
            </div>
            <Slider
              aria-label={t("soundboard.upload.fields.clipVolume", {
                defaultValue: "Clip Volume",
              })}
              min={0}
              max={100}
              step={1}
              value={[volumePercent]}
              disabled={submitting}
              onValueChange={([value]) => {
                if (typeof value === "number") {
                  setVolumePercent(value);
                }
              }}
              thumbClassName="opacity-100"
            />
          </div>

          {scope === "room" && isEncryptedRoom ? (
            <div
              data-slot="soundboard-encrypt-audio-control"
              className="flex items-start justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5"
            >
              <div className="space-y-1">
                <Label
                  htmlFor={encryptAudioSwitchId}
                  className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-foreground"
                >
                  <Lock className="size-3.5 text-primary" aria-hidden="true" />
                  {t("soundboard.upload.encryptAudioLabel", {
                    defaultValue: "Encrypt audio (room-only)",
                  })}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {encryptAudioHelpText}
                </p>
              </div>
              <Switch
                id={encryptAudioSwitchId}
                checked={encryptAudio}
                disabled={submitting || (mode === "edit" && !loadedAudio)}
                onCheckedChange={setEncryptAudio}
              />
            </div>
          ) : null}

          <div
            data-slot="soundboard-privacy-notice"
            className="flex items-start gap-2.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground"
          >
            {scope === "room" && isEncryptedRoom && encryptAudio ? (
              <Lock className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            )}
            <p>
              {scope === "room" && isEncryptedRoom && encryptAudio
                ? t("soundboard.upload.privacyDisclosureEncrypted", {
                    defaultValue:
                      "Encrypted audio clips are encrypted with Matrix attachment keys for this room only, decrypted in memory on playback, and cannot be subscribed to or played in other rooms.",
                  })
                : t("soundboard.upload.privacyDisclosure", {
                    defaultValue:
                      "Soundboard clips are stored as authenticated Matrix media (like custom emoji) so they work across calls; in-call triggers are end-to-end encrypted. Do not upload private recordings.",
                  })}
            </p>
          </div>
        </div>

        <DialogFooter className="mt-4">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            disabled={submitting || decoding}
            onClick={() => {
              void handleSubmit();
            }}
          >
            {submitting ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : null}
            {mode === "edit"
              ? t("common.actions.save", { defaultValue: "Save" })
              : t("soundboard.upload.submitCreate", { defaultValue: "Add Sound" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
