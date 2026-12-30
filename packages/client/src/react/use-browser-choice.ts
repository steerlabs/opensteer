import { lendsOnlyItsBrowser } from "@opensteer/protocol";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  browserChoices,
  openInputForIdentity,
  resolveBrowserChoice,
  type BrowserChoiceSnapshot,
  type BrowserHere,
} from "../host/browser-choice.js";
import { cloudWithoutBrowser } from "../host/browser-controller.js";
import type { BrowserIdentityOpenInput, HostClient, HostSnapshot } from "../host/client.js";
import {
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageProfileChoice,
  type StartPageResult,
} from "../host/start-page-model.js";
import { useThreadStartHold } from "./use-workspace-wake.js";
import { useHostSelector, useHostSelectorWhen } from "./use-host-snapshot.js";

const emptyProfiles: readonly StartPageProfileChoice[] = [];

function sameBrowserChoiceSnapshot(
  previous: BrowserChoiceSnapshot | null,
  next: BrowserChoiceSnapshot | null,
): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  return (
    previous.connection === next.connection &&
    previous.loadedResources === next.loadedResources &&
    previous.browserProfiles === next.browserProfiles &&
    previous.browserPlacements === next.browserPlacements &&
    previous.identityConfig === next.identityConfig &&
    previous.browserProfileHomes === next.browserProfileHomes &&
    previous.machines === next.machines &&
    previous.tabs.rows === next.tabs.rows
  );
}

function selectBrowserChoiceSnapshot(snapshot: HostSnapshot): BrowserChoiceSnapshot {
  return {
    connection: snapshot.connection,
    loadedResources: snapshot.loadedResources,
    browserProfiles: snapshot.browserProfiles,
    browserPlacements: snapshot.browserPlacements,
    identityConfig: snapshot.identityConfig,
    browserProfileHomes: snapshot.browserProfileHomes,
    machines: snapshot.machines,
    tabs: snapshot.tabs,
  };
}

function sameOpenInput(
  a: BrowserIdentityOpenInput | null,
  b: BrowserIdentityOpenInput | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    sameIdentity(a.identity, b.identity) &&
    (a.placement?.runnerId ?? null) === (b.placement?.runnerId ?? null)
  );
}

export interface UseBrowserChoiceOptions {
  readonly here: BrowserHere;
  readonly active: boolean;
  /** Temporary override (e.g. mobile held `+`) that does not write Preference unless explicitly picked. */
  readonly oneOff?: BrowserIdentityOpenInput | null | undefined;
}

export interface UseBrowserChoiceResult {
  readonly target: BrowserIdentityOpenInput | null;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly hold: () => void;
  readonly pick: (choice: BrowserIdentityChoice) => void;
}

/**
 * Shared thin launcher hook implementing the 3-rule browser model.
 *
 * Follows live availability while idle, then holds once `hold()` is called (first keystroke,
 * pick, or submit). If `target` was null when held, latches the first non-null target. Releases
 * the hold when `active` becomes false.
 */
export function useBrowserChoice(
  client: Pick<HostClient, "browserPreferences" | "getSnapshot" | "subscribe"> & {
    readonly reader?: unknown;
  },
  options: UseBrowserChoiceOptions,
): UseBrowserChoiceResult {
  const { active, here, oneOff = null } = options;
  const snapshot = useHostSelectorWhen(
    client as HostClient,
    active,
    selectBrowserChoiceSnapshot,
    null,
    sameBrowserChoiceSnapshot,
  );
  const preferences = client.browserPreferences;
  const getPreference = useCallback(() => preferences.browserChoice, [preferences]);
  const preference = useSyncExternalStore(preferences.subscribe, getPreference, getPreference);

  const profiles = useMemo(
    () => (active && snapshot ? browserChoices(snapshot, here) : emptyProfiles),
    [active, here, snapshot],
  );

  const liveTarget = useMemo(() => {
    if (!active || !snapshot) return null;
    if (oneOff) return oneOff;
    return resolveBrowserChoice({ snapshot, here, preference });
  }, [active, here, oneOff, preference, snapshot]);

  const [held, setHeld] = useState<{
    readonly active: boolean;
    readonly target: BrowserIdentityOpenInput | null;
  }>({ active: false, target: null });
  const liveRef = useRef<BrowserIdentityOpenInput | null>(liveTarget);
  liveRef.current = liveTarget;

  // Release hold when launcher closes.
  useEffect(() => {
    if (!active) setHeld({ active: false, target: null });
  }, [active]);

  // If held while still pending (target === null), latch the first non-null target.
  useEffect(() => {
    if (!active || !held.active || held.target !== null || liveTarget === null) return;
    setHeld({ active: true, target: liveTarget });
  }, [active, held.active, held.target, liveTarget]);

  const hold = useCallback(() => {
    setHeld((current) => {
      if (current.active) return current;
      return { active: true, target: liveRef.current };
    });
  }, []);

  const snapshotRef = useRef<BrowserChoiceSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const profilesRef = useRef<readonly StartPageProfileChoice[]>(profiles);
  profilesRef.current = profiles;
  const oneOffRef = useRef<BrowserIdentityOpenInput | null>(oneOff);
  oneOffRef.current = oneOff;

  const pick = useCallback(
    (choice: BrowserIdentityChoice) => {
      preferences.pickBrowser(choice);
      const currentSnapshot = snapshotRef.current;
      const nextTarget: BrowserIdentityOpenInput = currentSnapshot
        ? openInputForIdentity(currentSnapshot, here, choice)
        : choice.kind === "profile"
          ? { identity: choice }
          : here.runnerId !== null && here.local
            ? { identity: choice, placement: { kind: "runner", runnerId: here.runnerId } }
            : { identity: choice };
      const pickedAvailable = profilesRef.current.some(
        (entry) => entry.available && sameIdentity(entry.identity, choice),
      );
      setHeld((current) => {
        // When idle (not yet typing/submitting) and picking a currently available identity
        // outside a oneOff session, let live resolution reflect the saved Preference directly
        // so deleting that profile in Settings immediately updates the launcher.
        if (!current.active && oneOffRef.current === null && pickedAvailable) return current;
        return current.active && sameOpenInput(current.target, nextTarget)
          ? current
          : { active: true, target: nextTarget };
      });
    },
    [here, preferences],
  );

  // If oneOff was explicitly passed and user has not picked/held yet, liveTarget already reflects oneOff.
  const target = held.active ? (held.target ?? liveTarget) : liveTarget;

  return { target, profiles, hold, pick };
}

