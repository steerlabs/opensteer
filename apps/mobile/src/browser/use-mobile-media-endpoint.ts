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

/**
 * Resolves the native `/v1/media` endpoint URL + live Authorization header
 * for an attached Mobile `HostClient`, or `null` for mocks/unregistered clients
 * or while the initial credential fetch is in flight.
 *
 * Refreshes the Bearer header proactively (before its 10-minute expiry and on
 * foreground resume) and reactively whenever native reports `"auth-expired"`.
 */
export function useMobileMediaEndpoint(
  hostClient: object,
  enabled: boolean,
): {
  readonly endpoint: ResolvedMobileMediaEndpoint | null;
  readonly refreshAuth: () => void;
} {
  const binding = getMobileMediaHost(hostClient);
  const [resolved, setResolved] = useState<ResolvedMobileMediaEndpoint | null>(() => {
    if (!binding || !enabled) return null;
    const cached = binding.authorization.cached();
    // Wait for `current()` before connecting if no credential is cached yet (avoids guaranteed 401).
    if (cached === null) return null;
    return {
      endpointUrl: mediaWebSocketUrlForOrigin(binding.origin),
      authHeader: cached,
      apiVersion: String(hostApiVersion),
    };
  });

  const lastReactiveAtRef = useRef(0);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const activeBindingRef = useRef<MobileMediaHostBinding | null>(null);
  activeBindingRef.current = enabled ? binding : null;

  const fetchLatest = useCallback((target: MobileMediaHostBinding) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const endpointUrl = mediaWebSocketUrlForOrigin(target.origin);
    const apiVersion = String(hostApiVersion);
    void target.authorization
      .current()
      .then((header) => {
        if (!mountedRef.current || activeBindingRef.current !== target) return;
        const nextHeader = header ?? "";
        setResolved((prev) =>
          prev &&
          prev.endpointUrl === endpointUrl &&
          prev.authHeader === nextHeader &&
          prev.apiVersion === apiVersion
            ? prev
            : { endpointUrl, authHeader: nextHeader, apiVersion },
        );
      })
      .catch(() => {
        if (!mountedRef.current || activeBindingRef.current !== target) return;
        const fallback = target.authorization.cached();
        if (fallback !== null) {
          setResolved((prev) =>
            prev &&
            prev.endpointUrl === endpointUrl &&
            prev.authHeader === fallback &&
            prev.apiVersion === apiVersion
              ? prev
              : { endpointUrl, authHeader: fallback, apiVersion },
          );
        }
      })
      .finally(() => {
        inFlightRef.current = false;
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!binding || !enabled) {
      setResolved(null);
      return;
    }
    const endpointUrl = mediaWebSocketUrlForOrigin(binding.origin);
    const apiVersion = String(hostApiVersion);
    const cached = binding.authorization.cached();
    if (cached !== null) {
      setResolved({ endpointUrl, authHeader: cached, apiVersion });
    } else {
      setResolved(null);
    }
    fetchLatest(binding);

    const timer = setInterval(() => {
      fetchLatest(binding);
    }, proactiveAuthRefreshMs);

    return () => {
      clearInterval(timer);
    };
  }, [binding, enabled, fetchLatest]);

  const foreground = useAppForeground();
  const wasForegroundRef = useRef(foreground);
  useEffect(() => {
    const resumed = foreground && !wasForegroundRef.current;
    wasForegroundRef.current = foreground;
    if (resumed && binding && enabled) fetchLatest(binding);
  }, [binding, enabled, fetchLatest, foreground]);

  const refreshAuth = useCallback(() => {
    const target = activeBindingRef.current;
    if (!target) return;
    const now = Date.now();
    if (now - lastReactiveAtRef.current < reactiveAuthCooldownMs) return;
    lastReactiveAtRef.current = now;
    fetchLatest(target);
  }, [fetchLatest]);

  return {
    endpoint: binding && enabled ? resolved : null,
    refreshAuth,
  };
}
