import { randomUUID } from "node:crypto";
import type { DeviceId, RunnerId, TabId, UserId, WindowId } from "@opensteer/core";
import type { TabRecord, TabStore } from "@opensteer/database";
import type { MediaStateBody } from "@opensteer/media";
import {
  DisplayDemandSchema,
  DisplaySourceSchema,
  DisplayStreamIdSchema,
  DisplayStreamReasonSchema,
  displayFirstFrameTimeoutMs,
  displayMaxMaxLongSide,
  displayMinMaxLongSide,
  displaySourceKey,
  macDisplayMaxWarmWindows,
  macDisplayMaxWindows,
  macDisplayWarmMs,
  sameRunnerAuxiliaryFence,
  type DisplayProducerSource,
  type DisplayStreamId,
  type DisplayStreamReason,
  type HostIntegrationsMediaDemand,
} from "@opensteer/protocol";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import type { TabStills, TabStillsClearOptions } from "../browser/tab-stills.js";
import {
  routeTarget,
  type ComputerAppHub,
  type ComputerTargetId,
  type NativeMediaEvent,
} from "../computer-apps/computer-app-hub.js";
import type { ComputerUseService } from "../computer-use/computer-use-service.js";
import type { ComputerViewService } from "../computer-use/computer-view-service.js";
import {
  sameDeviceDriver,
  type DeviceDisplayAuthorization,
  type DeviceDriverRoute,
} from "../computer-use/device-drivers.js";
import type { NativeTabTargets } from "../computer-use/native-tab-targets.js";
import {
  mediaCloseCodes,
  type MediaHub,
  type MediaHubOptions,
  type MediaStartProducerRequest,
  type MediaStopProducerRequest,
  type MediaStreamIdentity,
  type MediaStreamPoster,
  type MediaSubscriptionAttachment,
  type MediaViewerAuthorization,
  type MediaViewerRequest,
} from "./media-hub.js";
import type { NativeCapture, NativeCaptures, NativeCaptureTarget } from "./native-captures.js";

type LiveDisplay = Exclude<ReturnType<ComputerAppHub["displayStream"]>, string | null>;
type TaskSource = Extract<DisplayProducerSource, { kind: "task-session" }>;
type OwnerSource = Extract<DisplayProducerSource, { kind: "owner-view" }>;
type WindowTab = TabRecord & { readonly kind: "window"; readonly windowId: WindowId };
type Resolution =
  | { readonly target: ResolvedWindow }
  | { readonly target: null; readonly reason: DisplayStreamReason };

interface ResolvedWindow extends NativeCaptureTarget {
  readonly route: DeviceDriverRoute | undefined;
  readonly windowId: WindowId;
  readonly deadline: number;
}

interface Witness {
  readonly ownerId: UserId;
  readonly window: ResolvedWindow;
  readonly source: DisplayProducerSource;
  readonly requestedTab: WindowTab | null;
  readonly stillTab: WindowTab | null;
}

interface Membership {
  readonly request: MediaSubscriptionAttachment;
  readonly witness: Witness;
}

interface Group {
  readonly handle: number;
  readonly window: ResolvedWindow;
  readonly members: Set<Membership>;
  capture: Capture | null;
}

interface Capture {
  readonly group: Group;
  readonly streamId: DisplayStreamId;
  readonly stopped: PromiseWithResolvers<void>;
  readonly stillTabs: Map<TabId, WindowTab>;
  phase: "starting" | "live" | "warm" | "retiring";
  generation: number | null;
  witnesses: Witness[];
  revision: number;
  demandKey: string | null;
  warmUntil: number;
  warmTimer: ReturnType<typeof setTimeout> | null;
  stopFence: NativeCaptureTarget["fence"] | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
  stopDelayMs: number;
}

interface StillWitness {
  readonly key: string;
  readonly tab: WindowTab;
  readonly window: ResolvedWindow;
}

interface Options {
  readonly media: Pick<MediaHub, "retireStream" | "reauthorizeDisplays">;
  readonly computerApps: Pick<
    ComputerAppHub,
    | "displayStream"
    | "resolveDisplay"
    | "sendDisplay"
    | "sendIntegrationsMediaControl"
    | "integrationsMediaFence"
  >;
  readonly computerUse: Pick<
    ComputerUseService,
    "authorizeDisplay" | "isDisplaySessionLive" | "currentDisplaySourceForTab"
  >;
  readonly computerViews: Pick<
    ComputerViewService,
    "authorizeDisplay" | "isDisplayLive" | "endDisplaySource"
  >;
  readonly tabs: Pick<TabStore, "get" | "singleton">;
  readonly nativeTabs: Pick<NativeTabTargets, "windowState">;
  readonly stills: TabStills;
  readonly now?: () => number;
}

