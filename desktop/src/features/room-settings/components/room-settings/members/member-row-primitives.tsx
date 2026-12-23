import { useRef, type ReactNode } from "react";
import { Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { FuzzyHighlightParts } from "@/components/fuzzy-highlighted-text";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { PowerLevelTagIcon, type ResolvedTag } from "@/features/room-members";
import type { FuzzyHighlightPart } from "@/shared/fuzzy-filter";
import { highlightMemberDisplayName, highlightMemberUserId } from "@/shared/member-search";
import { colorFor } from "@/shared/user-presentation";
import { memberDisplayName } from "../../../model/member-role-options";

export interface RowSelectionCheckboxProps {
  userId: string;
  person: string;
  selected: boolean;
  selectable: boolean;
  disabledReason?: string | null;
  onToggleSelect: (userId: string, shiftKey: boolean) => void;
}

export function RowSelectionCheckbox({
  userId,
  person,
  selected,
  selectable,
  disabledReason,
  onToggleSelect,
}: RowSelectionCheckboxProps) {
  const { t } = useTranslation();
  const shiftKeyRef = useRef(false);

  const checkbox = (
    <span className="inline-flex shrink-0 items-center">
      <Checkbox
        checked={selected}
        disabled={!selectable}
        aria-label={t("roomPeople.select.toggleRow", {
          defaultValue: "Select {{person}}",
          person,
        })}
        onClick={(event) => {
          shiftKeyRef.current = event.shiftKey;
        }}
        onCheckedChange={() => {
          if (!selectable) return;
          const shift = shiftKeyRef.current;
          shiftKeyRef.current = false;
          onToggleSelect(userId, shift);
        }}
      />
    </span>
  );

  if (!selectable && disabledReason) {
    return <SimpleTooltip content={disabledReason}>{checkbox}</SimpleTooltip>;
  }
  return checkbox;
}

export interface MemberIdentityBlockProps {
  clientId: string;
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
  highlightQuery: string;
  badges?: ReactNode;
  subtext?: ReactNode;
  onInspectProfile: (anchorRect: DOMRect) => void;
  onCopyMxid: () => void;
  identityRef?: (el: HTMLButtonElement | null) => void;
}

function buildNameHighlightParts(
  displayName: string | null,
  person: string,
  userId: string,
  highlightQuery: string,
): FuzzyHighlightPart[] | null {
  if (!highlightQuery) return null;
  if (displayName?.trim()) {
    return highlightMemberDisplayName(person, highlightQuery);
  }
  return highlightMemberUserId(userId, highlightQuery);
}

export function MemberIdentityBlock({
  clientId,
  userId,
  displayName,
  avatarUrl,
  highlightQuery,
  badges,
  subtext,
  onInspectProfile,
  onCopyMxid,
  identityRef,
}: MemberIdentityBlockProps) {
  const { t } = useTranslation();
  const person = memberDisplayName({ display_name: displayName, user_id: userId });
  const showMxid = Boolean(displayName?.trim() && displayName.trim() !== userId);
  const nameParts = buildNameHighlightParts(displayName, person, userId, highlightQuery);
  const mxidParts = highlightQuery && showMxid
    ? highlightMemberUserId(userId, highlightQuery)
    : null;

  return (
    <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
      <Button
        ref={identityRef}
        type="button"
        variant="ghost"
        size="inline"
        aria-label={t("roomPeople.actions.viewProfileFor", {
          defaultValue: "View profile for {{person}}",
          person,
        })}
        className="group/identity flex min-w-0 items-center gap-3 rounded-md text-left hover:bg-transparent"
        onClick={(event) => onInspectProfile(event.currentTarget.getBoundingClientRect())}
      >
        <Avatar
          clientId={clientId}
          userId={userId}
          src={avatarUrl}
          fallback={person}
          fallbackColor={colorFor(userId)}
          alt={person}
          size="md"
          className="shrink-0"
        />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground group-hover/identity:underline">
              {nameParts ? <FuzzyHighlightParts parts={nameParts} /> : person}
            </span>
            {badges}
          </span>
          {showMxid && (
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
              {mxidParts ? <FuzzyHighlightParts parts={mxidParts} /> : userId}
            </span>
          )}
          {subtext}
        </span>
      </Button>

      <SimpleTooltip content={t("roomPeople.actions.copyMxid", { defaultValue: "Copy Matrix ID" })}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("roomPeople.actions.copyMxidFor", {
            defaultValue: "Copy Matrix ID for {{person}}",
            person,
          })}
          className="shrink-0 text-muted-foreground opacity-0 transition-opacity focus-visible:opacity-100 group-hover/row:opacity-100"
          onClick={onCopyMxid}
        >
          <Copy aria-hidden="true" className="size-3.5" />
        </Button>
      </SimpleTooltip>
    </div>
  );
}

export function MemberGroupHeaderRow({
  clientId,
  tag,
  count,
}: {
  clientId: string;
  tag: ResolvedTag;
  count: number;
}) {
  return (
    <div
      data-slot="member-tier-header"
      className="flex items-center gap-1.5 bg-muted/35 px-4 py-1.5 text-xs font-semibold text-muted-foreground"
    >
      <PowerLevelTagIcon
        clientId={clientId}
        tag={tag}
        showBuiltInFallback
        className="size-3.5 shrink-0"
      />
      <span className="truncate">{tag.name}</span>
      <span className="shrink-0 tabular-nums text-muted-foreground/80">· {count}</span>
    </div>
  );
}
