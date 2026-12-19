import { hostedIdentity } from "./hosted-browser-home.js";
import {
  computerDisplayAuthorityKey,
  computerDisplayScope,
  computerDisplayStatus,
  computerDisplayTargetKey,
  sharedDisplayStreams,
  type ComputerDisplayTarget,
  type DisplayLease,
} from "../integrations/phone-display-stream.js";
import { workspaceBrowsers } from "./browser-controller.js";
import type { HostClient } from "./client.js";
import { hostSnapshotStore } from "./host-snapshot-store.js";
import { runPlacePictureSession, runPlaceSessionId, type RunPlace } from "./run-place.js";
import type { NativeViewerSource } from "./surfaces.js";
import {
  emptyRunPlacePicture,
  type RunPlacePicture,
  type RunPlacePictureReport,
} from "./run-place-picture-value.js";
export {
  emptyRunPlacePicture,
  type RunPlacePicture,
  type RunPlacePictureReport,
} from "./run-place-picture-value.js";

/**
 * A phone place's display stream as a form of the place draws it: attached to the owner's one
 * stream, so every form hands the same pixels over without a new keyframe.
 */
export type RunPlaceDisplay = Pick<
  DisplayLease,
  "getSnapshot" | "subscribe" | "onFrame" | "requestKeyframe" | "viewport" | "release"
>;

/** A phone place: the Run's session, whether its stream is current, and what was drawn. */
interface PhonePlace {
  readonly tabId: string;
  readonly runId: string;
  source: NativeViewerSource | null;
  authority: string | null;
  drawn: boolean;
  presented: boolean;
}

/**
 * One conversation's Run place picture. A page or Mac window place's view subscribes to the
 * tab's media target (`mediaTargetForTab`: a page's browser target, a window's tab source, which
 * the Home resolves) and reports what it drew; the owner counts those reports while the tab is
 * listed and available. For a page it also holds the tab's Watch, whose admission makes a page
 * picture current, and asks for the tab to be bound to this device. A phone's screen shows on the
 * display socket until phones move to the media plane: the owner holds the Run session's display
 * stream, which each form attaches to (`attach`) and whose decoder reports what it drew.
 */
