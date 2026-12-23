// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { usernameGroupHeader, useUsernameGroupHover } from "./use-username-group-hover";

it("finds connected senders across read markers, but stops at separators", () => {
    const list = document.createElement("ol");
    list.innerHTML = '<li class="mx_EventTile" id="first"></li><li class="mx_EventTile mx_EventTile_continuation"></li><li data-timeline-read-marker></li><li class="mx_EventTile mx_EventTile_continuation"><span>body</span></li><li class="mx_EventTile" id="next"></li><li class="separator"></li><li class="mx_EventTile mx_EventTile_continuation" id="orphan"></li>';
    expect(usernameGroupHeader(list.querySelector("span"), list)).toBe(list.firstElementChild);
    expect(usernameGroupHeader(list.querySelector("#next"), list)?.id).toBe("next");
    expect(usernameGroupHeader(list.querySelector("#orphan"), list)).toBeNull();
    expect(usernameGroupHeader(document.body, list)).toBeNull();
});

it("keeps activation across a group, switches senders, and clears it on leave", async () => {
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container);
    function Fixture() {
        return <div {...useUsernameGroupHover()}><ol>
            <li className="mx_EventTile" id="first">header</li>
            <li className="mx_EventTile mx_EventTile_continuation" id="continued">body</li>
            <li className="mx_EventTile" id="next">another sender</li>
        </ol></div>;
    }
    await act(async () => root.render(<Fixture />));
    const first = container.querySelector("#first")!;
    const continued = container.querySelector("#continued")!;
    const next = container.querySelector("#next")!;
    const enter = async (element: Element) => act(async () => { element.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    await enter(first);
    expect(first.hasAttribute("data-username-active")).toBe(true);
    await enter(continued);
    expect(first.hasAttribute("data-username-active")).toBe(true);
    expect(continued.hasAttribute("data-username-active")).toBe(false);
    await enter(next);
    expect(first.hasAttribute("data-username-active")).toBe(false);
    expect(next.hasAttribute("data-username-active")).toBe(true);
    await act(async () => { next.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body })); });
    expect(next.hasAttribute("data-username-active")).toBe(false);
    await act(async () => root.unmount()); container.remove();
});
