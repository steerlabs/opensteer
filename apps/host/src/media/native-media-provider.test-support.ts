import { randomUUID } from "node:crypto";
import {
  createId,
  WindowIdSchema,
  type DeviceId,
  type TabId,
  type UserId,
  type WindowId,
} from "@opensteer/core";
import type { TabRecord } from "@opensteer/database";
import {
  ComputerUseSessionIdSchema,
  RunnerAuxiliaryFrameFenceSchema,
  type DisplayProducerSource,
  type HostIntegrationsOperation,
} from "@opensteer/protocol";
import type { MediaDisplaySource } from "@opensteer/media";
import { vi } from "vitest";
import { TabStills } from "../browser/tab-stills.js";
import type { DisplayResolution } from "../computer-apps/computer-app-hub.js";
import type { MediaViewerAuthorization } from "./media-hub.js";
import { NativeMediaProvider } from "./native-media-provider.js";

export const fixtureApp = { bundleId: "test.window", teamId: null, displayName: "Test window" };
export function windowId(): WindowId {
  return WindowIdSchema.parse(`win_${randomUUID()}`);
}

export function fakeNativeMedia(input?: {
  readonly ownerId?: UserId;
  readonly computerId?: DeviceId;
  readonly now?: () => number;
  readonly tabs?: ConstructorParameters<typeof NativeMediaProvider>[0]["tabs"];
}) {
  const ownerId = input?.ownerId ?? createId("user");
  const computerId = input?.computerId ?? createId("device");
  const rows = new Map<TabId, TabRecord>();
  const windows = new Map<WindowId, string>();
  const stills = new TabStills();
  const messages: HostIntegrationsOperation[] = [];
  const fence = {
    ...RunnerAuxiliaryFrameFenceSchema.parse({
      runnerId: createId("runner"),
      bootId: `rbt_${randomUUID()}`,
      connectionGeneration: 1,
      connectionId: `rcn_${randomUUID()}`,
      connectionLeaseId: `rls_${randomUUID()}`,
      auxiliaryStreamId: `rax_${randomUUID()}`,
      module: "integrations",
    }),
    module: "integrations" as const,
  };
  const task = {
    kind: "task-session",
    sessionId: ComputerUseSessionIdSchema.parse(`cus_${randomUUID()}`),
    appKey: "test.window",
  } as const;
  const owner = { kind: "owner-view", viewId: `cvw_${randomUUID()}`, generation: 1 } as const;
  let current: WindowId | null = null;
  let routeLive = true;
  let liveFence = fence;
  let windowStateError: Error | null = null;
  const sendDisplay = vi.fn(async (_fence: typeof fence, message: HostIntegrationsOperation) => {
    messages.push(message);
    return true;
  });
  const resolveDisplay = vi.fn(
    async (
      _computerId: string,
      _source: DisplayProducerSource,
      _timeoutMs: number,
      expected?: WindowId,
    ): Promise<DisplayResolution> => {
      if (!current || (expected && current !== expected))
        return { target: null, reason: "window-not-current" };
      const bindingId = windows.get(current) ?? randomUUID();
      windows.set(current, bindingId);
      return { target: { kind: "mac-window", bindingId }, windowId: current };
    },
  );
  const authorizeDisplay = vi.fn(
    async (_session: typeof task.sessionId, user: UserId, _appKey?: string) => {
      if (user !== ownerId) throw new Error("Foreign session");
      return { deviceId: computerId };
    },
  );
  const authorizeOwner = vi.fn(async (_source: typeof owner, user: UserId) => {
    if (user !== ownerId) throw new Error("Foreign view");
    return { deviceId: computerId };
  });
  const endDisplaySource =
    vi.fn<
      ConstructorParameters<typeof NativeMediaProvider>[0]["computerViews"]["endDisplaySource"]
    >();
  const media = {
    retireStream: vi.fn<(stream: number, reason: string) => void>(),
    reauthorizeDisplays: vi.fn<() => void>(),
  };
  const provider = new NativeMediaProvider({
    media,
    ...(input?.now ? { now: input.now } : {}),
    computerApps: {
      displayStream: () => (routeLive ? { mac: true, fence: liveFence } : null),
      integrationsMediaFence: () => (routeLive ? liveFence : null),
      sendDisplay,
      sendIntegrationsMediaControl: async (message) => {
        messages.push(message);
        return true;
      },
      resolveDisplay,
    },
    computerUse: {
      authorizeDisplay,
      isDisplaySessionLive: () => current !== null,
      currentDisplaySourceForTab: (actor, device, window) =>
        actor === ownerId && device === computerId && window === current ? task : null,
    },
    computerViews: {
      authorizeDisplay: authorizeOwner,
      isDisplayLive: (_source, actor) => actor === ownerId,
      endDisplaySource,
    },
    tabs: input?.tabs ?? {
      get: async (actor, tabId) => {
        const row = rows.get(tabId);
        return row?.ownerId === actor && !row.closedAt ? row : null;
      },
      singleton: async (actor, target) =>
        [...rows.values()].find(
          (row) =>
            row.ownerId === actor &&
            row.computerId === target.computerId &&
            row.windowId === target.windowId,
        ) ?? null,
    },
    nativeTabs: {
      windowState: async () => {
        if (windowStateError) throw windowStateError;
        return { state: "open", usedBy: [] };
      },
    },
    stills,
  });
  const makeTab = (id: WindowId, owner = ownerId): TabRecord => {
    const tab: TabRecord = {
      id: `tab_${randomUUID()}` as TabId,
      ownerId: owner,
      computerId,
      windowId: id,
      windowApp: fixtureApp,
      kind: "window",
      title: "Window",
      openedBy: "person",
      closedAt: null,
      closedPosition: null,
      generation: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      url: null,
      profileId: null,
      profileName: null,
      pluginId: null,
      pageBinding: null,
      favicon: null,
      iconRef: null,
      previewRef: null,
      previewWidth: null,
      previewHeight: null,
      openerTabId: null,
    };
    rows.set(tab.id, tab);
    return tab;
  };
  const authorize = (source: MediaDisplaySource, userId = ownerId) =>
    provider.authorizeViewer({
      userId,
      authSessionId: "person",
      mode: "watch",
      target: { kind: "display", source },
    });
  const attach = async (
    result: MediaViewerAuthorization,
    stream: number,
    options?: { readonly start?: boolean },
  ) => {
    if (!result.allowed || !result.producerId) throw new Error("Expected live authorization");
    const close = vi.fn<(reason: string, code: number) => void>(() => result.onDetached?.());
    result.onAttached?.({ stream, close });
    if (options?.start !== false)
      await provider.startProducer({
        stream,
        targetKey: result.targetKey,
        target: { kind: "display", source: task },
        producerId: result.producerId,
        maxLongSide: 1280,
        maxFps: 30,
        maxBitrateBps: 1_000_000,
      });
    return { close, detach: () => result.onDetached?.() };
  };
  return {
    ownerId,
    computerId,
    fence,
    provider,
    stills,
    messages,
    makeTab,
    task,
    owner,
    media,
    authorizeDisplay,
    authorizeOwner,
    endDisplaySource,
    authorize,
    attach,
    resolveDisplay,
    /** The device-access check before the tab's window state throws this, or passes again. */
    windowStateFails: (error: Error | null) => {
      windowStateError = error;
    },
    current: (id: WindowId | null) => {
      current = id;
    },
    disconnect: () => {
      routeLive = false;
      provider.routeChanged(fence.runnerId);
    },
    reconnect: () => {
      routeLive = true;
      liveFence = { ...fence, connectionGeneration: fence.connectionGeneration + 1 };
      provider.routeChanged(fence.runnerId);
      return liveFence;
    },
    starts: () => messages.filter((message) => message.type === "host.integrations.media.start"),
  };
}
