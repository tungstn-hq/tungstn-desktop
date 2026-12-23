import { downloadFilenameExtension } from "@/core/platform/media-downloads";

export function AttachmentFilename({ filename, className = "" }: { filename: string; className?: string }) {
  const extension = downloadFilenameExtension(filename);
  const stem = extension ? filename.slice(0, filename.lastIndexOf(extension)) : filename;
  return (
    <span dir="ltr" className={`inline-flex min-w-0 max-w-full items-baseline ${className}`} title={filename}>
      <bdi className="min-w-0 truncate">{stem}</bdi>
      {extension && <bdi className="shrink-0 rounded bg-muted px-1 text-xs font-medium">{extension}</bdi>}
    </span>
  );
}
