// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingAttachment } from "./composer-attachments";
import { ComposerAttachmentTray } from "./composer-attachment-tray";

function attachment(overrides: Partial<PendingAttachment> = {}): PendingAttachment {
    return {
        id: "photo", file: new File(["image"], "photo.jpeg", { type: "image/jpeg" }),
        previewUrl: "blob:photo", status: "uploaded", error: null, errorCode: null, errorLabel: null,
        uploaded: {
            filename: "photo.jpeg", mime_type: "image/jpeg", size: 5,
            source_json: null, url: "mxc://example.org/photo",
            metadata_removal: { removed_count: 2, details: "Exif.Image.Artist: PRIVATE-AUTHOR\nExif.GPSInfo.GPSLatitude: 52 deg 1' 1\"", truncated: false, retained_count: 1, retained_details: "Exif.Image.Orientation: 6", retained_truncated: false },
        },
        ...overrides,
    };
}

describe("attachment metadata preview", () => {
    let container: HTMLDivElement;
    let root: Root;
    beforeEach(() => {
        container = document.createElement("div");
        document.body.append(container);
        root = createRoot(container);
    });
    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    async function render(item: PendingAttachment) {
        await act(async () => root.render(<ComposerAttachmentTray
            actions={{ onClearPreview: vi.fn(), onRemove: vi.fn(), onRetryUpload: vi.fn() }}
            state={{ attachments: [item], isSending: false }}
        />));
    }

    function metadataButton(): HTMLButtonElement {
        const button = Array.from(container.querySelectorAll("button")).find(button => /metadata/i.test(button.textContent ?? ""));
        if (!button) throw new Error("metadata button not found");
        return button;
    }

    it("shows a generic review line, a success shield and both removed and retained values", async () => {
        await render(attachment());
        expect(container.textContent).toContain("Review metadata");
        expect(metadataButton().querySelector("svg")?.classList.contains("text-success")).toBe(true);
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        await act(async () => {
            metadataButton().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
            await new Promise(resolve => setTimeout(resolve, 20));
        });
        let tooltip = document.querySelector('[role="tooltip"]');
        expect(tooltip?.textContent).toContain("Removed (2)");
        expect(tooltip?.textContent).toContain("Kept (1)");
        expect(tooltip?.textContent).toContain("Exif.Image.Orientation: 6");
        expect(tooltip?.textContent).toContain("PRIVATE-AUTHOR");
        expect(tooltip?.textContent).toContain("52 deg 1' 1\"");
        await act(async () => {
            metadataButton().dispatchEvent(new PointerEvent("pointerleave", { bubbles: true, pointerType: "mouse" }));
            metadataButton().focus();
        });
        tooltip = document.querySelector('[role="tooltip"]');
        expect(tooltip?.textContent).toContain("Removed (2)");
        expect(metadataButton().getAttribute("aria-describedby")).toBe(tooltip?.id);
    });

    it("reviews clean images without claiming that properties were removed", async () => {
        const item = attachment();
        item.uploaded!.metadata_removal = { removed_count: 0, details: "", truncated: false, retained_count: 1, retained_details: "Exif.Image.Orientation: 6", retained_truncated: false };
        await render(item);
        expect(container.textContent).toContain("Review metadata");
        await act(async () => metadataButton().focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("No removable metadata was found.");
        item.uploaded!.metadata_removal.removed_count = 1;
        await render(item);
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Removed (1)");
    });

    it("shows GIFs as unchanged and does not invent reports while uploading or after failure", async () => {
        const item = attachment();
        item.uploaded!.mime_type = "image/gif";
        item.uploaded!.metadata_removal = { removed_count: 0, details: "", truncated: false, retained_count: 1, retained_details: "GIF.Comment: Original author", retained_truncated: false };
        await render(item);
        expect(container.textContent).toContain("Review metadata");
        expect(metadataButton().querySelector("svg")?.classList.contains("text-muted-foreground")).toBe(true);
        expect(metadataButton().querySelector("svg")?.classList.contains("text-success")).toBe(false);
        await act(async () => metadataButton().focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Uploaded unchanged");
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("GIF.Comment: Original author");
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Nothing was stripped.");
        for (const status of ["uploading", "error"] as const) {
            await render(attachment({ status, uploaded: null }));
            expect(container.textContent).not.toContain("Review metadata");
        }
    });

    it("keeps metadata values as inert text and makes shortened details explicit", async () => {
        const item = attachment();
        item.uploaded!.metadata_removal = { removed_count: 1, details: '<img src="x" onerror="alert(1)">', truncated: true, retained_count: 1, retained_details: "ICC_PROFILE: <script>private</script>", retained_truncated: true };
        await render(item);
        await act(async () => metadataButton().focus());
        const tooltip = document.querySelector('[role="tooltip"]');
        expect(tooltip?.textContent).toContain('<img src="x" onerror="alert(1)">');
        expect(tooltip?.querySelector("img")).toBeNull();
        expect(tooltip?.querySelector("script")).toBeNull();
        expect(tooltip?.textContent).toContain("ICC_PROFILE: <script>private</script>");
        expect(tooltip?.textContent).toContain("shortened in this preview");
    });

    it("does not show a stripping claim for non-image attachments or missing reports", async () => {
        const item = attachment({ previewUrl: null });
        item.uploaded!.mime_type = "application/pdf";
        item.uploaded!.metadata_removal = null;
        await render(item);
        expect(container.textContent).not.toContain("metadata");
        item.uploaded!.mime_type = "image/jpeg";
        await render(item);
        expect(container.textContent).not.toContain("Review metadata");
    });

    it("indicates when an image was uploaded without removing metadata", async () => {
        const item = attachment({ metadataStrippingSkipped: true });
        item.uploaded!.metadata_removal = null;
        await render(item);
        expect(container.textContent).toContain("Metadata not removed");
        expect(container.textContent).not.toContain("Review metadata");
        await act(async () => metadataButton().focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
            "Uploaded without removing image metadata.",
        );
    });

    it("shows pre-send metadata review while selected and hides it while preparing", async () => {
        const report = attachment().uploaded!.metadata_removal!;
        await render(attachment({
            status: "selected",
            uploaded: null,
            prepared: { mime_type: "image/jpeg", size: 5, metadata_removal: report },
        }));
        expect(container.textContent).toContain("Review before sending");
        expect(container.textContent).toContain("Review metadata");
        await act(async () => metadataButton().focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Removed (2)");
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("PRIVATE-AUTHOR");

        await render(attachment({
            status: "selected",
            uploaded: null,
            metadataStrippingSkipped: true,
        }));
        await act(async () => metadataButton().focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
            "Will be uploaded without removing image metadata.",
        );

        await render(attachment({
            status: "preparing",
            uploaded: null,
            prepared: null,
            progress: { phase: "preparing", bytesSent: 0, totalBytes: 5 },
        }));
        expect(container.textContent).toContain("Preparing...");
        expect(container.textContent).not.toContain("Review metadata");
    });
});
