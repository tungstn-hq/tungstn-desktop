import { paletteKeys } from "./palette-shortcuts";
import { useRoomStore } from "@/stores/room-store";
import { filterCurrentRooms } from "@/lib/room-upgrades";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { VList, type VListHandle } from "virtua";
import type { AppCommand } from "@/core/commands/types";
import type { SettingDefinition, SettingsSectionDefinition } from "@/features/settings";
import { createCommandPaletteSearchIndex } from "./command-palette-search";
import { CommandPaletteResultItem } from "./command-palette-result-item";
import { buildCommandPaletteResults, type CommandPaletteResult } from "./command-palette-result-model";

const RESULT_ROW_HEIGHT = 52;
const MAX_LIST_HEIGHT = 384;
const LIST_PADDING = 16;
const PAGE_STEP = Math.floor(MAX_LIST_HEIGHT / RESULT_ROW_HEIGHT) - 1;

interface CommandPaletteContentProps {
  activeClientId: string | null;
  commands: AppCommand[];
  registeredSettings: readonly SettingDefinition[];
  sectionsById: Map<string, SettingsSectionDefinition>;
  onOpenSetting: (setting: SettingDefinition) => void;
  onRunCommand: (command: AppCommand) => void;
}

export function CommandPaletteContent({
  activeClientId,
  commands,
  registeredSettings,
  sectionsById,
  onOpenSetting,
  onRunCommand,
}: CommandPaletteContentProps) {
  const { t } = useTranslation();
  const listId = useId();
  const listRef = useRef<VListHandle>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const normalizedQuery = query.trim();
  const rooms = useRoomStore((state) => state.rooms);
  const allResults = useMemo(
    (): CommandPaletteResult[] => [
      ...filterCurrentRooms(rooms.filter((room) => room.client_id === activeClientId && (room.membership === "Joined" || room.membership === "Invited"))).map((room) => ({
        kind: "conversation" as const, room, id: `conversation:${room.room_id}`, title: room.display_name,
        category: room.room_id, aliases: [room.room_id],
      })),
      ...buildCommandPaletteResults(t, commands, registeredSettings, sectionsById),
    ],
    [activeClientId, commands, registeredSettings, rooms, sectionsById, t],
  );
  const searchIndex = useMemo(
    () => createCommandPaletteSearchIndex(allResults),
    [allResults],
  );
  const results = useMemo(
    () => normalizedQuery
      ? searchIndex.search(normalizedQuery).map((result) => result.item)
      : allResults,
    [allResults, normalizedQuery, searchIndex],
  );
  const selectedIndex = results.length === 0
    ? -1
    : Math.min(activeIndex, results.length - 1);
  const selectedResult = results[selectedIndex];
  const selectedOptionId = selectedResult
    ? commandPaletteOptionId(listId, selectedResult.id)
    : undefined;
  const listHeight = Math.min(
    MAX_LIST_HEIGHT,
    results.length * RESULT_ROW_HEIGHT + LIST_PADDING,
  );
  const keptMountedIndexes = selectedIndex >= 0 ? [selectedIndex] : [];

  useEffect(() => {
    if (results.length > 0) {
      listRef.current?.scrollToIndex(0);
    }
  }, [normalizedQuery, results.length]);

  const selectIndex = (nextIndex: number) => {
    if (results.length === 0) return;
    const boundedIndex = Math.max(0, Math.min(nextIndex, results.length - 1));
    setActiveIndex(boundedIndex);
    listRef.current?.scrollToIndex(boundedIndex, { align: "nearest" });
  };

  const activateSelectedResult = () => {
    if (!selectedOptionId) return;
    document.getElementById(selectedOptionId)?.click();
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const handled = handleNavigationKey(
      event.key,
      selectedIndex,
      results.length,
      selectIndex,
      activateSelectedResult,
    );
    if (handled) event.preventDefault();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-card">
      <input
        autoFocus
        role="combobox"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded="true"
        aria-label="Command palette"
        aria-activedescendant={selectedOptionId}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(0);
        }}
        onKeyDown={handleInputKeyDown}
        className="h-12 w-full shrink-0 border-b border-border bg-transparent pl-4 pr-14 text-sm outline-none placeholder:text-muted-foreground"
        placeholder="Search conversations, commands and settings"
      />
      {results.length > 0 ? (
        <VList
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Conversations, commands and settings"
          data={results}
          itemSize={RESULT_ROW_HEIGHT}
          keepMounted={keptMountedIndexes}
          style={{ height: listHeight }}
          className="box-border min-h-0 max-h-[calc(100dvh-5rem)] shrink p-2 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
        >
          {(result, index) => (
            <CommandPaletteResultItem
              key={result.id}
              activeClientId={activeClientId}
              index={index}
              optionId={commandPaletteOptionId(listId, result.id)}
              query={normalizedQuery}
              result={result}
              selected={index === selectedIndex}
              totalResults={results.length}
              onOpenSetting={onOpenSetting}
              onPoint={() => setActiveIndex(index)}
              onRunCommand={onRunCommand}
            />
          )}
        </VList>
      ) : (
        <EmptyResults id={listId} query={normalizedQuery} />
      )}
    </div>
  );
}

function EmptyResults({ id, query }: { id: string; query: string }) {
  return (
    <div id={id} role="listbox" className="min-h-0 overflow-y-auto">
      <div role="status" className="px-3 py-8 text-center text-sm text-muted-foreground wrap-anywhere">
        No conversations, commands or settings found for <span className="font-medium">“{query}”</span>.
      </div>
    </div>
  );
}

function handleNavigationKey(
  key: string,
  selectedIndex: number,
  resultCount: number,
  selectIndex: (index: number) => void,
  activateSelectedResult: () => void,
): boolean {
  if (resultCount === 0) return false;

  switch (key) {
    case paletteKeys.next:
      selectIndex(selectedIndex + 1);
      return true;
    case paletteKeys.previous:
      selectIndex(selectedIndex - 1);
      return true;
    case paletteKeys.pageDown:
      selectIndex(selectedIndex + PAGE_STEP);
      return true;
    case paletteKeys.pageUp:
      selectIndex(selectedIndex - PAGE_STEP);
      return true;
    case paletteKeys.first:
      selectIndex(0);
      return true;
    case paletteKeys.last:
      selectIndex(resultCount - 1);
      return true;
    case paletteKeys.open:
      activateSelectedResult();
      return true;
    default:
      return false;
  }
}

function commandPaletteOptionId(listId: string, resultId: string): string {
  return `${listId}-${resultId}`;
}
