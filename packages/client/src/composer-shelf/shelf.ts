import { attachmentBadge, attachmentDetail, isInlineImageType } from "./attachment-detail.js";
import { cleanPageTitle, displayHost, pageHost } from "./page-title.js";

/**
 * The composer's shelf: everything a message carries beside its words, drawn
 * as one row inside the composer. Every client draws it from this one model,
 * so a web composer and a phone's bar say the same thing about the same draft.
 *
 * - A message it answers stands on top, as a reply bar.
 * - Places come first, then files and photos in the order they arrived.
 * - With places alone the row is a quiet line of pieces; any file or photo,
 *   or a drag over the composer, turns every piece into a tile.
 * - State lives on each piece. The row has at most one status line under it.
 */

export type ShelfDensity = "line" | "tile";

export type ShelfPlaceKind = "page" | "app" | "phone";

/** Where a place stands: read and ready, still being read, or gone from its computer. */
export type ShelfPlaceState = "ready" | "reading" | "gone";

/**
 * Where a file's upload stands. `paused` waits for the connection; `sending`
 * belongs to a message already on its way and can no longer be taken out.
 */
export type ShelfTransfer = "ready" | "uploading" | "checking" | "paused" | "failed" | "sending";

export interface ShelfPlaceInput<Source = unknown> {
  readonly key: string;
  readonly kind: ShelfPlaceKind;
  /** The place's own title, raw: the piece cleans it, tooltips and screen readers keep it. */
  readonly title: string;
  /** A page's address, which names its site. */
  readonly url?: string | null | undefined;
  /** What else names it: a page's site when it has no address, the computer an app is on. */
  readonly detail?: string | null | undefined;
  /** The draft picked it up by itself; it never makes a message on its own. */
  readonly auto?: boolean | undefined;
  readonly state?: ShelfPlaceState | undefined;
  /** Handed back on the piece untouched: whatever the client needs to draw its mark. */
  readonly source: Source;
}

export interface ShelfMediaInput<Source = unknown> {
  readonly key: string;
  readonly name: string;
  readonly mediaType: string;
  readonly sizeBytes?: number | undefined;
  /** A picture this device can draw of it, if it is one; without one an image is a file. */
  readonly preview?: string | null | undefined;
  readonly transfer: ShelfTransfer;
  /** How much of it is there, from 0 to 1, where that is known. */
  readonly progress?: number | null | undefined;
  /** Why it failed, in words. */
  readonly error?: string | null | undefined;
  /** False when the Host refused the file itself, so trying again cannot help. */
  readonly retryable?: boolean | undefined;
  readonly source: Source;
}

export interface ShelfReplyInput {
  readonly attribution: string;
  /** May be empty: a quote handed back keeps only its source. */
  readonly excerpt: string;
}

export interface ComposerShelfInput<PlaceSource = unknown, MediaSource = unknown> {
  readonly reply?: ShelfReplyInput | null | undefined;
  readonly places?: readonly ShelfPlaceInput<PlaceSource>[] | undefined;
  readonly media?: readonly ShelfMediaInput<MediaSource>[] | undefined;
  /** Files are being dragged over the composer: the row shows where they will land. */
  readonly dropping?: boolean | undefined;
  /** Why files the person chose were not added, until they add more or dismiss it. */
  readonly notice?: string | null | undefined;
}

interface PieceBase {
  readonly key: string;
  /** Everything a screen reader says of the piece, its whole title included. */
  readonly label: string;
  readonly removeLabel: string;
}

export interface ShelfPlacePiece<Source = unknown> extends PieceBase {
  readonly kind: "place";
  readonly placeKind: ShelfPlaceKind;
  /** The title as the piece shows it (`cleanPageTitle`). */
  readonly title: string;
  /** The title as the place has it. */
  readonly fullTitle: string;
  /** A page's site: its host, as people say it. Null for an app or a phone. */
  readonly site: string | null;
  /** The computer an app or phone is on. Null for a page. */
  readonly detail: string | null;
  /** The card's second line: where it is, or what is happening to it. */
  readonly subtitle: string;
  /**
   * When the subtitle names the page's site, its words before the site ("This tab · ", or
   * nothing), so a client that draws an address only as one draws `site` itself after them.
   * Null when the subtitle names no site.
   */
  readonly subtitleLead: string | null;
  readonly auto: boolean;
  readonly state: ShelfPlaceState;
  readonly url: string | null;
  readonly source: Source;
}

