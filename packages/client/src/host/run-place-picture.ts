import type { HostClient } from "./client.js";
import { hostSnapshotStore } from "./host-snapshot-store.js";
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
 * One conversation's Run place picture. Every place kind takes one path: the place's view
 * subscribes to the tab's media target (`mediaTargetForTab`: a page's browser target, a window's
 * or phone's tab source, which the Home resolves) and reports what it drew; the owner counts
 * those reports while the tab is listed and available. For a page it also holds the tab's Watch,
 * whose admission makes a page picture current, and asks for the tab to be bound to this device.
 */
class PictureOwner {
  readonly listeners = new Set<() => void>();
  picture = emptyRunPlacePicture;
  #runId: string | null = null;
  #holds = 0;
  #stops: (() => void)[] = [];
  #streamStops: (() => void)[] = [];
  #streamKey: string | null = null;
  #activating: string | null = null;
  /** What the place's view drew, as it reported: the tab's media picture, poster or still. */
  #view: {
    /** The page session whose Watch makes a page picture current; null for a window or phone. */
    readonly sessionId: string | null;
    readonly tabId: string;
    readonly awake: boolean;
    drawn: { readonly width: number; readonly height: number; readonly stale: boolean } | null;
  } | null = null;
  #reconciling = false;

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
    for (const listener of this.listeners) listener();
  }

  retain(runId: string | null): () => void {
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
    this.#reconcile();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.#holds > 0) {
        this.#reconcile();
        return;
      }
      for (const stop of this.#stops.splice(0)) stop();
      this.#stopStream();
      this.#set({ fresh: false });
    };
  }

  clear(): void {
    const reconciling = this.#reconciling;
    this.#reconciling = true;
    try {
      this.#stopStream();
      this.#set(emptyRunPlacePicture);
    } finally {
      this.#reconciling = reconciling;
    }
  }

  #stopStream(): void {
    this.#streamKey = null;
    this.#view = null;
    for (const stop of this.#streamStops.splice(0)) stop();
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
        this.#set({ placeKey: key, usable: false, fresh: false });
      }
      if (!entry) return;
      const tabId = entry.data.tabId;
      const tab = snapshot.tabs.get(tabId);
      if (!tab || tab.state === "unavailable" || tab.kind === "app") {
        this.#stopStream();
        this.#set({ usable: false, fresh: false });
        return;
      }
      const awake = tab.state === "open";
      if (tab.kind !== "page") {
        const streamKey = JSON.stringify([tab.kind, tabId, awake]);
        if (streamKey !== this.#streamKey) {
          this.#stopStream();
          this.#streamKey = streamKey;
          this.#view = { sessionId: null, tabId, awake, drawn: null };
        }
        this.#picturePublished();
        return;
      }
      const viewer = this.client.tabViewer(tabId);
      if (viewer?.kind !== "page") {
        if (tab.state === "open" && this.#activating !== tabId) {
          this.#activating = tabId;
          void this.client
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
        this.#view = { sessionId, tabId, awake, drawn: null };
        this.#streamStops.push(
          this.client.subscribeBrowserWatch(sessionId, tabId, this.#picturePublished),
        );
        if (awake) this.#streamStops.push(this.client.retainBrowserWatch(sessionId, tabId));
      }
      this.#picturePublished();
    } finally {
      this.#reconciling = false;
    }
  };

  /**
   * The place's pixels are drawn by its media view, which reports them; they are fresh only while
   * the tab is awake and the picture is from the current subscription, and for a page while its
   * Watch socket is admitted.
   */
  readonly #picturePublished = (): void => {
    const view = this.#view;
    if (!view) return;
    const drawn = view.drawn;
    const watching =
      view.sessionId === null ||
      this.client.browserWatchState(view.sessionId, view.tabId).status === "live";
    this.#set({
      usable: drawn !== null,
      fresh: view.awake && drawn !== null && !drawn.stale && watching,
      ...(drawn ? { aspect: drawn.width / drawn.height } : {}),
    });
  };

  report(placeKey: string, report: RunPlacePictureReport): void {
    if (placeKey !== this.picture.placeKey || this.#holds === 0 || !this.#view) return;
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
): () => void {
  return ownerFor(client, threadId).retain(runId);
}

export function reportRunPlacePicture(
  client: HostClient,
  threadId: string,
  placeKey: string,
  report: RunPlacePictureReport,
): void {
  ownerFor(client, threadId).report(placeKey, report);
}

export function clearRunPlacePictures(client: HostClient): void {
  for (const owner of owners.get(client)?.values() ?? []) owner.clear();
}
