// @vitest-environment happy-dom
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type {
  DesktopBrowserPresentationEvent,
  DesktopForwardedKey,
  DesktopPersonalTabCommand,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { placeList, taskList } from "@opensteer/client/host";
import {
  client,
  history,
  mount,
  element,
  click,
  pageTab,
  tabSearch,
  goTo,
  until,
} from "./workspace.interaction.test-support.js";
import { composerText, rewrite } from "../composer-editor.test-support.js";

let execute: ((command: DesktopPersonalTabCommand) => void) | undefined;
let desktop = true;
let twoPageListeners = false;
const keyListeners = new Set<(event: DesktopBrowserPresentationEvent) => void>();
const writeText = vi.fn(async (_text: string) => undefined);
const bridge = {
  onPersonalTabCommand: (listener: typeof execute) => {
    execute = listener;
    return () => {
      execute = undefined;
    };
  },
  browserPresentation: {
    isLocal: async () => false,
    onEvent: (listener: (event: DesktopBrowserPresentationEvent) => void) => {
      keyListeners.add(listener);
      return () => keyListeners.delete(listener);
    },
    acquireOverlay: async () => undefined,
    releaseOverlay: async () => undefined,
  },
  clipboard: { writeText },
  setBadgeCount: async () => undefined,
  onLocalVisibilityChanged: () => () => undefined,
  getLocalVisibility: async () => true,
  browserIsLocal: async () => false,
  browserWindowFocused: async () => true,
} as unknown as OpensteerDesktopBridge;
vi.mock("../../desktop/desktop-bridge.js", async (original) => ({
  ...(await original<typeof import("../../desktop/desktop-bridge.js")>()),
  desktopBridge: () => (desktop ? bridge : null),
}));
vi.mock("../browser/browser-command-keys.js", async (original) => {
  const { useBrowserCommandKeys } =
    await original<typeof import("../browser/browser-command-keys.js")>();
  return {
    useBrowserCommandKeys(options: Parameters<typeof useBrowserCommandKeys>[0]) {
      useBrowserCommandKeys(options);
      useBrowserCommandKeys({ ...options, visible: twoPageListeners && options.visible });
    },
  };
});

beforeEach(() => {
  desktop = true;
  twoPageListeners = false;
  writeText.mockClear();
});

async function forwarded(key: string, modifiers: Partial<DesktopForwardedKey> = {}) {
  await act(async () => {
    const event: DesktopBrowserPresentationEvent = {
      type: "key",
      key: { key, code: "", meta: true, ctrl: false, alt: false, shift: false, ...modifiers },
    };
    for (const listener of keyListeners) listener(event);
  });
}

async function press(key: string, modifiers: KeyboardEventInit = {}, target: EventTarget = window) {
  const event = new KeyboardEvent("keydown", {
    key,
    metaKey: true,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}
/** Runs a desktop tab command and waits until `done` holds: what the command is for. */
async function command(value: DesktopPersonalTabCommand, done: () => void) {
  expect(execute).toBeDefined();
  await act(async () => execute!(value));
  await until(`${value.type} never took effect`, done);
}
const selected = () =>
  document.querySelector(".place:not([hidden])")?.getAttribute("data-place-key");
/** Every tab a person can reach by shortcut, in the list's order. */
const visible = () => client.getSnapshot().tabs.strip.visible;

it("new and close commands across composer, address and sidebar preserve the draft and never create threads", async () => {
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  const initial = visible();
  const places = placeList(client.getSnapshot());
  const quiet = initial
    .map((key) => places.find((place) => place.key === key)!)
    .filter(
      (place) => place.kind === "page" && place.tab.state === "open" && !place.occupants.length,
    );
  expect(quiet.length).toBeGreaterThanOrEqual(2);
  const threads = client.getSnapshot().threads.map((thread) => thread.id);
  const close = vi.spyOn(client, "closeTabs");
  const field = element<HTMLElement>("[data-composer-input]");
  field.focus();
  await act(async () => {
    rewrite(field, "Keep this draft");
  });
  await click(element(`.side-tab[data-place-key="${quiet[0]!.key}"] .side-tab__main`));
  await command({ type: "new-tab" }, () =>
    expect(document.activeElement).toBe(element(".start-page__input")),
  );
  await command({ type: "close-tab" }, () => {
    expect(document.querySelector(".side-new.is-active")).toBeNull();
    expect(selected()).toBe(quiet[0]!.key);
  });
  expect(close).not.toHaveBeenCalled();
  field.focus();
  await command({ type: "close-tab" }, () => {
    expect(close).toHaveBeenCalledTimes(1);
    expect(selected()).toBe(initial[initial.indexOf(quiet[0]!.key) + 1]);
  });
  expect(composerText(field)).toBe("Keep this draft");
  await click(element(`.side-tab[data-place-key="${quiet[1]!.key}"] .side-tab__main`));
  const send = vi.spyOn(client, "sendBrowserCommand");
  element<HTMLElement>("[data-live-page] textarea").focus();
  await command({ type: "close-tab" }, () => expect(close).toHaveBeenCalledTimes(2));
  expect(
    send.mock.calls.some(
      ([, command]) => command.type === "input.key" && command.key.toLowerCase() === "w",
    ),
  ).toBe(false);
  expect(client.getSnapshot().threads.map((thread) => thread.id)).toEqual(threads);
  expect(composerText(field)).toBe("Keep this draft");
});

it("number and cycle commands select exactly their tab while editing chords leave navigation, tabs and threads alone", async () => {
  const now = new Date();
  await mount((source) => `/${tabSearch(pageTab(source))}`, { now: () => now });
  const field = element<HTMLElement>("[data-composer-input]");
  field.focus();
  const places = visible();
  expect(places).toEqual(
    [...document.querySelectorAll(".side-tab[data-place-key]")].map((row) =>
      row.getAttribute("data-place-key"),
    ),
  );
  const threads = client.getSnapshot().threads.map((thread) => thread.id);
  for (let index = 1; index <= 9; index++) {
    if (index === 5) element<HTMLElement>(".side-tab__main").focus();
    const expected = index === 9 ? places.at(-1) : places[index - 1];
    // A number with no tab selects nothing: the one before stays.
    const now = selected();
    await command({ type: "select-tab", index }, () => expect(selected()).toBe(expected ?? now));
  }
  await command({ type: "next-tab" }, () => expect(selected()).toBe(places[0]));
  await command({ type: "previous-tab" }, () => expect(selected()).toBe(places.at(-1)));
  const before = [...history];
  for (const key of ["a", "c", "v", "z", "l", "t", "w"]) {
    await act(async () =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, metaKey: true }),
      ),
    );
  }
  expect(history).toEqual(before);
  expect(visible()).toEqual(places);
  expect(client.getSnapshot().threads.map((thread) => thread.id)).toEqual(threads);
});

