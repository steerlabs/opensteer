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
let signedOutDeployment: string | null = null;
/** Who was last signed in to each deployment: this phone's pages were opened by them. */
const readers = new Map<string, string>();
/** This phone's browser could not start. It tries again the next time the app opens. */
let failed = false;
let reconcileEnrollment: (() => void) | undefined;
let detachHost: (() => void) | null = null;

export function clearPhoneBrowser(deploymentId: string) {
  if (deploymentId !== enrolledDeployment) return;
  signedOutDeployment = deploymentId;
  reconcileEnrollment?.();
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
      if (snapshot.session === "authentication-required" && signedOutDeployment !== deploymentId) {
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
        if (signedOutDeployment === deploymentId) {
          signedOutDeployment = null;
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

  const reconcile = () => {
    const current = platform.getEnrollment();
    const next =
      current && current.deploymentId !== signedOutDeployment && !sameEnrollment(current, erased)
        ? current
        : null;
    if (!sameEnrollment(next, enrollment)) {
      enrollment = next;
      enrolledDeployment = next?.deploymentId ?? null;
      failed = false;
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
    starting = true;
    failed = false;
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
        if (failed) notify();
      });
  };
  reconcileEnrollment = reconcile;
  platform.subscribeEnrollment(reconcile);
  AppState.addEventListener("change", (state) => {
    active = state === "active";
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
