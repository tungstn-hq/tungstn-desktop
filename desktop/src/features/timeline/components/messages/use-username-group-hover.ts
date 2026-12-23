import { useEffect, useRef, type FocusEvent, type PointerEvent } from "react";

/** Continuations share their preceding sender header, including across read markers. */
export function usernameGroupHeader(target: EventTarget | null, boundary: HTMLElement): HTMLElement | null {
    if (!(target instanceof Element) || !boundary.contains(target)) return null;
    let row = target.closest<HTMLElement>(".mx_EventTile");
    if (!row || !boundary.contains(row)) return null;
    while (row.classList.contains("mx_EventTile_continuation")) {
        let previous: Element | null = row.previousElementSibling;
        while (previous?.hasAttribute("data-timeline-read-marker")) previous = previous.previousElementSibling;
        if (!(previous instanceof HTMLElement) || !previous.classList.contains("mx_EventTile")) return null;
        row = previous;
    }
    return row;
}

export function useUsernameGroupHover() {
    const hovered = useRef<HTMLElement | null>(null);
    const focused = useRef<HTMLElement | null>(null);
    const update = (kind: "pointer" | "focus", next: HTMLElement | null) => {
        const ref = kind === "pointer" ? hovered : focused;
        const previous = ref.current;
        if (previous === next) return;
        ref.current = next;
        if (previous && previous !== hovered.current && previous !== focused.current) previous.removeAttribute("data-username-active");
        next?.setAttribute("data-username-active", "true");
    };
    useEffect(() => () => {
        hovered.current?.removeAttribute("data-username-active");
        focused.current?.removeAttribute("data-username-active");
    }, []);
    return {
        onPointerOver: (event: PointerEvent<HTMLDivElement>) => {
            if (event.pointerType !== "touch") update("pointer", usernameGroupHeader(event.target, event.currentTarget));
        },
        onPointerOut: (event: PointerEvent<HTMLDivElement>) => {
            if (event.pointerType !== "touch") update("pointer", usernameGroupHeader(event.relatedTarget, event.currentTarget));
        },
        onFocusCapture: (event: FocusEvent<HTMLDivElement>) => update("focus", usernameGroupHeader(event.target, event.currentTarget)),
        onBlurCapture: (event: FocusEvent<HTMLDivElement>) => update("focus", usernameGroupHeader(event.relatedTarget, event.currentTarget)),
    };
}
