import type { ClientIssue } from "../feedback/client-issue.js";
import type { BrowserWatchState } from "./browser-watch.js";

/**
 * A view's media subscription to one tab as its platform's media viewer reports it. The web decode
 * worker and the native media surfaces report the same four facts, and `readBrowserPicture` is the
 * one reading of them, so web and mobile cannot read a report differently.
 */
export interface BrowserPictureReport {
  readonly phase: "connecting" | "live" | "failed";
  /** Why, when `failed`: the Host's reason or the viewer's own (`readBrowserPicture` says which matter). */
  readonly reason?: string | undefined;
  /** No frame received on the current subscription has been decoded yet. */
  readonly stale: boolean;
  /** A poster or a decoded frame is on screen. A poster counts: it is a picture to show. */
  readonly hasPicture: boolean;
}

/**
 * A view's media subscription to one tab, as the view rules read it. `live` means a frame received
 * on the current subscription has been decoded; until then the subscription is `connecting`, and
 * anything drawn (a poster, the view's last picture) is from before it. `asleep` means the Home
 * says the tab sleeps: the same subscription goes live once selecting the tab wakes it.
 */
export interface BrowserPictureStatus {
  readonly state: "connecting" | "live" | "asleep" | "failed";
  /** The picture on screen is from before the current subscription. */
  readonly stale: boolean;
  /** There is a picture to show while stale: the stream's poster or the view's last picture. */
  readonly hasPicture: boolean;
  /** Why the Host or the viewer gave up on a picture (`no-picture`, …), when `failed`. */
  readonly reason?: string | undefined;
}

/** The viewer cannot decode the stream at all (no H.264 decoder, or the decode worker failed). */
const unplayableReasons: ReadonlySet<string> = new Set([
  "decoder-unsupported",
  "media-plane-unsupported",
]);
const updateRequiredReason = "update-required";

/**
 * Reads a viewer's report. Two failures the media link reports are not failures to the person:
 * - `asleep`: the tab sleeps, and selecting it wakes it (docs/browser-sessions.md);
 * - `auth-expired`: the media credential expired; the app refreshes it and the link reconnects by
 *   itself, so the picture is only late.
 */
export function readBrowserPicture(report: BrowserPictureReport): BrowserPictureStatus {
  const { hasPicture, stale } = report;
  if (report.phase === "failed" && report.reason === "asleep")
    return { state: "asleep", stale, hasPicture };
  if (report.phase === "failed" && report.reason !== "auth-expired")
    return { state: "failed", stale, hasPicture, reason: report.reason ?? "failed" };
  return { state: report.phase === "live" && !stale ? "live" : "connecting", stale, hasPicture };
}

/** What one browser view shows the person and which input it takes. */
export interface BrowserViewState {
  /** One connection state for the person: the control (or Watch) socket and the picture together. */
  readonly connection: "connecting" | "live" | "failed" | "unavailable";
  /** The picture shown is not the page as it is now. */
  readonly stale: boolean;
  /**
   * What the picture area shows. Only `last-picture` is dimmed and labelled as the last picture.
   * A `picture` is the page as it is now and is never dimmed, also while the control socket
   * reconnects: then `connection` says so and input waits.
   */
  readonly shows: "picture" | "last-picture" | "nothing";
  /**
   * The tab sleeps and this view, which selects it, wakes it: it says the tab is waking, never an
   * error. A Watch never wakes a tab, so it only shows the last picture.
   */
  readonly waking: boolean;
  /** Keys, text, editing and clipboard: whenever the control socket is admitted. */
  readonly keyboard: boolean;
  /** Pointer and wheel: only on a picture from the current subscription. */
  readonly pointer: boolean;
  /** The picture failed and subscribing again can help: offer Retry. */
  readonly retry: boolean;
  /** This device cannot play the picture, and why: say so, with no Retry, which cannot help. */
  readonly unplayable: string | null;
  /** Why the view cannot show this tab, for the presenter to word. */
  readonly error: ClientIssue | null;
}

/**
 * Whether Retry, which subscribes again, can help a picture: only one that failed for a reason a
 * new subscription can change. Never a sleeping tab, a late picture, an app that needs an update
 * or a device that cannot play the picture.
 */
export function browserPictureRetry(picture: BrowserPictureStatus | null): boolean {
  return (
    picture?.state === "failed" &&
    picture.reason !== updateRequiredReason &&
    !unplayableReasons.has(picture.reason ?? "")
  );
}

/**
 * The browser view rules (docs/browser-streaming.md, Viewer and Input): input never waits on a
 * picture except a pointer, which waits only while the picture is stale; the picture deadline
 * bounds that wait by turning it into `failed`, which offers Retry where Retry can help.
 */
export function browserViewState(
  control: BrowserWatchState,
  picture: BrowserPictureStatus | null,
  mode: "control" | "watch",
): BrowserViewState {
  const admitted = control.admitted === true && control.status === "live";
  const stale = picture === null || picture.state !== "live" || picture.stale;
  const keyboard = mode === "control" && admitted;
  const failed = picture?.state === "failed";
  const unplayable =
    failed && unplayableReasons.has(picture.reason ?? "") ? (picture.reason ?? null) : null;
  return {
    connection:
      control.status === "unavailable"
        ? "unavailable"
        : failed
          ? "failed"
          : control.status === "connecting" || stale
            ? "connecting"
            : "live",
    stale,
    shows: !stale ? "picture" : picture?.hasPicture ? "last-picture" : "nothing",
    waking: mode === "control" && picture?.state === "asleep",
    keyboard,
    pointer: keyboard && !stale,
    retry: browserPictureRetry(picture) && control.status !== "unavailable",
    unplayable: control.status === "unavailable" ? null : unplayable,
    error:
      control.status === "unavailable"
        ? control.error
        : failed && unplayable === null
          ? pictureIssue(picture)
          : null,
  };
}

function pictureIssue(picture: BrowserPictureStatus): ClientIssue {
  if (picture.reason === updateRequiredReason) return { code: "update-app" };
  return {
    code: "open-failed",
    resource: "this page's picture",
    ...(picture.reason ? { reason: picture.reason } : {}),
  };
}
