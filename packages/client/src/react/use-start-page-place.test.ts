// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserPreferences, type BrowserPreferencesStorage } from "../host/browser-preferences.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import {
  computerPlaceKey,
  ownAppsPlaceKey,
  type StartPagePlace,
} from "../host/start-page-library.js";
import { useStartPagePlace } from "./index.js";

const place = (key: string, name: string, apps: number): StartPagePlace => ({
  key,
  kind: key === ownAppsPlaceKey ? "own-apps" : "computer",
  name,
  glyph: key === ownAppsPlaceKey ? "own-apps" : "desktop",
  machineId: key === ownAppsPlaceKey ? null : key.slice("computer:".length),
  local: false,
  readiness: null,
  items: Array.from({ length: apps }, () => ({}) as StartPagePlace["items"][number]),
});
const places = [
  place(ownAppsPlaceKey, "Your apps", 3),
  place(computerPlaceKey("mini"), "Mac mini", 2),
  place(computerPlaceKey("studio"), "Studio Mac", 4),
];

function memory(): BrowserPreferencesStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    keys: () => [...values.keys()],
  };
}

/** Just what the hook reads: who is signed in, and their preferences, as the client orders them. */
function client(storage: BrowserPreferencesStorage) {
  const listeners = new Set<() => void>();
  const preferences = new BrowserPreferences(storage);
  let snapshot = { session: "checking", user: null, deploymentId: null } as unknown as HostSnapshot;
  const signIn = (userId: string) => {
    snapshot = {
      ...snapshot,
      session: "authenticated",
      deploymentId: "dep",
      user: { id: userId },
    } as unknown as HostSnapshot;
    preferences.setScope({ deploymentId: "dep", userId });
    for (const listener of listeners) listener();
  };
  const host = {
    browserPreferences: preferences,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClient;
  return { host, preferences, signIn };
}

let root: ReturnType<typeof createRoot>;
let shown: ReturnType<typeof useStartPagePlace>[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  shown = [];
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function NewTab(props: { readonly host: HostClient; readonly at: number }) {
  shown[props.at] = useStartPagePlace(props.host, places);
  return null;
}

function open(host: HostClient, count = 1) {
  root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      Array.from({ length: count }, (_, at) => createElement(NewTab, { host, at, key: at })),
    ),
  );
}

it("opens on the place last chosen, keeps a choice for the next New tab, and never moves another open one", () => {
  const storage = memory();
  const { host, signIn } = client(storage);
  signIn("ada");
  open(host, 2);
  // Nothing chosen yet: the first place with something to open.
  expect(shown.map((one) => one.place?.name)).toEqual(["Your apps", "Your apps"]);
  act(() => shown[0]!.choose(computerPlaceKey("studio")));
  expect(shown.map((one) => one.place?.name)).toEqual(["Studio Mac", "Your apps"]);
  act(() => root.unmount());
  // Another window of the app, reading the same storage, opens where this one left off.
  const next = client(storage);
  next.signIn("ada");
  open(next.host);
  expect(shown[0]!.place?.name).toBe("Studio Mac");
});

it("starts another person's New tab from their own choice", () => {
  const storage = memory();
  const { host, preferences, signIn } = client(storage);
  signIn("grace");
  preferences.lastStartPagePlace = computerPlaceKey("mini");
  signIn("ada");
  open(host);
  act(() => shown[0]!.choose(computerPlaceKey("studio")));
  expect(shown[0]!.place?.name).toBe("Studio Mac");
  act(() => signIn("grace"));
  expect(shown[0]!.place?.name).toBe("Mac mini");
  act(() => signIn("ada"));
  expect(shown[0]!.place?.name).toBe("Studio Mac");
});

it("falls back when the place chosen is no longer listed, without forgetting it", () => {
  const storage = memory();
  const { host, preferences, signIn } = client(storage);
  signIn("ada");
  preferences.lastStartPagePlace = computerPlaceKey("gone");
  open(host);
  expect(shown[0]!.place?.name).toBe("Your apps");
  expect(preferences.lastStartPagePlace).toBe(computerPlaceKey("gone"));
});
