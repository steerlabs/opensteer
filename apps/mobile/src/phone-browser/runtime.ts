import type { HostClient } from "@opensteer/client/host";
import { bindLocalTabs } from "../browser/local-tabs.js";
import { AppState } from "react-native";
import { randomUUID } from "expo-crypto";
import { useSyncExternalStore } from "react";
import type { PhoneBrowserPlatform } from "./platform.js";
import type { PhoneBrowserManager } from "./manager.js";

let manager: PhoneBrowserManager | null = null;
let started = false;
let enrolledDeployment: string | null = null;
const signedOutDeployments = new Set<string>();
/** Who was last signed in to each deployment: this phone's pages were opened by them. */
const readers = new Map<string, string>();
/** This phone's browser could not start, as on a launch too slow for it. It keeps trying. */
let failed = false;
/** How long it waits before it tries again: twice as long each time. */
const firstRetryMs = 1_000;
const longestRetryMs = 30_000;
let reconcileEnrollment: (() => void) | undefined;
let detachHost: (() => void) | null = null;

export function clearPhoneBrowser(deploymentId: string) {
  signedOutDeployments.add(deploymentId);
  if (deploymentId === enrolledDeployment) reconcileEnrollment?.();
}

/** Keep sync alive across route changes, scoped to the enrolled deployment and reader. */
export function attachPhoneBrowserHost(
  host: { deploymentId: string; hostClient: HostClient } | null,
): void {
  detachHost?.();
  detachHost = null;
  if (host === null) return;
  const { hostClient, deploymentId } = host;
  let bound: PhoneBrowserManager | null = null;
  let detachTabs: (() => void) | undefined;
  const attach = () => {
    const snapshot = hostClient.getSnapshot();
    // Session expiry clears the snapshot's deployment along with the viewer.
    if (snapshot.deploymentId === deploymentId || snapshot.deploymentId === null) {
      if (
        snapshot.session === "authentication-required" &&
        !signedOutDeployments.has(deploymentId)
      ) {
        clearPhoneBrowser(deploymentId);
      } else if (
        snapshot.deploymentId === deploymentId &&
        snapshot.session === "authenticated" &&
        snapshot.user
      ) {
        const { id } = snapshot.user;
        const before = readers.get(deploymentId) ?? id;
        readers.set(deploymentId, id);
        // The pages are not the next person's: as at a sign-out, their browser starts with none.
        if (before !== id) clearPhoneBrowser(deploymentId);
        if (signedOutDeployments.delete(deploymentId)) {
          reconcileEnrollment?.();
        }
      }
    }
    const next =
      deploymentId === enrolledDeployment &&
      snapshot.deploymentId === deploymentId &&
      snapshot.session === "authenticated" &&
      snapshot.user
        ? manager
        : null;
    if (next === bound) return;
    bound = next;
    detachTabs?.();
    detachTabs = next ? bindLocalTabs(hostClient, deploymentId, next) : undefined;
  };
  listeners.add(attach);
  const unsubscribe = hostClient.subscribe(attach);
  attach();
  detachHost = () => {
    listeners.delete(attach);
    unsubscribe();
    detachTabs?.();
  };
}

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const publish = (value: PhoneBrowserManager | null) => {
  manager = value;
  notify();
};

export function startPhoneBrowserRuntime(platform: PhoneBrowserPlatform): void {
  if (started) return;
  started = true;
  let enrollment: Enrollment = null;
  let erased: Enrollment = null;
  let active = AppState.currentState === "active";
  let generation = 0;
  let starting = false;
  let initializing: PhoneBrowserManager | null = null;
  let stopped = Promise.resolve();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryMs = firstRetryMs;
  const startOver = () => {
    clearTimeout(retry);
    failed = false;
    retryMs = firstRetryMs;
  };

  const reconcile = () => {
    const current = platform.getEnrollment();
    const next =
      current && !signedOutDeployments.has(current.deploymentId) && !sameEnrollment(current, erased)
        ? current
        : null;
    if (!sameEnrollment(next, enrollment)) {
      enrollment = next;
      enrolledDeployment = next?.deploymentId ?? null;
      startOver();
      ++generation;
      starting = false;
      const old = manager ?? initializing;
      initializing = null;
      if (old) {
        stopped = old.dispose().catch(() => undefined);
        publish(null);
      } else notify();
    }
    if (!active || !next || manager || starting) return;
    clearTimeout(retry);
    starting = true;
    const revision = generation;
    void (async () => {
      await stopped;
      if (revision !== generation || !active) return;
      const [native, { PhoneBrowserManager }] = await Promise.all([
        platform.loadNativePort(),
        import("./manager.js"),
      ]);
      if (revision !== generation || !active) return;
      const candidate = new PhoneBrowserManager({
        native,
        deploymentId: next.deploymentId,
        runnerId: next.runnerId,
        uuid: randomUUID,
      });
      initializing = candidate;
      try {
        await candidate.initialize();
        if (revision === generation) publish(candidate);
      } catch {
        await candidate.dispose();
      } finally {
        if (initializing === candidate) initializing = null;
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (revision !== generation) return;
        starting = false;
        failed = manager === null;
        if (!failed) return;
        notify();
        retry = setTimeout(reconcile, retryMs);
        retryMs = Math.min(2 * retryMs, longestRetryMs);
      });
  };
  reconcileEnrollment = reconcile;
  platform.subscribeEnrollment(reconcile);
  AppState.addEventListener("change", (state) => {
    active = state === "active";
    if (active && failed) {
      startOver();
      notify();
    }
    reconcile();
  });
  platform.subscribeErasure(async (deploymentId) => {
    const current = platform.getEnrollment();
    if (current?.deploymentId === deploymentId) erased = current;
    reconcile();
    await stopped;
  });
  void platform.retryErasure().catch(() => undefined);
  reconcile();
}

type Enrollment = ReturnType<PhoneBrowserPlatform["getEnrollment"]>;

function sameEnrollment(left: Enrollment, right: Enrollment): boolean {
  return left?.deploymentId === right?.deploymentId && left?.runnerId === right?.runnerId;
}

function subscribeManager(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getManager(): PhoneBrowserManager | null {
  return manager;
}

function getServerManager(): PhoneBrowserManager | null {
  return null;
}

export function usePhoneBrowserManager(): PhoneBrowserManager | null {
  return useSyncExternalStore(subscribeManager, getManager, getServerManager);
}

const isStarting = () => enrolledDeployment !== null && manager === null && !failed;

/** Whether this phone's browser is still on its way: the pages it keeps wait for it. */
export function usePhoneBrowserStarting(): boolean {
  return useSyncExternalStore(subscribeManager, isStarting, isStarting);
}
