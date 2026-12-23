// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { dataTransferHasFiles, filesFromDataTransfer } from "./file-drop";

function dataTransfer(overrides: Partial<DataTransfer>): DataTransfer {
    return {
        types: [],
        items: [],
        files: [],
        ...overrides,
    } as unknown as DataTransfer;
}

function dataTransferItem(file: File | null): DataTransferItem {
    return {
        kind: "file",
        getAsFile: () => file,
    } as DataTransferItem;
}

describe("file drop helpers", () => {
    it("detects OS file drags from the DataTransfer types list", () => {
        const transfer = dataTransfer({ types: ["Files"] });

        expect(dataTransferHasFiles(transfer)).toBe(true);
    });

    it("detects OS file drags from DataTransfer items when types are sparse", () => {
        const file = new File(["hello"], "hello.txt", { type: "text/plain" });
        const transfer = dataTransfer({
            items: [dataTransferItem(file)] as unknown as DataTransferItemList,
        });

        expect(dataTransferHasFiles(transfer)).toBe(true);
    });

    it("ignores text-only drags", () => {
        const transfer = dataTransfer({
            types: ["text/plain"],
            items: [{ kind: "string" }] as unknown as DataTransferItemList,
        });

        expect(dataTransferHasFiles(transfer)).toBe(false);
        expect(filesFromDataTransfer(transfer)).toEqual([]);
    });

    it("extracts files from DataTransfer items before falling back to the files list", () => {
        const itemFile = new File(["item"], "item.png", { type: "image/png" });
        const listFile = new File(["list"], "list.png", { type: "image/png" });
        const transfer = dataTransfer({
            items: [dataTransferItem(itemFile)] as unknown as DataTransferItemList,
            files: [listFile] as unknown as FileList,
        });

        expect(filesFromDataTransfer(transfer)).toEqual([itemFile]);
    });

    it("falls back to DataTransfer files when items do not expose file handles", () => {
        const file = new File(["fallback"], "fallback.txt", { type: "text/plain" });
        const transfer = dataTransfer({
            items: [dataTransferItem(null)] as unknown as DataTransferItemList,
            files: [file] as unknown as FileList,
        });

        expect(filesFromDataTransfer(transfer)).toEqual([file]);
    });
});
