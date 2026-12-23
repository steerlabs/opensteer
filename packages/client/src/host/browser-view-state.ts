import type { ClientIssue } from "../feedback/client-issue.js";
import { computerReasonWords } from "../integrations/computer-reasons.js";
import type { BrowserWatchState } from "./browser-watch.js";

/**
 * A view's media subscription to one target — a browser tab, a Mac window or a phone screen — as
 * its platform's media viewer reports it. The web decode worker and the native media surfaces
 * report the same four facts, and `readMediaPicture` is the one reading of them, so web and mobile
 * cannot read a report differently.
 */
export interface MediaPictureReport {
  readonly phase: "connecting" | "live" | "protected" | "failed";
  /**
   * Why, when `failed` (the Host's reason or the viewer's own; `readMediaPicture` says which
   * matter) or `protected` (the Host's reason).
   */
  readonly reason?: string | undefined;
  /** No frame received on the current subscription has been decoded yet. */
  readonly stale: boolean;
  /** A poster or a decoded frame is on screen. A poster counts: it is a picture to show. */
  readonly hasPicture: boolean;
}

/**
 * A view's media subscription to one target, as the view rules read it. `live` means a frame
 * received on the current subscription has been decoded; until then the subscription is
 * `connecting`, and anything drawn (a poster, the view's last picture) is from before it.
 * `asleep` means the Home says the target sleeps: a tab selecting it wakes it, and a window or
 * phone tab shows its still until its live source is back. `protected` means the producer
 * withholds the picture (a minimized window, a locked screen, …): nothing is shown, and it is no
 * error.
 */
