import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Code2, Maximize2, Minimize2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ContentFrame, ContentGutter, ContentGutterActions, ContentGutterBadge, ContentGutterText } from "@/components/ui/content-gutter";
import { CopyButton } from "@/components/ui/copy-button";
import type { HighlightedCode } from "../../rich-text/highlight";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { AttachmentFilename } from "../media/attachment-filename";

export function CodeBlock({
    code,
    filename,
    sizeLabel,
    actions,
}: {
    code: HighlightedCode;
    filename?: string;
    sizeLabel?: string;
    actions?: ReactNode;
}) {
    const { t } = useTranslation();
    const contentId = useId();
    const contentRef = useRef<HTMLSpanElement>(null);
    const [collapsed, setCollapsed] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [overflows, setOverflows] = useState(false);
    const innerHtml = useMemo(() => ({ __html: code.html }), [code.html]);
    const label = filename ?? t("timeline.codeBlock.label", { defaultValue: "Code block" });
    const toggleLabel = collapsed
        ? t("timeline.codeBlock.actions.restore", { defaultValue: "Show code block" })
        : t("timeline.codeBlock.actions.collapse", { defaultValue: "Collapse code block" });
    const ExpandIcon = expanded ? ChevronUp : ChevronDown;
    const expandLabel = expanded
        ? t("timeline.codeBlock.actions.showLess", { defaultValue: "Show less" })
        : t("timeline.codeBlock.actions.expand", { defaultValue: "Show more" });
    let state = "preview";
    if (expanded) state = "expanded";
    if (collapsed) state = "collapsed";

    useLayoutEffect(() => {
        const content = contentRef.current;
        if (!content || collapsed || expanded) return;
        const measure = () => setOverflows(content.scrollHeight > content.clientHeight + 1);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(content);
        if (content.firstElementChild) observer.observe(content.firstElementChild);
        return () => observer.disconnect();
    }, [code.html, collapsed, expanded]);

    return (
        <ContentFrame
            className="mx-code-block-frame"
            data-code-block-state={state}
        >
            <div id={contentId} hidden={collapsed} className="p-3">
                <pre
                    className="mx-code-block m-0! min-w-0 max-w-full whitespace-pre-wrap wrap-anywhere rounded-md bg-transparent! p-0! text-xs"
                    data-code-language={code.language}
                >
                    <code className={`hljs block min-w-0 max-w-full ${code.language ? `language-${code.language}` : ""}`}>
                        <span
                            ref={contentRef}
                            className={`mx-code-block-content block min-w-0 ${expanded ? "max-h-none" : "max-h-68 overflow-hidden"}`}
                        >
                            <span
                                className={`block w-full min-w-0 ${overflows && !expanded ? "mask-b-from-60 mask-b-to-68" : ""}`}
                                dangerouslySetInnerHTML={innerHtml}
                            />
                        </span>
                    </code>
                </pre>
            </div>
            <ContentGutter
                separator={!collapsed}
                data-code-block-footer="true"
            >
                {collapsed && <Code2 className="ml-2 h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                {!collapsed && overflows && (
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground"
                        aria-controls={contentId}
                        aria-expanded={expanded}
                        data-code-block-expand="true"
                        onClick={(event) => {
                            event.stopPropagation();
                            setExpanded(!expanded);
                        }}
                    >
                        <ExpandIcon className="h-3.5 w-3.5" aria-hidden="true" />
                        <ContentGutterText>{expandLabel}</ContentGutterText>
                    </Button>
                )}
                {(filename || collapsed || !code.language) && (
                    <ContentGutterText className="min-w-0 flex-1" title={label}>
                        {filename ? <AttachmentFilename filename={filename} /> : label}
                    </ContentGutterText>
                )}
                {sizeLabel && <ContentGutterText className="shrink-0">{sizeLabel}</ContentGutterText>}
                <ContentGutterActions>
                    {code.language && (
                        <ContentGutterBadge data-code-language-badge="true">
                            {code.language}
                        </ContentGutterBadge>
                    )}
                    <CopyButton
                        text={code.text}
                        label={t("timeline.codeBlock.actions.copy", { defaultValue: "Copy code" })}
                    />
                    {actions}
                    <SimpleTooltip content={toggleLabel}>
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="shrink-0 text-muted-foreground"
                            aria-label={toggleLabel}
                            aria-controls={contentId}
                            aria-expanded={!collapsed}
                            data-code-block-toggle="true"
                            onClick={(event) => {
                                event.stopPropagation();
                                setCollapsed(!collapsed);
                                setExpanded(false);
                            }}
                        >
                            {collapsed
                                ? <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                                : <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />}
                        </Button>
                    </SimpleTooltip>
                </ContentGutterActions>
            </ContentGutter>
        </ContentFrame>
    );
}
