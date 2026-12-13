import { useCallback, useRef, useSyncExternalStore } from "react";
import type { PhoneBrowserManager, PhoneTabPresentation } from "./manager.js";
import { sameNavigationError } from "./state.js";

export function usePhoneTabPresentation(
  manager: PhoneBrowserManager | null,
  surfaceId: string,
): PhoneTabPresentation | null {
  const subscribe = useCallback(
    (listener: () => void) => manager?.subscribeTab(surfaceId, listener) ?? (() => undefined),
    [manager, surfaceId],
  );
  const snapshot = useCallback(
    () => manager?.getTabPresentation(surfaceId) ?? null,
    [manager, surfaceId],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Selects a narrow slice of a local tab's native presentation so structural chrome, tab hosts, and
 * screens skip re-rendering on rapid progress or geometry updates.
 */
export function usePhoneTabSelector<Value>(
  manager: PhoneBrowserManager | null,
  surfaceId: string,
  selector: (presentation: PhoneTabPresentation | null) => Value,
  isEqual: (left: Value, right: Value) => boolean = Object.is,
): Value {
  const latest = useRef({ selector, isEqual });
  latest.current = { selector, isEqual };
  const held = useRef<{ readonly value: Value } | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => manager?.subscribeTab(surfaceId, listener) ?? (() => undefined),
    [manager, surfaceId],
  );
  const snapshot = useCallback(() => {
    const next = latest.current.selector(manager?.getTabPresentation(surfaceId) ?? null);
    if (held.current !== null && latest.current.isEqual(held.current.value, next)) {
      return held.current.value;
    }
    held.current = { value: next };
    return next;
  }, [manager, surfaceId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function selectTabProgress(presentation: PhoneTabPresentation | null): number | null {
  return presentation?.progress ?? null;
}

/** Compares all chrome-relevant presentation fields while ignoring rapid progress and geometry ticks. */
export function sameChromePresentation(
  left: PhoneTabPresentation | null,
  right: PhoneTabPresentation | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.surfaceId === right.surfaceId &&
    left.nativeGeneration === right.nativeGeneration &&
    left.state === right.state &&
    left.live === right.live &&
    left.mount === right.mount &&
    left.title === right.title &&
    left.url === right.url &&
    left.loading === right.loading &&
    left.navigationFailed === right.navigationFailed &&
    left.pendingUrl === right.pendingUrl &&
    sameNavigationError(left.navigationError, right.navigationError) &&
    left.residency === right.residency &&
    left.security === right.security &&
    left.history === right.history &&
    left.isGuest === right.isGuest &&
    left.profileId === right.profileId &&
    left.canGoBack === right.canGoBack &&
    left.canGoForward === right.canGoForward &&
    left.documentId === right.documentId &&
    left.dialog === right.dialog &&
    left.offlineStanding === right.offlineStanding &&
    left.offlineStandingUntil === right.offlineStandingUntil
  );
}
