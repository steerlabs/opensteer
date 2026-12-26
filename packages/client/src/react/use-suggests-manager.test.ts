// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserPreferences, type BrowserPreferencesStorage } from "../host/browser-preferences.js";
import type { TaskRow } from "../host/task-list.js";
import type { HostClient } from "../host/client.js";
import type { MessageOutboxSnapshot, StoredMessage } from "../host/message-outbox.js";
import { useManagerOffer, useSuggestsManager } from "./index.js";

const outbox = vi.hoisted(() => ({
  snapshot: { messages: [], started: new Map() } as unknown,
  tell: () => undefined as void,
}));
vi.mock("../host/message-outbox.js", async (load) => ({
  ...(await load<typeof import("../host/message-outbox.js")>()),
  hostMessageOutbox: () => ({
    getSnapshot: () => outbox.snapshot,
    subscribe: (listener: () => void) => {
      outbox.tell = listener;
      return () => undefined;
    },
  }),
}));

/*
 * What can go wrong: ending the last chat, wherever, brings the offer straight back; it shows for a
 * moment as the chat goes; the choice is written on every render, or before the person is known and
 * so for nobody; a phone that can't read its storage yet forgets it; turning it on again in one
 * window is undone by another that still shows the chat; one that is still being sent is offered
 * again, or for a moment once the Home has made it and before the list names it.
 */

const viewer = { deploymentId: "dep", userId: "tim" };
const ada = [{ threadId: "ada" } as TaskRow];
const nobody: readonly TaskRow[] = [];

/** One device's storage, and each window's hold on it. */
function device() {
  const values = new Map<string, string>();
  const windows = new Set<(key: string) => void>();
  const written: string[] = [];
  let locked = false;
  const open = () => {
    let heard: ((key: string) => void) | null = null;
    const storage: BrowserPreferencesStorage = {
      getItem: (key) => (locked ? null : (values.get(key) ?? null)),
      setItem: (key, value) => {
        values.set(key, value);
        written.push(value);
        for (const tell of windows) if (tell !== heard) tell(key);
      },
      removeItem: (key) => void values.delete(key),
      keys: () => (locked ? [] : [...values.keys()]),
      subscribe: (listener) => {
        heard = listener;
        windows.add(listener);
        return () => void windows.delete(listener);
      },
    };
    return new BrowserPreferences(storage);
  };
  return { open, written, lock: (next: boolean) => void (locked = next) };
}

const roots: Root[] = [];

/** A window's sidebar: what it was told each time it drew. */
function sidebar(preferences: BrowserPreferences) {
  const drawn: boolean[] = [];
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  function Sidebar({ chats }: { readonly chats: readonly TaskRow[] | null }) {
    drawn.push(useSuggestsManager({ browserPreferences: preferences }, chats));
    return null;
  }
  return {
    drawn,
    show: (chats: readonly TaskRow[] | null) =>
      act(() => root.render(createElement(Sidebar, { chats }))),
  };
}

beforeEach(() => void vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("stops suggesting with the first chat it sees, so its end brings nothing back", () => {
  const { open, written } = device();
  const preferences = open();
  const { drawn, show } = sidebar(preferences);
  // Before the person or their tasks are known there is nobody to learn from.
  show(null);
  act(() => preferences.setScope(viewer));
  show(nobody);
  expect(drawn.at(-1)).toBe(true);
  expect(written).toEqual([]);
  show(ada);
  show([...ada]);
  show([...ada, ...ada]);
  expect(written).toEqual(["false"]);
  drawn.length = 0;
  show(nobody);
  expect(drawn).toEqual([false]);

  // Asked for again, it stands until there is someone again.
  act(() => void (preferences.suggestsManager = true));
  expect(drawn.at(-1)).toBe(true);
  show(ada);
  show(nobody);
  expect(drawn.at(-1)).toBe(false);
  expect(written).toEqual(["false", "true", "false"]);

  // The next start of the app knows it.
  const next = open();
  next.setScope(viewer);
  const later = sidebar(next);
  later.show(nobody);
  expect(later.drawn).toEqual([false]);
});

it("learns it where storage can't be read yet, and keeps it once it can", () => {
  const { open, lock } = device();
  lock(true);
  const preferences = open();
  preferences.setScope(viewer);
  const { drawn, show } = sidebar(preferences);
  show(ada);
  lock(false);
  show(nobody);
  expect(drawn.at(-1)).toBe(false);
  const next = open();
  next.setScope(viewer);
  expect(next.suggestsManager).toBe(false);
});

it("leaves it on where another window turned it on, though the chat still shows here", () => {
  const { open } = device();
  const [first, second] = [open(), open()];
  for (const preferences of [first, second]) preferences.setScope(viewer);
  const [here, there] = [sidebar(first), sidebar(second)];
  here.show(ada);
  there.show(ada);
  // The chat ended: this window knows, the other does not yet.
  here.show(nobody);
  act(() => void (first.suggestsManager = true));
  there.show([...ada]);
  there.show(nobody);
  expect(here.drawn.at(-1)).toBe(true);
  expect(there.drawn.at(-1)).toBe(true);
});

it("offers no second one while the first is sent, refused or about to be listed", () => {
  const preferences = device().open();
  preferences.setScope(viewer);
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  const drawn: ReturnType<typeof useManagerOffer>[] = [];
  function Row({ chats }: { readonly chats: readonly TaskRow[] | null }) {
    drawn.push(
      useManagerOffer({ browserPreferences: preferences } as unknown as HostClient, true, chats),
    );
    return null;
  }
  const show = (chats: readonly TaskRow[] | null) =>
    act(() => root.render(createElement(Row, { chats })));
  const start = (phase: StoredMessage["phase"], chat = true) =>
    ({ localId: "one", phase, command: { type: "thread.start", chat } }) as StoredMessage;
  const hold = (messages: readonly StoredMessage[], started: readonly StoredMessage[] = []) =>
    act(() => {
      outbox.snapshot = {
        messages,
        started: new Map(started.map((row) => [row.localId, { row, threadId: "ada" }])),
      } satisfies Pick<MessageOutboxSnapshot, "messages" | "started">;
      outbox.tell();
    });
  const now = () => drawn.at(-1);

  show(null);
  expect(now()).toBeNull();
  show(nobody);
  expect(now()).toBe("offer");
  hold([start("waiting", false)]);
  expect(now()).toBe("offer");
  hold([start("waiting")]);
  expect(now()).toBe("sending");
  hold([start("rejected")]);
  expect(now()).toBe("refused");
  // Taken back, it is there to start again.
  hold([start("restoring")]);
  expect(now()).toBe("refused");
  hold([]);
  expect(now()).toBe("offer");
  hold([start("sending")]);
  drawn.length = 0;
  hold([], [start("sending")]);
  show(nobody);
  expect(new Set(drawn)).toEqual(new Set(["sending"]));
  show(ada);
  expect(now()).toBeNull();
  show(nobody);
  expect(now()).toBeNull();
  // Wanted again, the one from before is not on its way.
  act(() => void (preferences.suggestsManager = true));
  expect(now()).toBe("offer");
});
