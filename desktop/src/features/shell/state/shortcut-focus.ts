// Capture selection before a keyboard-opened dialog takes focus. A palette
// command can hand this same return target on to the next dialog.
export function captureShortcutFocus(): () => void {
  const target = typeof document === "undefined" ? null : document.activeElement;
  if (!target || !(target instanceof HTMLElement)) return () => {};
  const selection = document.getSelection();
  const range = selection?.rangeCount && target.contains(selection.anchorNode) && target.contains(selection.focusNode)
    ? selection.getRangeAt(0).cloneRange()
    : null;
  const input = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
  const start = input?.selectionStart;
  const end = input?.selectionEnd;
  const direction = input?.selectionDirection;
  return () => {
    if (!target.isConnected || target.closest("[inert], [aria-hidden='true']")) return;
    target.focus({ preventScroll: true });
    if (input && start != null && end != null) {
      input.setSelectionRange(start, end, direction ?? undefined);
    } else if (range && target.contains(range.commonAncestorContainer)) {
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  };
}
