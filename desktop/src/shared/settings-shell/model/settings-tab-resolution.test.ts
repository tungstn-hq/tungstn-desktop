import { Info } from "lucide-react";
import { describe, expect, it } from "vitest";
import type { SettingsTabDefinition } from "./settings-tab-definition";
import { resolveActiveSettingsTabId, resolveSettingsTabs } from "./settings-tab-resolution";

interface TestContext {
  showAdvanced: boolean;
}

const TestComponent = () => null;

const tabs = [
  {
    id: "advanced",
    description: {
      key: "settings.advanced.description",
      defaultValue: "Advanced description",
    },
    labelKey: "settings.tabs.advanced",
    labelDefault: "Advanced",
    icon: Info,
    order: 30,
    isVisible: (context) => context.showAdvanced,
    Component: TestComponent,
  },
  {
    id: "general",
    labelKey: "settings.tabs.general",
    labelDefault: "General",
    icon: Info,
    order: 10,
    Component: TestComponent,
  },
  {
    id: "members",
    description: {
      key: "settings.members.description",
      defaultValue: "Members description",
    },
    labelKey: "settings.tabs.members",
    labelDefault: "Members",
    icon: Info,
    order: 20,
    Component: TestComponent,
  },
] satisfies ReadonlyArray<SettingsTabDefinition<TestContext, "general" | "members" | "advanced">>;

describe("settings tab resolution", () => {
  it("orders tabs by order", () => {
    const resolved = resolveSettingsTabs(tabs, { showAdvanced: true });

    expect(resolved.map((tab) => tab.id)).toEqual(["general", "members", "advanced"]);
  });

  it("filters hidden tabs", () => {
    const resolved = resolveSettingsTabs(tabs, { showAdvanced: false });

    expect(resolved.map((tab) => tab.id)).toEqual(["general", "members"]);
  });

  it("falls back when the active tab becomes hidden", () => {
    const resolved = resolveSettingsTabs(tabs, { showAdvanced: false });

    expect(resolveActiveSettingsTabId(resolved, "advanced")).toBe("general");
  });

  it("preserves the active tab when it is still visible", () => {
    const resolved = resolveSettingsTabs(tabs, { showAdvanced: true });

    expect(resolveActiveSettingsTabId(resolved, "members")).toBe("members");
  });
});
