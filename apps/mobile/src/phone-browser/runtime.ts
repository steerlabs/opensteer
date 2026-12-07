import { AppState } from "react-native";
import { randomUUID } from "expo-crypto";
import { useSyncExternalStore } from "react";
import type { PhoneBrowserPlatform } from "./platform.js";
import { PhoneBrowserManager } from "./manager.js";

let manager: PhoneBrowserManager | null = null;
let started = false;
const listeners = new Set<() => void>();
const publish = (value: PhoneBrowserManager | null) => {
  manager = value;
  for (const listener of listeners) listener();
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
    const next = current && !sameEnrollment(current, erased) ? current : null;
    if (!sameEnrollment(next, enrollment)) {
      enrollment = next;
      ++generation;
      starting = false;
      const old = manager ?? initializing;
      initializing = null;
      if (old) {
        stopped = old.dispose().catch(() => undefined);
        publish(null);
      }
    }
    if (!active || !next || manager || starting) return;
    starting = true;
    const revision = generation;
    void (async () => {
      await stopped;
      if (revision !== generation || !active) return;
      const native = await platform.loadNativePort();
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
        if (revision === generation) starting = false;
      });
  };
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

export function usePhoneBrowserManager(): PhoneBrowserManager | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => manager,
    () => null,
  );
}
