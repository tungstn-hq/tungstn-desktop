import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SimpleTooltip } from "@/components/ui/tooltip";
import {
  PowerLevelTagIcon,
  powerLevelTagBadgeStyle,
  type ResolvedTag,
} from "@/features/room-members";
import { cn } from "@/lib/utils";
import type { RoleChoiceOption } from "./types";

interface MemberRolePillProps {
  clientId: string;
  person: string;
  kind: "room" | "space";
  resolvedTag: ResolvedTag;
  currentLevel: number;
  isCreator: boolean;
  isMuted: boolean;
  editable: boolean;
  disabled: boolean;
  choices: readonly RoleChoiceOption[];
  lockReason: string | null;
  showLockTooltip: boolean;
  onSelectRole: (choice: RoleChoiceOption) => void;
}

export function MemberRolePill({
  clientId,
  person,
  kind,
  resolvedTag,
  currentLevel,
  isCreator,
  isMuted,
  editable,
  disabled,
  choices,
  lockReason,
  showLockTooltip,
  onSelectRole,
}: MemberRolePillProps) {
  const { t } = useTranslation();

  // Never show "Level -1" for muted/restricted users — present a clean human role name.
  const isUntaggedCustom = !isCreator && !isMuted && resolvedTag.level !== currentLevel;
  let displayRoleName = resolvedTag.name;
  if (isMuted) {
    displayRoleName = kind === "space"
      ? t("roomPeople.roles.restricted", { defaultValue: "Restricted" })
      : t("roomPeople.roles.muted", { defaultValue: "Muted" });
  }
  const pillStyle = !isMuted ? powerLevelTagBadgeStyle(resolvedTag.color) : undefined;
  const hasCustomStyle = Boolean(pillStyle);

  const canOpenMenu = editable && choices.some((choice) => choice.level !== currentLevel);

  const labelContent = (
    <>
      {!isMuted && (
        <PowerLevelTagIcon
          clientId={clientId}
          tag={resolvedTag}
          showBuiltInFallback
          className="size-3.5 shrink-0"
        />
      )}
      <span className="max-w-36 truncate">{displayRoleName}</span>
      {isUntaggedCustom && (
        <span className="shrink-0 text-[11px] opacity-75 tabular-nums">
          · {currentLevel}
        </span>
      )}
    </>
  );

  if (canOpenMenu) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={disabled}
            aria-label={t("roomPeople.changePerson", {
              defaultValue: "Change role for {{person}}",
              person,
            })}
            data-slot="member-role-pill"
            data-editable="true"
            style={pillStyle}
            className={cn(
              "h-6 max-w-full gap-1.5 rounded-full px-2.5 text-xs font-medium",
              !hasCustomStyle && "border border-border/60 bg-secondary/80 text-secondary-foreground hover:bg-secondary",
              hasCustomStyle && "border border-transparent hover:opacity-90",
            )}
          >
            {labelContent}
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-75" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {kind === "space" && (
            <>
              <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">
                {t("roomPeople.roleMenu.spaceScope", {
                  defaultValue: "Changes role in this space only",
                })}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuRadioGroup
            value={String(currentLevel)}
            onValueChange={(value) => {
              const numeric = Number(value);
              const selected = choices.find((choice) => choice.level === numeric);
              if (selected && selected.level !== currentLevel) {
                onSelectRole(selected);
              }
            }}
          >
            {choices.map((choice) => (
              <DropdownMenuRadioItem
                key={choice.tag.key}
                value={String(choice.level)}
                disabled={disabled}
                className="gap-2 py-1.5"
              >
                <PowerLevelTagIcon
                  clientId={clientId}
                  tag={choice.tag}
                  showBuiltInFallback
                  className="size-4 shrink-0"
                />
                {choice.tag.color && (
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full border border-border/60"
                    style={{ backgroundColor: choice.tag.color }}
                  />
                )}
                <span className="min-w-0 flex-1 truncate">{choice.tag.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {choice.level}
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  const staticPill = (
    <span
      data-slot="member-role-pill"
      data-editable="false"
      tabIndex={showLockTooltip && lockReason ? 0 : undefined}
      style={pillStyle}
      className={cn(
        "inline-flex h-6 max-w-full items-center gap-1.5 rounded-full px-2.5 text-xs font-medium",
        !hasCustomStyle && "border border-border/60 bg-secondary/70 text-secondary-foreground",
        showLockTooltip && lockReason && "cursor-help focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
      )}
    >
      {labelContent}
    </span>
  );

  if (showLockTooltip && lockReason) {
    return (
      <SimpleTooltip content={lockReason}>
        {staticPill}
      </SimpleTooltip>
    );
  }

  return staticPill;
}
