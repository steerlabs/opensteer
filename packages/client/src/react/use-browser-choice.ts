import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  browserChoices,
  openInputForIdentity,
  resolveBrowserChoice,
  type BrowserChoiceSnapshot,
  type BrowserHere,
} from "../host/browser-choice.js";
import type { BrowserIdentityOpenInput, HostClient, HostSnapshot } from "../host/client.js";
import {
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageProfileChoice,
} from "../host/start-page-model.js";
import { useHostSelectorWhen } from "./use-host-snapshot.js";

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
