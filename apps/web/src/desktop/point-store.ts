import { useSyncExternalStore } from "react";
import {
  DesktopPointStateSchema,
  type DesktopPointBridge,
  type DesktopPointShortcut,
  type DesktopPointState,
} from "@opensteer/protocol/desktop";
import { desktopBridge } from "./desktop-bridge.js";

interface BridgeSubscription {
  state: DesktopPointState | null;
  readonly listeners: Set<() => void>;
  started: boolean;
  unsubscribe: (() => void) | null;
}

const subscriptions = new WeakMap<DesktopPointBridge, BridgeSubscription>();

function subscriptionFor(bridge: DesktopPointBridge): BridgeSubscription {
  let entry = subscriptions.get(bridge);
  if (!entry) {
    entry = { state: null, listeners: new Set(), started: false, unsubscribe: null };
    subscriptions.set(bridge, entry);
  }
  return entry;
}

function receive(entry: BridgeSubscription, value: DesktopPointState): void {
  entry.state = DesktopPointStateSchema.parse(value);
  for (const listener of entry.listeners) listener();
}

function ensureStarted(bridge: DesktopPointBridge, entry: BridgeSubscription): void {
  if (entry.started) return;
  entry.started = true;
  let changed = false;
  const unsubscribe = bridge.onChanged((value) => {
    changed = true;
    receive(entry, value);
  });
  entry.unsubscribe = unsubscribe;
  void bridge
    .get()
    .then((value) => {
      if (!changed) receive(entry, value);
    })
    .catch(() => undefined);
  window.addEventListener(
    "pagehide",
    () => {
      unsubscribe();
      entry.started = false;
      entry.unsubscribe = null;
    },
    { once: true },
  );
}

/**
 * This Mac's Point and Ask settings; null outside the desktop app, before its
 * first read, or when the bridge has no point settings port.
 */
export function useDesktopPointSettings(
  bridgeOverride?: DesktopPointBridge | null,
): DesktopPointState | null {
  const bridge = bridgeOverride !== undefined ? bridgeOverride : (desktopBridge()?.point ?? null);
  return useSyncExternalStore(
    (listener) => {
      if (!bridge) return () => {};
      const entry = subscriptionFor(bridge);
      entry.listeners.add(listener);
      ensureStarted(bridge, entry);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    () => (bridge ? subscriptionFor(bridge).state : null),
    () => null,
  );
}

export async function setDesktopPointEnabled(
  enabled: boolean,
  bridgeOverride?: DesktopPointBridge | null,
): Promise<DesktopPointState | null> {
  const bridge = bridgeOverride !== undefined ? bridgeOverride : (desktopBridge()?.point ?? null);
  if (!bridge) return null;
  const next = DesktopPointStateSchema.parse(await bridge.setEnabled(enabled));
  receive(subscriptionFor(bridge), next);
  return next;
}

export async function setDesktopPointShortcut(
  shortcut: DesktopPointShortcut,
  bridgeOverride?: DesktopPointBridge | null,
): Promise<DesktopPointState | null> {
  const bridge = bridgeOverride !== undefined ? bridgeOverride : (desktopBridge()?.point ?? null);
  if (!bridge) return null;
  const next = DesktopPointStateSchema.parse(await bridge.setShortcut(shortcut));
  receive(subscriptionFor(bridge), next);
  return next;
}