interface MediaPieceBase<Source> extends PieceBase {
  readonly name: string;
  readonly mediaType: string;
  readonly transfer: ShelfTransfer;
  /** "PNG · 1.2 MB", or where its upload stands. */
  readonly detail: string;
  readonly retryable: boolean;
  readonly retryLabel: string;
  readonly source: Source;
}

export interface ShelfImagePiece<Source = unknown> extends MediaPieceBase<Source> {
  readonly kind: "image";
  readonly preview: string;
}

export interface ShelfFilePiece<Source = unknown> extends MediaPieceBase<Source> {
  readonly kind: "file";
  /** The kind printed on its document badge: "PDF", "CSV". */
  readonly badge: string;
}

export type ShelfMediaPiece<Source = unknown> = ShelfImagePiece<Source> | ShelfFilePiece<Source>;

export type ShelfPiece<PlaceSource = unknown, MediaSource = unknown> =
  ShelfPlacePiece<PlaceSource> | ShelfMediaPiece<MediaSource>;

export interface ShelfReply {
  readonly attribution: string;
  readonly excerpt: string;
  readonly label: string;
}

export type ShelfStatusAction =
  | { readonly kind: "retry"; readonly keys: readonly string[]; readonly label: string }
  | { readonly kind: "dismiss"; readonly label: string };

export interface ShelfStatus {
  /** `danger` holds the send; `caution` only waits. */
  readonly tone: "danger" | "caution";
  readonly text: string;
  readonly action: ShelfStatusAction | null;
}

export interface ComposerShelf<PlaceSource = unknown, MediaSource = unknown> {
  readonly reply: ShelfReply | null;
  readonly pieces: readonly ShelfPiece<PlaceSource, MediaSource>[];
  readonly density: ShelfDensity;
  readonly status: ShelfStatus | null;
  readonly dropping: boolean;
  /** Nothing to draw at all: no reply, no pieces, no drop, no status. */
  readonly empty: boolean;
}

/** The shelf a draft shows, from what it holds. */
export function composerShelf<PlaceSource = unknown, MediaSource = unknown>(
  input: ComposerShelfInput<PlaceSource, MediaSource>,
): ComposerShelf<PlaceSource, MediaSource> {
  const places = (input.places ?? []).map(placePiece);
  const media = (input.media ?? []).map(mediaPiece);
  const dropping = input.dropping === true;
  const reply = input.reply
    ? {
        attribution: input.reply.attribution,
        excerpt: input.reply.excerpt,
        label: input.reply.excerpt
          ? `Replying to ${input.reply.attribution}: ${input.reply.excerpt}`
          : `Replying to ${input.reply.attribution}`,
      }
    : null;
  const status = shelfStatus(input.media ?? [], input.notice ?? null);
  const pieces: readonly ShelfPiece<PlaceSource, MediaSource>[] = [...places, ...media];
  return {
    density: media.length > 0 || dropping ? "tile" : "line",
    dropping,
    empty: reply === null && pieces.length === 0 && status === null && !dropping,
    pieces,
    reply,
    status,
  };
}

function placePiece<Source>(input: ShelfPlaceInput<Source>): ShelfPlacePiece<Source> {
  const url = input.kind === "page" ? (input.url ?? null) : null;
  const host = pageHost(url);
  const named = input.detail?.trim() || null;
  // A page is where its address says, or the site it was listed under; an app or phone is
  // wherever its computer is.
  const site = input.kind !== "page" ? null : host === null ? named : displayHost(host);
  const detail = input.kind === "page" ? null : named;
  const fullTitle = input.title.trim() || site || placeNoun[input.kind];
  const title = input.kind === "page" ? cleanPageTitle(fullTitle, url) || fullTitle : fullTitle;
  const state = input.state ?? "ready";
  const auto = input.auto === true;
  const { lead, subtitle } = placeSubtitle(input.kind, state, auto, site ?? detail);
  return {
    auto,
    detail,
    fullTitle,
    key: input.key,
    kind: "place",
    label: `${fullTitle}, ${subtitle}`,
    placeKind: input.kind,
    removeLabel: `Remove ${title}`,
    site,
    source: input.source,
    state,
    subtitle,
    subtitleLead: lead,
    title,
    url,
  };
}

