import { Loader2 } from "lucide-react";
import { slashKeys } from "../timeline-shortcuts";
import { Fragment, forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { defaultSlashCommandController, type SlashCommandDraft, type SlashCommandParameterDraft } from "./composer-slash-commands";

export type SlashCommandParameterTone =
    | "neutral"
    | "loading"
    | "success"
    | "info"
    | "warning"
    | "destructive";

export interface SlashCommandParameterRenderMetadata {
    state?: "valid" | "loading" | "invalid";
    tone?: SlashCommandParameterTone;
    hint?: string | null;
    hintTone?: "muted" | "destructive";
    showLoadingSpinner?: boolean;
}

export type SlashCommandParameterRenderMetadataMap = ReadonlyMap<string, SlashCommandParameterRenderMetadata>;

const PARAMETER_TONE_CLASS_NAMES: Record<SlashCommandParameterTone, string> = {
    neutral: "border-border bg-background/40 text-foreground",
    loading: "border-primary/40 bg-primary/5 text-foreground",
    success: "border-success/55 bg-success/10 text-foreground",
    info: "border-primary/50 bg-primary/10 text-foreground",
    warning: "border-warning/55 bg-warning/10 text-foreground",
    destructive: "border-destructive/60 bg-destructive/10 text-foreground",
};

function resolveParameterChipTone(
    parameter: SlashCommandParameterDraft,
    metadata: SlashCommandParameterRenderMetadata | undefined,
): SlashCommandParameterTone {
    if (parameter.validation.state === "invalid") return "destructive";
    if (metadata?.tone) return metadata.tone;
    if (metadata?.state === "valid") return "success";
    if (metadata?.state === "loading") return "loading";
    if (metadata?.state === "invalid") return "destructive";
    return "neutral";
}

interface ComposerSlashCommandInputProps {
    value: string;
    cursorPosition?: number;
    draft: SlashCommandDraft;
    className?: string;
    parameterMetadata?: SlashCommandParameterRenderMetadataMap;
    onValueChange: (value: string, cursorPosition: number) => void;
    onSubmit: () => void;
    onShiftSubmit?: () => boolean;
    onBeforeCancel?: () => boolean;
    onCancel: () => void;
    onPasteFiles: (files: File[]) => void;
}

function getParameterInputType(parameter: SlashCommandParameterDraft): "number" | "text" {
    return parameter.definition.type === "number" ? "number" : "text";
}

function getParameterCursorPosition(parameter: SlashCommandParameterDraft, input: HTMLInputElement): number {
    const caret = input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
    return parameter.start + (caret ?? input.value.length);
}

function findParameterForOffset(
    draft: SlashCommandDraft,
    offset: number,
): SlashCommandParameterDraft | null {
    return draft.parameters.find((parameter) => (
        offset >= parameter.start && offset <= parameter.end
    )) ?? draft.parameters.find((parameter) => parameter.start === parameter.end && offset <= parameter.start) ?? null;
}

function previousFilledParameter(
    draft: SlashCommandDraft,
    parameter: SlashCommandParameterDraft,
): SlashCommandParameterDraft | null {
    const currentIndex = draft.parameters.findIndex((candidate) => candidate.definition.id === parameter.definition.id);
    const beforeCurrent = draft.parameters
        .slice(0, Math.max(0, currentIndex))
        .toReversed()
        .find((candidate) => candidate.value.length > 0);
    if (beforeCurrent) return beforeCurrent;

    return draft.parameters.toReversed().find((candidate) => candidate.value.length > 0) ?? null;
}

interface DetachedSlashParameters {
    commandId: string;
    baseValue: string;
    pendingFromValue: string | null;
    values: ReadonlyMap<string, string>;
}

type DetachedReconciliation =
    | { kind: "active"; values: ReadonlyMap<string, string> }
    | { kind: "update_detached"; nextState: DetachedSlashParameters }
    | { kind: "reattach"; values: ReadonlyMap<string, string>; nextValue: string; nextCursor: number }
    | { kind: "clear" };

function hasDetachedParameterGap(
    parameters: readonly SlashCommandParameterDraft[],
    values: ReadonlyMap<string, string>,
): boolean {
    return parameters.some((candidate, index) => (
        (values.get(candidate.definition.id)?.trim().length ?? 0) === 0
        && parameters
            .slice(index + 1)
            .some((later) => (values.get(later.definition.id)?.length ?? 0) > 0)
    ));
}

function buildDetachedBaseValue(
    commandName: string,
    parameters: readonly SlashCommandParameterDraft[],
    values: ReadonlyMap<string, string>,
): string {
    const firstEmptyIndex = parameters.findIndex(
        (candidate) => (values.get(candidate.definition.id)?.trim().length ?? 0) === 0,
    );
    const prefixParts = parameters
        .slice(0, Math.max(0, firstEmptyIndex))
        .map((candidate) => values.get(candidate.definition.id) ?? "");
    return prefixParts.length > 0
        ? `/${commandName} ${prefixParts.join(" ")} `
        : `/${commandName} `;
}

function reconcileDetachedParameters(
    detachedState: DetachedSlashParameters | null,
    draft: SlashCommandDraft,
    value: string,
    cursorPosition: number | undefined,
): DetachedReconciliation | null {
    if (!detachedState) return null;
    if (detachedState.commandId !== draft.command.id) return { kind: "clear" };
    if (detachedState.baseValue === value) {
        if (detachedState.pendingFromValue !== null) {
            return {
                kind: "update_detached",
                nextState: {
                    ...detachedState,
                    pendingFromValue: null,
                },
            };
        }
        return { kind: "active", values: detachedState.values };
    }
    if (detachedState.pendingFromValue !== null && value === detachedState.pendingFromValue) {
        return { kind: "active", values: detachedState.values };
    }
    if (!value.startsWith(detachedState.baseValue)) return { kind: "clear" };

    const firstEmptyIndex = draft.parameters.findIndex(
        (candidate) => (detachedState.values.get(candidate.definition.id)?.trim().length ?? 0) === 0,
    );
    if (firstEmptyIndex < 0) return { kind: "clear" };

    const trailingParameters = draft.parameters.slice(firstEmptyIndex + 1);
    if (trailingParameters.some((candidate) => candidate.value.length > 0)) {
        return { kind: "clear" };
    }

    const filledFirstEmpty = draft.parameters[firstEmptyIndex];
    if (!filledFirstEmpty || filledFirstEmpty.value.trim().length === 0) {
        return {
            kind: "update_detached",
            nextState: {
                ...detachedState,
                baseValue: value,
                pendingFromValue: null,
            },
        };
    }

    const mergedValues = new Map(
        draft.parameters.map((candidate, index) => [
            candidate.definition.id,
            index <= firstEmptyIndex
                ? candidate.value
                : (detachedState.values.get(candidate.definition.id) ?? ""),
        ]),
    );
    if (hasDetachedParameterGap(draft.parameters, mergedValues)) {
        const nextBaseValue = buildDetachedBaseValue(draft.command.name, draft.parameters, mergedValues);
        return {
            kind: "update_detached",
            nextState: {
                commandId: draft.command.id,
                baseValue: nextBaseValue,
                pendingFromValue: nextBaseValue !== value ? value : null,
                values: mergedValues,
            },
        };
    }

    const trailingParts = trailingParameters
        .map((candidate) => mergedValues.get(candidate.definition.id) ?? "")
        .filter((candidateValue) => candidateValue.length > 0);
    if (trailingParts.length === 0) return { kind: "clear" };

    const nextValue = `${value.trimEnd()} ${trailingParts.join(" ")}`;
    return {
        kind: "reattach",
        values: mergedValues,
        nextValue,
        nextCursor: Math.min(cursorPosition ?? value.length, nextValue.length),
    };
}

function getActiveDetachedValues(
    reconciliation: DetachedReconciliation | null,
): ReadonlyMap<string, string> | null {
    if (!reconciliation || reconciliation.kind === "clear") return null;
    if (reconciliation.kind === "update_detached") return reconciliation.nextState.values;
    return reconciliation.values;
}

export const ComposerSlashCommandInput = forwardRef<ComposerEditorHandle, ComposerSlashCommandInputProps>(
    function ComposerSlashCommandInput({
        value,
        cursorPosition,
        draft,
        className,
        parameterMetadata,
        onValueChange,
        onSubmit,
        onShiftSubmit,
        onBeforeCancel,
        onCancel,
        onPasteFiles,
    }, ref) {
        const rootRef = useRef<HTMLDivElement | null>(null);
        const commandInput = useRef<HTMLInputElement>(null);
        const inputRefs = useRef(new Map<string, HTMLInputElement>());
        const restoring = useRef(false);
        const pendingFocusRef = useRef<{ parameterId: string; offset: number } | null>(null);
        const suppressNextSelectRef = useRef(false);
        const suppressSameTurnSelect = () => {
            suppressNextSelectRef.current = true;
            queueMicrotask(() => {
                suppressNextSelectRef.current = false;
            });
        };
        const [detachedState, setDetachedState] = useState<DetachedSlashParameters | null>(null);
        const reconciliation = reconcileDetachedParameters(detachedState, draft, value, cursorPosition);
        const activeDetached = getActiveDetachedValues(reconciliation);
        const displayParameters = activeDetached
            ? draft.parameters.map((parameter) => {
                const detachedValue = activeDetached.get(parameter.definition.id) ?? parameter.value;
                return {
                    ...parameter,
                    value: detachedValue,
                    validation: parameter.definition.validate(detachedValue),
                };
            })
            : draft.parameters;
        const displayDraft: SlashCommandDraft = activeDetached
            ? { ...draft, parameters: displayParameters }
            : draft;

        const focusParameter = (parameter: SlashCommandParameterDraft, start: number, end: number, options?: FocusOptions) => {
            const input = inputRefs.current.get(parameter.definition.id);
            if (!input) return false;

            const selectionStart = Math.max(0, Math.min(input.value.length, start - parameter.start));
            const selectionEnd = Math.max(0, Math.min(input.value.length, end - parameter.start));
            restoring.current = true;
            try {
                input.focus(options);
                if (input.selectionStart !== null) input.setSelectionRange(selectionStart, selectionEnd);
            } finally {
                restoring.current = false;
            }
            return true;
        };

        const savedParameter = cursorPosition === undefined ? undefined
            : displayParameters.find(parameter => cursorPosition <= parameter.end) ?? displayParameters.at(-1);
        const focusEditor = (options?: FocusOptions) => {
            if (commandInput.current) {
                commandInput.current.focus(options);
                const cursor = cursorPosition ?? value.length;
                commandInput.current.setSelectionRange(cursor, cursor);
                return;
            }
            if (savedParameter && cursorPosition !== undefined && focusParameter(savedParameter, cursorPosition, cursorPosition, options)) return;
            const target = displayParameters.find(parameter => parameter.validation.state !== "valid") ?? displayParameters[0];
            if (target && focusParameter(target, target.start, target.end, options)) return;
            rootRef.current?.focus(options);
        };
        useImperativeHandle(ref, () => ({
            focus: focusEditor,
            selectRange: (start: number, end: number) => {
                if (commandInput.current) {
                    commandInput.current.focus();
                    commandInput.current.setSelectionRange(start, end);
                    return;
                }
                const parameter = findParameterForOffset(displayDraft, start);
                if (parameter && focusParameter(parameter, start, end)) return;
                rootRef.current?.focus();
            },
        }), [cursorPosition, displayDraft]);

        useLayoutEffect(() => {
            if (reconciliation?.kind === "clear") {
                setDetachedState(null);
                return;
            }
            if (reconciliation?.kind === "update_detached") {
                setDetachedState(reconciliation.nextState);
                if (reconciliation.nextState.baseValue !== value) {
                    suppressSameTurnSelect();
                    onValueChange(reconciliation.nextState.baseValue, reconciliation.nextState.baseValue.length);
                }
                return;
            }
            if (reconciliation?.kind === "reattach") {
                setDetachedState(null);
                suppressSameTurnSelect();
                onValueChange(reconciliation.nextValue, reconciliation.nextCursor);
                return;
            }

            if (pendingFocusRef.current) {
                const pending = pendingFocusRef.current;
                pendingFocusRef.current = null;
                const input = inputRefs.current.get(pending.parameterId);
                if (input) {
                    const clampedOffset = Math.max(0, Math.min(input.value.length, pending.offset));
                    restoring.current = true;
                    try {
                        input.focus({ preventScroll: true });
                        if (input.selectionStart !== null) input.setSelectionRange(clampedOffset, clampedOffset);
                    } finally {
                        restoring.current = false;
                    }
                    return;
                }
            }

            if (activeDetached || cursorPosition === undefined || !savedParameter || !rootRef.current?.contains(document.activeElement)) return;
            const activeParameter = displayParameters.find(
                (parameter) => inputRefs.current.get(parameter.definition.id) === document.activeElement,
            );
            const targetParameter = activeParameter
                && cursorPosition >= activeParameter.start
                && cursorPosition <= activeParameter.end
                ? activeParameter
                : savedParameter;
            const input = inputRefs.current.get(targetParameter.definition.id);
            if (input && (document.activeElement !== input || getParameterCursorPosition(targetParameter, input) !== cursorPosition)) {
                focusParameter(targetParameter, cursorPosition, cursorPosition, { preventScroll: true });
            }
        }, [activeDetached, cursorPosition, displayParameters, onValueChange, reconciliation, savedParameter, value]);

        const reportCursor = (parameter: SlashCommandParameterDraft, input: HTMLInputElement) => {
            if (!restoring.current && !suppressNextSelectRef.current && !activeDetached) {
                onValueChange(value, getParameterCursorPosition(parameter, input));
            }
        };

        const applyParameterEdit = (
            parameter: SlashCommandParameterDraft,
            nextParameterValue: string,
            parameterCursorOffset: number,
        ): boolean => {
            const currentValues = new Map(
                displayParameters.map((candidate) => [
                    candidate.definition.id,
                    candidate.definition.id === parameter.definition.id ? nextParameterValue : candidate.value,
                ]),
            );
            if (hasDetachedParameterGap(displayParameters, currentValues)) {
                const baseValue = buildDetachedBaseValue(draft.command.name, displayParameters, currentValues);
                setDetachedState({
                    commandId: draft.command.id,
                    baseValue,
                    pendingFromValue: baseValue !== value ? value : null,
                    values: currentValues,
                });
                if (baseValue !== value) {
                    suppressSameTurnSelect();
                    onValueChange(baseValue, baseValue.length);
                }
                return true;
            }

            if (activeDetached) {
                const allEmpty = displayParameters.every(
                    (candidate) => (currentValues.get(candidate.definition.id)?.length ?? 0) === 0,
                );
                setDetachedState(null);
                if (allEmpty) {
                    const emptyCommandValue = `/${draft.command.name} `;
                    suppressSameTurnSelect();
                    onValueChange(emptyCommandValue, emptyCommandValue.length);
                    return true;
                }

                let nextValue = `/${draft.command.name}`;
                let targetStart = nextValue.length;
                for (const candidate of displayParameters) {
                    const candidateValue = currentValues.get(candidate.definition.id) ?? "";
                    if (!candidateValue) continue;
                    nextValue += " ";
                    if (candidate.definition.id === parameter.definition.id) {
                        targetStart = nextValue.length;
                    }
                    nextValue += candidateValue;
                }
                const clampedOffset = Math.max(0, Math.min(parameterCursorOffset, nextParameterValue.length));
                suppressSameTurnSelect();
                onValueChange(nextValue, targetStart + clampedOffset);
                return true;
            }

            const edit = defaultSlashCommandController.updateParameter(
                value,
                parameter.definition.id,
                nextParameterValue,
                parameterCursorOffset,
            );
            if (!edit) return false;

            suppressSameTurnSelect();
            onValueChange(edit.value, edit.cursorPosition);
            return true;
        };

        const handleParameterChange = (parameter: SlashCommandParameterDraft, input: HTMLInputElement) => {
            applyParameterEdit(parameter, input.value, input.selectionStart ?? input.value.length);
        };

        const clearParameter = (parameter: SlashCommandParameterDraft) => {
            if (!applyParameterEdit(parameter, "", 0)) return false;

            requestAnimationFrame(() => focusParameter(parameter, parameter.start, parameter.start));
            return true;
        };

        const handleParameterKeyDown = (
            event: KeyboardEvent<HTMLInputElement>,
            parameter: SlashCommandParameterDraft,
        ) => {
            const input = event.currentTarget;

            if (event.key === slashKeys.cancel) {
                event.preventDefault();
                event.stopPropagation();

                if (onBeforeCancel?.()) {
                    return;
                }

                if (parameter.value.length > 0) {
                    clearParameter(parameter);
                    return;
                }

                const filledParameter = previousFilledParameter(displayDraft, parameter);
                if (filledParameter) {
                    clearParameter(filledParameter);
                    return;
                }

                suppressSameTurnSelect();
                onCancel();
                return;
            }

            if (
                event.key === slashKeys.remove
                && input.value.length === 0
                && input.selectionStart === 0
                && input.selectionEnd === 0
            ) {
                if (displayParameters.every((candidate) => candidate.value.length === 0)) {
                    event.preventDefault();
                    event.stopPropagation();
                    suppressSameTurnSelect();
                    onCancel();
                    return;
                }

                const currentIndex = displayParameters.findIndex(
                    (candidate) => candidate.definition.id === parameter.definition.id,
                );
                const previousParameter = currentIndex > 0 ? displayParameters[currentIndex - 1] : null;
                if (previousParameter) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (activeDetached) {
                        const prevInput = inputRefs.current.get(previousParameter.definition.id);
                        if (prevInput) {
                            const endOffset = prevInput.value.length;
                            restoring.current = true;
                            try {
                                prevInput.focus();
                                prevInput.setSelectionRange(endOffset, endOffset);
                            } finally {
                                restoring.current = false;
                            }
                        }
                        return;
                    }
                    const nextValue = value.slice(previousParameter.end).trim().length === 0
                        ? value.slice(0, previousParameter.end)
                        : value;
                    suppressSameTurnSelect();
                    onValueChange(nextValue, previousParameter.end);
                    requestAnimationFrame(() => focusParameter(previousParameter, previousParameter.end, previousParameter.end));
                    return;
                }
            }

            if (
                activeDetached
                && event.key === slashKeys.advance
                && !event.nativeEvent.isComposing
                && !event.shiftKey
                && !event.ctrlKey
                && !event.metaKey
                && !event.altKey
            ) {
                event.preventDefault();
                event.stopPropagation();

                const focusOrSeedDetachedParameter = (target: SlashCommandParameterDraft) => {
                    if (!target.value && target.definition.initialText) {
                        pendingFocusRef.current = {
                            parameterId: target.definition.id,
                            offset: target.definition.initialText.length,
                        };
                        applyParameterEdit(target, target.definition.initialText, target.definition.initialText.length);
                        return;
                    }
                    const targetInput = inputRefs.current.get(target.definition.id);
                    if (targetInput) {
                        restoring.current = true;
                        try {
                            targetInput.focus({ preventScroll: true });
                            if (targetInput.selectionStart !== null) {
                                targetInput.setSelectionRange(0, targetInput.value.length);
                            }
                        } finally {
                            restoring.current = false;
                        }
                    }
                };

                if (!parameter.value || parameter.validation.state !== "valid") {
                    focusOrSeedDetachedParameter(parameter);
                    return;
                }

                const currentIndex = displayParameters.findIndex(
                    (candidate) => candidate.definition.id === parameter.definition.id,
                );
                const nextParameter = displayParameters[currentIndex + 1]
                    ?? displayParameters.find((candidate) => candidate.validation.state !== "valid")
                    ?? null;
                if (!nextParameter) {
                    onSubmit();
                    return;
                }
                focusOrSeedDetachedParameter(nextParameter);
                return;
            }

            if (event.key === slashKeys.submit && event.shiftKey) {
                if (onShiftSubmit?.()) {
                    event.preventDefault();
                    event.stopPropagation();
                }
                return;
            }

            if (event.key === slashKeys.submit && !event.shiftKey) {
                event.preventDefault();
                onSubmit();
            }
        };

        return (
            <div
                ref={rootRef}
                tabIndex={-1}
                className={cn(
                    "composer-editor composer-editor-single-line flex min-w-0 items-center gap-1 overflow-x-auto !pl-12 !pr-[7.5rem] before:!left-12 before:!right-[7.5rem]",
                    value.length === 0 && "composer-editor-empty",
                    className,
                )}
                data-command-target="composer-input"
                data-slash-command-input-root={draft.command.name}
                onFocus={(event) => {
                    if (event.target === event.currentTarget && (savedParameter || commandInput.current)) focusEditor({ preventScroll: true });
                }}
                onKeyDown={(event) => {
                    if (draft.parameters.length || event.nativeEvent.isComposing || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
                    if (event.key !== "Escape" && event.key !== "Enter") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === slashKeys.cancel) onCancel();
                    else onSubmit();
                }}
            >
                {draft.parameters.length === 0 ? <input
                    ref={commandInput}
                    className="min-w-0 flex-1 bg-transparent font-bold text-foreground outline-none"
                    aria-label={draft.command.description}
                    data-composer-slash-command-name={draft.command.name}
                    value={value}
                    onChange={({ currentTarget }) => onValueChange(currentTarget.value, currentTarget.selectionEnd ?? currentTarget.value.length)}
                /> : <span
                    className="mr-1 inline-flex items-center align-baseline font-bold text-foreground"
                    data-composer-slash-command-name={draft.command.name}
                >
                    /{draft.command.name}
                </span>}
                {displayParameters.map((parameter) => {
                    const metadata = parameterMetadata?.get(parameter.definition.id);
                    const chipTone = resolveParameterChipTone(parameter, metadata);
                    const showSpinner = Boolean(metadata?.showLoadingSpinner);

                    return (
                        <Fragment key={parameter.definition.id}>
                            <span
                                className={cn(
                                    "mx-0.5 inline-flex min-h-[1.375rem] items-center rounded-sm border px-2 align-baseline text-[0.8125rem] leading-[1.375rem]",
                                    !parameter.definition.variadic && "max-w-[min(22rem,55%)] shrink-0 overflow-hidden",
                                    PARAMETER_TONE_CLASS_NAMES[chipTone],
                                    parameter.value.length === 0 && "text-muted-foreground",
                                )}
                                data-slash-command-param={parameter.definition.id}
                                data-slash-command-param-type={parameter.definition.type}
                                data-slash-command-param-validation={parameter.validation.state}
                                data-slash-command-param-preview={metadata?.state}
                                data-slash-command-param-tone={chipTone}
                            >
                                <input
                                    ref={(input) => {
                                        if (input) {
                                            inputRefs.current.set(parameter.definition.id, input);
                                        } else {
                                            inputRefs.current.delete(parameter.definition.id);
                                        }
                                    }}
                                    className="min-w-0 max-w-full [field-sizing:content] bg-transparent p-0 text-[0.8125rem] leading-[1.375rem] text-inherit outline-none placeholder:text-muted-foreground"
                                    data-slash-command-param-input={parameter.definition.id}
                                    type={getParameterInputType(parameter)}
                                    autoComplete="off"
                                    spellCheck={false}
                                    placeholder={parameter.definition.placeholder}
                                    value={parameter.value}
                                    aria-label={parameter.definition.label}
                                    onChange={(event) => handleParameterChange(parameter, event.currentTarget)}
                                    onFocus={(event) => {
                                        if (restoring.current || activeDetached) return;
                                        if (parameter === savedParameter && cursorPosition !== undefined && !rootRef.current?.contains(event.relatedTarget)) {
                                            focusParameter(parameter, cursorPosition, cursorPosition);
                                        } else {
                                            reportCursor(parameter, event.currentTarget);
                                        }
                                    }}
                                    onSelect={(event) => reportCursor(parameter, event.currentTarget)}
                                    onKeyDown={(event) => handleParameterKeyDown(event, parameter)}
                                    onPaste={(event) => {
                                        const files = Array.from(event.clipboardData.files);
                                        if (files.length === 0) return;

                                        event.preventDefault();
                                        onPasteFiles(files);
                                    }}
                                />
                                {showSpinner && (
                                    <Loader2
                                        aria-hidden="true"
                                        data-slash-command-param-spinner={parameter.definition.id}
                                        className="ml-1.5 size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
                                    />
                                )}
                            </span>
                            {metadata?.hint && (
                                <span
                                    className={cn(
                                        "ml-1 min-w-0 flex-1 truncate text-[0.8125rem] leading-[1.375rem]",
                                        metadata.hintTone === "destructive"
                                            ? "text-destructive"
                                            : "text-muted-foreground",
                                    )}
                                    data-slash-command-param-hint={parameter.definition.id}
                                >
                                    {metadata.hint}
                                </span>
                            )}
                        </Fragment>
                    );
                })}
            </div>
        );
    },
);
