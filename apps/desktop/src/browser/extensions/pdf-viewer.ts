/**
 * Electron's built-in PDF viewer is Chromium's own component extension (`kPdfExtensionId`): the
 * browser loads it into every session and opens it in a frame of whichever page shows a PDF, a
 * PDF address or an `<embed>`/`<iframe>` of one. It is part of the browser, as Chrome's PDF viewer
 * is, not one of the profile's extensions:
 * - it is the same in every Opensteer, so reaching it tells no page or agent anything about the
 *   person's own extensions;
 * - it, and nothing a page or a profile extension controls, loads the browser's own shared
 *   resources (`chrome://resources/…`, the code and styles it is built from).
 *
 * The web-accessible rules still hold for it as for any extension (it lists nothing, so a page
 * reaches it only by showing a PDF), and a connected agent's CDP view still never names its
 * frames or worlds (`@opensteer/shared/extensionUrl`).
 */
const pdfViewerExtensionId = "mhjfbmdgcfjbbpaeojofohoefgiehjai";
const pdfViewerOrigin = `chrome-extension://${pdfViewerExtensionId}`;

/** Whether `origin` is the built-in PDF viewer's, as a frame's `origin` names it. */
export function isPdfViewerOrigin(origin: string | undefined): boolean {
  return origin === pdfViewerOrigin;
}

/**
 * Whether `value` is exactly an address of the built-in PDF viewer, `blob:`/`filesystem:` wrapped
 * ones included. Anything it cannot read as one is not, so a rule that spares the viewer still
 * holds for every other extension address.
 */
export function isPdfViewerUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "blob:" || url.protocol === "filesystem:")
    return isPdfViewerUrl(url.pathname);
  return (
    url.protocol === "chrome-extension:" &&
    // Chromium treats chrome-extension as a standard scheme: its host is case-insensitive.
    url.hostname.toLowerCase() === pdfViewerExtensionId &&
    !url.port &&
    !url.username &&
    !url.password
  );
}