const capacityWaitMs = 2_000;
/** A stop the Runner has not answered is sent again on the same fence, 1 s doubling to 15 s. */
const stopResendMs = 1_000;
const stopResendMaxMs = 15_000;
const refused: MediaViewerAuthorization = {
  allowed: false,
  code: mediaCloseCodes.accessEnded,
  reason: "Display not found",
};
/** The live target is no longer current: the alias ends retryably and subscribes again. */
const notCurrent: MediaViewerAuthorization = {
  allowed: false,
  code: mediaCloseCodes.tryAgain,
  reason: "window-not-current",
};

function isWindowTab(tab: TabRecord | null): tab is WindowTab {
  return tab?.kind === "window" && tab.closedAt === null && tab.windowId !== null;
}

function captureTarget({
  targetKey,
  runnerId,
  fence,
  target,
}: ResolvedWindow): NativeCaptureTarget {
  return { targetKey, runnerId, fence, target };
}

function sameRoute(left: DeviceDriverRoute | undefined, right: DeviceDriverRoute | undefined) {
  return right ? sameDeviceDriver(left, right) : left === undefined;
}

/**
 * Mac windows on the media plane: the same link, hub and viewers as a browser tab, with only the
 * producer and control differing. Owns each Mac capture incarnation and its memberships across the
 * Home's picture and input planes.
 *
 * - A `display` SUBSCRIBE names a source: `task-session` (Watch), `owner-view` (Take over) or `tab`
 *   (a window place). It is authorized as the window's control is, resolved to one exact window,
 *   and keyed by that capture, so every viewer of one window shares it.
 * - The Mac's helper encodes the window as H.264 and the Runner's integrations module relays it as
 *   its own producer (`<runner>:integrations`, `MacWindowVideoRelay`). Each geometry change is a
 *   new, growing generation: a CONFIG whose geometry revision is the generation, then its keyframe.
 * - States: `starting`, `live`, `protected` (minimized, screen locked or off, permission missing:
 *   no picture, and viewers are told why) and `failed`. A window that is no longer the one its
 *   source names ends the subscription retryably (`window-not-current`).
 * - A Mac captures at most 2 windows and keeps 1 warm for 30 s; a slot frees only when the Runner
 *   says the capture stopped.
 * - A window's poster is its still. A window place with no live source is `asleep` under its
 *   still and goes live under the same subscription when a source holds the window again. A still
 *   is dropped when its tab closes or changes route, the window is protected or failed, or its
 *   producer is gone.
 * - Every subscription is re-checked each 5 s; a live window passes on its exact capture without
 *   asking the Mac.
 * - Input, clipboard and window state stay on the display socket (`DisplayStreamHub`), which
 *   follows the capture (`NativeCaptures`) and takes pointer input only at the generation of the
 *   picture the viewer drew.
 *
 * Phone screens (an Android Agent Phone, an iPhone driven through a Mac) are not served here: their
 * pictures, the Run page's included, still travel on the display socket.
 */
