import type { ViewerClipboardBridge } from "@opensteer/client/editing";
import {
  desktopHomeUiDeploymentId,
  isDesktopSystemUiRequired,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";

declare global {
  interface Window {
    readonly opensteerDesktop?: OpensteerDesktopBridge & Partial<ViewerClipboardBridge>;
  }
}

type DesktopBridge = OpensteerDesktopBridge & Partial<ViewerClipboardBridge>;

/**
 * This page is the Home's own build of the UI in the desktop app
 * (`app://home-ui-<Home>`), where the bridge refuses what only Opensteer's own UI may
 * do: the account, places, device setup, passwords, updates, starting fresh.
 */
export const desktopHomeUi =
  typeof window !== "undefined" && desktopHomeUiDeploymentId(window.location.origin) !== null;

const offerListeners = new Set<(path: string) => void>();

/** Called when the person asked for something only Opensteer's own UI does, with where they are. */
export function onStandardUiOffer(listener: (path: string) => void): () => void {
  offerListeners.add(listener);
  return () => offerListeners.delete(listener);
}

/** Opens this window's current place in Opensteer's own UI. */
export function openStandardUi(
  bridge: Pick<OpensteerDesktopBridge, "openStandardUi"> | null,
  path = currentPath(),
): Promise<void> {
  return bridge?.openStandardUi?.(path) ?? Promise.resolve();
}

function currentPath(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

let wrapped: { readonly from: DesktopBridge; readonly bridge: DesktopBridge } | null = null;

export function desktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.opensteerDesktop ?? null;
  if (!bridge || !desktopHomeUi) return bridge;
  if (wrapped?.from !== bridge) wrapped = { from: bridge, bridge: offeringStandardUi(bridge) };
  return wrapped.bridge;
}

/**
 * The same bridge, whose refusals of a system method the person just asked for
 * offer Opensteer's own UI at this place. A refusal still rejects, as before;
 * one no person asked for (a background read) offers nothing.
 */
export function offeringStandardUi<T extends object>(bridge: T): T {
  const refused = (error: unknown) => {
    if (!isDesktopSystemUiRequired(error)) return;
    if (typeof navigator !== "undefined" && navigator.userActivation?.isActive === false) return;
    const path = currentPath();
    for (const listener of offerListeners) listener(path);
  };
  const wrap = (value: unknown): unknown => {
    if (typeof value === "function")
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = (value as (...input: unknown[]) => unknown)(...args);
        } catch (error) {
          refused(error);
          throw error;
        }
        // A promise from the isolated preload world is not this world's `Promise`.
        return result !== null &&
          typeof result === "object" &&
          typeof (result as PromiseLike<unknown>).then === "function"
          ? Promise.resolve(result).catch((error: unknown) => {
              refused(error);
              throw error;
            })
          : result;
      };
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.freeze(
        Object.fromEntries(Object.entries(value).map(([key, member]) => [key, wrap(member)])),
      );
    return value;
  };
  return wrap(bridge) as T;
}
