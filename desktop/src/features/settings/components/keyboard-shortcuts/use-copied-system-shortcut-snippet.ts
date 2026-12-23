import { useClipboardCopy } from "@/hooks/use-clipboard-copy";
import type { CopiedSystemShortcutSnippet } from "./system-shortcut-actions";

export function useCopiedSystemShortcutSnippet() {
  const { copiedValue: copiedSnippet, copy } = useClipboardCopy<CopiedSystemShortcutSnippet>(null);

  const copySnippet = (
    snippet: CopiedSystemShortcutSnippet,
    text: string,
  ) => {
    const normalized = text
      .split("\n")
      .map((line) => line.trimStart())
      .join("\n")
      .trimEnd();
    if (normalized.length === 0) return;

    void copy(normalized, snippet);
  };

  return {
    copiedSnippet,
    copySnippet,
  };
}
