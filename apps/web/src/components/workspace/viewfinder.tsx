import { HostedWatch } from "../browser/hosted-browser.js";
import { isCommittedPrimaryPress, preopenHostedTab } from "../browser/preopen-hosted.js";
import { useHostedPage } from "@opensteer/client/react";
import { viewerPictureStatus, useMediaPictureSource } from "../browser/browser-picture.js";
import { MediaStreamCanvas } from "../../media/media-stream-canvas.js";
import { sameBrowserFrameGeometry } from "../browser/browser-viewport.js";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { BrowserCropCue } from "../browser/browser-crop-cue.js";
import { browserPictureContentRect } from "@opensteer/shared/browserPresentation";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  hostedIdentity,
  displayPictureWords,
  mediaPictureRetry,
  mediaPictureView,
  pageSiteLabel,
  placeActivityPoint,
  reportRunPlacePicture,
  type BrowserFrameView,
  type HostClient,
} from "@opensteer/client/host";
import { mediaTargetKey, type MediaSubscribeTarget } from "@opensteer/client/media";
import {
  forgetTabStill,
  useRunPlaceView,
  useTab,
  useTabStill,
  type RunPlaceView,
} from "@opensteer/client/react";
export { useRunPlaceView, type RunPlaceView } from "@opensteer/client/react";
import { drawnMediaPicture } from "../../media/browser-frame-layout.js";
import { useMediaQuery } from "../../ui-utils.js";
import { Icon } from "../icon.js";
import { AgentCursors } from "./agent-cursors.js";
import { destinationPlaceKey } from "./navigation.js";
import { RunPlaceCanvas, useRunPlacePictures } from "./run-place-picture.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * A conversation's live page, folded small into its header: the place its
 * working Run acts in now. Where that place is already in the middle, the
 * middle shows it and this steps aside. Where the page can stand above the
 * conversation, pressing it unfolds the page there instead.
 */
export function LivePlace({
  hostClient,
  onUnfold = null,
  runId,
  threadId,
}: {
  readonly hostClient: HostClient;
  readonly onUnfold?: (() => void) | null;
  readonly runId: string;
  readonly threadId: string;
}) {
  const { acting, place } = useRunPlaceView(hostClient, runId, threadId);
  const { selection } = useWorkspace();
  if (place === null) return null;
  if (selection.kind === "place" && destinationPlaceKey(selection.destination) === place.placeKey)
    return null;
  return (
    <Viewfinder
      acting={acting}
      hostClient={hostClient}
      onUnfold={onUnfold}
      place={place}
      threadId={threadId}
    />
  );
}

/**
 * A working Run's live picture of the place it is in, framed on its pointer,
 * with the agents' cursors, ringed in green while it acts. Pressing it shows
 * that place in the middle and changes nothing else. It only reads the
 * conversation's one picture: a fresh one is drawn at full strength, one kept
 * from earlier is dimmed, and with none it shows the kind of place.
 */