export class NativeMediaProvider
  implements
    NativeCaptures,
    Pick<
      MediaHubOptions,
      | "authorizeViewer"
      | "startProducer"
      | "stopProducer"
      | "onPoster"
      | "onProducerState"
      | "onProducerFailure"
    >
{
  readonly #options: Options;
  readonly #now: () => number;
  readonly #groups = new Map<number, Group>();
  readonly #captures = new Map<DisplayStreamId, Capture>();
  readonly #targets = new Map<string, Capture>();
  readonly #resolutions = new Map<string, Promise<Resolution>>();
  readonly #readyFences = new Map<RunnerId, NativeCaptureTarget["fence"]>();
  readonly #stills = new Map<TabId, StillWitness>();
  readonly #listeners = new Set<(targetKey: string) => void>();
  #checking = false;
  #closed = false;

  constructor(options: Options) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async authorizeViewer(input: MediaViewerRequest): Promise<MediaViewerAuthorization> {
    if (this.#closed || input.target.kind !== "display") return refused;
    const parsed = DisplaySourceSchema.safeParse(input.target.source);
    if (!parsed.success) return refused;
    const requested = parsed.data;
    const ownerId = input.userId;
    let tab: WindowTab | null = null;
    let candidate: DisplayProducerSource;
    try {
      if (requested.kind === "tab") {
        const found = await this.#tab(ownerId, requested.tabId);
        if (!found) return refused;
        tab = found.tab;
        // The person's own tab on a Mac that is offline or switched off sleeps with its still.
        if (!found.reachable) return this.#asleep(tab, "no-current-session");
        const source = this.#tabSource(tab);
        if (!source) return this.#asleep(tab, "no-current-session");
        candidate = source;
      } else {
        candidate = requested;
      }
      // Phones remain on the legacy display path.
      if (candidate.kind === "task-session" && candidate.appKey === undefined) return refused;
      const authority = await this.#authorizeSource(ownerId, candidate);
      if (tab && (authority.deviceId !== tab.computerId || !this.#holdsTab(tab, candidate)))
        return this.#asleep(tab, "window-not-current");
      if (input.currentTargetKey !== undefined)
        return await this.#reaffirm(ownerId, candidate, authority, tab, input.currentTargetKey);
      const live = this.#mac(authority.deviceId);
      if (!live || !sameRoute(authority.route, live.route)) return refused;
      const resolved = await this.#resolve(
        ownerId,
        authority.deviceId,
        candidate,
        live,
        tab?.windowId,
      );
      if (tab) {
        const current = await this.#options.tabs.get(ownerId, tab.id);
        if (!isWindowTab(current) || current.generation !== tab.generation || this.#closed)
          return refused;
        if (!this.#holdsTab(tab, candidate)) return this.#asleep(tab, "window-not-current");
      }
      if (!resolved.target) {
        if (tab && resolved.reason === "window-not-current")
          return this.#asleep(tab, resolved.reason);
        if (tab) this.#forgetStill(tab.id);
        return refused;
      }
      const window = resolved.target;
      // Owner views of tabs and Watch both resolve to the same open singleton window tab.
      const stillTab = tab ?? (await this.#singleton(ownerId, window));
      const witness: Witness = { ownerId, window, source: candidate, requestedTab: tab, stillTab };
      if (!this.#witnessCurrent(witness)) return refused;
      let membership: Membership | undefined;
      return {
        allowed: true,
        targetKey: window.targetKey,
        producerId: `${window.fence.runnerId}:integrations`,
        state: "starting",
        warmPolicy: "provider",
        firstPictureTimeoutMs: Math.max(0, window.deadline - this.#now()),
        onAttached: (request) => {
          membership = { request, witness };
          this.#attach(membership);
        },
        onDetached: () => {
          if (membership) this.#detach(membership);
        },
      };
    } catch {
      if (tab) this.#forgetStill(tab.id);
      return refused;
    }
  }

  /**
   * The periodic re-check of a live alias: authority still holds and its exact target is still
   * current, with no helper round trip. A target no longer current ends the alias retryably.
   */
  async #reaffirm(
    ownerId: UserId,
    source: DisplayProducerSource,
    authority: DeviceDisplayAuthorization,
    tab: WindowTab | null,
    targetKey: string,
  ): Promise<MediaViewerAuthorization> {
    const window = [...this.#groups.values()].find(
      (group) => group.window.targetKey === targetKey,
    )?.window;
    if (
      !window ||
      window.runnerId !== authority.deviceId ||
      !sameRoute(authority.route, window.route) ||
      !this.#current(window) ||
      !this.#sourceLive(ownerId, source, window.runnerId)
    )
      return notCurrent;
    if (tab) {
      const current = await this.#options.tabs.get(ownerId, tab.id);
      if (!isWindowTab(current) || current.generation !== tab.generation || this.#closed)
        return refused;
      if (current.windowId !== window.windowId || !this.#holdsTab(current, source))
        return this.#asleep(current, "window-not-current");
    }
    return {
      allowed: true,
      targetKey,
      producerId: `${window.fence.runnerId}:integrations`,
      state: "live",
      warmPolicy: "provider",
    };
  }

  async resolve(input: {
    readonly ownerId: UserId;
    readonly runnerId: ComputerTargetId;
    readonly source: DisplayProducerSource;
  }): Promise<NativeCaptureTarget | null> {
    const { ownerId, runnerId, source } = input;
    const live = this.#mac(runnerId);
    if (!live || !this.#sourceLive(ownerId, source, runnerId)) return null;
    const resolved = await this.#resolve(ownerId, runnerId, source, live);
    return resolved.target &&
      this.#current(resolved.target) &&
      this.#sourceLive(ownerId, source, runnerId)
      ? captureTarget(resolved.target)
      : null;
  }

  capture(targetKey: string): NativeCapture | null {
    const capture = this.#targets.get(targetKey);
    if (!capture || capture.phase !== "live" || !this.#current(capture.group.window)) return null;
    const { group, streamId, generation } = capture;
    const sources = this.#sources(
      [...group.members]
        .map(({ witness }) => witness)
        .filter((witness) => this.#witnessCurrent(witness)),
    );
    return sources.length
      ? { ...captureTarget(group.window), streamId, sources, generation }
      : null;
  }

  subscribe(listener: (targetKey: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #publish(capture: Capture): void {
    for (const listener of this.#listeners) listener(capture.group.window.targetKey);
  }

  #mac(runnerId: ComputerTargetId): LiveDisplay | null {
    const live = this.#options.computerApps.displayStream(runnerId);
    // A Mac's helper or a Windows or Linux driver: the same relay and the same media wire.
    return !this.#closed && live && live !== "unsupported" && (live.mac || live.nativeWindow)
      ? live
      : null;
  }

  #current(window: ResolvedWindow): boolean {
    return this.#sameDisplay(window.runnerId, window);
  }

  #sameDisplay(
    runnerId: ComputerTargetId,
    opened: {
      readonly route?: DeviceDriverRoute | undefined;
      readonly fence: NativeCaptureTarget["fence"];
    },
  ): boolean {
    const live = this.#mac(runnerId);
    return Boolean(
      live &&
      sameRoute(live.route, opened.route) &&
      sameRunnerAuxiliaryFence(live.fence, opened.fence),
    );
  }

  #resolve(
    ownerId: UserId,
    runnerId: ComputerTargetId,
    source: DisplayProducerSource,
    live: LiveDisplay,
    expectedWindowId?: WindowId,
  ): Promise<Resolution> {
    const routeKey = JSON.stringify([runnerId, live.route?.generation, live.fence]);
    const key = JSON.stringify([routeKey, ownerId, displaySourceKey(source), expectedWindowId]);
    const pending = this.#resolutions.get(key);
    if (pending) return pending;
    const deadline = this.#now() + displayFirstFrameTimeoutMs;
    const resolving = this.#options.computerApps
      .resolveDisplay(runnerId, source, displayFirstFrameTimeoutMs, expectedWindowId)
      .catch(() => ({ target: null, reason: "target-unavailable" }) as const)
      .then((result): Resolution => {
        if (!this.#sameDisplay(runnerId, live))
          return { target: null, reason: "target-unavailable" };
        if (!result.target) {
          if (source.kind === "owner-view" && this.#sourceLive(ownerId, source, runnerId)) {
            this.#options.computerViews.endDisplaySource(
              source,
              runnerId,
              this.#now() >= deadline ? "capture-timeout" : "target-unavailable",
            );
          }
          return result;
        }
        const target: ResolvedWindow = {
          ...result,
          deadline,
          runnerId,
          fence: live.fence,
          route: live.route,
          targetKey: JSON.stringify([routeKey, result.target.bindingId]),
        };
        if (expectedWindowId && result.windowId !== expectedWindowId)
          return { target: null, reason: "window-not-current" };
        return { target };
      })
      .finally(() => this.#resolutions.delete(key));
    this.#resolutions.set(key, resolving);
    return resolving;
  }

  #authorizeSource(ownerId: UserId, source: DisplayProducerSource) {
    return source.kind === "task-session"
      ? this.#options.computerUse.authorizeDisplay(source.sessionId, ownerId, source.appKey)
      : this.#options.computerViews.authorizeDisplay(source, ownerId);
  }

  #sourceLive(ownerId: UserId, source: DisplayProducerSource, runnerId: ComputerTargetId): boolean {
    return source.kind === "task-session"
      ? this.#options.computerUse.isDisplaySessionLive(source.sessionId, runnerId, source.appKey)
      : this.#options.computerViews.isDisplayLive(source, ownerId, runnerId);
  }

  #tabSource(tab: WindowTab): TaskSource | null {
    return this.#options.computerUse.currentDisplaySourceForTab(
      tab.ownerId,
      tab.computerId,
      tab.windowId,
    );
  }

  #holdsTab(tab: WindowTab, source: DisplayProducerSource): boolean {
    const current = this.#tabSource(tab);
    return current !== null && displaySourceKey(current) === displaySourceKey(source);
  }

  #witnessCurrent(witness: Witness): boolean {
    const { ownerId, window, source, requestedTab } = witness;
    return (
      this.#current(window) &&
      this.#sourceLive(ownerId, source, window.runnerId) &&
      (!requestedTab || this.#holdsTab(requestedTab, source))
    );
  }

  /**
   * The person's own open window tab. `reachable` is false when its Mac is offline, asleep,
   * stopped or its apps switch is off: the tab is still theirs, but nothing can serve it now.
   */
  async #tab(
    ownerId: UserId,
    tabId: TabId,
  ): Promise<{ readonly tab: WindowTab; readonly reachable: boolean } | null> {
    const tab = await this.#options.tabs.get(ownerId, tabId);
    if (!isWindowTab(tab) || !tab.windowApp || this.#closed) return null;
    let state: Awaited<ReturnType<Options["nativeTabs"]["windowState"]>>;
    try {
      state = await this.#options.nativeTabs.windowState(
        ownerId,
        tab.computerId,
        tab.windowId,
        tab.windowApp,
      );
    } catch (error) {
      if (error instanceof DeviceAccessRefusal) return { tab, reachable: false };
      throw error;
    }
    if (state.state === "unavailable") {
      this.#forgetStill(tab.id);
      return null;
    }
    const current = await this.#options.tabs.get(ownerId, tabId);
    return isWindowTab(current) && current.generation === tab.generation
      ? { tab: current, reachable: true }
      : null;
  }

  async #singleton(ownerId: UserId, window: ResolvedWindow): Promise<WindowTab | null> {
    const tab = await this.#options.tabs.singleton(ownerId, {
      kind: "window",
      computerId: window.route?.deviceId ?? (window.runnerId as DeviceId),
      windowId: window.windowId,
      pluginId: null,
    });
    return isWindowTab(tab) ? tab : null;
  }

  #asleep(
    tab: WindowTab,
    reason: "no-current-session" | "window-not-current",
  ): MediaViewerAuthorization {
    return {
      allowed: true,
      targetKey: JSON.stringify(["native-asleep", tab.ownerId, tab.id, tab.generation]),
      producerId: null,
      state: "asleep",
      reason,
      canWake: () => this.#tabSource(tab) !== null,
    };
  }

  #attach(member: Membership): void {
    const { witness, request } = member;
    if (!this.#witnessCurrent(witness)) {
      request.close("window-not-current", mediaCloseCodes.tryAgain);
      return;
    }
    let group = this.#groups.get(request.stream);
    if (!group) {
      group = { handle: request.stream, window: witness.window, members: new Set(), capture: null };
      this.#groups.set(request.stream, group);
    }
    const sources = this.#sources([...group.members, member].map(({ witness }) => witness));
    if (!DisplayDemandSchema.safeParse(sources).success) {
      request.close("capacity", mediaCloseCodes.tryAgain);
      if (witness.source.kind === "owner-view")
        this.#options.computerViews.endDisplaySource(
          witness.source,
          witness.window.runnerId,
          "capacity",
        );
      return;
    }
    group.members.add(member);
    if (group.capture) {
      this.#associate(group.capture, witness.stillTab);
      this.#demand(group.capture);
    }
  }

  #detach(member: Membership): void {
    const group = this.#groups.get(member.request.stream);
    if (!group?.members.delete(member)) return;
    const capture = group.capture;
    if (capture) {
      // Hub finishes detaching the alias before the provider can retire the last warm capture.
      queueMicrotask(() => this.#demand(capture));
    }
  }

  #sources(witnesses: readonly Witness[]): DisplayProducerSource[] {
    return [...new Map(witnesses.map(({ source }) => [displaySourceKey(source), source])).values()];
  }

  async startProducer(request: MediaStartProducerRequest): Promise<void> {
    const group = this.#groups.get(request.stream);
    if (!group || group.capture) throw new Error("Display membership ended");
    const runnerId = group.window.fence.runnerId;
    let capacityDeadline: number | undefined;
    for (;;) {
      const captures = this.#machineCaptures(runnerId);
      const atCapacity = captures.length >= macDisplayMaxWindows;
      let deadline = group.window.deadline;
      if (atCapacity) {
        capacityDeadline ??= this.#now() + capacityWaitMs;
        deadline = Math.min(deadline, capacityDeadline);
        const warm = captures
          .filter((capture) => capture.phase === "warm")
          .sort((a, b) => a.warmUntil - b.warmUntil)[0];
        if (warm) this.#retire(warm, "warm-capacity");
      }
      const draining = captures.filter(
        (capture) =>
          capture.phase === "retiring" &&
          (atCapacity ||
            capture.group.window.targetKey === group.window.targetKey ||
            !sameRunnerAuxiliaryFence(capture.group.window.fence, group.window.fence)),
      );
      if (!atCapacity && !draining.length) break;
      const remaining = deadline - this.#now();
      if (remaining <= 0 || !draining.length) {
        const reason = atCapacity ? "capacity" : "capture-timeout";
        this.#failOwnerSources(group.window, this.#ownerSources(group), reason);
        throw new Error(reason);
      }
      await this.#awaitStop(draining, remaining);
      if (this.#groups.get(group.handle) !== group || !this.#current(group.window))
        throw new Error("Display membership ended");
    }
    const witnesses = [...group.members]
      .map(({ witness }) => witness)
      .filter((witness) => this.#witnessCurrent(witness));
    if (!witnesses.length) throw new Error("Display membership ended");
    const sources = this.#sources(witnesses);
    const capture: Capture = {
      group,
      streamId: DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`),
      stopped: Promise.withResolvers<void>(),
      stillTabs: new Map(),
      phase: "starting",
      generation: null,
      witnesses,
      revision: 0,
      demandKey: JSON.stringify(sources),
      warmUntil: 0,
      warmTimer: null,
      stopFence: null,
      stopTimer: null,
      stopDelayMs: stopResendMs,
    };
    group.capture = capture;
    this.#captures.set(capture.streamId, capture);
    this.#targets.set(group.window.targetKey, capture);
    for (const witness of witnesses) this.#associate(capture, witness.stillTab);
    const { fence, route, target } = group.window;
    const sent = await this.#options.computerApps.sendDisplay(fence, {
      ...fence,
      ...routeTarget(route),
      type: "host.integrations.media.start",
      stream: request.stream,
      streamId: capture.streamId,
      target,
      sources,
      maxLongSide: Math.max(
        displayMinMaxLongSide,
        Math.min(displayMaxMaxLongSide, request.maxLongSide),
      ),
      maxFps: request.maxFps,
      maxBitrate: request.maxBitrateBps,
      timeoutMs: Math.max(
        1,
        Math.min(displayFirstFrameTimeoutMs, group.window.deadline - this.#now()),
      ),
    });
    if (!sent || this.#groups.get(group.handle) !== group || !this.#current(group.window)) {
      this.#retire(capture, "producer-lost");
      return;
    }
    capture.phase = "live";
    this.#publish(capture);
    this.#demand(capture);
  }

  #machineCaptures(runnerId: RunnerId): Capture[] {
    return [...this.#captures.values()].filter(
      ({ group }) => group.window.fence.runnerId === runnerId,
    );
  }

  async #awaitStop(retiring: readonly Capture[], timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ...retiring.map(({ stopped }) => stopped.promise),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stopProducer(request: MediaStopProducerRequest): Promise<void> {
    const group = this.#groups.get(request.stream);
    if (group?.capture) this.#retire(group.capture, "producer-stopped");
    else this.#groups.delete(request.stream);
  }

  #retire(capture: Capture, reason: string, { confirmed = false, failed = false } = {}): void {
    if (capture.phase === "retiring") return;
    capture.phase = "retiring";
    const { group } = capture;
    group.members.clear();
    this.#groups.delete(group.handle);
    if (this.#targets.get(group.window.targetKey) === capture)
      this.#targets.delete(group.window.targetKey);
    this.#clearWarm(capture);
    if (failed || reason === "producer-lost" || reason === "host-shutdown") this.#purge(capture);
    this.#publish(capture);
    if (failed) this.#options.media.retireStream(group.handle, reason, { failed: true });
    else this.#options.media.retireStream(group.handle, reason);
    if (!confirmed) this.#sendStop(capture);
  }

  uplinkRequested(fence: NativeCaptureTarget["fence"]): void {
    this.#readyFences.set(fence.runnerId, fence);
    for (const capture of this.#machineCaptures(fence.runnerId)) {
      if (capture.phase === "retiring") this.#sendStop(capture);
    }
  }

  #sendStop(capture: Capture): void {
    const original = capture.group.window.fence;
    const fence = this.#options.computerApps.integrationsMediaFence(original.runnerId);
    if (!fence || (capture.stopFence && sameRunnerAuxiliaryFence(capture.stopFence, fence))) return;
    const welcomed = this.#readyFences.get(fence.runnerId);
    if (
      !sameRunnerAuxiliaryFence(fence, original) &&
      (!welcomed || !sameRunnerAuxiliaryFence(fence, welcomed))
    )
      return;
    capture.stopFence = fence;
    capture.stopDelayMs = stopResendMs;
    this.#stop(capture, fence);
  }

  /** Sends the stop, then again with backoff while the capture stays retiring on this fence. */
  #stop(capture: Capture, fence: NativeCaptureTarget["fence"]): void {
    if (capture.stopTimer) clearTimeout(capture.stopTimer);
    void this.#options.computerApps
      .sendIntegrationsMediaControl({
        ...fence,
        type: "host.integrations.media.stop",
        streamId: capture.streamId,
      })
      .catch(() => undefined);
    capture.stopTimer = setTimeout(() => {
      capture.stopTimer = null;
      const current = this.#options.computerApps.integrationsMediaFence(fence.runnerId);
      if (
        this.#captures.get(capture.streamId) !== capture ||
        capture.stopFence !== fence ||
        !current ||
        !sameRunnerAuxiliaryFence(current, fence)
      )
        return;
      capture.stopDelayMs = Math.min(stopResendMaxMs, capture.stopDelayMs * 2);
      this.#stop(capture, fence);
    }, capture.stopDelayMs);
    capture.stopTimer.unref();
  }

  #demand(capture: Capture): void {
    if (capture.phase === "starting" || capture.phase === "retiring") return;
    const { group } = capture;
    if (!this.#current(group.window)) {
      this.#retire(capture, "producer-lost");
      return;
    }
    const witnesses = [...group.members]
      .map(({ witness }) => witness)
      .filter((witness) => this.#witnessCurrent(witness));
    const sources = this.#sources(witnesses);
    const { fence, route } = group.window;
    const demand: Omit<
      HostIntegrationsMediaDemand,
      keyof typeof fence | "revision" | "streamId" | "type"
    > = { sources };
    if (sources.length) {
      capture.phase = "live";
      capture.witnesses = witnesses;
      this.#clearWarm(capture);
    } else {
      const warm = this.#sources(
        capture.witnesses.filter((witness) => this.#witnessCurrent(witness)),
      );
      if (!warm.length) {
        // Members whose source stopped being current re-subscribe; only then does it retire.
        for (const { request } of group.members)
          request.close("window-not-current", mediaCloseCodes.tryAgain);
        this.#retire(capture, "no-viewers");
        return;
      }
      if (!capture.warmTimer) {
        capture.phase = "warm";
        capture.warmUntil = this.#now() + macDisplayWarmMs;
        capture.warmTimer = setTimeout(
          () => this.#retire(capture, "warm-expired"),
          macDisplayWarmMs,
        );
        capture.warmTimer.unref();
      }
      demand.warm = { sources: warm, durationMs: Math.max(1, capture.warmUntil - this.#now()) };
    }
    const key = JSON.stringify(demand.warm ? { sources, warm: demand.warm.sources } : sources);
    if (key === capture.demandKey) return;
    capture.demandKey = key;
    this.#publish(capture);
    const warming = this.#machineCaptures(fence.runnerId)
      .filter((current) => current.phase === "warm")
      .sort((a, b) => a.warmUntil - b.warmUntil);
    for (const old of warming.slice(0, Math.max(0, warming.length - macDisplayMaxWarmWindows)))
      this.#retire(old, "warm-capacity");
    if (!this.#groups.has(group.handle)) return;
    void this.#options.computerApps
      .sendDisplay(fence, {
        ...fence,
        ...routeTarget(route),
        ...demand,
        type: "host.integrations.media.demand",
        streamId: capture.streamId,
        revision: ++capture.revision,
      })
      .then(
        (sent) => {
          if (!sent) this.#retire(capture, "producer-lost");
        },
        () => this.#retire(capture, "producer-lost"),
      );
  }

  #clearWarm(capture: Capture): void {
    if (capture.warmTimer) clearTimeout(capture.warmTimer);
    capture.warmTimer = null;
  }

  #clearStop(capture: Capture): void {
    if (capture.stopTimer) clearTimeout(capture.stopTimer);
    capture.stopTimer = null;
  }

  handleEvent(
    runnerId: ComputerTargetId,
    event: Exclude<NativeMediaEvent, { type: "runner.integrations.media.uplink.request" }>,
  ): void {
    const capture = this.#captures.get(event.streamId);
    if (!capture) return;
    if (event.type === "runner.integrations.media.stopped") {
      const expectedFence = capture.stopFence ?? capture.group.window.fence;
      if (!sameRunnerAuxiliaryFence(expectedFence, event)) return;
      if (capture.phase !== "retiring" && event.reason !== undefined)
        this.#failCapture(capture, event.reason, true);
      else this.#retire(capture, "producer-lost", { confirmed: true });
      this.#captures.delete(event.streamId);
      this.#clearStop(capture);
      capture.stopped.resolve();
      return;
    }
    if (capture.phase === "retiring") return;
    const { group } = capture;
    if (group.window.runnerId !== runnerId || !sameRunnerAuxiliaryFence(group.window.fence, event))
      return;
    if (
      event.type === "runner.integrations.display.source-ended" &&
      event.source.kind === "owner-view"
    ) {
      this.#options.computerViews.endDisplaySource(event.source, runnerId, event.reason);
      this.endOwnerView(event.source, event.reason);
      return;
    }
    const key = displaySourceKey(event.source);
    const reason =
      event.type === "runner.integrations.display.source-changed"
        ? "window-not-current"
        : event.reason;
    capture.witnesses = capture.witnesses.filter(({ source }) => displaySourceKey(source) !== key);
    for (const { request, witness } of group.members)
      if (displaySourceKey(witness.source) === key) request.close(reason, mediaCloseCodes.tryAgain);
    this.#demand(capture);
  }

  endOwnerView(source: OwnerSource, reason: string): void {
    const key = displaySourceKey(source);
    for (const group of this.#groups.values()) {
      const capture = group.capture;
      if (capture)
        capture.witnesses = capture.witnesses.filter(
          (witness) => displaySourceKey(witness.source) !== key,
        );
      for (const { request, witness } of group.members) {
        if (displaySourceKey(witness.source) === key) request.close(reason, mediaCloseCodes.ended);
      }
      if (capture) this.#demand(capture);
    }
  }

  routeChanged(runnerId: RunnerId): void {
    const fence = this.#options.computerApps.integrationsMediaFence(runnerId);
    const welcomed = this.#readyFences.get(runnerId);
    if (welcomed && (!fence || !sameRunnerAuxiliaryFence(fence, welcomed)))
      this.#readyFences.delete(runnerId);
    for (const capture of this.#machineCaptures(runnerId)) {
      if (capture.phase === "retiring") this.#sendStop(capture);
      else if (!this.#current(capture.group.window)) this.#retire(capture, "producer-lost");
    }
    // Stills kept past a normal capture end go with their route.
    for (const [tabId, { window }] of this.#stills) {
      if (window.fence.runnerId === runnerId && !this.#current(window)) this.#forgetStill(tabId);
    }
    this.sourcesChanged();
  }

  sourcesChanged(): void {
    if (this.#checking || this.#closed) return;
    this.#checking = true;
    queueMicrotask(() => {
      this.#checking = false;
      if (this.#closed) return;
      for (const group of this.#groups.values()) {
        for (const { request, witness } of group.members) {
          if (!this.#witnessCurrent(witness)) {
            const owner = witness.source.kind === "owner-view";
            request.close(
              owner ? "owner-ended" : "window-not-current",
              owner ? mediaCloseCodes.ended : mediaCloseCodes.tryAgain,
            );
          }
        }
        if (group.capture?.phase === "warm") this.#demand(group.capture);
      }
      this.#options.media.reauthorizeDisplays();
    });
  }

  onProducerState(stream: MediaStreamIdentity, state: MediaStateBody): void {
    const capture = this.#groups.get(stream.stream)?.capture;
    if (!capture || !this.#current(capture.group.window)) return;
    if (state.state === "protected") {
      this.#purge(capture, { persist: true, protect: true });
    } else if (state.state === "failed" || state.state === "asleep") {
      this.#purge(capture);
    } else if (state.state === "live") {
      for (const tab of capture.stillTabs.values()) {
        this.#options.stills.unsuppress(tab.id, tab.ownerId);
      }
    }
    const generation = state.state === "live" ? state.epoch : null;
    if (capture.generation === generation) return;
    capture.generation = generation;
    this.#publish(capture);
  }

  onProducerFailure(stream: MediaStreamIdentity, reason: string, terminalState?: true): void {
    const group = this.#groups.get(stream.stream);
    if (!group) return;
    if (terminalState && group.capture) this.#failCapture(group.capture, reason);
    else this.#failOwnerSources(group.window, this.#ownerSources(group), reason);
  }

  #failCapture(capture: Capture, reason: string, confirmed = false): void {
    const { group } = capture;
    const owners = this.#ownerSources(group);
    this.#retire(capture, reason, { confirmed, failed: true });
    this.#failOwnerSources(group.window, owners, reason);
  }

  #ownerSources(group: Group): OwnerSource[] {
    const witnesses = [...group.members]
      .map(({ witness }) => witness)
      .filter((witness) => this.#witnessCurrent(witness));
    return this.#sources(witnesses).filter((source) => source.kind === "owner-view");
  }

  #failOwnerSources(window: ResolvedWindow, owners: readonly OwnerSource[], reason: string): void {
    if (reason === "device-restarting" || reason === "producer-lost" || reason === "uplink-closed")
      return;
    if (!owners.length || !this.#current(window)) return;
    const parsed = DisplayStreamReasonSchema.safeParse(reason);
    for (const source of owners)
      this.#options.computerViews.endDisplaySource(
        source,
        window.runnerId,
        parsed.success ? parsed.data : "capture-failed",
      );
  }

  onPoster(poster: MediaStreamPoster): void {
    const capture = this.#groups.get(poster.stream)?.capture;
    if (!capture || capture.generation === null || !this.#current(capture.group.window)) return;
    for (const tab of capture.stillTabs.values()) {
      const key = JSON.stringify([tab.generation, capture.group.window.targetKey]);
      this.#stills.set(tab.id, { tab, key, window: capture.group.window });
      this.#options.stills.keep(
        tab.id,
        key,
        { kind: "poster", data: poster.payload },
        { ownerId: tab.ownerId, generation: tab.generation },
      );
    }
  }

  #associate(capture: Capture, tab: WindowTab | null): void {
    if (tab) capture.stillTabs.set(tab.id, tab);
  }

  #purge(capture: Capture, options?: TabStillsClearOptions): void {
    for (const tab of capture.stillTabs.values())
      this.#forgetStill(tab.id, capture.group.window.targetKey, options);
  }

  #forgetStill(tabId: TabId, targetKey?: string, options?: TabStillsClearOptions): void {
    const entry = this.#stills.get(tabId);
    if (!entry || (targetKey && entry.window.targetKey !== targetKey)) return;
    this.#stills.delete(tabId);
    this.#options.stills.settle(tabId, null, entry.tab.ownerId, options);
  }

  tabClosed(ownerId: UserId, tabId: TabId): void {
    if (this.#stills.get(tabId)?.tab.ownerId === ownerId)
      this.#forgetStill(tabId, undefined, { persist: true });
    for (const group of this.#groups.values()) {
      if (group.capture?.stillTabs.get(tabId)?.ownerId === ownerId)
        group.capture.stillTabs.delete(tabId);
      for (const { request, witness } of group.members) {
        if (witness.ownerId === ownerId && witness.requestedTab?.id === tabId)
          request.close("Display not found", mediaCloseCodes.accessEnded);
      }
    }
    this.sourcesChanged();
  }

  windowChanged(ownerId: UserId, computerId: ComputerTargetId, windowId: WindowId): void {
    for (const { tab } of this.#stills.values()) {
      if (tab.ownerId === ownerId && tab.computerId === computerId && tab.windowId === windowId)
        void this.#tab(ownerId, tab.id).catch(() => this.#forgetStill(tab.id));
    }
    this.sourcesChanged();
  }

  async readStill(ownerId: UserId, tabId: TabId, have: string | undefined) {
    const witness = this.#stills.get(tabId);
    if (!witness || witness.tab.ownerId !== ownerId) return null;
    try {
      const found = await this.#tab(ownerId, tabId);
      if (
        !found ||
        found.tab.generation !== witness.tab.generation ||
        !this.#current(witness.window) ||
        this.#stills.get(tabId) !== witness
      )
        return null;
      const still = await this.#options.stills.read(tabId, have, witness.key);
      const current = await this.#options.tabs.get(ownerId, tabId);
      return isWindowTab(current) &&
        current.generation === found.tab.generation &&
        this.#current(witness.window) &&
        this.#stills.get(tabId) === witness
        ? still
        : null;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const capture of this.#captures.values()) this.#retire(capture, "host-shutdown");
    for (const capture of this.#captures.values()) {
      this.#clearStop(capture);
      capture.stopped.resolve();
    }
    this.#captures.clear();
    this.#readyFences.clear();
    this.#groups.clear();
    for (const tabId of this.#stills.keys()) this.#forgetStill(tabId);
    this.#listeners.clear();
  }
}
