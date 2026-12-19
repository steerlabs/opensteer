/** The same extensions are used by the Markdown renderer and the serving Host. */
export const transcriptMediaTypes = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  opus: "audio/ogg",
  pdf: "application/pdf",
} as const;
export const visualMediaType = "application/vnd.opensteer.visual+html";
export function embeddedMediaType(path: string) {
  const extension = /\.([a-z0-9]+)$/iu.exec(path)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(transcriptMediaTypes, extension)
    ? transcriptMediaTypes[extension as keyof typeof transcriptMediaTypes]
    : null;
}
export const isPlayableMedia = (type: string) =>
  Object.values<string>(transcriptMediaTypes).includes(type);
export const visualCsp =
  "sandbox allow-scripts allow-forms; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

/** The reading column on a computer, and the height a frame holds until its page reports one. */
export const VISUAL_DESKTOP_WIDTH = 724;
export const VISUAL_DEFAULT_HEIGHT = 320;
/** What an agent may ask for, and how much of a page a screenshot shows. */
export const VISUAL_MIN_HEIGHT = 80;
export const VISUAL_MAX_HEIGHT = 2000;
/** A frame fits its page up to here. It only stops a page that grows with its own frame. */
export const VISUAL_MAX_FIT_HEIGHT = 20_000;

/** Frames have no application bridge. Only accept constrained presentation events. */
export function visualEvent(value: unknown) {
  if (!value || typeof value !== "object" || !("type" in value)) return null;
  if (
    value.type === "visual-height" &&
    "height" in value &&
    typeof value.height === "number" &&
    Number.isFinite(value.height)
  )
    return {
      type: "height" as const,
      height: Math.max(VISUAL_MIN_HEIGHT, Math.min(VISUAL_MAX_FIT_HEIGHT, Math.ceil(value.height))),
    };
  if (value.type === "visual-escape") return { type: "escape" as const };
  if (
    value.type === "visual-link" &&
    "url" in value &&
    typeof value.url === "string" &&
    value.url.length <= 4096
  ) {
    try {
      const url = new URL(value.url);
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password)
        return { type: "link" as const, url: url.href };
    } catch {
      /* Invalid links are inert. */
    }
  }
  return null;
}
