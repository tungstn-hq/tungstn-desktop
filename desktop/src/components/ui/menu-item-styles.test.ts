import { describe, expect, it } from "vitest";
import { destructiveMenuItemClassName, menuItemClassName } from "./menu-item-styles";

describe("menu item styles", () => {
  it("shares destructive and interaction policy across menu adapters", () => {
    expect(menuItemClassName).toContain("focus:bg-accent");
    expect(menuItemClassName).toContain("data-disabled:opacity-50");
    expect(destructiveMenuItemClassName).toContain("focus:bg-destructive/10");
    expect(destructiveMenuItemClassName).toContain("focus:text-destructive");
  });
});
