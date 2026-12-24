import { hostApiVersion } from "@opensteer/deployment-authority";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppForeground } from "../ui/foreground.js";
import {
  getMobileMediaHost,
  mediaWebSocketUrlForOrigin,
  type MobileMediaHostBinding,
  type ResolvedMobileMediaEndpoint,
} from "./media-host-registry.js";

/** Proactively refresh mobile access tokens well before their 10-minute expiry. */
const proactiveAuthRefreshMs = 4 * 60_000;
/** Minimum spacing between reactive auth-expired refreshes to avoid tight loops. */
const reactiveAuthCooldownMs = 1_500;
/** Bounded backoff delays when a cold credential fetch fails before any endpoint is available. */
export const coldMediaAuthRetryDelaysMs: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

interface BoundEndpoint {
  readonly binding: MobileMediaHostBinding;
  readonly endpoint: ResolvedMobileMediaEndpoint;
}

interface BoundFailure {
  readonly binding: MobileMediaHostBinding;
  readonly error: unknown;
  readonly retrying: boolean;
}

function endpointForBinding(
  binding: MobileMediaHostBinding,
  authHeader: string,
): ResolvedMobileMediaEndpoint {
  return {
    endpointUrl: mediaWebSocketUrlForOrigin(binding.origin),
    authHeader,
    apiVersion: String(binding.apiVersion?.() ?? hostApiVersion),
  };
}

function cachedEndpoint(binding: MobileMediaHostBinding | null): BoundEndpoint | null {
  if (!binding) return null;
  const header = binding.authorization.cached();
  return header === null ? null : { binding, endpoint: endpointForBinding(binding, header) };
}

function sameEndpoint(
  left: ResolvedMobileMediaEndpoint,
  right: ResolvedMobileMediaEndpoint,
): boolean {
  return (
    left.endpointUrl === right.endpointUrl &&
    left.authHeader === right.authHeader &&
    left.apiVersion === right.apiVersion
  );
}

/**
 * Resolves the native `/v1/media` endpoint URL + live Authorization header
 * for an attached Mobile `HostClient`, or `null` for mocks/unregistered clients
 * or while the initial credential fetch is in flight.
 *
 * Every resolved endpoint, failure, and in-flight fetch is tagged with the exact
 * `MobileMediaHostBinding` identity so switching hosts never leaks a previous
 * binding's endpoint or lets an older binding's in-flight request swallow the new
 * binding's fetch. Cold credential failures retry with bounded backoff and surface
 * explicit `error` / `retrying` / `retry` state while preserving live credential
 * rotation without tearing down a working stream.
 */
