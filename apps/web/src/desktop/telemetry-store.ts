import { useSyncExternalStore } from "react";
import {
  DesktopTelemetryStateSchema,
  type DesktopTelemetryBridge,
  type DesktopTelemetryState,
  type RendererTelemetryPayload,
} from "@opensteer/protocol/desktop";
import { desktopBridge } from "./desktop-bridge.js";

interface BridgeSubscription {
  state: DesktopTelemetryState | null;
  readonly listeners: Set<() => void>;
  started: boolean;
  unsubscribe: (() => void) | null;
}

const subscriptions = new WeakMap<DesktopTelemetryBridge, BridgeSubscription>();

function subscriptionFor(bridge: DesktopTelemetryBridge): BridgeSubscription {
  let entry = subscriptions.get(bridge);
  if (!entry) {
    entry = { state: null, listeners: new Set(), started: false, unsubscribe: null };
    subscriptions.set(bridge, entry);
  }
  return entry;
}

function receive(entry: BridgeSubscription, value: DesktopTelemetryState): void {
  entry.state = DesktopTelemetryStateSchema.parse(value);
  for (const listener of entry.listeners) listener();
}

function ensureStarted(bridge: DesktopTelemetryBridge, entry: BridgeSubscription): void {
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
 * This app's telemetry state; null outside the desktop app, before its first
 * read, or when the bridge has no telemetry port.
 */
export function useDesktopTelemetry(
  bridgeOverride?: DesktopTelemetryBridge | null,
): DesktopTelemetryState | null {
  const bridge =
    bridgeOverride !== undefined ? bridgeOverride : (desktopBridge()?.telemetry ?? null);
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

export async function setDesktopTelemetryEnabled(
  enabled: boolean,
  bridgeOverride?: DesktopTelemetryBridge | null,
): Promise<void> {
  const bridge =
    bridgeOverride !== undefined ? bridgeOverride : (desktopBridge()?.telemetry ?? null);
  if (!bridge) return;
  const next = DesktopTelemetryStateSchema.parse(await bridge.setEnabled(enabled));
  const entry = subscriptionFor(bridge);
  receive(entry, next);
}

export async function acknowledgeDesktopTelemetryNotice(
  bridgeOverride?: DesktopTelemetryBridge | null,
): Promise<void> {
  const bridge =
    bridgeOverride !== undefined ? bridgeOverride : (desktopBridge()?.telemetry ?? null);
  if (!bridge) return;
  const next = DesktopTelemetryStateSchema.parse(await bridge.acknowledgeNotice());
  const entry = subscriptionFor(bridge);
  receive(entry, next);
}

export function recordDesktopTelemetry(
  payload: RendererTelemetryPayload,
  bridgeOverride?: DesktopTelemetryBridge | null,
): void {
  const bridge =
    bridgeOverride !== undefined ? bridgeOverride : (desktopBridge()?.telemetry ?? null);
  if (!bridge) return;
  void bridge.record(payload).catch(() => undefined);
}
