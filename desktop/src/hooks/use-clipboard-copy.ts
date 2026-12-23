import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { writeClipboardText } from "@/lib/clipboard";

/** Settled copy feedback, scoped to the displayed item and most recent request. */
export function useClipboardCopy<T>(scope: unknown, feedbackMs = 1600) {
  const { t } = useTranslation();
  const [copiedValue, setCopiedValue] = useState<{ scope: unknown; value: T } | null>(null);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopiedValue(null);
    return () => {
      request.current++;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [scope]);

  const copy = async (text: string, value: T) => {
    const current = ++request.current;
    if (timer.current !== null) clearTimeout(timer.current);
    setCopiedValue(null);
    try {
      await writeClipboardText(text);
      if (request.current !== current) return;
      setCopiedValue({ scope, value });
      timer.current = setTimeout(() => {
        setCopiedValue(null);
        timer.current = null;
      }, feedbackMs);
    } catch {
      if (request.current !== current) return;
      toast.error(t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." }));
    }
  };

  return { copiedValue: copiedValue && copiedValue.scope === scope ? copiedValue.value : null, copy };
}
