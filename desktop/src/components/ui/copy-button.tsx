import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { writeClipboardText } from "@/core/platform/clipboard";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import { SimpleTooltip } from "@/components/ui/tooltip";

export function CopyButton({ text, label, className }: {
    text: string;
    label?: string;
    className?: string;
}) {
    const { t } = useTranslation();
    const [copiedValue, setCopiedValue] = useState<{ text: string } | null>(null);
    const copied = copiedValue?.text === text;
    const buttonLabel = copied
        ? t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" })
        : label ?? t("common.actions.copy", { defaultValue: "Copy" });
    const Icon = copied ? Check : Copy;

    useEffect(() => {
        if (!copiedValue) return;
        const timer = window.setTimeout(() => setCopiedValue(null), 2000);
        return () => window.clearTimeout(timer);
    }, [copiedValue]);

    return (
        <SimpleTooltip content={buttonLabel}>
            <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={cn("shrink-0 text-muted-foreground", className)}
                aria-label={buttonLabel}
                onClick={(event) => {
                    event.stopPropagation();
                    void writeClipboardText(text)
                        .then(() => setCopiedValue({ text }))
                        .catch(() => setCopiedValue(null));
                }}
            >
                <Icon className={cn("h-3.5 w-3.5", copied && "text-emerald-600")} aria-hidden="true" />
            </Button>
        </SimpleTooltip>
    );
}
