/**
 * Version 1 of the optional desktop page bridge. A host that provides this
 * bridge exposes it on `window` in its own windows and checks the page's
 * origin on every call.
 */
import type { PermissionName } from "./errors.ts";

export const BRIDGE_GLOBAL = "__opensteerDesktop" as const;
export const BRIDGE_VERSION = 1 as const;
/** Dispatched on `window` with `detail` `{ id }` when a registered shortcut is pressed. */
export const SHORTCUT_EVENT = "opensteer:desktop-shortcut" as const;
/** Dispatched on `window` with `detail` `{ type: "focus" | "blur" }`. */
export const WINDOW_EVENT = "opensteer:desktop-window" as const;

export type PermissionState = "granted" | "denied" | "prompt" | "unavailable";

export interface WindowOptions {
  readonly width?: number;
  readonly height?: number;
  readonly floating?: boolean;
}

export interface Bridge {
  readonly version: typeof BRIDGE_VERSION;
  readonly permission: (name: PermissionName) => Promise<PermissionState>;
  readonly requestPermission: (name: PermissionName) => Promise<PermissionState>;
  readonly setMenuBarTitle: (text: string | null) => Promise<void>;
  readonly registerShortcut: (accelerator: string) => Promise<{ readonly id: string }>;
  readonly unregisterShortcut: (id: string) => Promise<void>;
  readonly setFloating: (on: boolean) => Promise<void>;
  readonly windowAction: (action: "show" | "hide" | "focus" | "toggle") => Promise<void>;
  readonly openWindow: (path: string, options: WindowOptions) => Promise<void>;
  readonly setBadge: (count: number | null) => Promise<void>;
  readonly systemAudio: () => Promise<void>;
}

const methods: ReadonlyArray<keyof Bridge> = [
  "permission",
  "requestPermission",
  "setMenuBarTitle",
  "registerShortcut",
  "unregisterShortcut",
  "setFloating",
  "windowAction",
  "openWindow",
  "setBadge",
  "systemAudio",
];

/** The bridge on `host`, when it is one this module speaks. */
export const findBridge = (host: unknown): Bridge | undefined => {
  if (typeof host !== "object" || host === null) return undefined;
  const bridge = (host as Record<string, unknown>)[BRIDGE_GLOBAL];
  if (typeof bridge !== "object" || bridge === null) return undefined;
  const record = bridge as Record<string, unknown>;
  if (record.version !== BRIDGE_VERSION) return undefined;
  return methods.every((name) => typeof record[name] === "function")
    ? (bridge as Bridge)
    : undefined;
};