it("routes forwarded workspace chords once with no page", async () => {
  await mount("/", { strict: true });
  expect(document.querySelector(".browser-view")).toBeNull();

  await forwarded("\\");
  expect(document.querySelector(".sidebar--collapsed")).toBeTruthy();
  await forwarded("k");
  expect(document.activeElement).toBe(element("#sidebar-search"));
  await press("Escape", { metaKey: false }, document.activeElement!);
});

it("routes forwarded workspace chords once with two page listeners", async () => {
  twoPageListeners = true;
  await mount((source) => `/${tabSearch(pageTab(source))}`, { strict: true });
  const page = pageTab();
  await until("The page was never shown", () => element(".browser-view"));
  await forwarded("s");
  expect(document.querySelector(".sidebar--collapsed")).toBeTruthy();
  await forwarded("\\");
  expect(document.querySelector(".sidebar--collapsed")).toBeNull();
  await forwarded(".");
  expect(document.querySelector(".browser-view")).toBeNull();
  await forwarded(".");
  expect(selected()).toBe(page.key);

  const tasks = taskList(client.getSnapshot(), { personTasksOnly: true });
  const order = [...tasks.working, ...tasks.ready];
  await forwarded("ArrowDown", { alt: true });
  expect(history.at(-1)?.path).toBe(`/tasks/${order[0]!.threadId}`);
  await forwarded("ArrowDown", { alt: true });
  expect(history.at(-1)?.path).toBe(`/tasks/${order[1]!.threadId}`);
  await forwarded("ArrowUp", { alt: true });
  expect(history.at(-1)?.path).toBe(`/tasks/${order[0]!.threadId}`);
  await forwarded("n");
  expect(history.at(-1)?.path).toBe("/");
  expect(selected()).toBe(page.key);
});

it("keeps browser Save and Copy on the web and shows only the applicable shortcuts", async () => {
  desktop = false;
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  expect((await press("s")).defaultPrevented).toBe(false);
  expect((await press("C", { shiftKey: true })).defaultPrevented).toBe(false);
  expect((await press("\\")).defaultPrevented).toBe(true);
  expect(document.querySelector(".sidebar--collapsed")).toBeTruthy();
  await press("k");
  expect(document.activeElement).toBe(element("#sidebar-search"));
  await press("Escape", { metaKey: false }, document.activeElement!);
  await press("?", { metaKey: false, shiftKey: true });
  const help = element('[aria-labelledby="shortcuts-title"]');
  expect(help.textContent).toContain("⌘\\");
  expect(help.textContent).not.toContain("⌘S");
  expect(help.textContent).not.toContain("⌘⇧C");
});

