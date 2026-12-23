// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { MessageErrorBoundary } from "./message-error-boundary";

function Message({ body }: { body: string | null }) {
  if (body === null) throw new Error("Invalid message");
  return <span>{body}</span>;
}

it("keeps neighboring messages visible and retries a corrected message", async () => {
  const container = document.createElement("div");
  const root = createRoot(container, { onCaughtError() {} });
  const render = (body: string | null) => act(async () => root.render(<>
    <MessageErrorBoundary content={body}><Message body={body} /></MessageErrorBoundary>
    <MessageErrorBoundary content="Other"><Message body="Other" /></MessageErrorBoundary>
  </>));
  try {
    await render(null);
    expect(container.textContent).toBe("Message unavailableOther");
    await render("Fixed");
    expect(container.textContent).toBe("FixedOther");
  } finally {
    await act(async () => root.unmount());
  }
});
