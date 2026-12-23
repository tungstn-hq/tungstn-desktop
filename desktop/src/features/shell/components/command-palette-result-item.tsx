import { openConversation } from "@/features/navigation";
import { useShellStore } from "../state/shell-store";
import type { ReactNode } from "react";
import { ChevronRight, SlidersHorizontal } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { AppCommand } from "@/core/commands/types";
import { useToggleSetting, type SettingDefinition } from "@/features/settings";
import { highlightSearchText, type CommandPaletteSearchItem } from "./command-palette-search";
import type {
  CommandPaletteResult,
  ToggleSettingSearchResult,
} from "./command-palette-result-model";

interface ResultActions {
  activeClientId: string | null;
  onOpenSetting: (setting: SettingDefinition) => void;
  onRunCommand: (command: AppCommand) => void;
}

export function CommandPaletteResultItem({
  activeClientId,
  index,
  optionId,
  query,
  result,
  selected,
  totalResults,
  onOpenSetting,
  onPoint,
  onRunCommand,
}: ResultActions & {
  index: number;
  optionId: string;
  query: string;
  result: CommandPaletteResult;
  selected: boolean;
  totalResults: number;
  onPoint: () => void;
}) {
  if (result.kind === "toggle-setting") {
    return (
      <ToggleSettingResult
        activeClientId={activeClientId}
        index={index}
        optionId={optionId}
        query={query}
        result={result}
        selected={selected}
        totalResults={totalResults}
        onPoint={onPoint}
      />
    );
  }

  if (result.kind === "conversation") {
    return <ResultFrame id={optionId} index={index} label={`Open ${result.title}, ${result.category}`}
      selected={selected} totalResults={totalResults} onPoint={onPoint}
      onActivate={() => { useShellStore.getState().closeCommandPalette(); openConversation(result.room.client_id, result.room.room_id); }}>
      <ResultLabel result={result} query={query} />
    </ResultFrame>;
  }

  if (result.kind === "command") {
    return (
      <ResultFrame
        id={optionId}
        index={index}
        label={`Run ${result.title}`}
        selected={selected}
        totalResults={totalResults}
        onActivate={() => onRunCommand(result.command)}
        onPoint={onPoint}
      >
        <ResultLabel result={result} query={query} />
      </ResultFrame>
    );
  }

  return (
    <ResultFrame
      id={optionId}
      index={index}
      label={`Open ${result.title}`}
      selected={selected}
      totalResults={totalResults}
      onActivate={() => onOpenSetting(result.setting)}
      onPoint={onPoint}
    >
      <SlidersHorizontal className="h-4 w-4 shrink-0 text-muted-foreground" />
      <ResultLabel result={result} query={query} />
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
    </ResultFrame>
  );
}

function ToggleSettingResult({
  activeClientId,
  index,
  optionId,
  query,
  result,
  selected,
  totalResults,
  onPoint,
}: {
  activeClientId: string | null;
  index: number;
  optionId: string;
  query: string;
  result: ToggleSettingSearchResult;
  selected: boolean;
  totalResults: number;
  onPoint: () => void;
}) {
  const preference = useToggleSetting(result.setting, { activeClientId });
  const disabled = preference.isLoading || !preference.isAvailable;
  const stateLabel = getToggleStateLabel(
    preference.isLoading,
    preference.isAvailable,
    preference.value,
  );
  const setValue = (checked: boolean) => {
    if (disabled) return;
    void preference.setValue(checked);
  };

  return (
    <ResultFrame
      id={optionId}
      index={index}
      label={`${result.title}, ${stateLabel}. Toggle setting`}
      selected={selected}
      totalResults={totalResults}
      disabled={disabled}
      onActivate={() => setValue(!preference.value)}
      onPoint={onPoint}
    >
      <SlidersHorizontal className="h-4 w-4 shrink-0 text-muted-foreground" />
      <ResultLabel result={result} query={query} />
      <span className="shrink-0 text-xs text-muted-foreground">{stateLabel}</span>
      <Switch
        checked={preference.value}
        disabled={disabled}
        aria-hidden="true"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onCheckedChange={setValue}
      />
    </ResultFrame>
  );
}

function ResultFrame({
  children,
  disabled = false,
  id,
  index,
  label,
  selected,
  totalResults,
  onActivate,
  onPoint,
}: {
  children: ReactNode;
  disabled?: boolean;
  id: string;
  index: number;
  label: string;
  selected: boolean;
  totalResults: number;
  onActivate: () => void;
  onPoint: () => void;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-disabled={disabled || undefined}
      aria-label={label}
      aria-posinset={index + 1}
      aria-selected={selected}
      aria-setsize={totalResults}
      data-command-palette-item=""
      data-disabled={disabled ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      onClick={() => { if (!disabled) onActivate(); }}
      onMouseDown={(event) => event.preventDefault()}
      onPointerMove={onPoint}
      className="box-border flex h-13 cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-sm text-foreground outline-none data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
    >
      {children}
    </div>
  );
}

function ResultLabel({
  result,
  query,
}: {
  result: CommandPaletteSearchItem;
  query: string;
}) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate font-medium">
        <HighlightedSearchText text={result.title} query={query} />
      </span>
      <span className="block truncate text-xs text-muted-foreground">
        <HighlightedSearchText text={result.category} query={query} />
      </span>
    </span>
  );
}

function getToggleStateLabel(
  isLoading: boolean,
  isAvailable: boolean,
  value: boolean,
): string {
  if (isLoading) return "Loading";
  if (!isAvailable) return "Unavailable";
  return value ? "On" : "Off";
}

function HighlightedSearchText({ text, query }: { text: string; query: string }) {
  return highlightSearchText(text, query).map((part, index) =>
    part.matched ? (
      <mark
        key={`${index}:${part.text}`}
        className="rounded bg-primary text-primary-foreground"
      >
        {part.text}
      </mark>
    ) : (
      part.text
    ));
}
