// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useIgnoredUserIds, useIgnoredUsersStore } from "./ignored-users-store";

it("can mount a restored room before its ignored-user list arrives", async () => {
  const store = useIgnoredUsersStore;
  store.getState().reset();
  function Room({ clientId }: { clientId: string }) {
    const users = useIgnoredUserIds(clientId);
    return <span>{[...users].join(",")}</span>;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StrictMode><Room clientId="restored" /></StrictMode>));
    expect(container.textContent).toBe("");
    await act(async () => store.setState({ byClientId: {
      restored: { client_id: "restored", users: [{
        user_id: "@ignored:example.org", client_id: "restored", display_name: null, avatar_url: null,
      }] },
    } }));
    expect(container.textContent).toBe("@ignored:example.org");
    await act(async () => root.render(<StrictMode><Room clientId="other" /></StrictMode>));
    expect(container.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
    store.getState().reset();
  }
});
