import { reactionKeys } from "../timeline-shortcuts";
import { useEffect, useRef, useState } from "react";
import { SmilePlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { ReactionGroup } from "@/core/types";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { ReactionDetailsDialog } from "./reaction-details-dialog";
import { ReactionEmoji } from "./reaction-emoji";
import { formatReactionLabel } from "./reaction-key";
import { ReactionPreview } from "./reaction-preview";
import { reactionPickerId } from "./use-timeline-reaction-picker";

interface ReactionPillsProps {
  clientId: string;
  roomId: string;
  reactions: ReactionGroup[];
  canAdd?: boolean;
  canRemove?: boolean;
  onToggle: (eventId: string, key: string) => void;
  onOpenPicker?: (eventId: string, anchorRect: DOMRect) => void;
  eventId: string;
  isPickerOpen?: boolean;
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
  autoplayGifs?: boolean;
}

interface PillTarget {
  key: string;
  button: HTMLButtonElement;
}

export function ReactionPills(props: ReactionPillsProps) {
  return <MessageReactions key={JSON.stringify([props.clientId, props.roomId, props.eventId])} {...props} />;
}

function MessageReactions({
  clientId, roomId, eventId, reactions, canAdd = true, canRemove = true, onToggle,
  onOpenPicker, isPickerOpen = false, roomEmoticonMap, autoplayGifs,
}: ReactionPillsProps) {
  const { t } = useTranslation();
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const pillsRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const restoringFocus = useRef(false);
  const [preview, setPreview] = useState<PillTarget | null>(null);
  const [dialog, setDialog] = useState<PillTarget | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const hovered = preview && reactions.find(group => group.key === preview.key && group.count > 0);
  const title = t("timeline.reactions.title", { defaultValue: "Reactions" });

  useEffect(() => () => clearTimeout(timer.current), []);

  function showPreview(target: PillTarget, immediately: boolean) {
    clearTimeout(timer.current);
    if (dialog || restoringFocus.current) return;
    if (immediately || preview) setPreview(target);
    else timer.current = setTimeout(() => setPreview(target), 180);
  }
  function closePreview() {
    clearTimeout(timer.current);
    setPreview(null);
  }
  function leavePreview() {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (!previewRef.current?.contains(document.activeElement)) setPreview(null);
    }, 250);
  }
  function openDetails(target: PillTarget) {
    closePreview();
    setDialog(target);
  }
  function restoreFocus(target: PillTarget) {
    restoringFocus.current = true;
    const button = target.button.isConnected ? target.button : pillsRef.current?.querySelector("button");
    button?.focus({ preventScroll: true });
    restoringFocus.current = false;
  }

  if (!reactions.length && !dialog) return null;
  return <>
    <Popover open={Boolean(hovered) && !dialog} onOpenChange={open => { if (!open) closePreview(); }}>
      {preview && <PopoverAnchor virtualRef={{ current: preview.button }} />}
      <div ref={pillsRef} className="flex flex-wrap gap-1 pt-0.5">
        {reactions.filter(reaction => reaction.failed).map(reaction => (
          <span key={reaction.key} role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            {t("timeline.reactions.sendFailed", {
              defaultValue: "Could not send {{emoji}}.",
              emoji: formatReactionLabel(reaction.key, roomEmoticonMap, t),
            })}
            {canAdd && <Button variant="link" size="sm" className="h-auto p-0" onClick={() => onToggle(eventId, reaction.key)}>
              {t("common.actions.retry", { defaultValue: "Retry" })}
            </Button>}
          </span>
        ))}
        {reactions.filter(reaction => reaction.count > 0).map(reaction => {
          const canToggle = reaction.includes_self ? canRemove : canAdd;
          return <Button key={reaction.key} type="button" variant="ghost"
            aria-pressed={canToggle ? reaction.includes_self : undefined}
            aria-haspopup="dialog" aria-keyshortcuts={reactionKeys.details}
            aria-label={t("timeline.reactions.summary", {
              defaultValue: "{{emoji}}, {{count}} reactions",
              defaultValue_one: "{{emoji}}, {{count}} reaction",
              emoji: formatReactionLabel(reaction.key, roomEmoticonMap, t),
              count: reaction.count,
            })}
            onMouseOver={event => {
              if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
              setHoveredKey(reaction.key);
            }}
            onMouseLeave={() => setHoveredKey(current => current === reaction.key ? null : current)}
            onMouseOut={event => {
              if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
              const nextTarget = event.relatedTarget;
              if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
                setHoveredKey(current => current === reaction.key ? null : current);
              }
            }}
            onPointerEnter={event => {
              if (event.pointerType !== "touch") showPreview({ key: reaction.key, button: event.currentTarget }, false);
            }}
            onPointerLeave={leavePreview}
            onFocus={event => {
              setFocusedKey(reaction.key);
              showPreview({ key: reaction.key, button: event.currentTarget }, true);
            }}
            onBlur={event => {
              setFocusedKey(current => current === reaction.key ? null : current);
              if (!previewRef.current?.contains(event.relatedTarget)) leavePreview();
            }}
            onKeyDown={event => {
              if (event.key === reactionKeys.details) {
                event.preventDefault();
                openDetails({ key: reaction.key, button: event.currentTarget });
              } else if (event.key === reactionKeys.focusPreview && !event.shiftKey && preview?.button === event.currentTarget && actionRef.current) {
                event.preventDefault();
                actionRef.current.focus();
              }
            }}
            onClick={event => {
              if (canToggle) onToggle(eventId, reaction.key);
              else openDetails({ key: reaction.key, button: event.currentTarget });
            }}
            className={`inline-flex h-6 min-h-0 max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0 text-xs leading-none ${
              reaction.includes_self ? "border-primary/40 bg-primary/10 text-primary" : "border-border bg-card text-muted-foreground"
            }`}>
            <ReactionEmoji
              clientId={clientId}
              roomId={roomId}
              reactionKey={reaction.key}
              roomEmoticonMap={roomEmoticonMap}
              autoplayGifs={autoplayGifs}
              forceAnimate={hoveredKey === reaction.key || focusedKey === reaction.key}
            />
            <span className="font-medium">{reaction.count}</span>
          </Button>;
        })}
        {onOpenPicker && <SimpleTooltip content={t("timeline.reactions.add", { defaultValue: "Add reaction" })}>
          <Button ref={pickerButtonRef} type="button" variant="ghost" data-emoji-picker-button
            aria-expanded={isPickerOpen} aria-controls={isPickerOpen ? reactionPickerId(eventId) : undefined}
            aria-label={t("timeline.reactions.add", { defaultValue: "Add reaction" })}
            onClick={() => { const rect = pickerButtonRef.current?.getBoundingClientRect(); if (rect) onOpenPicker(eventId, rect); }}
            className={`inline-flex h-6 min-h-0 w-7 cursor-pointer items-center justify-center rounded-full border px-0 py-0 ${
              isPickerOpen ? "border-primary/40 bg-primary/10 text-primary" : "border-border bg-card text-muted-foreground"
            }`}>
            <SmilePlus className="size-3.5" aria-hidden="true" />
          </Button>
        </SimpleTooltip>}
      </div>
      {preview && hovered && !dialog && <PopoverContent ref={previewRef} aria-label={title} side="top" collisionPadding={8}
        className="flex w-max max-w-[min(23rem,calc(100vw-1rem))] items-center gap-3 rounded-lg p-3"
        onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}
        onPointerEnter={() => clearTimeout(timer.current)} onPointerLeave={leavePreview}
        onFocusCapture={() => clearTimeout(timer.current)}
        onInteractOutside={event => {
          if (event.target instanceof Node && preview.button.contains(event.target)) event.preventDefault();
        }}
        onEscapeKeyDown={event => { event.stopPropagation(); restoreFocus(preview); }}
        onKeyDown={event => {
          if (event.key === reactionKeys.focusPreview) {
            if (event.shiftKey) event.preventDefault();
            closePreview();
            restoreFocus(preview);
          }
        }}>
        <ReactionPreview key={hovered.key} reaction={hovered} clientId={clientId} roomId={roomId} roomEmoticonMap={roomEmoticonMap}
          autoplayGifs={autoplayGifs} actionRef={actionRef} onOpen={() => openDetails(preview)} />
      </PopoverContent>}
    </Popover>
    {dialog && <ReactionDetailsDialog clientId={clientId} roomId={roomId} eventId={eventId} reactions={reactions}
      initialKey={dialog.key} roomEmoticonMap={roomEmoticonMap} autoplayGifs={autoplayGifs}
      onClose={() => setDialog(null)} restoreFocus={() => restoreFocus(dialog)} />}
  </>;
}
