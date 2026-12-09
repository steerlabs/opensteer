import { useCallback, useSyncExternalStore } from "react";
import {
  DesktopUpdateStateSchema,
  isDesktopSystemUiRequired,
  type DesktopUpdateChannel,
  type DesktopUpdateMode,
  type DesktopUpdateState,
  type DesktopUpdatesBridge,
} from "@opensteer/protocol/desktop";
import { desktopBridge, desktopHomeUi } from "./desktop-bridge.js";
import {
  opensteerDownloadUrl,
  type DesktopUpdateActivity,
  type DesktopUpdatePendingAction,
} from "./app-update-model.js";
import { appWindowFocused } from "./window-focus.js";

export { desktopUpdateMessage, opensteerDownloadUrl } from "./app-update-model.js";

const emptyActivity: DesktopUpdateActivity = { state: null, pending: null, error: null };
let activity: DesktopUpdateActivity = emptyActivity;
let activeBridge: DesktopUpdatesBridge | null = null;
let unsubscribeBridge: (() => void) | null = null;
let readInFlight = false;
let readSystemUiBlocked = false;
let inFlightOperation: {
  readonly action: DesktopUpdatePendingAction;
  readonly bridge: DesktopUpdatesBridge;
  promise: Promise<DesktopUpdateState | null>;
} | null = null;
let activeBlockedConsumers = 0;
let checkedInBlockedEpisode = false;
const listeners = new Set<() => void>();
const downloaded = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setActivity(patch: Partial<DesktopUpdateActivity>): void {
  const next: DesktopUpdateActivity = { ...activity, ...patch };
  if (
    next.state === activity.state &&
    next.pending === activity.pending &&
    next.error === activity.error
  ) {
    return;
  }
  activity = next;
  emit();
}

function receive(value: DesktopUpdateState, bridge: DesktopUpdatesBridge): void {
  if (bridge !== activeBridge) return;
  const was = activity.state?.status;
  const parsed = DesktopUpdateStateSchema.parse(value);
  if (was === "downloading" && parsed.status === "downloaded" && appWindowFocused()) {
    for (const listener of downloaded) listener();
  }
  // Keep an explicit action refusal visible until the user retries or the
  // updater moves to a different status.
  const clearError = was !== undefined && parsed.status !== was;
  setActivity(clearError ? { state: parsed, error: null } : { state: parsed });
}

function detach(): void {
  unsubscribeBridge?.();
  unsubscribeBridge = null;
  activeBridge = null;
  readInFlight = false;
  readSystemUiBlocked = false;
  inFlightOperation = null;
  checkedInBlockedEpisode = false;
}

function ensureStarted(explicitBridge?: DesktopUpdatesBridge | null): DesktopUpdatesBridge | null {
  if (desktopHomeUi && explicitBridge === undefined) return null;
  const bridge = explicitBridge !== undefined ? explicitBridge : (desktopBridge()?.updates ?? null);
  if (bridge === null) return null;
  if (bridge === activeBridge) {
    // If an earlier initial read failed before any push arrived, retry on demand.
    if (activity.state === null && !readInFlight && !readSystemUiBlocked) {
      readInitial(bridge);
    }
    return bridge;
  }
  detach();
  activeBridge = bridge;
  activity = emptyActivity;
  let changed = false;
  const unsubscribe = bridge.onChanged((value) => {
    changed = true;
    receive(value, bridge);
  });
  unsubscribeBridge = unsubscribe;
  readInitial(bridge, () => changed);
  if (typeof window !== "undefined") {
    window.addEventListener(
      "pagehide",
      () => {
        if (activeBridge === bridge) detach();
      },
      { once: true },
    );
  }
  return bridge;
}

function readInitial(bridge: DesktopUpdatesBridge, hasChanged?: () => boolean): void {
  readInFlight = true;
  void bridge
    .get()
    .then(
      (value) => {
        if (activeBridge === bridge && !hasChanged?.()) receive(value, bridge);
      },
      (error: unknown) => {
        if (activeBridge === bridge && isDesktopSystemUiRequired(error)) {
          readSystemUiBlocked = true;
        }
        // Leave state null and clear readInFlight so a later mount or click retries cleanly.
      },
    )
    .finally(() => {
      if (activeBridge === bridge) readInFlight = false;
    });
}

/** This app's update state; null outside the desktop app and before its first read. */
export function useDesktopUpdate(
  explicitBridge?: DesktopUpdatesBridge | null,
): DesktopUpdateState | null {
  return useDesktopUpdateActivity(explicitBridge).state;
}

/** This app's live updater state plus any in-flight local action or refusal. */
export function useDesktopUpdateActivity(
  explicitBridge?: DesktopUpdatesBridge | null,
): DesktopUpdateActivity {
  const subscribeFor = useCallback(
    (listener: () => void) => {
      if (explicitBridge === null) return () => undefined;
      listeners.add(listener);
      ensureStarted(explicitBridge);
      return () => {
        listeners.delete(listener);
      };
    },
    [explicitBridge],
  );
  return useSyncExternalStore(
    subscribeFor,
    () => (explicitBridge === null ? emptyActivity : activity),
    () => emptyActivity,
  );
}