const inventory = [
  "browser-availability",
  "browser-placement",
  "machine",
  "browser-profile",
] as const;
function inventoryLoaded(snapshot: HostSnapshot) {
  return inventory.every((kind) => snapshot.loadedResources.includes(kind));
}

function browserStart(snapshot: HostSnapshot) {
  if (snapshot.connection !== "connected" || !snapshot.user) return "connecting";
  if (inventory.some((kind) => snapshot.unreadableResources?.includes(kind))) return "unknown";
  if (snapshot.ownBrowserStarting) return "own";
  if (!inventoryLoaded(snapshot)) return "checking";
  // The Home can publish availability before it publishes the destination.
  if (snapshot.browserAvailable)
    return snapshot.browserPlacements.some(
      (p) =>
        p.available && (p.hosted || snapshot.machines.some((m) => m.selfRunnerId === p.runnerId)),
    )
      ? null
      : "checking";
  // The placement can also arrive first.
  if (snapshot.browserPlacements.some((p) => p.available)) return "checking";
  const absent = cloudWithoutBrowser(snapshot);
  for (const machine of snapshot.machines) {
    if (
      !machine.selfRunnerId ||
      machine.selfRunnerId === absent ||
      !machine.modules.browser ||
      machine.refused ||
      machine.signInRequired ||
      machine.leftBehind ||
      !machine.allowedModules.includes("browser") ||
      machine.capabilities?.some((entry) => entry.id === "browser" && !entry.allowed)
    )
      continue;
    if (
      machine.status === "updating" ||
      (machine.status === "offline" &&
        snapshot.environments.some(
          (env) =>
            env.runnerId === machine.selfRunnerId &&
            env.workspaceReturn &&
            env.workspaceReturn.reason !== "checking",
        ))
    )
      return machine.selfRunnerId;
  }
  return "none";
}

function startingRunner(snapshot: HostSnapshot, computer: string) {
  return computer === "own"
    ? snapshot.machines.find((m) => lendsOnlyItsBrowser(m.allowedModules))?.selfRunnerId
    : computer;
}

function matchesComputer(
  snapshot: HostSnapshot,
  identity: BrowserIdentityChoice,
  runnerId: string | null | undefined,
) {
  if (identity.kind !== "profile") return true;
  return (
    runnerId != null &&
    snapshot.browserProfiles.some((p) => p.id === identity.profileId && p.homeRunnerId === runnerId)
  );
}

function browserScope(snapshot: HostSnapshot) {
  return JSON.stringify([snapshot.deploymentId, snapshot.user?.id, snapshot.sessionId]);
}

interface WaitingPage {
  readonly client: HostClient;
  readonly scope: string;
  readonly result: StartPageResult;
  readonly identity: BrowserIdentityChoice;
  readonly computer: string;
}

