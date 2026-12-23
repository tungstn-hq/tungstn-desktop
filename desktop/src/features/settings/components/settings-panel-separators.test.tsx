// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, SecurityState } from "@/core/types";
import {
  settingTargetId,
  settings,
  type SettingDefinition,
} from "@/features/settings/model/settings-registry";
import { AboutSettingsSection } from "@/features/settings/sections/about-settings";
import { SettingsCard } from "./settings-card";
import {
  SecurityEncryptionPanel,
  SecurityPasswordPanel,
  SecuritySessionsPanel,
} from "./security-settings-panels";

const securityState: SecurityState = {
  device_verification: "verified",
  can_verify_with_another_device: true,
  cross_signing_identity_exists: true,
  cross_signing_private_keys: "complete",
  recovery: "enabled",
  backup: "enabled",
  remote_backup: "present",
  recovery_setup: "change_key",
};

const device: DeviceInfo = {
  device_id: "OTHER",
  display_name: "Test laptop",
  is_current: false,
  last_seen_ts: 1,
  last_seen_ip: null,
  verification_state: "unverified",
};

function expectPanelSeparatorForSetting(container: HTMLElement, setting: SettingDefinition) {
  const settingId = settingTargetId(setting);
  const focusTarget = container.querySelector<HTMLElement>(`[data-setting-id="${settingId}"]`);
  expect(focusTarget, settingId).not.toBeNull();
  expect(focusTarget?.classList.contains("data-[setting-focused=true]:ring-2")).toBe(true);
  expect(focusTarget?.classList.contains("border-b")).toBe(false);

  const subheading = focusTarget?.querySelector<HTMLElement>("h3[data-settings-subheading]") ?? null;
  expect(subheading, `${settingId} subheading`).not.toBeNull();

  const headerRow = focusTarget?.parentElement?.parentElement ?? null;
  expect(headerRow, `${settingId} header row`).not.toBeNull();
  expect(headerRow?.hasAttribute("data-setting-id")).toBe(false);
  expect(headerRow?.classList.contains("border-b")).toBe(true);
  expect(headerRow?.classList.contains("border-border/70")).toBe(true);
  expect(headerRow?.classList.contains("pb-3")).toBe(true);

  const panelSection = headerRow?.parentElement ?? null;
  expect(panelSection?.tagName).toBe("SECTION");

  return { focusTarget: focusTarget!, headerRow: headerRow!, panelSection: panelSection! };
}

describe("Settings panel sub-heading separators", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps the focus target on SettingsSectionHeader inside a bordered SettingsPanel header", async () => {
    await act(async () => {
      root.render(
        <SettingsCard
          setting={settings.account.currentAccounts}
          description="Manage signed-in accounts."
        >
          <p>Accounts body</p>
        </SettingsCard>,
      );
    });

    expectPanelSeparatorForSetting(container, settings.account.currentAccounts);
  });

  it("renders security settings panels through SettingsPanel with header separators and button wrapping rules", async () => {
    await act(async () => {
      root.render(
        <>
          <SecurityPasswordPanel
            activeClientId="client-a"
            passwordChangeSuccess={false}
            onChangePassword={vi.fn()}
          />
          <SecurityEncryptionPanel
            activeClientId="client-a"
            securityState={securityState}
            loadError={null}
            loading={false}
            onSetup={vi.fn()}
            onRefresh={vi.fn()}
          />
          <SecuritySessionsPanel
            devices={[device]}
            loading={false}
            loadError={null}
            actionError={null}
            verifyingDeviceId={null}
            onRetry={vi.fn()}
            otherSessionCount={1}
            isRemovingOthers={false}
            onRemoveOthers={vi.fn()}
            onVerifyDevice={vi.fn()}
            onDeleteDevice={vi.fn()}
          />
        </>,
      );
    });

    expectPanelSeparatorForSetting(container, settings.account.accountPassword);

    const encryption = expectPanelSeparatorForSetting(container, settings.account.encryption);
    expect(encryption.panelSection.classList.contains("[&_button]:h-auto")).toBe(true);
    expect(encryption.panelSection.classList.contains("[&_button]:min-h-9")).toBe(true);
    expect(encryption.panelSection.classList.contains("[&_button]:whitespace-normal")).toBe(true);

    const sessions = expectPanelSeparatorForSetting(container, settings.account.sessions);
    expect(sessions.panelSection.classList.contains("[&_button]:h-auto")).toBe(true);
    expect(sessions.panelSection.classList.contains("[&_button]:min-h-9")).toBe(true);
    expect(sessions.panelSection.classList.contains("[&_button]:whitespace-normal")).toBe(true);

    const signOutOthersButton = Array.from(sessions.headerRow.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Sign out the other session (1)"),
    );
    expect(signOutOthersButton).toBeDefined();
  });

  it("renders About Release Information and Project Links through SettingsPanel with header separators", async () => {
    await act(async () => {
      root.render(<AboutSettingsSection />);
    });

    expectPanelSeparatorForSetting(container, settings.about.release);
    expectPanelSeparatorForSetting(container, settings.about.projectLinks);
  });
});