/** A download finishing while this window has focus, whatever the page shows. */
export function subscribeUpdateDownloaded(
  listener: () => void,
  explicitBridge?: DesktopUpdatesBridge | null,
) {
  downloaded.add(listener);
  ensureStarted(explicitBridge);
  return () => {
    downloaded.delete(listener);
  };
}

/** Tracks whether any update-blocked surface is mounted so auto-checks deduplicate app-wide. */
export function enterBlockedUpdateEpisode(): () => void {
  activeBlockedConsumers += 1;
  return () => {
    activeBlockedConsumers = Math.max(0, activeBlockedConsumers - 1);
    if (activeBlockedConsumers === 0) checkedInBlockedEpisode = false;
  };
}

/**
 * Triggers at most one fresh feed check per blocked episode whenever the
 * updater holds a state that could be stale (`idle`, `up-to-date`, `ahead`, or
 * a check `error`), so a blocked Stable user never sees "Switch to Beta" from
 * an old hourly poll before checking Stable first.
 */
export function ensureBlockedUpdateChecked(explicitBridge?: DesktopUpdatesBridge | null): void {
  const bridge = ensureStarted(explicitBridge);
  if (!bridge || checkedInBlockedEpisode || inFlightOperation !== null) return;
  const current = activity.state;
  if (!current || current.reservedBy === "remote") return;
  const stale =
    current.status === "idle" ||
    current.status === "up-to-date" ||
    current.status === "ahead" ||
    (current.status === "error" && current.failed === "check");
  if (!stale) return;
  checkedInBlockedEpisode = true;
  void runDesktopUpdate("check", bridge).catch(() => undefined);
}

function actionFailureText(action: DesktopUpdatePendingAction): string {
  switch (action) {
    case "check":
      return "Couldn’t check for updates. Try again.";
    case "stage":
      return "Couldn’t download the update. Try again.";
    case "install":
      return "Couldn’t restart to update right now. Try again.";
    case "channel":
      return "Couldn’t change updates. Try again.";
  }
}

function runSerialized(
  action: DesktopUpdatePendingAction,
  bridge: DesktopUpdatesBridge,
  execute: () => Promise<DesktopUpdateState>,
): Promise<DesktopUpdateState | null> {
  if (
    inFlightOperation &&
    inFlightOperation.bridge === bridge &&
    inFlightOperation.action === action
  ) {
    return inFlightOperation.promise;
  }
  setActivity({ pending: action, error: null });
  const token: NonNullable<typeof inFlightOperation> = {
    action,
    bridge,
    promise: Promise.resolve(null),
  };
  inFlightOperation = token;
  const promise = (async (): Promise<DesktopUpdateState | null> => {
    try {
      const next = DesktopUpdateStateSchema.parse(await execute());
      if (activeBridge === bridge) {
        receive(next, bridge);
      }
      return next;
    } catch (error) {
      if (activeBridge === bridge) {
        setActivity({ error: actionFailureText(action) });
      }
      throw error;
    } finally {
      if (inFlightOperation === token) {
        inFlightOperation = null;
        if (activeBridge === bridge) setActivity({ pending: null });
      }
    }
  })();
  token.promise = promise;
  return promise;
}

/** Drives the Desktop updater to the requested stage and keeps renderer activity in sync. */
export async function runDesktopUpdate(
  mode: DesktopUpdateMode,
  explicitBridge?: DesktopUpdatesBridge | null,
): Promise<DesktopUpdateState | null> {
  const bridge = ensureStarted(explicitBridge);
  if (!bridge) return null;
  return runSerialized(mode, bridge, () => bridge.update(mode));
}

/** Changes are broadcast by main, including a check that fails after saving. */
export async function setDesktopUpdateChannel(
  channel: DesktopUpdateChannel,
  explicitBridge?: DesktopUpdatesBridge | null,
): Promise<DesktopUpdateState | null> {
  const bridge = ensureStarted(explicitBridge);
  if (!bridge) return null;
  return runSerialized("channel", bridge, () => bridge.setChannel(channel));
}

/** Switches this Desktop app to Beta and installs the update in one step if one is found. */
export async function switchDesktopToBetaAndInstall(
  explicitBridge?: DesktopUpdatesBridge | null,
): Promise<DesktopUpdateState | null> {
  const bridge = ensureStarted(explicitBridge);
  if (!bridge) return null;
  const switched = await setDesktopUpdateChannel("beta", bridge);
  if (switched && (switched.status === "available" || switched.status === "downloaded")) {
    return runDesktopUpdate("install", bridge);
  }
  return switched;
}

/** Opens the official Opensteer download page using Desktop's external browser link when present. */
export function openDesktopDownloadPage(
  explicitOpenExternalUrl?: ((input: { readonly url: string }) => Promise<unknown>) | null,
): void {
  const openExternal = explicitOpenExternalUrl ?? desktopBridge()?.openExternalUrl ?? null;
  if (openExternal) {
    void openExternal({ url: opensteerDownloadUrl }).catch(() => undefined);
    return;
  }
  window.open(opensteerDownloadUrl, "_blank", "noopener,noreferrer");
}