/** Only an unsent page can wait. Opening consumes the choice even if the answer is lost. */
export function useBrowserStart(
  client: HostClient,
  options: {
    readonly active: boolean;
    readonly profiles: readonly StartPageProfileChoice[];
    readonly open: (result: StartPageResult, runnerId?: string) => void;
    readonly canBrowse: boolean;
  },
) {
  const status = useHostSelector(client, browserStart);
  const unavailable = status === "none" && !options.canBrowse;
  const connecting = status === "connecting";
  const signal = connecting || status === "none" || status === "unknown" ? null : status;
  const scope = useHostSelector(client, browserScope);
  const [waiting, setWaiting] = useState<WaitingPage | null>(null);
  const held = useRef<WaitingPage | null>(null);
  const beforeReady = useRef<{
    placements: HostSnapshot["browserPlacements"];
    requested?: boolean;
  } | null>(null);
  const [stopped, setStopped] = useState(false);
  // Bound a partial snapshot too, including a last availability update with no matching device.
  const pending = options.active && Boolean(signal || waiting);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!pending) return;
    const timer = setTimeout(() => setExpired(true), 180_000);
    return () => clearTimeout(timer);
  }, [client, scope, pending]);
  const starting = expired ? null : signal;
  const interrupted = status === "unknown" || (expired && signal !== null);
  const unchecked = interrupted && !options.profiles.some((profile) => profile.available);
  const cancel = useCallback(() => {
    held.current = null;
    beforeReady.current = null;
    setWaiting(null);
    setStopped(false);
  }, []);
  const wait = (result: StartPageResult) => {
    const { action } = result;
    if (!options.active || (action.kind !== "open-url" && action.kind !== "search-web"))
      return false;
    if (!starting) {
      if (!unchecked) return false;
      setStopped(true);
      return true;
    }
    const { identity } = action.target;
    const snapshot = client.getSnapshot();
    if (
      starting !== "checking" &&
      inventoryLoaded(snapshot) &&
      !matchesComputer(snapshot, identity, startingRunner(snapshot, starting))
    )
      return false;
    beforeReady.current = { placements: snapshot.browserPlacements };
    held.current = { client, scope, result, identity, computer: starting };
    setWaiting(held.current);
    return true;
  };

  useEffect(() => {
    if (!waiting || held.current !== waiting) return;
    const snapshot = client.getSnapshot();
    if (
      !options.active ||
      waiting.client !== client ||
      waiting.scope !== scope ||
      browserScope(snapshot) !== scope
    ) {
      cancel();
      return;
    }
    const stop = () => {
      cancel();
      setStopped(true);
    };
    if (expired || connecting || status === "unknown" || snapshot.connection !== "connected")
      return stop();
    if (starting === "checking") return;
    // Remember which browser is starting even if the device list arrives later.
    if (waiting.computer === "checking" && starting) {
      held.current = { ...waiting, computer: starting };
      setWaiting(held.current);
      return;
    }
    if (!inventoryLoaded(snapshot)) return;

    // Check the selected profile against its own computer once both inventories have arrived.
    const { identity } = waiting;
    const computer = waiting.computer === "checking" ? null : waiting.computer;
    const runnerId = computer ? startingRunner(snapshot, computer) : null;
    if (computer && !matchesComputer(snapshot, identity, runnerId)) return stop();

    const selected = options.profiles.find((p) => sameIdentity(identity, p.identity));
    const placed =
      runnerId &&
      snapshot.browserPlacements.some(
        (p) => p.available && p.runnerId === runnerId && (!p.hosted || identity.kind === "profile"),
      );
    if (selected?.available && (!computer || placed)) {
      cancel();
      options.open({ ...waiting.result, available: true }, runnerId ?? undefined);
      return;
    }
    if (starting && starting === computer) {
      beforeReady.current = { placements: snapshot.browserPlacements };
      return;
    }
    // Placement and machine updates arrive separately from availability. A list seen
    // during startup cannot tell us that only the other computer is ready.
    if (status !== null || !computer) return stop();
    if (placed && selected?.away) return;
    const before = beforeReady.current;
    if (placed || before?.placements !== snapshot.browserPlacements) return stop();
    if (before.requested) return;
    before.requested = true;
    // A new list is handled above. If the read fails or returns the same list,
    // release only the page that asked for it.
    const finish = () => {
      if (held.current !== waiting || beforeReady.current !== before) return;
      if (client.getSnapshot().browserPlacements === before.placements) stop();
    };
    void client.refresh({ resources: ["browser-placement"] }).then(finish, finish);
  });

  const notice = useThreadStartHold(
    options.active && !stopped && (waiting || (starting && !options.canBrowse))
      ? {
          kind: "computer-waking",
          label:
            starting === "checking"
              ? waiting
                ? "Checking for a browser. This page will open when it’s ready."
                : "Checking for a browser…"
              : waiting
                ? "Your computer is starting. This page will open when it’s ready."
                : "Your computer is starting…",
        }
      : null,
  );
  let message = notice;
  if (options.active && stopped) {
    message = unavailable
      ? "No computer can browse right now."
      : connecting
        ? "This page didn’t open. Opensteer is reconnecting. Try again in a moment."
        : interrupted
          ? "This page didn’t open. Check the browser and try again."
          : "Check the browser and open the page again.";
  } else if (options.active && connecting && !options.canBrowse) {
    message = "Connecting to Opensteer…";
  } else if (options.active && unchecked) {
    message = "Couldn’t check for a browser. Try again.";
  }
  return { notice: message, unavailable, waiting: waiting !== null, wait, cancel };
}
