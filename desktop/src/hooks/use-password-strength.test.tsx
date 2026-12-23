// @vitest-environment happy-dom

import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { evaluatePasswordStrength, type PasswordStrengthResult } from "@/lib/password-strength";
import { usePasswordStrength } from "./use-password-strength";

it("commits only the current password’s score and feedback on each edit after loading", async () => {
  const root = createRoot(document.createElement("div"));
  const commits: PasswordStrengthResult[] = [];
  function Meter({ password, username }: { password: string; username: string }) {
    const strength = usePasswordStrength(password, [username]);
    useLayoutEffect(() => { commits.push(strength); });
    return null;
  }
  async function render(password: string, username = "") {
    commits.length = 0;
    await act(async () => { root.render(<Meter password={password} username={username} />); });
    return [...commits];
  }

  try {
    const strong = "correct horse battery staple 1949";
    await render(strong);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(commits.at(-1)?.isStrong).toBe(true);
    for (const [password, username] of [[strong + "x", ""], ["password", ""], ["password1", ""], [strong, ""], [strong, strong]] as const) {
      const updates = await render(password, username);
      expect(updates.length).toBeGreaterThan(0);
      for (const strength of updates) expect(strength).toEqual(evaluatePasswordStrength(password, [username]));
    }
    expect(await render("")).toEqual([{ score: 0, label: "empty", isStrong: false, feedback: [] }]);
  } finally {
    await act(async () => { root.unmount(); });
  }
});