export interface MediaPictureStatus {
  readonly state: "connecting" | "live" | "asleep" | "protected" | "failed";
  /** The picture on screen is from before the current subscription. */
  readonly stale: boolean;
  /** There is a picture to show while stale: the stream's poster or the view's last picture. */
  readonly hasPicture: boolean;
  /** Why the Host or the viewer gave up on a picture (`no-picture`, …) or withholds it. */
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
 * - `asleep`: the target sleeps, and selecting a tab wakes it; or it has no live source now;
 * - `auth-expired`: the media credential expired; the app refreshes it and the link reconnects by
 *   itself, so the picture is only late.
 * A protected picture is never shown, whatever the viewer still holds.
 */
export function readMediaPicture(report: MediaPictureReport): MediaPictureStatus {
  const { hasPicture, stale } = report;
  if (report.phase === "protected")
    return { state: "protected", stale, hasPicture: false, reason: report.reason ?? "protected" };
  if (report.phase === "failed" && report.reason === "asleep")
    return { state: "asleep", stale, hasPicture };
  if (report.phase === "failed" && report.reason !== "auth-expired")
    return { state: "failed", stale, hasPicture, reason: report.reason ?? "failed" };
  return { state: report.phase === "live" && !stale ? "live" : "connecting", stale, hasPicture };
}

/** What one view's picture area shows, for any media target. */
export interface MediaPictureView {
  /** The picture shown is not the target as it is now. */
  readonly stale: boolean;
  /**
   * Only `last-picture` is dimmed and labelled as the last picture. A `picture` is the target as
   * it is now and is never dimmed. A protected picture shows `nothing`.
   */
  readonly shows: "picture" | "last-picture" | "nothing";
  /** The Home says the target sleeps or has no live source now: never an error. */
  readonly asleep: boolean;
  /** Why the producer withholds the picture, when it does: words, never an error or Retry. */
  readonly protectedReason: string | null;
  /** The picture failed and subscribing again can help: offer Retry. */
  readonly retry: boolean;
  /** This device cannot play the picture, and why: say so, with no Retry, which cannot help. */
  readonly unplayable: string | null;
}

/**
 * Whether Retry, which subscribes again, can help a picture: only one that failed for a reason a
 * new subscription can change. Never a sleeping target, a protected one, a late picture, an app
 * that needs an update or a device that cannot play the picture.
 */
export function mediaPictureRetry(picture: MediaPictureStatus | null): boolean {
  return (
    picture?.state === "failed" &&
    picture.reason !== updateRequiredReason &&
    !unplayableReasons.has(picture.reason ?? "")
  );
}

/**
 * The picture rules every media view shares: stale until a frame of the current subscription is
 * decoded; failed with its reason and Retry where Retry can help; asleep and protected are no
 * errors, and a protected picture leaves the screen.
 */
export function mediaPictureView(picture: MediaPictureStatus | null): MediaPictureView {
  const stale = picture === null || picture.state !== "live" || picture.stale;
  const failed = picture?.state === "failed";
  const protectedReason = picture?.state === "protected" ? (picture.reason ?? "protected") : null;
  return {
    stale,
    shows:
      protectedReason !== null
        ? "nothing"
        : !stale
          ? "picture"
          : picture?.hasPicture
            ? "last-picture"
            : "nothing",
    asleep: picture?.state === "asleep",
    protectedReason,
    retry: mediaPictureRetry(picture),
    unplayable:
      failed && unplayableReasons.has(picture.reason ?? "") ? (picture.reason ?? null) : null,
  };
}

/**
 * What a Mac window's or phone screen's view says over or instead of its picture, in the same
 * words as every other view of a computer's app or phone (`computerReasonWords`): why the
 * producer withholds it, why it failed or that this device cannot play it. Null while there is
 * nothing to say: a current, late or sleeping picture.
 */
export function displayPictureWords(
  picture: MediaPictureStatus | null,
  names: { readonly target: string; readonly machine: string; readonly phone: boolean },
): string | null {
  const view = mediaPictureView(picture);
  if (view.protectedReason !== null)
    return computerReasonWords(
      // The capture's word for a locked Mac or phone is the computer's `locked`.
      view.protectedReason === "locked-screen" ? "locked" : view.protectedReason,
      names,
    );
  // A window place with no live source now shows its still under these words.
  if (view.asleep) return "Not live right now.";
  if (view.unplayable !== null) return computerReasonWords("decoder-unsupported", names);
  if (picture?.state === "failed" && picture.reason !== updateRequiredReason)
    return computerReasonWords(picture.reason ?? "failed", names);
  return null;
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
 * The browser view rules: the shared picture rules (`mediaPictureView`), and input never waits on
 * a picture except a pointer, which waits only while the picture is stale. A tab's `no-picture` is
 * only a late picture: the Host keeps asking the tab for one, restarts its stream and has viewers
 * subscribe again, so it is `connecting` until one comes or the stream ends for another reason.
 */
export function browserViewState(
  control: BrowserWatchState,
  reported: MediaPictureStatus | null,
  mode: "control" | "watch",
): BrowserViewState {
  const picture: MediaPictureStatus | null =
    reported?.state === "failed" && reported.reason === "no-picture"
      ? { state: "connecting", stale: true, hasPicture: reported.hasPicture }
      : reported;
  const admitted = control.admitted === true && control.status === "live";
  const view = mediaPictureView(picture);
  const keyboard = mode === "control" && admitted;
  const failed = picture?.state === "failed";
  return {
    connection:
      control.status === "unavailable"
        ? "unavailable"
        : failed
          ? "failed"
          : control.status === "connecting" || view.stale
            ? "connecting"
            : "live",
    stale: view.stale,
    shows: view.shows,
    waking: mode === "control" && view.asleep,
    keyboard,
    pointer: keyboard && !view.stale,
    retry: view.retry && control.status !== "unavailable",
    unplayable: control.status === "unavailable" ? null : view.unplayable,
    error:
      control.status === "unavailable"
        ? control.error
        : failed && view.unplayable === null
          ? pictureIssue(picture)
          : null,
  };
}

function pictureIssue(picture: MediaPictureStatus): ClientIssue {
  if (picture.reason === updateRequiredReason) return { code: "update-app" };
  return {
    code: "open-failed",
    resource: "this page's picture",
    ...(picture.reason ? { reason: picture.reason } : {}),
  };
}
