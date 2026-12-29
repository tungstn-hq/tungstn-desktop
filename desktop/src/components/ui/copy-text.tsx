/**
 * CopyText — click to copy, then animates through three phases:
 *   1. "Copied" label glows and fades
 *   2. Original text types back character by character, each new char glowing
 *   3. Returns to idle
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

const KEYFRAMES = `
@keyframes copy-text-glow {
  0%   { color: var(--app-color-primary); text-shadow: 0 0 8px var(--app-color-primary); }
  100% { color: inherit; text-shadow: none; }
}
`;

type Phase = "idle" | "copied" | "typing";

interface CopyTextProps {
  text: string;
  copiedLabel?: string;
  /** Duration to show the "copied" label before typing back (ms). */
  copiedHoldMs?: number;
  /** Delay between each character when typing back (ms). */
  typeIntervalMs?: number;
  /** Duration of the per-character glow animation (ms). */
  glowDurationMs?: number;
  className?: string;
}

function renderTypedText(
  text: string,
  typedCount: number,
  glowDurationMs: number,
) {
  if (typedCount === 0) return "\u00A0";

  return text.slice(0, typedCount).split("").map((char, index) => {
    const isNewCharacter = index === typedCount - 1;

    return (
      <span
        key={index}
        style={
          isNewCharacter
            ? { animation: `copy-text-glow ${glowDurationMs}ms ease-out forwards` }
            : undefined
        }
      >
        {char}
      </span>
    );
  });
}

export function CopyText({
  text,
  copiedLabel = "Copied",
  copiedHoldMs = 700,
  typeIntervalMs = 40,
  glowDurationMs = 400,
  className,
}: CopyTextProps) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("idle");
  const [typedCount, setTypedCount] = useState(0);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestRef = useRef(0);

  useEffect(() => {
    setPhase("idle");
    return () => {
      requestRef.current++;
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
    };
  }, [text]);

  const handleClick = async () => {
    const request = ++requestRef.current;
    if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
    setPhase("idle");
    setTypedCount(0);
    try {
      await writeClipboardText(text);
      if (requestRef.current !== request) return;
      setPhase("copied");
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null;
        setPhase("typing");
        setTypedCount(0);
      }, copiedHoldMs);
    } catch {
      if (requestRef.current !== request) return;
      toast.error(t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." }));
    }
  };

  useEffect(() => {
    if (phase !== "typing") return;
    if (typedCount >= text.length) {
      setPhase("idle");
      return;
    }
    const t = setTimeout(() => setTypedCount((c) => c + 1), typeIntervalMs);
    return () => clearTimeout(t);
  }, [phase, typedCount, text.length, typeIntervalMs]);

  return (
    <>
      <style>{KEYFRAMES}</style>
      <Button
        type="button"
        variant="ghost"
        size="inline"
        onClick={handleClick}
        className={cn(
          "cursor-copy hover:bg-transparent hover:text-current",
          className,
        )}
      >
        {phase === "idle" && text}

        {phase === "copied" && (
          <span style={{ animation: `copy-text-glow ${glowDurationMs * 2}ms ease-out forwards` }}>
            {copiedLabel}
          </span>
        )}

        {phase === "typing" && (
          renderTypedText(text, typedCount, glowDurationMs)
        )}
      </Button>
    </>
  );
}
