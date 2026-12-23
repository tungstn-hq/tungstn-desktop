// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useClientStore } from "@/stores/client-store";
import { SsoCleanupNotice } from "./sso-cleanup-notice";

it("keeps cleanup instructions visible outside a dismissed login and supports explicit dismissal", async () => {
  const failure = { user_id: "@alice:example.org", device_id: "UNUSED" };
  useClientStore.setState({ ssoCleanupFailures: [failure] });
  useClientStore.getState().resetTransientAuthState();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(SsoCleanupNotice)); });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(failure.user_id);
    expect(alert?.textContent).toContain(failure.device_id);
    expect(alert?.textContent).toContain("Security settings");
    const dismiss = container.querySelector("button");
    expect(dismiss?.textContent).toBe("Dismiss");
    await act(async () => { dismiss?.click(); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(useClientStore.getState().ssoCleanupFailures).toEqual([]);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
