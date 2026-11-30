import { attachmentNativeImageMediaTypes } from "@opensteer/core";

const inlineImageTypes: ReadonlySet<string> = new Set(attachmentNativeImageMediaTypes);

/**
 * Only the raster types every engine reads natively are drawn as pictures.
 * Anything else, SVG included, stays a file: its bytes are the person's to
 * download, not the page's to interpret.
 */
export function isInlineImageType(mediaType: string): boolean {
  return inlineImageTypes.has(mediaType.toLowerCase());
}

/**
 * The kind a person recognises a file by, read from its name before its media
 * type: "PNG", "PDF", "CSV". A media type that says nothing a person reads
 * ("octet-stream", "vnd.openxmlformats-…") is just "FILE".
 */
export function attachmentKind(name: string, mediaType: string): string {
  const extension = /\.([a-z0-9]{1,8})$/iu.exec(name.trim())?.[1];
  if (extension) return extension.toUpperCase();
  const subtype = mediaType.split("/")[1]?.split(/[+;]/u)[0]?.trim() ?? "";
  return /^[a-z0-9]{1,8}$/iu.test(subtype) && subtype.toLowerCase() !== "octet-stream"
    ? subtype.toUpperCase()
    : "FILE";
}

/** The kind as a document's badge prints it: at most four letters. */
export function attachmentBadge(name: string, mediaType: string): string {
  return attachmentKind(name, mediaType).slice(0, 4);
}

/** "812 B", "4.2 KB", "38 KB", "1.2 MB"; null for a size not known. */
export function formatAttachmentSize(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1_024) return `${Math.floor(bytes)} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** "PNG · 1.2 MB": the kind a person recognises, and its size when known. */
export function attachmentDetail(name: string, mediaType: string, sizeBytes?: number): string {
  const kind = attachmentKind(name, mediaType);
  const size = formatAttachmentSize(sizeBytes);
  return size === null ? kind : `${kind} · ${size}`;
}
