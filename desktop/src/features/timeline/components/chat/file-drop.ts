export function dataTransferHasFiles(dataTransfer: DataTransfer | null): boolean {
    if (!dataTransfer) return false;
    if (Array.from(dataTransfer.types).includes("Files")) return true;
    return Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file");
}

export function filesFromDataTransfer(dataTransfer: DataTransfer | null): File[] {
    if (!dataTransfer) return [];

    const itemFiles = Array.from(dataTransfer.items ?? [])
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);

    if (itemFiles.length > 0) return itemFiles;
    return Array.from(dataTransfer.files ?? []);
}