class PictureOwner {
  readonly listeners = new Set<() => void>();
  picture = emptyRunPlacePicture;
  /** A phone place's display stream, which its forms attach to; null for any other place. */
  displayTarget: ComputerDisplayTarget | null = null;
  #runId: string | null = null;
  #holds = 0;
  /** Holds from a device that can decode a phone's display stream; none opens no stream. */
  #displayHolds = 0;
  #stops: (() => void)[] = [];
  #streamStops: (() => void)[] = [];
  #streamKey: string | null = null;
  #activating: string | null = null;
  /** What the place's view drew, as it reported: the tab's media picture, poster or still. */
  #view: {
    /** A page needs a live Watch as well as fresh pixels. A window needs only the pixels. */
    readonly watching?: () => boolean;
    readonly awake: boolean;
    drawn: { readonly width: number; readonly height: number; readonly stale: boolean } | null;
  } | null = null;
  #phone: PhonePlace | null = null;
  #display: DisplayLease | null = null;
  #placeStop: (() => void) | null = null;
  #reconciling = false;
  readonly #decoders = new Set<RunPlaceDisplay>();

  readonly client: HostClient;

  constructor(client: HostClient) {
    this.client = client;
  }

  read(runId?: string | null): RunPlacePicture {
    return runId !== undefined && runId !== this.#runId ? emptyRunPlacePicture : this.picture;
  }

  #set(patch: Partial<RunPlacePicture>): void {
    const next = { ...this.picture, ...patch };
    if (
      next.placeKey === this.picture.placeKey &&
      next.usable === this.picture.usable &&
      next.fresh === this.picture.fresh &&
      next.aspect === this.picture.aspect
    )
      return;
    this.picture = next;
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.listeners) listener();
  }

  retain(runId: string | null, displayCapable: boolean): () => void {
    if (this.#holds > 0 && this.#runId !== runId)
      throw new Error("A conversation can hold only one Run picture.");
    if (this.#runId !== runId) {
      this.clear();
      this.#runId = runId;
    }
    if (this.#holds++ === 0) {
      this.#stops = [
        hostSnapshotStore(this.client).subscribe(this.#reconcile),
        this.client.getSnapshot().tabs.subscribe(this.#reconcile),
        ...(runId === null ? [] : [this.client.subscribeRunPlace(runId, this.#reconcile)]),
      ];
    }
    if (displayCapable) this.#displayHolds++;
    this.#reconcile();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (displayCapable) this.#displayHolds--;
      if (--this.#holds > 0) {
        this.#reconcile();
        return;
      }
      for (const stop of this.#stops.splice(0)) stop();
      this.#stopPlace();
      this.#stopStream();
      this.#set({ fresh: false });
    };
  }

  clear(): void {
    const reconciling = this.#reconciling;
    this.#reconciling = true;
    try {
      this.#stopStream();
      this.#stopPlace();
      this.#phone = null;
      this.#set(emptyRunPlacePicture);
    } finally {
      this.#reconciling = reconciling;
    }
  }

  #stopStream(): void {
    this.#streamKey = null;
    this.#view = null;
    if (this.#phone) this.#phone.presented = false;
    for (const stop of this.#streamStops.splice(0)) stop();
    for (const decoder of this.#decoders) decoder.release();
    this.#display?.release();
    this.#display = null;
    if (this.displayTarget !== null) {
      this.displayTarget = null;
      this.#notify();
    }
  }

  #stopPlace(): void {
    this.#placeStop?.();
    this.#placeStop = null;
  }

  readonly #reconcile = (): void => {
    if (this.#reconciling || this.#holds === 0) return;
    this.#reconciling = true;
    try {
      const snapshot = this.client.getSnapshot();
      const entry =
        snapshot.session === "authenticated" && snapshot.user && this.#runId
          ? this.client.runPlace(this.#runId)
          : null;
      const key = entry?.data.tabId ?? null;
      if (key !== this.picture.placeKey) {
        this.#stopStream();
        this.#stopPlace();
        this.#phone = null;
        this.#set({ placeKey: key, usable: false, fresh: false });
      }
      if (!entry) return;
      const tabId = entry.data.tabId;
      const tab = snapshot.tabs.get(tabId);
      if (!tab || tab.state === "unavailable" || tab.kind === "plugin") {
        this.#stopStream();
        this.#set({ usable: false, fresh: false });
        return;
      }
      if (tab.kind !== "phone" && this.#phone) {
        this.#stopStream();
        this.#stopPlace();
        this.#phone = null;
      }
      if (tab.kind === "phone") {
        this.#reconcilePhone(entry);
        return;
      }
      const awake = tab.state === "open";
      if (tab.kind === "window") {
        const streamKey = JSON.stringify([tab.kind, tabId, awake]);
        if (streamKey !== this.#streamKey) {
          this.#stopStream();
          this.#streamKey = streamKey;
          this.#view = { awake, drawn: null };
        }
        this.#picturePublished();
        return;
      }
      const controller = workspaceBrowsers(this.client).forTab(tabId);
      if (controller.hosted || hostedIdentity(tabId)) {
        const streamKey = JSON.stringify(["hosted", tabId]);
        if (streamKey !== this.#streamKey) {
          this.#stopStream();
          this.#streamKey = streamKey;
          this.#view = { awake: true, drawn: null };
        }
        this.#picturePublished();
        return;
      }
      const viewer = controller.tabViewer(tabId);
      if (viewer?.kind !== "page") {
        if (tab.state === "open" && this.#activating !== tabId) {
          this.#activating = tabId;
          void controller
            .activateTab(tabId)
            .then(() => {
              if (this.#activating === tabId) this.#activating = null;
              this.#reconcile();
            })
            .catch(() => {
              if (this.#activating === tabId) this.#activating = null;
            });
        }
        return;
      }
      const { sessionId } = viewer;
      const streamKey = JSON.stringify(["page", sessionId, tabId, awake]);
      if (streamKey !== this.#streamKey) {
        this.#stopStream();
        this.#streamKey = streamKey;
        this.#view = {
          awake,
          drawn: null,
          watching: () => controller.browserWatchState(sessionId, tabId).status === "live",
        };
        this.#streamStops.push(
          controller.subscribeBrowserWatch(sessionId, tabId, this.#picturePublished),
        );
        if (awake) this.#streamStops.push(controller.retainBrowserWatch(sessionId, tabId));
      }
      this.#picturePublished();
    } finally {
      this.#reconciling = false;
    }
  };

  /**
   * A phone's screen, on the display socket: the Run's own session at the phone, while the Home's
   * activity for this exact tab is the Run's latest, held while a device here can decode it.
   */
  #reconcilePhone(entry: RunPlace): void {
    const { runId } = entry;
    const tabId = entry.data.tabId;
    if (this.#view) this.#stopStream();
    if (this.#phone?.tabId !== tabId || this.#phone.runId !== runId)
      this.#phone = {
        tabId,
        runId,
        source: null,
        authority: null,
        drawn: false,
        presented: false,
      };
    const phone = this.#phone;
    if (this.#placeStop === null)
      this.#placeStop = this.client.subscribePlaceActivity(tabId, this.#reconcile);
    const snapshot = this.client.getSnapshot();
    const sessionId = runPlacePictureSession(
      runPlaceSessionId(entry, snapshot),
      runId,
      this.client.placeActivity(tabId),
    );
    if (sessionId !== null) phone.source = { kind: "task-session", sessionId };
    const tab = snapshot.tabs.get(tabId);
    const authority = computerDisplayAuthorityKey(snapshot, phone.source, tab?.computer.computerId);
    if (authority !== phone.authority) {
      phone.drawn = false;
      phone.authority = authority;
    }
    const scope = computerDisplayScope(snapshot, phone.source);
    const target =
      sessionId !== null && this.#displayHolds > 0 && scope && authority && phone.source
        ? { scope, source: phone.source }
        : null;
    const streamKey = target ? computerDisplayTargetKey(target) : null;
    if (streamKey !== this.#streamKey) {
      this.#stopStream();
      this.#streamKey = streamKey;
      if (target) {
        this.displayTarget = target;
        this.#display = sharedDisplayStreams(this.client).retain(target);
        this.#streamStops.push(this.#display.subscribe(this.#displayPicture));
        this.#notify();
      }
    }
    this.#displayPicture();
  }

  /** A phone's pixels count once its decoder drew them, and are fresh while its stream is open. */
  readonly #displayPicture = (): void => {
    const phone = this.#phone;
    if (!phone) return;
    const snapshot = this.#display?.getSnapshot();
    if (snapshot?.connection !== "open") phone.presented = false;
    if (snapshot?.connection === "closed" || phone.authority === null) phone.drawn = false;
    this.#set({
      usable: phone.drawn,
      fresh:
        phone.drawn &&
        phone.presented &&
        snapshot?.connection === "open" &&
        computerDisplayStatus(snapshot, true).reason === null,
    });
  };

  /**
   * A page's or window's pixels are drawn by its media view, which reports them; they are fresh
   * only while the tab is awake and the picture is from the current subscription, and for a page
   * while its Watch socket is admitted.
   */
  readonly #picturePublished = (): void => {
    const view = this.#view;
    if (!view) return;
    const drawn = view.drawn;
    const watching = view.watching?.() ?? true;
    this.#set({
      usable: drawn !== null,
      fresh: view.awake && drawn !== null && !drawn.stale && watching,
      ...(drawn ? { aspect: drawn.width / drawn.height } : {}),
    });
  };

  report(placeKey: string, report: RunPlacePictureReport): void {
    if (placeKey !== this.picture.placeKey || this.#holds === 0) return;
    if (this.#phone) {
      this.#reportDisplay(this.#phone, report);
      return;
    }
    if (!this.#view) return;
    if (report.kind === "cleared") this.#view.drawn = null;
    else if (
      Number.isFinite(report.width) &&
      Number.isFinite(report.height) &&
      report.width > 0 &&
      report.height > 0
    )
      this.#view.drawn = {
        width: report.width,
        height: report.height,
        stale: report.stale === true,
      };
    this.#picturePublished();
  }

  #reportDisplay(phone: PhonePlace, report: RunPlacePictureReport): void {
    if (
      phone.authority === null ||
      this.#display === null ||
      this.#display.getSnapshot().connection === "closed"
    )
      return;
    if (report.kind === "cleared") {
      phone.drawn = false;
      phone.presented = false;
    } else {
      if (
        !Number.isFinite(report.width) ||
        !Number.isFinite(report.height) ||
        report.width <= 0 ||
        report.height <= 0
      )
        return;
      phone.drawn = true;
      phone.presented = this.#display.getSnapshot().connection === "open";
      this.#set({ aspect: report.width / report.height });
    }
    this.#displayPicture();
  }

  /** A decoder's own hold on a phone place's display stream, which asks for a keyframe. */
  attach(placeKey: string): RunPlaceDisplay | null {
    const target = this.displayTarget;
    if (this.#holds === 0 || placeKey !== this.picture.placeKey || target === null) return null;
    const lease = sharedDisplayStreams(this.client).retain(target);
    const decoder: RunPlaceDisplay = {
      getSnapshot: lease.getSnapshot,
      subscribe: lease.subscribe,
      onFrame: (listener) => {
        const stop = lease.onFrame(listener);
        lease.requestKeyframe();
        return stop;
      },
      viewport: lease.viewport,
      requestKeyframe: lease.requestKeyframe,
      release: () => {
        this.#decoders.delete(decoder);
        lease.release();
      },
    };
    this.#decoders.add(decoder);
    return decoder;
  }
}

const owners = new WeakMap<HostClient, Map<string, PictureOwner>>();

function ownerFor(client: HostClient, threadId: string): PictureOwner {
  let threads = owners.get(client);
  if (!threads) owners.set(client, (threads = new Map()));
  let owner = threads.get(threadId);
  if (!owner) threads.set(threadId, (owner = new PictureOwner(client)));
  return owner;
}

export function runPlacePicture(
  client: HostClient,
  threadId: string,
  runId?: string | null,
): RunPlacePicture {
  return ownerFor(client, threadId).read(runId);
}

export function subscribeRunPlacePicture(
  client: HostClient,
  threadId: string,
  listener: () => void,
): () => void {
  const owner = ownerFor(client, threadId);
  owner.listeners.add(listener);
  return () => {
    owner.listeners.delete(listener);
  };
}

export function retainRunPlacePicture(
  client: HostClient,
  threadId: string,
  runId: string | null,
  /** Whether this device can decode a phone's display stream; without it a phone opens none. */
  displayCapable: boolean,
): () => void {
  return ownerFor(client, threadId).retain(runId, displayCapable);
}

export function reportRunPlacePicture(
  client: HostClient,
  threadId: string,
  placeKey: string,
  report: RunPlacePictureReport,
): void {
  ownerFor(client, threadId).report(placeKey, report);
}

/** The display stream a phone place's forms attach to; null for any other place. */
export function runPlaceDisplayTarget(
  client: HostClient,
  threadId: string,
): ComputerDisplayTarget | null {
  return ownerFor(client, threadId).displayTarget;
}

/** A phone place's display stream for one form to decode; null for any other place. */
export function attachRunPlaceDisplay(
  client: HostClient,
  threadId: string,
  placeKey: string,
): RunPlaceDisplay | null {
  return ownerFor(client, threadId).attach(placeKey);
}

export function clearRunPlacePictures(client: HostClient): void {
  for (const owner of owners.get(client)?.values() ?? []) owner.clear();
}