export const Viewfinder = memo(function Viewfinder({
  acting = false,
  hostClient,
  onUnfold = null,
  place,
  threadId,
}: {
  readonly acting?: boolean;
  readonly hostClient: HostClient;
  readonly onUnfold?: (() => void) | null;
  readonly place: RunPlaceView;
  readonly threadId: string;
}) {
  const { conversationShown, highlight, nav } = useViewfinderContext();
  const rootRef = useRef<HTMLButtonElement | null>(null);
  const inView = useInView(rootRef);
  const { destination } = place;
  // Off screen or put away, it draws nothing; the conversation decides what is watched.
  const live = inView && conversationShown;
  const { usable, fresh } = usePlacePicture(place);
  const [painted, setPainted] = useState(false);
  // A picture that failed is asked for again by Retry, as the page's own view does: its surface
  // remounts, which subscribes again. Retry sits beside the button, over its frame.
  const [pictureAttempt, setPictureAttempt] = useState(0);
  const [pictureFailed, setPictureFailed] = useState(false);
  const name = placeName(place);
  // Warm interactive admission when the task's Run is actively working in a running hosted tab.
  const actingHostedTabId =
    live && acting && place.kind === "page" && destination?.kind === "tab" ? place.placeKey : null;
  useEffect(() => {
    if (actingHostedTabId) preopenHostedTab(hostClient, actingHostedTabId);
  }, [actingHostedTabId, hostClient]);
  return (
    <span className="viewfinder-slot">
      <button
        aria-expanded={onUnfold === null ? undefined : false}
        aria-label={`Show ${name}${acting ? ", agent working" : ""}`}
        className={[
          "viewfinder",
          place.kind === "page" ? "" : "viewfinder--native",
          acting ? "viewfinder--acting" : "",
          usable && painted && !fresh ? "viewfinder--still" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        data-place-key={place.placeKey}
        disabled={destination === null && onUnfold === null}
        onBlur={() => highlight.set(null)}
        onClick={() => {
          if (onUnfold) onUnfold();
          else if (destination) nav.showPlace(destination, { byPerson: true });
        }}
        onPointerDown={(event) => {
          if (!onUnfold && destination && isCommittedPrimaryPress(event))
            preopenHostedTab(hostClient, place.placeKey);
        }}
        onFocus={() => highlight.set({ placeKey: place.placeKey, threadId: null, threadIds: [] })}
        onPointerEnter={() =>
          highlight.set({ placeKey: place.placeKey, threadId: null, threadIds: [] })
        }
        onPointerLeave={() => highlight.set(null)}
        ref={rootRef}
        title={name}
        type="button"
      >
        <span aria-hidden className="viewfinder__frame">
          <PlacePicture
            attempt={pictureAttempt}
            enabled={live}
            hostClient={hostClient}
            onFailed={setPictureFailed}
            onPainted={setPainted}
            place={place}
            threadId={threadId}
            usable={usable}
          />
          {usable && painted ? null : <PlaceGlyph kind={place.kind} />}
        </span>
      </button>
      {pictureFailed ? (
        <button
          aria-label={`Try the picture of ${name} again`}
          className="viewfinder__retry"
          onClick={() => {
            setPictureFailed(false);
            setPictureAttempt((attempt) => attempt + 1);
          }}
          title="Try again"
          type="button"
        >
          <Icon name="repeat" />
        </button>
      ) : null}
    </span>
  );
});

export function placeName(place: RunPlaceView): string {
  const site = place.site ? pageSiteLabel(place.site) : null;
  return site && site !== place.title ? `${place.title} — ${site}` : place.title;
}

export function PlaceGlyph({ kind }: { readonly kind: RunPlaceView["kind"] }) {
  return (
    <Icon
      className="viewfinder__glyph"
      name={
        kind === "page"
          ? "globe"
          : kind === "phone"
            ? "phone"
            : kind === "plugin"
              ? "app"
              : "desktop"
      }
    />
  );
}

/** The conversation's picture of this place: whether it has pixels, and whether they are current. */
export function usePlacePicture(place: RunPlaceView | null) {
  const { picture } = useRunPlacePictures();
  const usable = place !== null && picture.placeKey === place.placeKey && picture.usable;
  return { usable, fresh: usable && picture.fresh, aspect: usable ? picture.aspect : null };
}

/**
 * A Run place's picture, filling the frame it is put in. A page or Mac window draws the place's
 * media target (`RunPlaceView.target`) by the media viewer — a page's browser target, a window's
 * tab — with the Home's still of the tab standing in until the stream draws a picture. A phone's
 * screen shows on the display socket until phones move to the media plane: it is drawn by the
 * conversation's one decoder. It holds no watch of its own. It says whether it has pixels on
 * screen, which a newly drawn form lacks until its first picture arrives, and whether its picture
 * failed where Retry (a new `attempt`) can help; and it tells the conversation what it drew.
 */
export function PlacePicture({
  attempt = 0,
  enabled,
  hostClient,
  onFailed,
  onPainted,
  place,
  threadId,
  usable,
}: {
  /** Bumped by Retry: the picture subscribes again. */
  readonly attempt?: number;
  readonly enabled: boolean;
  readonly hostClient: HostClient;
  readonly onFailed?: (failed: boolean) => void;
  readonly onPainted: (painted: boolean) => void;
  readonly place: RunPlaceView;
  readonly threadId: string;
  /** The conversation still counts this place's pixels; when it stops, they leave the screen. */
  readonly usable: boolean;
}) {
  const { target } = place;
  const hosted = useHostedPage(hostClient, place.placeKey);
  if (!hosted && hostedIdentity(place.placeKey)) return null;
  if (hosted)
    return (
      <HostedWatch
        key={place.placeKey + attempt}
        person={hosted}
        hostClient={hostClient}
        tabId={place.placeKey}
        threadId={threadId}
        shown={enabled}
        onPainted={onPainted}
      />
    );
  if (place.kind === "plugin") return null;
  if (place.kind === "phone")
    return (
      <span className="viewfinder__native">
        <RunPlaceCanvas enabled={enabled} onPainted={onPainted} usable={usable} />
      </span>
    );
  // A page shows nothing until this device's view of it is bound: its still is the bound tab's.
  if (place.kind === "page" && (!place.destination || !place.pageSession)) return null;
  return (
    <PlaceFinder
      key={target ? mediaTargetKey(target) : "none"}
      attempt={attempt}
      enabled={enabled}
      hostClient={hostClient}
      onFailed={onFailed}
      onPainted={onPainted}
      place={place}
      target={target}
      threadId={threadId}
      usable={usable}
    />
  );
}

function useViewfinderContext() {
  const { dock, highlight, nav, phone, work } = useWorkspace();
  return { conversationShown: !work || phone || dock.open, highlight, nav };
}

/**
 * A place's live picture. A page's is fitted to the frame's width and panned so the task's
 * pointer stays in the middle third (eased, clamped to the picture's real overflow, still under
 * reduced motion), with the agents' cursors. A window's is drawn whole, and says why it shows no
 * live picture when it sleeps, its picture is withheld or failed. The Home's still stands in until
 * the viewer draws a poster or a frame. A withheld picture shows nothing, and its still leaves
 * every screen of this client.
 */
function PlaceFinder({
  attempt,
  enabled,
  hostClient,
  onFailed,
  onPainted,
  place,
  target,
  threadId,
  usable,
}: {
  readonly attempt: number;
  readonly enabled: boolean;
  readonly hostClient: HostClient;
  readonly onFailed: ((failed: boolean) => void) | undefined;
  readonly onPainted: (painted: boolean) => void;
  readonly place: RunPlaceView;
  readonly target: MediaSubscribeTarget | null;
  readonly threadId: string;
  readonly usable: boolean;
}) {
  const placeKey = place.placeKey;
  const page = target?.kind === "browser" ? target : null;
  const tab = useTab(hostClient, placeKey);
  const awake = tab?.state === "open";
  const source = useMediaPictureSource(hostClient);
  const still = useTabStill(
    hostClient,
    tab && tab.kind !== "plugin" ? placeKey : null,
    tab ? `${tab.updatedAt}|${tab.state}` : "",
  );
  const [snapshot, setSnapshot] = useState<ViewerSurfaceSnapshot | null>(null);
  const [frame, setFrame] = useState<BrowserFrameView | null>(null);
  // The attempt whose picture failed where subscribing again can help, by the same rule as the
  // page's view. A failure belongs to its attempt: Retry's new one has not failed.
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null);
  const attemptRef = useRef(attempt);
  attemptRef.current = attempt;
  const frameRef = useRef<HTMLSpanElement | null>(null);
  const imageRef = useRef<HTMLSpanElement | null>(null);
  // A sleeping page is never woken here; a window tab is asked for, and the Home says whether it
  // sleeps.
  const drawing = source !== null && target !== null && enabled && (page === null || awake);
  useLayoutEffect(() => {
    if (drawing) return;
    setSnapshot(null);
    setFrame(null);
    setFailedAttempt(null);
  }, [drawing]);
  const status = viewerPictureStatus(snapshot);
  const view = mediaPictureView(status);
  const withheld = view.protectedReason !== null;
  // A poster already fills the canvas, but only a decoded frame can be live or locate a cursor.
  const decoded = drawnMediaPicture(snapshot);
  const poster = snapshot?.picture === "poster" ? snapshot.posterSize : null;
  const drawn = withheld ? null : (decoded ?? poster);
  const fallback = withheld || drawn ? null : still;
  const picture = drawn ?? fallback;
  const painted = picture !== null;
  // The Home dropped the still of a protected picture: the shared cache drops it too, so no form
  // of this tab, now or mounted later, draws it again.
  useEffect(() => {
    if (withheld) forgetTabStill(hostClient, placeKey);
  }, [hostClient, placeKey, withheld]);
  useLayoutEffect(() => onPainted(painted), [onPainted, painted]);
  const retryable = drawing && failedAttempt === attempt;
  useEffect(() => {
    if (!retryable) return;
    onFailed?.(true);
    return () => onFailed?.(false);
  }, [onFailed, retryable]);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const handlePicture = useCallback(
    (next: ViewerSurfaceSnapshot, nextFrame: BrowserFrameView | null) => {
      setSnapshot(next);
      setFailedAttempt(mediaPictureRetry(viewerPictureStatus(next)) ? attemptRef.current : null);
      setFrame((previous) =>
        sameBrowserFrameGeometry(previous, nextFrame) ? previous : nextFrame,
      );
    },
    [],
  );

  // Only a form on screen says what is drawn: one put away would contradict the form shown.
  const stale = decoded === null || view.stale;
  const width = picture?.width;
  const height = picture?.height;
  useEffect(() => {
    if (!enabled) return;
    reportRunPlacePicture(
      hostClient,
      threadId,
      placeKey,
      width && height ? { kind: "drawn", width, height, stale } : { kind: "cleared" },
    );
  }, [enabled, height, hostClient, placeKey, stale, threadId, width]);

  // Framing follows this task's pointer, imperatively: motion is not a render.
  useEffect(() => {
    const box = frameRef.current;
    const image = imageRef.current;
    if (!box || !image) return;
    let pan = Number(image.dataset.pan ?? 0);
    const frameAt = () => {
      if (!frame) return;
      const width = box.clientWidth;
      const height = box.clientHeight;
      const rect = browserPictureContentRect(
        { left: 0, top: 0, width, height: image.clientHeight },
        frame.header,
        true,
      );
      if (!rect) return;
      const imageHeight = rect.height;
      const overflow = Math.max(0, imageHeight - height);
      const record = hostClient
        .placeActivity(placeKey)
        .find((activity) => activity.threadId === threadId);
      const pointer = record ? placeActivityPoint(record, frame.header) : null;
      if (overflow === 0) pan = 0;
      else if (pointer?.kind === "point") {
        const y = pointer.y * imageHeight - pan;
        if (y < height / 3 || y > (height * 2) / 3)
          pan = Math.min(overflow, Math.max(0, pointer.y * imageHeight - height / 2));
      } else pan = Math.min(pan, overflow);
      image.dataset.pan = String(pan);
      image.style.transform = `translate3d(0, ${-Math.round(pan)}px, 0)`;
    };
    frameAt();
    const unsubscribe = hostClient.subscribePlaceActivity(placeKey, frameAt);
    const stopResize = observeResize([box], frameAt);
    return () => {
      unsubscribe();
      stopResize();
    };
  }, [frame, hostClient, placeKey, threadId]);

  const canvas =
    drawing && target ? (
      <MediaStreamCanvas
        key={attempt}
        allowUpscale
        className={
          page
            ? drawn
              ? ""
              : "viewfinder__canvas--empty"
            : drawn && usable
              ? "place-canvas"
              : "place-canvas place-canvas--hidden"
        }
        mediaViewer={source}
        mode="watch"
        onState={handlePicture}
        target={target}
      />
    ) : null;

  if (!page) {
    const names = {
      target: tab?.appName ?? place.title,
      machine: tab?.computer.name ?? place.title,
      phone: false,
    };
    const words = view.asleep || drawing ? displayPictureWords(status, names) : null;
    // The words stay whatever the conversation counts: a withheld picture says why it is gone.
    return (
      <span className="viewfinder__native">
        {fallback ? (
          <img
            alt=""
            className={usable ? "place-canvas" : "place-canvas place-picture--gone"}
            src={fallback.uri}
          />
        ) : null}
        {canvas}
        {words ? (
          <span className="place-picture__words" role="status">
            {words}
          </span>
        ) : null}
      </span>
    );
  }
  return (
    <span
      className={usable ? "viewfinder__picture" : "viewfinder__picture place-picture--gone"}
      ref={frameRef}
    >
      <span
        className={
          reducedMotion
            ? "viewfinder__image browser-frame viewfinder__image--still"
            : "viewfinder__image browser-frame"
        }
        ref={imageRef}
      >
        {fallback ? (
          <img
            alt=""
            src={fallback.uri}
            style={{ position: "absolute", top: 0, left: 0, width: "100%", display: "block" }}
          />
        ) : null}
        {canvas}
        <BrowserCropCue />
        {frame ? (
          <AgentCursors
            hostClient={hostClient}
            picture={frame}
            placeKey={placeKey}
            sessionId={page.sessionId}
            tabId={placeKey}
            variant="viewfinder"
          />
        ) : null}
      </span>
    </span>
  );
}

/** Whether the element is on screen; nothing off screen holds a live picture. */
function useInView(ref: { readonly current: Element | null }): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) setInView(entry.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return inView;
}
