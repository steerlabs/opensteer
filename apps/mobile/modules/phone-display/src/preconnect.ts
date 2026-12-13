interface PhoneDisplayPreconnectModule {
  readonly preconnectMediaLink?: (
    endpointUrl: string,
    authHeader: string,
    apiVersion?: string,
  ) => Promise<void> | void;
}

interface ExpoRuntimeGlobal {
  readonly expo?: {
    readonly modules?: Record<string, unknown>;
  };
  readonly __DEV__?: unknown;
}

function loadPhoneDisplayModule(): PhoneDisplayPreconnectModule | null {
  const runtime = globalThis as ExpoRuntimeGlobal;
  const fromGlobal = runtime.expo?.modules?.["PhoneDisplay"];
  if (typeof fromGlobal === "object" && fromGlobal !== null) {
    return fromGlobal as PhoneDisplayPreconnectModule;
  }
  // Outside Metro/React Native (e.g. Vitest node tests without `expo` mocked),
  // avoid eagerly requiring `expo` which pulls in React Native Flow syntax.
  if (typeof runtime.__DEV__ !== "boolean") return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const expo = require("expo") as {
      readonly requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    return expo.requireOptionalNativeModule?.<PhoneDisplayPreconnectModule>("PhoneDisplay") ?? null;
  } catch {
    return null;
  }
}

/**
 * Warms the native pooled authenticated `/v1/media` WebSocket without subscribing
 * to any target or waking any browser. No-op on older binaries or web/test mocks.
 */
export function preconnectNativeMediaLink(
  endpointUrl: string,
  authHeader: string,
  apiVersion?: string,
): void {
  if (!endpointUrl || !authHeader) return;
  const module = loadPhoneDisplayModule();
  const preconnect = module?.preconnectMediaLink;
  if (typeof preconnect !== "function") return;
  try {
    const result = preconnect(endpointUrl, authHeader, apiVersion);
    if (result && typeof result.catch === "function") {
      void result.catch(() => undefined);
    }
  } catch {
    // Preconnect is strictly best-effort and never blocks tab opening.
  }
}