it("copies the exact live page link once and leaves selected text and non-HTTP pages alone", async () => {
  twoPageListeners = true;
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  const page = pageTab();
  const viewer = client.tabViewer(page.key);
  if (viewer?.kind !== "page") throw new Error("Missing page viewer");
  const surface = client.browserViewerSurface(viewer.sessionId, page.key)!;
  const url = "https://example.test/a/document?view=full#heading";
  const read = vi.spyOn(client, "browserViewerSurface").mockReturnValue({ ...surface, url });
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await forwarded("C", { shift: true });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
  expect(element(".toast__message").textContent).toBe("Link copied");

  const selection = document.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(element(".sidebar__title").firstChild!);
  selection.removeAllRanges();
  selection.addRange(range);
  expect(selection.isCollapsed).toBe(false);
  // When the workspace holds focus, selected text blocks both the DOM listener and the menu chord.
  hasFocus.mockReturnValue(true);
  expect((await press("C", { shiftKey: true })).defaultPrevented).toBe(false);
  await forwarded("C", { shift: true });
  expect(writeText).toHaveBeenCalledTimes(1);
  // When a native page holds focus, a stale workspace selection does not block Copy Link.
  hasFocus.mockReturnValue(false);
  await forwarded("C", { shift: true });
  expect(writeText).toHaveBeenCalledTimes(2);
  // Autofill key observations never trigger workspace shortcuts before the menu decides.
  await act(async () => {
    for (const listener of keyListeners)
      listener({
        type: "key",
        autofillOnly: true,
        key: { key: "s", code: "KeyS", alt: false, ctrl: false, meta: true, shift: false },
      });
  });
  expect(document.querySelector(".sidebar--collapsed")).toBeNull();
  selection.removeAllRanges();
  read.mockReturnValue({ ...surface, url: "about:blank" });
  expect((await press("C", { shiftKey: true })).defaultPrevented).toBe(false);
  await forwarded("C", { shift: true });
  await command({ type: "new-tab" }, () =>
    expect(document.querySelector(".start-page__input")).toBeTruthy(),
  );
  await forwarded("C", { shift: true });
  expect(writeText).toHaveBeenCalledTimes(2);
});

it("shows the desktop aliases in shortcut help and reports a blocked clipboard", async () => {
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  writeText.mockRejectedValueOnce(new Error("Clipboard blocked"));
  await forwarded("C", { shift: true });
  expect(element(".toast--error .toast__message").textContent).toContain("Copy was blocked");
  await press("?", { metaKey: false, shiftKey: true });
  const help = element('[aria-labelledby="shortcuts-title"]');
  expect(help.textContent).toContain("⌘S");
  expect(help.textContent).toContain("⌘⇧C");
});

it("uses forwarded Open Location from the sidebar, composer and live page", async () => {
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  const address = element<HTMLInputElement>('[aria-label="Search or enter address"]');
  for (const selector of [
    ".side-tab__main",
    "[data-composer-input]",
    "[data-live-page] textarea",
  ]) {
    element<HTMLElement>(selector).focus();
    await forwarded("l", { code: "KeyL" });
    await until("Open Location never focused the address", () =>
      expect(document.activeElement).toBe(address),
    );
  }
});

it("leaves Settings on Close Tab while the other tab commands leave Settings alone", async () => {
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  const page = pageTab();
  await act(async () => {
    await goTo!("/settings/general");
  });
  const settings = [...history];
  const close = vi.spyOn(client, "closeTabs");
  const reopen = vi.spyOn(client, "reopenTab");
  for (const value of [
    { type: "new-tab" },
    { type: "select-tab", index: 1 },
    { type: "next-tab" },
    { type: "previous-tab" },
    { type: "reopen-closed-tab" },
  ] satisfies DesktopPersonalTabCommand[]) {
    await act(async () => execute!(value));
    expect(history).toEqual(settings);
  }
  expect(reopen).not.toHaveBeenCalled();
  await command({ type: "close-tab" }, () => {
    expect(history.at(-1)?.path).toBe("/");
    expect(selected()).toBe(page.key);
  });
  expect(close).not.toHaveBeenCalled();

  await act(async () => {
    await goTo!("/settings/general");
  });
  await press("n");
  expect(history.at(-1)?.path).toBe("/");
});

it("opens Settings at General with ⌘, from a task, and lists it with the other shortcuts", async () => {
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  const page = pageTab();
  const event = await press(",", {}, element("[data-composer-input]"));
  expect(event.defaultPrevented).toBe(true);
  await until("⌘, never opened Settings", () =>
    expect(history.at(-1)?.path).toBe("/settings/general"),
  );
  // Settings opens over the tab, which stays where it was.
  expect(selected()).toBe(page.key);
  // Pressed again inside Settings, it stays there.
  const settings = [...history];
  await press(",", {}, element(".settings-navigation__link.is-active"));
  expect(history).toEqual(settings);
  await act(async () => goTo!("/"));
  await press("?", { metaKey: false, shiftKey: true });
  const help = [...document.querySelectorAll(".shortcuts__row")].find(
    (row) => row.querySelector("dd")?.textContent === "Settings",
  );
  expect(help?.querySelector("kbd")?.textContent).toBe("⌘,");
});