const placeNoun: Record<ShelfPlaceKind, string> = { app: "App", page: "Page", phone: "Phone" };

function placeSubtitle(
  kind: ShelfPlaceKind,
  state: ShelfPlaceState,
  auto: boolean,
  site: string | null,
): { readonly lead: string | null; readonly subtitle: string } {
  if (state === "reading")
    return { lead: null, subtitle: kind === "page" ? "Reading page…" : "Adding…" };
  if (state === "gone")
    return {
      lead: null,
      subtitle: kind === "page" ? "Tab closed" : kind === "app" ? "App quit" : "Unavailable",
    };
  const here = auto
    ? kind === "page"
      ? "This tab"
      : kind === "app"
        ? "This app"
        : "This phone"
    : null;
  if (site === null) return { lead: null, subtitle: here ?? placeNoun[kind] };
  const lead = here === null ? "" : `${here} · `;
  // A page's site is a host; an app's or phone's is the name of its computer.
  return { lead: kind === "page" ? lead : null, subtitle: `${lead}${site}` };
}

function mediaPiece<Source>(input: ShelfMediaInput<Source>): ShelfMediaPiece<Source> {
  const retryable = input.transfer === "failed" && input.retryable !== false;
  const detail = mediaDetail(input);
  const base = {
    detail,
    key: input.key,
    label: `${input.name}, ${detail}`,
    mediaType: input.mediaType,
    name: input.name,
    removeLabel: `Remove ${input.name}`,
    retryLabel: `Try uploading ${input.name} again`,
    retryable,
    source: input.source,
    transfer: input.transfer,
  };
  return input.preview && isInlineImageType(input.mediaType)
    ? { ...base, kind: "image", preview: input.preview }
    : { ...base, badge: attachmentBadge(input.name, input.mediaType), kind: "file" };
}

function mediaDetail(input: ShelfMediaInput): string {
  switch (input.transfer) {
    case "uploading":
      return typeof input.progress === "number"
        ? `Uploading ${Math.floor(input.progress * 100)}%`
        : "Uploading…";
    case "checking":
      return "Checking…";
    case "paused":
      return "Waiting for connection";
    case "failed":
      return input.error?.trim() || "Couldn’t upload";
    case "sending":
      return "Sending…";
    case "ready":
      return attachmentDetail(input.name, input.mediaType, input.sizeBytes);
  }
}

/**
 * The row's one line, most pressing first: why a file just chosen was not
 * added, then files that could not upload, then files waiting for the
 * connection.
 */
function shelfStatus(media: readonly ShelfMediaInput[], notice: string | null): ShelfStatus | null {
  if (notice?.trim())
    return { action: { kind: "dismiss", label: "Close" }, text: notice.trim(), tone: "danger" };
  const failed = media.filter((item) => item.transfer === "failed");
  if (failed.length > 0) {
    const retryable = failed.filter((item) => item.retryable !== false);
    const action =
      retryable.length > 0
        ? {
            kind: "retry" as const,
            keys: retryable.map((item) => item.key),
            label: retryable.length === 1 ? "Try again" : "Try all again",
          }
        : null;
    const only = failed.length === 1 ? failed[0]! : null;
    // A photo has no subtitle in which to explain what to do before trying again.
    if (only?.preview && only.error && isInlineImageType(only.mediaType))
      return { action, text: only.error, tone: "danger" };
    const text =
      only !== null
        ? only.retryable === false
          ? only.error?.trim() || `${only.name} can’t be attached.`
          : `${only.name} couldn’t upload.`
        : retryable.length > 0
          ? `${failed.length} files couldn’t upload.`
          : `${failed.length} files can’t be attached. Remove them to send.`;
    return { action, text, tone: "danger" };
  }
  const paused = media.filter((item) => item.transfer === "paused").length;
  if (paused > 0)
    return {
      action: null,
      text:
        paused === 1
          ? "1 file uploads when you’re back online."
          : `${paused} files upload when you’re back online.`,
      tone: "caution",
    };
  return null;
}
