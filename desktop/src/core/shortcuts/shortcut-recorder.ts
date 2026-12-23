import {
  isModifierKeyEvent,
  normalizeKeyEvent,
  normalizeMouseEvent,
} from "./normalize-key-event";

const PRIMARY_MOUSE_BUTTON = 0;

export function installFocusedBrowserShortcutRecorder(
  onCommit: (shortcut: string) => void,
): () => void {
  let committed = false;
  const pressedModifierKeys = new Set<string>();
  let modifierCandidate: string | null = null;

  const stopRecordingEvent = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const commit = (shortcut: string | null) => {
    if (committed || !shortcut) return;
    committed = true;
    onCommit(shortcut);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    stopRecordingEvent(event);
    if (isModifierKeyEvent(event)) {
      const modifierKey = event.code || event.key;
      pressedModifierKeys.add(modifierKey);
      modifierCandidate =
        pressedModifierKeys.size === 1 ? modifierKey : null;
      return;
    }
    commit(normalizeKeyEvent(event));
  };

  const onKeyUp = (event: KeyboardEvent) => {
    stopRecordingEvent(event);
    if (!isModifierKeyEvent(event)) return;
    const modifierKey = event.code || event.key;
    const shouldCommit =
      pressedModifierKeys.size === 1 && modifierCandidate === modifierKey;
    pressedModifierKeys.delete(modifierKey);
    if (pressedModifierKeys.size === 0) modifierCandidate = null;
    if (shouldCommit) commit(normalizeKeyEvent(event));
  };

  const onMouseDown = (event: MouseEvent) => {
    stopRecordingEvent(event);
    if (event.button === PRIMARY_MOUSE_BUTTON) return;
    commit(normalizeMouseEvent(event));
  };

  const onMouseUp = (event: MouseEvent) => {
    stopRecordingEvent(event);
  };

  const onContextMenu = (event: MouseEvent) => {
    stopRecordingEvent(event);
  };

  window.addEventListener("keydown", onKeyDown, { capture: true });
  window.addEventListener("keyup", onKeyUp, { capture: true });
  window.addEventListener("mousedown", onMouseDown, { capture: true });
  window.addEventListener("mouseup", onMouseUp, { capture: true });
  window.addEventListener("contextmenu", onContextMenu, { capture: true });

  return () => {
    window.removeEventListener("keydown", onKeyDown, { capture: true });
    window.removeEventListener("keyup", onKeyUp, { capture: true });
    window.removeEventListener("mousedown", onMouseDown, { capture: true });
    window.removeEventListener("mouseup", onMouseUp, { capture: true });
    window.removeEventListener("contextmenu", onContextMenu, {
      capture: true,
    });
  };
}
