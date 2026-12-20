import type {
  DesktopBrowserLocalProfiles,
  DesktopBrowserPresentationBridge,
} from "@opensteer/protocol/desktop";
import { useCallback, useSyncExternalStore } from "react";
import { desktopBridge } from "./desktop-bridge.js";

const emptyProfileIds: ReadonlySet<string> = new Set();

export interface LocalDesktopRuntimeState {
  readonly available: boolean;
  readonly profileIds: ReadonlySet<string>;
}

const unavailableRuntime: LocalDesktopRuntimeState = Object.freeze({
  available: false,
  profileIds: emptyProfileIds,
});

const legacyAvailableRuntime: LocalDesktopRuntimeState = Object.freeze({
  available: true,
  profileIds: emptyProfileIds,
});

interface ObservedLocalProfiles {
  readonly deploymentId: string;
  readonly runnerId: string;
  readonly runtime: LocalDesktopRuntimeState;
}

let observedState: ObservedLocalProfiles | null = null;
let observedBridge: DesktopBrowserPresentationBridge | null = null;
let unsubscribeBridge: (() => void) | null = null;
const listeners = new Set<() => void>();

function sameIds(left: ReadonlySet<string>, right: readonly string[]): boolean {
  if (left.size !== right.length) return false;
  for (const id of right) if (!left.has(id)) return false;
  return true;
}

function apply(next: DesktopBrowserLocalProfiles): void {
  if (next.deploymentId === null || next.runnerId === null) {
    if (observedState === null) return;
    observedState = null;
    for (const listener of listeners) listener();
    return;
  }
  if (
    observedState !== null &&
    observedState.deploymentId === next.deploymentId &&
    observedState.runnerId === next.runnerId &&
    sameIds(observedState.runtime.profileIds, next.profileIds)
  ) {
    return;
  }
  const profileIds = next.profileIds.length ? new Set(next.profileIds) : emptyProfileIds;
  observedState = {
    deploymentId: next.deploymentId,
    runnerId: next.runnerId,
    runtime: Object.freeze({ available: true, profileIds }),
  };
  for (const listener of listeners) listener();
}

function syncBridge(): DesktopBrowserPresentationBridge | null {
  const bridge = desktopBridge()?.browserPresentation ?? null;
  if (bridge === observedBridge) return bridge;
  unsubscribeBridge?.();
  unsubscribeBridge = null;
  observedBridge = bridge;
  observedState = null;
  if (!bridge?.localProfiles) return bridge;
  let receivedEvent = false;
  unsubscribeBridge =
    bridge.onEvent?.((event) => {
      if (observedBridge !== bridge || event.type !== "local-profiles") return;
      receivedEvent = true;
      apply(event);
    }) ?? null;
  void bridge
    .localProfiles()
    .then((initial) => {
      if (observedBridge === bridge && !receivedEvent) apply(initial);
    })
    .catch(() => {
      if (observedBridge === bridge && !receivedEvent) {
        apply({ deploymentId: null, runnerId: null, profileIds: [] });
      }
    });
  return bridge;
}

/**
 * Local desktop runtime availability and ready saved-profile IDs for `(deploymentId, runnerId)`.
 *
 * On modern desktop builds (`bridge.localProfiles` present), a matching `(deploymentId, runnerId)`
 * tuple from main is the single proof that an admitted local browser runtime is live here (for both
 * Guest and saved profiles). Older desktop builds without `bridge.localProfiles` preserve legacy
 * local Guest behavior while safely routing saved profiles through the Host.
 */
export function localDesktopRuntimeFor(
  deploymentId: string | null,
  runnerId: string | null,
): LocalDesktopRuntimeState {
  const bridge = syncBridge();
  if (!bridge || runnerId === null) return unavailableRuntime;
  if (!bridge.localProfiles) return legacyAvailableRuntime;
  if (
    deploymentId !== null &&
    observedState !== null &&
    observedState.deploymentId === deploymentId &&
    observedState.runnerId === runnerId
  ) {
    return observedState.runtime;
  }
  return unavailableRuntime;
}

function subscribe(listener: () => void): () => void {
  syncBridge();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocalDesktopRuntime(
  deploymentId: string | null,
  runnerId: string | null,
): LocalDesktopRuntimeState {
  const get = useCallback(
    () => localDesktopRuntimeFor(deploymentId, runnerId),
    [deploymentId, runnerId],
  );
  return useSyncExternalStore(subscribe, get, get);
}