export function useMobileMediaEndpoint(
  hostClient: object,
  enabled: boolean,
  active = true,
): {
  readonly endpoint: ResolvedMobileMediaEndpoint | null;
  readonly error: unknown | null;
  readonly retrying: boolean;
  readonly retry: () => void;
  readonly refreshAuth: () => void;
} {
  const binding = getMobileMediaHost(hostClient);
  const foreground = useAppForeground();
  const refreshing = enabled && active && foreground;

  const activeBinding = refreshing ? binding : null;
  const [resolved, setResolved] = useState(() => cachedEndpoint(enabled ? binding : null));
  const [previous, setPrevious] = useState(activeBinding);
  // Refresh the synchronous hint before native sees active=true. Another user of
  // this Host may have rotated the credential while the picture was held.
  if (previous !== activeBinding) {
    setPrevious(activeBinding);
    if (activeBinding) {
      const cached = cachedEndpoint(activeBinding);
      if (cached || resolved?.binding !== activeBinding) setResolved(cached);
    }
  }
  const [failure, setFailure] = useState<BoundFailure | null>(null);

  const resolvedRef = useRef<BoundEndpoint | null>(resolved);
  resolvedRef.current = resolved;

  const lastReactiveAtRef = useRef(0);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef<{
    readonly binding: MobileMediaHostBinding;
    readonly seq: number;
  } | null>(null);
  const coldRetryAttemptRef = useRef(0);
  const coldRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const activeBindingRef = useRef<MobileMediaHostBinding | null>(null);
  activeBindingRef.current = activeBinding;

  const clearColdRetry = useCallback(() => {
    if (coldRetryTimerRef.current !== null) {
      clearTimeout(coldRetryTimerRef.current);
      coldRetryTimerRef.current = null;
    }
  }, []);

  const fetchLatest = useCallback(
    (target: MobileMediaHostBinding) => {
      if (inFlightRef.current?.binding === target) return;
      const seq = ++requestSeqRef.current;
      inFlightRef.current = { binding: target, seq };
      void target.authorization
        .current()
        .then((header) => {
          if (
            !mountedRef.current ||
            activeBindingRef.current !== target ||
            requestSeqRef.current !== seq
          )
            return;
          clearColdRetry();
          coldRetryAttemptRef.current = 0;
          setFailure((prev) => (prev?.binding === target ? null : prev));
          const next = endpointForBinding(target, header ?? "");
          setResolved((prev) =>
            prev && prev.binding === target && sameEndpoint(prev.endpoint, next)
              ? prev
              : { binding: target, endpoint: next },
          );
        })
        .catch((err: unknown) => {
          if (
            !mountedRef.current ||
            activeBindingRef.current !== target ||
            requestSeqRef.current !== seq
          )
            return;
          const alreadyResolved = resolvedRef.current?.binding === target;
          if (alreadyResolved) {
            // Preserve the live endpoint across transient refresh errors; do not tear down a working stream.
            return;
          }
          const fallback = target.authorization.cached();
          if (fallback !== null) {
            clearColdRetry();
            coldRetryAttemptRef.current = 0;
            setFailure((prev) => (prev?.binding === target ? null : prev));
            const next = endpointForBinding(target, fallback);
            setResolved((prev) =>
              prev && prev.binding === target && sameEndpoint(prev.endpoint, next)
                ? prev
                : { binding: target, endpoint: next },
            );
            return;
          }
          const attempt = coldRetryAttemptRef.current;
          const delay = coldMediaAuthRetryDelaysMs[attempt];
          if (delay !== undefined) {
            coldRetryAttemptRef.current = attempt + 1;
            setFailure({ binding: target, error: err, retrying: true });
            clearColdRetry();
            coldRetryTimerRef.current = setTimeout(() => {
              coldRetryTimerRef.current = null;
              if (mountedRef.current && activeBindingRef.current === target) {
                fetchLatest(target);
              }
            }, delay);
          } else {
            setFailure({ binding: target, error: err, retrying: false });
          }
        })
        .finally(() => {
          if (inFlightRef.current?.seq === seq) {
            inFlightRef.current = null;
          }
        });
    },
    [clearColdRetry],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearColdRetry();
    };
  }, [clearColdRetry]);

  useEffect(() => {
    clearColdRetry();
    coldRetryAttemptRef.current = 0;
    lastReactiveAtRef.current = 0;
    setFailure(null);

    if (!binding || !enabled) {
      setResolved(null);
      return;
    }

    // A held surface needs its existing endpoint to stay mounted with its last picture.
    if (!refreshing) return;
    fetchLatest(binding);

    const timer = setInterval(() => {
      fetchLatest(binding);
    }, proactiveAuthRefreshMs);

    return () => {
      clearInterval(timer);
      clearColdRetry();
    };
  }, [binding, clearColdRetry, enabled, fetchLatest, refreshing]);

  const retry = useCallback(() => {
    const target = activeBindingRef.current;
    if (!target) return;
    clearColdRetry();
    coldRetryAttemptRef.current = 0;
    setFailure(null);
    fetchLatest(target);
  }, [clearColdRetry, fetchLatest]);

  const refreshAuth = useCallback(() => {
    const target = activeBindingRef.current;
    if (!target) return;
    const now = Date.now();
    if (now - lastReactiveAtRef.current < reactiveAuthCooldownMs) return;
    lastReactiveAtRef.current = now;
    fetchLatest(target);
  }, [fetchLatest]);

  const endpoint = binding && enabled && resolved?.binding === binding ? resolved.endpoint : null;
  const activeFailure = binding && enabled && failure?.binding === binding ? failure : null;

  return {
    endpoint,
    error: activeFailure?.error ?? null,
    retrying: activeFailure?.retrying ?? false,
    retry,
    refreshAuth,
  };
}
