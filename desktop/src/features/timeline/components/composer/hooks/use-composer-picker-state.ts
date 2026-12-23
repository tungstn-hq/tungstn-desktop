import { emojiKeys } from "../../timeline-shortcuts";
import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";

interface ComposerPickerState {
  emojiPickerOpen: boolean;
  gifPickerOpen: boolean;
  setEmojiPickerOpen: Dispatch<SetStateAction<boolean>>;
  setGifPickerOpen: Dispatch<SetStateAction<boolean>>;
  emojiPickerButtonRef: RefObject<HTMLButtonElement | null>;
  emojiPickerRef: RefObject<HTMLDivElement | null>;
  gifPickerButtonRef: RefObject<HTMLButtonElement | null>;
  gifPickerRef: RefObject<HTMLDivElement | null>;
}

export function useComposerPickerState(containerRef?: RefObject<HTMLElement | null>): ComposerPickerState {
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [gifPickerOpen, setGifPickerOpen] = useState(false);
  const emojiPickerButtonRef = useRef<HTMLButtonElement>(null);
  const emojiPickerRef = useRef<HTMLDivElement>(null);
  const gifPickerButtonRef = useRef<HTMLButtonElement>(null);
  const gifPickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!emojiPickerOpen && !gifPickerOpen) return;

    function onMouseDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (emojiPickerRef.current?.contains(target)) return;
      if (emojiPickerButtonRef.current?.contains(target)) return;
      if (gifPickerRef.current?.contains(target)) return;
      if (gifPickerButtonRef.current?.contains(target)) return;
      setEmojiPickerOpen(false);
      setGifPickerOpen(false);
    }

    document.addEventListener("mousedown", onMouseDown);
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== emojiKeys.dismiss) return;
      if (containerRef?.current && event.target instanceof Element && !containerRef.current.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      setEmojiPickerOpen(false);
      setGifPickerOpen(false);
      (emojiPickerOpen ? emojiPickerButtonRef : gifPickerButtonRef).current?.focus();
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [containerRef, emojiPickerOpen, gifPickerOpen]);

  return {
    emojiPickerOpen,
    gifPickerOpen,
    setEmojiPickerOpen,
    setGifPickerOpen,
    emojiPickerButtonRef,
    emojiPickerRef,
    gifPickerButtonRef,
    gifPickerRef,
  };
}
