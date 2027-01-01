// @vitest-environment happy-dom
import { act } from "react";

import { describe, expect, it, vi, type MockInstance } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { MockPersonalHost, type MockHostClient } from "@opensteer/client/mock";

import {
  doneTaskList,
  heldThread,
  HttpHostClient,
  placeList,
  taskAfter,
  taskList,
  taskAttention,
  taskUnderWay,
  unwrapRpcResult,
  type BrowserIdentityChoice,
  type PlaceOccupant,
  type TranscriptFixtureSnapshot,
  type TaskRow,
} from "@opensteer/client/host";
import {
  BrowserProfileIdSchema,
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  createId,
} from "@opensteer/core";

import { rememberPlace } from "./navigation.js";

import {
  root,
  client,
  historyState,
  deferred,
  history,
  goTo,
  resize,
  microtasksDrained,
  mount,
  until,
  isMockPage,
  element,
  click,
  placeParams,
  pageTab,
  tabSearch,
  firstTaskId,
  setRoot,
  resetHistory,
  pressEnter,
  pushWithoutRouterState,
  typeInto,
  write,
} from "./workspace.interaction.test-support.js";
import { composerText, rewrite } from "../composer-editor.test-support.js";
/** The task that handed work to another, which the mock's family and task line belong to. */
/** The task an occupant is: every place in these scenes is held by tasks. */
function taskOf(occupant: PlaceOccupant): string {
  if (occupant.owner.kind !== "task") throw new Error("Expected a task in this place");
  return occupant.owner.threadId;
}

function delegating(source: { getSnapshot(): TranscriptFixtureSnapshot }): string {
  const assignment = Object.values(source.getSnapshot().assignments)[0];
  if (!assignment) throw new Error("The mock hands out no work");
  return assignment.parentThreadId;
}

it("shows the matched words near the end of a long conversation result", async () => {
  await mount((source) => "/tasks/" + source.mockLongThread(3));
  await write(
    element("[data-composer-input]"),
    "Morning rehearsal. ".repeat(16) + "Final sundial cue.",
  );
  await click(element(".composer__send"));
  await until("the long note was never sent", () =>
    expect(document.querySelector(".transcript")?.textContent).toContain("Final sundial cue"),
  );
  await click(element('button[aria-label="Find in conversation"]'));
  const field = element<HTMLInputElement>(".thread-find input");
  await typeInto(field, "SUNDIAL");
  await pressEnter(field);
  const hit = element(".thread-find__result-excerpt");
  expect(hit.textContent).toContain("sundial");
  expect(hit.textContent!.length).toBeLessThanOrEqual(180);
  await typeInto(field, "Morning");
  expect(hit.textContent).toContain("sundial");
});

describe("Settings opens over the workspace and closes onto it exactly as it was", () => {
  const settingsDialog = () => document.querySelector<HTMLElement>(".dialog--large");
  const closeSettings = () =>
    click(element('.dialog--large > .dialog__header button[aria-label="Close"]'));
  /** Settings from the sidebar: the signed-in person's account menu holds it. */
  async function openSettingsFromSidebar() {
    await click(element(".sidebar__me"));
    const settings = [
      ...document.querySelectorAll<HTMLElement>('.sidebar__me-menu [role="menuitem"]'),
    ].find((item) => item.textContent === "Settings");
    if (!settings) throw new Error("No Settings in the account menu");
    await click(settings);
  }
  async function press(target: EventTarget, init: KeyboardEventInit) {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
    });
  }

  async function searchSettings(query: string) {
    const input = element<HTMLInputElement>('.settings-navigation input[type="search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  }

  it("filters navigation in place, clears before closing and reveals the requested setting", async () => {
    await mount("/settings/account");
    const dialog = element(".dialog--large");
    await press(dialog, { key: "/" });
    const input = await searchSettings("nothing like this");
    expect(document.activeElement).toBe(input);
    expect(element(".settings-navigation__empty").textContent).toBe("No settings found");
    expect(element("#settings-title").textContent).toBe("Account");
    await press(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(settingsDialog()).toBe(dialog);
    await searchSettings("diagnostics");
    expect(element(".settings-navigation__links a").getAttribute("href")).toBe(
      "/settings/general#settings-general-problems",
    );
    await press(input, { key: "Enter" });
    await until("The search result was never revealed", () => {
      const toggle = element("#settings-general-problems button[aria-expanded]");
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(toggle);
    });
    expect(input.value).toBe("");
    expect(settingsDialog()).toBe(dialog);

    const toggle = element("#settings-general-problems button[aria-expanded]");
    const panel = element<HTMLElement>(`#${toggle.getAttribute("aria-controls")}`);
    expect(panel.hidden).toBe(false);
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);

    await press(toggle, { key: "/" });
    expect(document.activeElement).toBe(input);
    await searchSettings("diagnostics");
    await press(input, { key: "Enter" });
    expect(panel.hidden).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  it("keeps keyboard focus in Settings when a section search result disappears", async () => {
    await mount("/settings/general");
    const dialog = element(".dialog--large");
    await press(dialog, { key: "/" });
    const input = await searchSettings("work location");
    await press(input, { key: "ArrowDown" });
    const result = element('.settings-navigation__links a[href="/settings/ai"]');
    expect(document.activeElement).toBe(result);

    // The browser activates the focused link on Enter.
    await click(result);
    expect(input.value).toBe("");
    expect(result.isConnected).toBe(false);
    expect(element("#settings-title").textContent).toBe("AI");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await press(document.activeElement!, { key: "Escape" });
    await until("Escape never closed Settings", () => expect(settingsDialog()).toBeNull());
  });

  it("keeps narrow navigation out of the tab order and lets Escape dismiss just the list", async () => {
    await mount("/settings/devices");
    await resize(390);
    const rail = element("#settings-navigation");
    expect(rail.hasAttribute("inert")).toBe(true);
    await click(element(".settings__list"));
    expect(rail.hasAttribute("inert")).toBe(false);
    const active = element(".settings-navigation__link.is-active");
    expect(document.activeElement).toBe(active);
    expect(active.textContent).toBe("Devices");
    await press(active, { key: "Escape" });
    expect(rail.hasAttribute("inert")).toBe(true);
    expect(settingsDialog()).not.toBeNull();
    await press(element(".settings__list"), { key: "/" });
    const input = await searchSettings("interface");
    expect(document.activeElement).toBe(input);
    await press(input, { key: "ArrowDown" });
    expect(document.activeElement).toBe(element(".settings-navigation__links a"));
    await click(element(".settings-navigation__links a"));
    expect(rail.hasAttribute("inert")).toBe(true);
    await until("Interface was not revealed", () => {
      const toggle = element("#settings-general-interface button[aria-expanded]");
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(toggle);
    });
  });

  it("keeps the tab and the conversation mounted beneath it, and Esc returns focus to them", async () => {
    let threadId = "";
    await mount((source) => {
      const snapshot = source.getSnapshot();
      threadId = snapshot.threads.find((thread) => thread.purpose === "task")!.id;
      return `/tasks/${threadId}${tabSearch(pageTab(source))}`;
    });
    const canonical = history.at(-1)!;
    const place = pageTab();
    const placeNode = element(".place");
    const thread = element(".thread");
    const composer = element<HTMLElement>("[data-composer-input]");
    await act(async () => composer.focus());

    await press(composer, { key: ",", metaKey: true });
    await until("⌘, never opened Settings", () => expect(settingsDialog()).not.toBeNull());
    expect(history.at(-1)).toMatchObject({ path: "/settings/general", type: "PUSH" });
    // The workspace never left: the same tab and conversation, still there beneath.
    expect(element(".place")).toBe(placeNode);
    expect(placeNode.getAttribute("data-place-key")).toBe(place.key);
    expect(element(".thread")).toBe(thread);
    expect(element(".sidebar__me")).toBeTruthy();
    expect(settingsDialog()!.getAttribute("aria-modal")).toBe("true");
    expect(element("#settings-title").textContent).toBe("General");

    // Moving between sections changes only the right side; the dialog itself stays.
    const dialog = settingsDialog();
    await click(element<HTMLAnchorElement>('.settings-navigation__link[href="/settings/devices"]'));
    expect(history.at(-1)).toMatchObject({ path: "/settings/devices", type: "PUSH" });
    expect(settingsDialog()).toBe(dialog);
    expect(element("#settings-title").textContent).toBe("Devices");

    const beforeClose = history.length;
    await press(element(".settings-navigation__link.is-active"), { key: "Escape" });
    await until("Esc never closed Settings", () => expect(settingsDialog()).toBeNull());
    expect(history.slice(beforeClose)).toEqual([
      { path: `/tasks/${threadId}`, search: canonical.search, type: "PUSH" },
    ]);
    expect(element(".place")).toBe(placeNode);
    expect(element(".thread")).toBe(thread);
    expect(document.activeElement).toBe(composer);
  });

  it("closes onto the conversation alone, without reopening the remembered browser", async () => {
    let threadId = "";
    await mount((source) => {
      const snapshot = source.getSnapshot();
      threadId = snapshot.threads.find((thread) => thread.purpose === "task")!.id;
      return `/tasks/${threadId}${tabSearch(pageTab(source))}`;
    });
    const place = pageTab();
    const snapshot = client.getSnapshot();
    rememberPlace(
      { deploymentId: snapshot.deploymentId, userId: snapshot.user!.id },
      place.destination,
    );
    const conversationOnly = snapshot.threads.find(
      (thread) => thread.purpose === "task" && thread.id !== threadId,
    )!;
    await act(async () => goTo!(`/tasks/${conversationOnly.id}`));
    await until("The conversation never opened", () =>
      expect(history.at(-1)!.path).toBe(`/tasks/${conversationOnly.id}`),
    );
    expect(document.querySelector(".place")).toBeNull();

    await openSettingsFromSidebar();
    expect(settingsDialog()).not.toBeNull();
    const beforeClose = history.length;
    await closeSettings();
    await until("Closing never returned to the conversation", () => {
      expect(history.slice(beforeClose)).toEqual([
        { path: `/tasks/${conversationOnly.id}`, search: "", type: "PUSH" },
      ]);
      expect(element(".thread")).toBeTruthy();
    });
    expect(document.querySelector(".place")).toBeNull();
  });

  it("sends the old computers and devices addresses into Settings › Devices, over the workspace", async () => {
    let threadId = "";
    await mount((source) => {
      const snapshot = source.getSnapshot();
      threadId = snapshot.threads.find((thread) => thread.purpose === "task")!.id;
      return `/tasks/${threadId}`;
    });
    const thread = element(".thread");
    await act(async () => goTo!("/computers"));
    await until("The legacy alias was never replaced", () =>
      expect(history.at(-1)!.path).toBe("/settings/devices"),
    );
    expect(history.slice(-2)).toEqual([
      { path: "/computers", search: "", type: "PUSH" },
      { path: "/settings/devices", search: "", type: "REPLACE" },
    ]);
    expect(element('.settings-navigation__link.is-active[href="/settings/devices"]')).toBeTruthy();
    expect(element(".thread")).toBe(thread);

    const beforeClose = history.length;
    await closeSettings();
    expect(history.slice(beforeClose)).toEqual([
      { path: `/tasks/${threadId}`, search: "", type: "PUSH" },
    ]);

    const machine = client.getSnapshot().machines[0]!;
    await act(async () => goTo!(`/devices/${encodeURIComponent(machine.id)}`));
    await until("The old device address was never replaced", () =>
      expect(history.at(-1)!.path).toBe(`/settings/devices/${encodeURIComponent(machine.id)}`),
    );
    expect(element(".settings-content .plugins-back").getAttribute("href")).toBe(
      "/settings/devices",
    );
  });

  it("opens over Home when the window opened on Settings, and closes onto Home", async () => {
    await mount("/settings/ai-engines");
    await until("Settings never opened", () => expect(history.at(-1)!.path).toBe("/settings/ai"));
    expect(settingsDialog()).not.toBeNull();
    // Home is drawn beneath it already.
    expect(element(".thread")).toBeTruthy();
    expect(element(".sidebar__me")).toBeTruthy();
    const beforeClose = history.length;
    await closeSettings();
    await until("Closing never returned Home", () => expect(settingsDialog()).toBeNull());
    expect(history[beforeClose]).toMatchObject({ path: "/", type: "PUSH" });
    expect(history.slice(beforeClose + 1).every((step) => step.type === "REPLACE")).toBe(true);
    expect(element(".thread")).toBeTruthy();
  });

  it("follows the workspace's own address beneath it without closing", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    await openSettingsFromSidebar();
    const dialog = settingsDialog();
    // The workspace replaces its own entry (a closed tab's place succeeding, say): that moves the
    // address beneath Settings, and Settings stays.
    await act(async () => goTo!({ pathname: "/", search: "" }, { replace: true }));
    await until("Settings was never put back", () =>
      expect(history.at(-1)).toMatchObject({ path: "/settings/general", type: "REPLACE" }),
    );
    expect(settingsDialog()).toBe(dialog);
    expect(document.querySelector(".place")).toBeNull();
    const beforeClose = history.length;
    await closeSettings();
    expect(history.slice(beforeClose)).toEqual([{ path: "/", search: "", type: "PUSH" }]);
  });
});

describe("addresses a page pushes without the router's state", () => {
  const tasks = () =>
    client
      .getSnapshot()
      .threads.filter((thread) => thread.purpose === "task")
      .map((thread) => thread.id);
  async function chooseTab() {
    const place = pageTab();
    await click(element(`.side-tab[data-place-key="${place.key}"] .side-tab__main`));
    return place;
  }

  it("a tab chosen after the menu bar opened a task opens beside that task", async () => {
    // The window's first entry and the menu bar's pushes all share the key "default".
    await mount((source) => {
      const [first] = source
        .getSnapshot()
        .threads.filter((thread) => thread.purpose === "task")
        .map((thread) => thread.id);
      return `/tasks/${first}`;
    });
    const [, second, third] = tasks();
    await pushWithoutRouterState(`/tasks/${second}`);
    await pushWithoutRouterState(`/tasks/${third}`);
    expect(history.at(-1)!.path).toBe(`/tasks/${third}`);

    const place = await chooseTab();
    expect(history.at(-1)).toMatchObject({ path: `/tasks/${third}`, type: "PUSH" });
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
  });

  it("a task the menu bar opens over a window that opened on Settings is the one a tab joins", async () => {
    await mount("/settings/general");
    await until("Settings never opened", () =>
      expect(document.querySelector(".dialog--large")).not.toBeNull(),
    );
    const [task] = tasks();
    await pushWithoutRouterState(`/tasks/${task}`);
    await until("Settings never closed", () =>
      expect(document.querySelector(".dialog--large")).toBeNull(),
    );

    await chooseTab();
    expect(history.at(-1)).toMatchObject({ path: `/tasks/${task}`, type: "PUSH" });
  });
});

describe("a window opened again returns to the tab the person left", () => {
  it("waits for the tab list before deciding the remembered tab is gone", async () => {
    let tabId = "";
    let arrives = (): boolean => false;
    await mount((source) => {
      const place = pageTab(source);
      tabId = place.key;
      const snapshot = source.getSnapshot();
      const scope = { deploymentId: snapshot.deploymentId, userId: snapshot.user!.id };
      rememberPlace(scope, place.destination);
      // Connected, but the Home's tab list has not arrived yet, as on a fresh launch.
      // The mock's snapshot carries its own tab store, as the session client's does.
      const store = snapshot.tabs as unknown as {
        readonly rows: ReadonlyMap<string, unknown>;
        readonly layout: unknown;
        clear(): void;
        replaceCurrent(bootstrap: unknown): boolean;
      };
      const listed = { tabs: [...store.rows.values()], layout: store.layout, complete: true };
      store.clear();
      arrives = () => store.replaceCurrent(listed);
      return "/";
    });
    expect(new URLSearchParams(history.at(-1)!.search).get("panel")).toBeNull();
    await act(async () => {
      arrives();
    });
    await until("The remembered tab never came back", () =>
      expect(new URLSearchParams(history.at(-1)!.search).get("tab")).toBe(tabId),
    );
  });
});

describe("selection actions own exactly their axis, one history entry each", () => {
  it("task row: the conversation changes, the place stays, the middle is not remounted", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    const place = pageTab();
    const middle = element(".place");
    const canvas = element(".place .browser-canvas");
    const before = history.length;
    const threadId = firstTaskId();
    await click(element(`.side-task[data-thread-id="${threadId}"] .side-task__main`));
    expect(history.length).toBe(before + 1);
    expect(history.at(-1)).toMatchObject({ path: `/tasks/${threadId}`, type: "PUSH" });
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
    expect(element(".place")).toBe(middle);
    expect(element(".place .browser-canvas")).toBe(canvas);
    expect(middle.isConnected).toBe(true);
  });

  it("tab row: the place changes, the conversation stays", async () => {
    const node = await mount("/");
    const place = pageTab();
    const before = history.length;
    await click(element(`.side-tab[data-place-key="${place.key}"] .side-tab__main`, node));
    expect(history.length).toBe(before + 1);
    expect(history.at(-1)).toMatchObject({ path: "/", type: "PUSH" });
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
    expect(element(".place").getAttribute("data-place-key")).toBe(place.key);
  });

  it("face on a tab: that place and that task, as one entry", async () => {
    await mount("/");
    const place = pageTab();
    const occupant = place.occupants[0]!;
    const before = history.length;
    await click(
      element(
        `.side-tab[data-place-key="${place.key}"] .occupant-mark[data-thread-id="${taskOf(occupant)}"]`,
      ),
    );
    expect(history.length).toBe(before + 1);
    expect(history.at(-1)!.path).toBe(`/tasks/${taskOf(occupant)}`);
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
  });

  it("reopens the hidden task from its mark on the current tab without revisiting the page", async () => {
    await mount((source) => {
      const place = pageTab(source);
      return `/tasks/${taskOf(place.occupants[0]!)}${tabSearch(place)}`;
    });
    const place = pageTab();
    const tab = element(`.side-tab[data-place-key="${place.key}"]`);
    const canvas = element(".place .browser-canvas");
    const before = history.length;
    const conversation = element("#workspace-conversation");
    await click(element('[aria-label="Hide the conversation"]'));
    await click(element(".side-tab__main", tab));
    expect(conversation.getAttribute("aria-hidden")).toBe("true");

    await click(element(`.occupant-mark[data-thread-id="${taskOf(place.occupants[0]!)}"]`, tab));
    expect(conversation.getAttribute("aria-hidden")).toBe("false");
    expect(history).toHaveLength(before);
    expect(element(".place .browser-canvas")).toBe(canvas);
  });

  it("a task in the header's family: only the conversation", async () => {
    await mount((source) => `/tasks/${delegating(source)}${tabSearch(pageTab(source))}`);
    const place = pageTab();
    const middle = element(".place");
    await click(element(".conv-header__menu"));
    expect(element(".popover--conversation-menu").textContent).not.toContain("Started here");
    expect(document.querySelector(".popover--conversation-menu .task-family__row")).toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until("Escape never closed the conversation menu", () =>
      expect(document.querySelector(".popover--conversation-menu")).toBeNull(),
    );
    await click(element(".task-family-button"));
    // The menu is this conversation's: no search across every task, which the sidebar has.
    expect(document.querySelector(".popover--conversation-menu input")).toBeNull();
    const target = element<HTMLButtonElement>(".task-family__row");
    const before = history.length;
    await click(target);
    expect(history.length).toBe(before + 1);
    expect(history.at(-1)!.path).toMatch(/^\/tasks\//u);
    expect(history.at(-1)!.path).not.toBe(`/tasks/${delegating(client)}`);
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
    expect(element(".place")).toBe(middle);
  });

  it("a task line in its parent's transcript: only the conversation", async () => {
    await mount((source) => `/tasks/${delegating(source)}${tabSearch(pageTab(source))}`);
    const place = pageTab();
    const card = element<HTMLAnchorElement>("a.agent-step__head");
    const before = history.length;
    await click(card);
    expect(history.length).toBe(before + 1);
    expect(history.at(-1)!.path).toMatch(/^\/tasks\//u);
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
  });

  it("viewfinder: only the place, and it opens Work from Talk", async () => {
    let task = "";
    await mount((source) => {
      task = source.getSnapshot().threads.find(({ status }) => status === "running")!.id;
      return `/tasks/${task}`;
    });
    const viewfinder = await until("The running task's viewfinder never became usable", () =>
      element<HTMLButtonElement>(".viewfinder:not(:disabled)"),
    );
    const key = viewfinder.dataset.placeKey!;
    const before = history.length;
    await click(viewfinder);
    expect(history.length).toBe(before + 1);
    expect(history.at(-1)!.path).toBe(`/tasks/${task}`);
    expect(new URLSearchParams(history.at(-1)!.search).get("panel")).toBe("browser");
    expect(element(".place").getAttribute("data-place-key")).toBe(key);
  });
});

describe("nothing but the person navigates", () => {
  it("agent activity, catalog churn and a completion cause no navigation", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    const before = history.length;
    const running = client
      .getSnapshot()
      .threads.find((thread) => thread.status === "running" && thread.listed);
    expect(running).toBeDefined();
    // Agent activity: the running task starts acting in another page.
    const acted = placeList(client.getSnapshot()).find(
      (item) => isMockPage(item) && item.key !== pageTab().key,
    )!;
    await act(async () => client.actInPlace(running!.id, acted.key));
    await until("The agent's activity never reached the sidebar", () =>
      element(
        `.side-tab[data-place-key="${acted.key}"] .occupant-mark[data-thread-id="${running!.id}"]`,
      ),
    );
    // Catalog churn: a tab this page never asked for joins the list.
    const churn = await act(async () =>
      client.openTab({
        kind: "page",
        url: "https://churn.example/",
        profileId: BrowserProfileIdSchema.parse(client.getSnapshot().browserProfiles[0]!.id),
      }),
    );
    await until("The new tab never joined the sidebar", () =>
      element(`.side-tab[data-place-key="${churn.tabId}"]`),
    );
    // A task finishing is a completion; the middle and the conversation stay put.
    await act(async () => {
      await client.stopRun(running!.id).catch(() => undefined);
    });
    await until("The task's run never ended", () =>
      expect(
        client.getSnapshot().threads.find((thread) => thread.id === running!.id)?.status,
      ).not.toBe("running"),
    );
    expect(history.length).toBe(before);
  });

  it("legacy /live opens Home, keeps an explicit place and invents none", async () => {
    await mount((source) => `/live${tabSearch(pageTab(source))}`);
    const place = pageTab();
    expect(history.at(-1)).toMatchObject({ path: "/", type: "REPLACE" });
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
    resetHistory();
    act(() => root?.unmount());
    setRoot(null);
    client.dispose();
    document.body.replaceChildren();
    await mount("/live");
    expect(history.at(-1)).toMatchObject({ path: "/", type: "REPLACE" });
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(""));
  });

  it("an older browser address is canonicalised by one replace, naming no tab it cannot", async () => {
    await mount(
      (source) => `/tasks/${delegating(source)}?panel=browser&browser=bsn_old&browserTab=old`,
    );
    await until("The older address was never canonicalised", () =>
      expect(new URLSearchParams(history.at(-1)!.search).has("browser")).toBe(false),
    );
    const replaces = history.filter((step) => step.type === "REPLACE");
    expect(replaces).toHaveLength(1);
    const params = new URLSearchParams(history.at(-1)!.search);
    expect(params.has("browser")).toBe(false);
    expect(params.has("browserTab")).toBe(false);
  });
});

describe("the conversation survives layout changes", () => {
  it("keeps the draft, the textarea and its focus through Hide and Show computer", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    const place = pageTab();
    const field = element<HTMLElement>("[data-composer-input]");
    field.focus();
    await act(async () => {
      rewrite(field, "Keep this");
    });
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: ".", metaKey: true }));
    });
    await until("⌘. never hid the computer", () =>
      expect(document.querySelector(".place")).toBeNull(),
    );
    expect(element("[data-composer-input]")).toBe(field);
    expect(composerText(field)).toBe("Keep this");
    expect(document.activeElement).toBe(field);
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: ".", metaKey: true }));
    });
    await until("⌘. never showed the computer again", () =>
      expect(element(".place").getAttribute("data-place-key")).toBe(place.key),
    );
    expect(element("[data-composer-input]")).toBe(field);
    expect(composerText(field)).toBe("Keep this");
  });

  it("a docked page without a conversation still expands from its name", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    expect(document.querySelector(".conv-header--area .conv-header__actions button")).toBeNull();
    await click(element(".conv-header--area .conv-header__menu"));
    const expand = [
      ...document.querySelectorAll<HTMLButtonElement>(".popover--conversation-menu button"),
    ].find((button) => button.textContent?.startsWith("Expand"));
    expect(expand).toBeDefined();
    await click(expand!);
    expect(document.querySelector(".place")).toBeNull();
    expect(element(".conv-header--area .conv-header__name").textContent).toBe("New task");
    // The menu's button went with the dock; focus carries on in the page.
    await until("Focus never carried on in the page", () =>
      expect(element(".workspace__conversation").contains(document.activeElement)).toBe(true),
    );
  });
});

describe("breakpoints change layout, never the conversation", () => {
  it("keeps the textarea, its draft, the chip and focus from 1440 to 820 to 390 and back", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    const place = pageTab();
    await until("The shown page never became the chip", () =>
      expect(element(".shelf-piece--place .shelf-piece__title").textContent).toBe(place.title),
    );
    const field = element<HTMLElement>("[data-composer-input]");
    field.focus();
    await act(async () => {
      rewrite(field, "Still here");
    });
    const before = history.length;
    for (const width of [820, 390, 1100, 1440]) {
      await resize(width);
      expect(element("[data-composer-input]")).toBe(field);
      expect(composerText(field)).toBe("Still here");
      expect(document.activeElement).toBe(field);
      expect(element(".shelf-piece--place .shelf-piece__title").textContent).toBe(place.title);
      expect(element(".place").getAttribute("data-place-key")).toBe(place.key);
    }
    expect(history.length).toBe(before);
  });
});

describe("focus never lands on the body", () => {
  it("keeps typing in the reply after starting a task from the keyboard", async () => {
    await mount("/", { mock: { replies: "brief" } });
    const field = element<HTMLElement>("[data-composer-input]");
    await write(field, "Prepare a field guide");
    field.focus();
    await pressEnter(field);
    await until("the task did not open", () => {
      expect(field.isConnected).toBe(false);
      expect(document.querySelector(".transcript")?.textContent).toContain("Prepare a field guide");
    });
    expect(document.activeElement).toBe(element("[data-composer-input]"));
  });

  it("leaves the keyboard alone if focus moved off the field before starting", async () => {
    await mount("/", { mock: { replies: "brief" } });
    const field = element<HTMLElement>("[data-composer-input]");
    await write(field, "Prepare a second guide");
    const start = element<HTMLButtonElement>(".composer__send");
    start.focus();
    await click(start);
    await until("the task did not open", () => {
      expect(field.isConnected).toBe(false);
      expect(document.querySelector(".transcript")?.textContent).toContain(
        "Prepare a second guide",
      );
    });
    expect(document.activeElement).not.toBe(element("[data-composer-input]"));
  });

  it("a focused face that leaves hands focus to its tab row", async () => {
    await mount("/");
    const place = pageTab();
    const occupant = place.occupants[0]!;
    const face = element<HTMLButtonElement>(
      `.side-tab[data-place-key="${place.key}"] .occupant-mark[data-thread-id="${taskOf(occupant)}"]`,
    );
    face.focus();
    expect(document.activeElement).toBe(face);
    await act(async () => {
      await client.stopRun(taskOf(occupant)).catch(() => undefined);
    });
    await until("The face never left and handed focus to its tab row", () => {
      expect(face.isConnected).toBe(false);
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).toBe(
        element(`.side-tab[data-place-key="${place.key}"] .side-tab__main`),
      );
    });
  });
});

describe("a task asking something", () => {
  it("says whose turn it is on its own row, and opens on the question beside the place", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    const place = pageTab();
    const snapshot = client.getSnapshot();
    const asking = taskList(snapshot).open.find((row) => row.tone === "asking");
    const ask = taskAttention(snapshot).find(({ threadId }) => threadId === asking?.threadId);
    if (!asking || !ask) throw new Error("The mock lists no task asking something");
    const tasks = element(".side-section--tasks");
    const row = element(`.side-task[data-thread-id="${asking.threadId}"]`);
    expect(row.querySelectorAll(".task-state--asking")).toHaveLength(1);
    expect(row.querySelector(".task-state--asking")?.textContent).toBe("Your turn");
    expect(row.textContent).not.toContain(ask.title);
    const open = row.querySelector<HTMLAnchorElement>(".side-task__main")!;
    expect(open.getAttribute("aria-label")).toBe(`${asking.title} — asking: ${ask.title}`);
    expect(tasks.textContent).not.toMatch(/needs? you/iu);
    await click(open);
    expect(history.at(-1)!.path).toBe(`/tasks/${asking.threadId}`);
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(place)));
    expect(historyState).toMatchObject({ focusRequest: ask.requestId });
  });
});

describe("sidebar Tasks until Done", () => {
  const openTasks = () => taskList(client.getSnapshot());
  const doneRows = () => doneTaskList(client.getSnapshot())?.rows ?? [];
  async function readTask() {
    const snapshot = client.getSnapshot();
    const task = openTasks().open.find(
      (item) => item.canBeDone && !item.done && !taskUnderWay(heldThread(snapshot, item.threadId)!),
    )!;
    expect(task).toBeDefined();
    const completedAt = client
      .getSnapshot()
      .threads.find((thread) => thread.id === task.threadId)?.latestRunCompletedAt;
    if (completedAt) await act(async () => client.visitThread(task.threadId, completedAt));
    return task;
  }
  const shelf = () => element<HTMLButtonElement>(".side-done .side-done__main");
  function expectView(name: string) {
    const pick = element<HTMLButtonElement>(".side-view-pick");
    expect(pick.getAttribute("aria-label")).toBe(`Show tasks: ${name}`);
    expect(pick.querySelector("svg")).not.toBeNull();
    expect(pick.textContent).toBe(name === "Active" ? "" : name);
  }
  /** Chooses a view of Tasks from the choice beside its name. */
  async function choose(name: string) {
    const pick = element<HTMLButtonElement>(".side-view-pick");
    await click(pick);
    expect(pick.getAttribute("aria-expanded")).toBe("true");
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
      (button) => button.querySelector(".picker__label")?.textContent === name,
    );
    if (!option) throw new Error(`Missing the ${name} view`);
    if (name === "Done") expect(option.querySelector(".side-tab-filter__count")).toBeNull();
    await click(option);
    expectView(name);
  }
  const row = (id: string) => document.querySelector(`.side-task[data-thread-id="${id}"]`);

  it("can open an empty Done list from the sidebar", async () => {
    await mount("/");
    expect(doneRows()).toEqual([]);
    await click(shelf());
    expectView("Done");
    expect(element(".side-section--tasks").textContent).toContain("Nothing in Done yet.");
  });

  it("keeps a read task listed until it is Done, then opens Done in place without moving Tabs", async () => {
    await mount("/");
    const task = await readTask();
    expect(row(task.threadId)).not.toBeNull();
    await act(async () => client.setTaskDone(task.threadId, true));
    expect(row(task.threadId)).toBeNull();
    expect(shelf().textContent).toBe("Done");
    expect(shelf().getAttribute("aria-label")).toBe("Done");
    expect(document.querySelector(".side-done__count")).toBeNull();
    const tabs = element(".side-section--tabs");
    expectView("Active");
    await click(shelf());
    expectView("Done");
    expect(element("#sidebar-tasks").textContent).toBe("Tasks");
    expect(element(".side-section--tasks .side-list").getAttribute("aria-label")).toBe("Done");
    expect(row(task.threadId)).not.toBeNull();
    expect(element(".side-day__title").textContent).toBe("Today");
    expect(element(".side-section--tabs")).toBe(tabs);
    await choose("Active");
    expect(row(task.threadId)).toBeNull();
    await choose("Done");
    expect(row(task.threadId)).not.toBeNull();
    await act(async () =>
      element(".side-section--tasks").dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      ),
    );
    expectView("Active");
  });

  it("says to ask for an automation before opening the ordinary task composer", async () => {
    await mount("/automations");
    await choose("Scheduled");
    const ask = element<HTMLButtonElement>(".side-link button");
    expect(ask.textContent).toBe("Ask for an automation");
    await click(ask);
    expect(history.at(-1)!.path).toBe("/");
  });

  it("lists automations under Scheduled and opens one beside the tab, keeping the tab", async () => {
    let tab = "";
    const read = vi.fn();
    await mount((source) => {
      const original = source.rpc["triggers.list"];
      Object.defineProperty(source.rpc, "triggers.list", {
        value: (...args: Parameters<typeof original>) => {
          read();
          return original(...args);
        },
      });
      tab = tabSearch(pageTab(source));
      return `/${tab}`;
    });
    // Nothing is read for Scheduled until it is shown.
    expect(read).not.toHaveBeenCalled();
    const triggers = unwrapRpcResult(await client.rpc["triggers.list"]({})).triggers;
    const [shown] = triggers;
    if (!shown) throw new Error("The mock schedules nothing of the person's own");
    read.mockClear();
    await choose("Scheduled");
    await until("Scheduled never listed the automations", () =>
      expect(document.querySelector(".side-automation")).not.toBeNull(),
    );
    expect(read).toHaveBeenCalled();
    const automation = [...document.querySelectorAll<HTMLAnchorElement>(".side-automation a")].find(
      (link) => link.querySelector(".side-task__title")?.textContent === shown.name,
    );
    expect(automation).toBeDefined();
    expect(automation!.querySelector(".side-task__work")?.textContent).toBeTruthy();
    const entries = history.length;
    await click(automation!);
    expect(history.length).toBe(entries + 1);
    expect(history.at(-1)!.path).toBe(`/automations/${encodeURIComponent(shown.id)}`);
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tab));
    expect(automation!.closest(".side-automation")?.className).toContain("is-filled");
    const all = [...document.querySelectorAll<HTMLAnchorElement>(".side-link a")].find(
      (link) => link.textContent === "All automations",
    )!;
    await click(all);
    expect(history.at(-1)!.path).toBe("/automations");
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tab));
    // Escape goes back to what is under way.
    await act(async () =>
      element(".side-section--tasks").dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      ),
    );
    expectView("Active");
  });

  it("moves on to the next task when the open one is marked Done, and stays for any other", async () => {
    const doable = (snapshot: TranscriptFixtureSnapshot) => {
      const list = taskList(snapshot);
      return list.open.filter(
        (item) => item.canBeDone && !taskUnderWay(heldThread(snapshot, item.threadId)!),
      );
    };
    let open: TaskRow | undefined;
    await mount((source) => {
      open = doable(source.getSnapshot())[0];
      return `/tasks/${open?.threadId}`;
    });
    if (!open) throw new Error("The mock lists no task that can be marked Done");
    const next = taskAfter(openTasks(), open.threadId);
    expect(next).not.toBeNull();
    await click(element(`[aria-label="Mark Done: ${open.title}"]`));
    await until("Done never moved on to the next task", () =>
      expect(history.at(-1)).toMatchObject({ path: `/tasks/${next}`, type: "PUSH" }),
    );

    const other = doable(client.getSnapshot()).find((item) => item.threadId !== next)!;
    const entries = history.length;
    await click(element(`[aria-label="Mark Done: ${other.title}"]`));
    await until("The other task never moved to Done", () =>
      expect(doneRows().some((item) => item.threadId === other.threadId)).toBe(true),
    );
    expect(history.slice(entries)).toEqual([]);
  });

  async function markDoneWithReplyPending() {
    await mount("/", { mock: { automations: "absent" } });
    const { accessMode, environmentId, harnessInstanceId, modelSelection } = client
      .getSnapshot()
      .threads.find((thread) => thread.purpose === "task" && thread.status === "idle")!;
    const seed = (title: string) =>
      client.seedTask({ accessMode, environmentId, harnessInstanceId, modelSelection, title });
    const [current, neighbor, remaining] = await act(async () => {
      const last = await seed("Plan the visit");
      const second = await seed("Compare hotels");
      const first = await seed("Check flights");
      return [first, second, last] as const;
    });
    await click(element(".side-task__main", row(current.id)!));
    expect(history.at(-1)?.path).toBe(`/tasks/${current.id}`);
    const entries = history.length;
    const reply = deferred<void>();
    const setDone = client.setTaskDone.bind(client);
    // The list update arrives before the reply to this click.
    vi.spyOn(client, "setTaskDone").mockImplementationOnce(async (id, done) => {
      const result = await setDone(id, done);
      await reply.promise;
      return result;
    });
    await click(element(`[aria-label="Mark Done: ${current.title}"]`));
    await until("The first change never arrived", () => expect(row(current.id)).toBeNull());
    return { current, neighbor, remaining, entries, reply };
  }

  it("skips a neighbor that also moved to Done while the first reply was pending", async () => {
    const { current, neighbor, remaining, entries, reply } = await markDoneWithReplyPending();
    await click(element(`[aria-label="Mark Done: ${neighbor.title}"]`));
    await click(shelf());
    expect(row(current.id)).not.toBeNull();
    expect(row(neighbor.id)).not.toBeNull();
    expect(history.slice(entries)).toEqual([]);
    await act(async () => reply.resolve());
    expect(history.slice(entries)).toMatchObject([{ path: `/tasks/${remaining.id}` }]);
  });

  it("stays on a task reopened from Done before the original reply arrives", async () => {
    const { current, entries, reply } = await markDoneWithReplyPending();
    await click(shelf());
    await click(element(`[aria-label="Reopen: ${current.title}"]`));
    await choose("Active");
    element(`[aria-label="Mark Done: ${current.title}"]`, row(current.id)!);
    await act(async () => reply.resolve());
    expect(history.slice(entries)).toEqual([]);
  });

  describe("over a Home whose Done list is slow", () => {
    let transport: MockPersonalHost;
    let http: HttpHostClient;
    /** The Done list's reads the Home has not answered, and the Done commands. */
    let lists: ((response?: Response) => void)[];
    let commands: ((response?: Response) => void)[];
    /** Opens the first task that can be marked Done, with the list and the command held back. */
    async function openTask() {
      let open: TaskRow | undefined;
      let holding = false;
      lists = [];
      commands = [];
      await mount(
        (source) => {
          const snapshot = source.getSnapshot();
          const doable = (item: TaskRow) =>
            item.canBeDone && !taskUnderWay(heldThread(snapshot, item.threadId)!);
          // This Home cannot serve the mock's made-up questions, so neither task shown holds one.
          const asks = ({ threadId }: TaskRow) =>
            (snapshot.transcripts[threadId] ?? []).some(({ kind }) => kind === "request");
          open = taskList(snapshot).open.find((item, index, rows) => {
            const after = rows[index + 1];
            return doable(item) && !asks(item) && after !== undefined && !asks(after);
          });
          return `/tasks/${open?.threadId}`;
        },
        {
          hostClient: (source) => {
            transport = new MockPersonalHost(source);
            http = new HttpHostClient({
              baseUrl: "http://scoped-host",
              capabilities: [],
              webSocketFactory: transport.connect,
              fetch: async (input, init) => {
                const { pathname } = new URL(input instanceof Request ? input.url : String(input));
                const waiting = pathname.endsWith("/tasks.page")
                  ? lists
                  : pathname.endsWith("/commands.dispatch") &&
                      String(init?.body).includes('"thread.done.set"')
                    ? commands
                    : null;
                if (!holding || !waiting) return transport.fetch(input, init);
                const answer = await new Promise<Response | undefined>((resolve) =>
                  waiting.push(resolve),
                );
                return answer ?? transport.fetch(input, init);
              },
            });
            return http;
          },
        },
      );
      if (!open) throw new Error("The mock lists no task that can be marked Done");
      const task = open;
      await until("Done was never read", () =>
        expect(doneTaskList(http.getSnapshot())).not.toBeNull(),
      );
      const next = taskAfter(taskList(http.getSnapshot()), task.threadId);
      expect(next).not.toBeNull();
      holding = true;
      await click(element(`[aria-label="Mark Done: ${task.title}"]`));
      await until("Done was never sent", () => expect(commands).toHaveLength(1));
      expect(history.at(-1)!.path).toBe(`/tasks/${task.threadId}`);
      return { next: `/tasks/${next}`, task, entries: history.length };
    }
    const refused = () =>
      Response.json({
        ok: false,
        error: { code: "bad_request", message: "Not now", retryable: false },
      });

    it("moves on once, right after the Home confirms, though the Done list then cannot be read", async () => {
      const { next, task, entries } = await openTask();
      await act(async () => commands[0]!());
      await until("Done waited for the Done list to move on", () =>
        expect(history.slice(entries)).toMatchObject([{ path: next, type: "PUSH" }]),
      );
      // Every read of the list is refused for good.
      expect(lists.length, "the Done list was never read again").toBeGreaterThan(0);
      await until("The list was still being read", async () => {
        await act(async () => lists.splice(0).forEach((answer) => answer(refused())));
        await microtasksDrained();
        expect(lists).toHaveLength(0);
      });
      const done = doneTaskList(http.getSnapshot())!.rows;
      expect(done.filter(({ threadId }) => threadId === task.threadId)).toHaveLength(1);
      expect(history.slice(entries)).toHaveLength(1);
      expect(document.querySelector(".pop-up--failed")).toBeNull();
    });

    it("stays and says so when the Home refuses", async () => {
      const { entries } = await openTask();
      await act(async () => commands[0]!(refused()));
      await until("The refusal was never told", () =>
        expect(document.querySelector(".pop-up--failed")).not.toBeNull(),
      );
      expect(history.slice(entries)).toEqual([]);
      expect(lists, "a refused Done read the Done list").toHaveLength(0);
    });

    it("leaves a person who has gone elsewhere where they are", async () => {
      const { entries, task } = await openTask();
      await act(async () => goTo!("/"));
      await act(async () => commands[0]!());
      await until("The task was never Done", () =>
        expect(heldThread(http.getSnapshot(), task.threadId)?.doneAt).toBeTruthy(),
      );
      await until("The Done list was never read again", () => expect(lists).not.toHaveLength(0));
      await act(async () => lists.splice(0).forEach((answer) => answer()));
      expect(history.slice(entries)).toMatchObject([{ path: "/", type: "PUSH" }]);
    });
  });

  it("names tasks the Host moved quietly, moves them back, and stops telling once seen", async () => {
    await mount("/");
    const task = await readTask();
    await act(async () => client.moveQuietly(task.threadId));
    expect(doneRows().some((item) => item.threadId === task.threadId)).toBe(true);
    const chip = element<HTMLButtonElement>(".side-done__moved");
    expect(chip.textContent).toBe("+1");
    expect(chip.getAttribute("aria-label")).toBe("1 task moved to Done for you");
    await click(chip);
    expect(element(".quiet-moved__title").textContent).toBe("Moved to Done for you");
    expect(element(".quiet-moved__name").textContent).toBe(task.title);
    await click(element(`[aria-label="Move back: ${task.title}"]`));
    expect(openTasks().open.some((item) => item.threadId === task.threadId)).toBe(true);
    expect(document.querySelector(".quiet-moved")).toBeNull();
    expect(document.querySelector(".side-done__moved")).toBeNull();

    // A second move is told again, until Done is opened.
    const again = await readTask();
    await act(async () => client.moveQuietly(again.threadId));
    expect(element(".side-done__moved").textContent).toBe("+1");
    await click(shelf());
    await choose("Active");
    expect(document.querySelector(".side-done__moved")).toBeNull();
  });
});

describe("narrow screens", () => {
  it("≤ 900px: the drawer's button only opens the drawer, however much waits", async () => {
    await mount("/", { width: 820 });
    const button = element<HTMLButtonElement>(".conv-header .drawer-btn");
    expect(taskAttention(client.getSnapshot()).length).toBeGreaterThan(0);
    expect(button.getAttribute("aria-label")).toBe("Open sidebar");
    expect(button.textContent).toBe("");
  });

  it("follows the latest reply on the current scroll owner from a cold open", async () => {
    await mount((source) => `/tasks/${delegating(source)}${tabSearch(pageTab(source))}`);
    const owners = () => document.querySelectorAll(".thread [data-follow-tail]");
    expect(owners()).toHaveLength(1);
    expect(owners()[0]).toBe(element(".transcript-scroll"));

    await resize(390);
    expect(owners()).toHaveLength(1);
    expect(owners()[0]).toBe(element(".thread__body"));

    await resize(1440);
    expect(owners()).toHaveLength(1);
    expect(owners()[0]).toBe(element(".transcript-scroll"));
  });

  it("≤ 700px: a place opens full screen with the conversation as a sheet", async () => {
    await mount((source) => `/tasks/${delegating(source)}${tabSearch(pageTab(source))}`, {
      width: 390,
    });
    expect(element(".workspace").className).toContain("workspace--phone-stage");
    expect(element(".thread").className).toContain("thread--sheet");
  });

  describe("≤ 700px: a page open and no task", () => {
    const home = () => element(".tasks-home").className;
    const handle = () => element<HTMLButtonElement>(".tasks-home .thread__sheet-handle");
    const newTask = () => click(element('.sidebar [aria-label="New task"]'));

    it("gives the page the screen, with New task folded under it until asked", async () => {
      await mount((source) => `/${tabSearch(pageTab(source))}`, { width: 390 });
      expect(home()).toContain("thread--sheet-closed");
      expect(handle().getAttribute("aria-expanded")).toBe("false");
      expect(handle().textContent).toContain("New task");
      expect(document.querySelector(".tasks-home .conv-header")).toBeNull();
      await click(handle());
      expect(home()).toContain("thread--sheet-open");
      await click(handle());
      expect(home()).toContain("thread--sheet-closed");
    });

    it("opens the composer over the current page when starting an automation", async () => {
      await mount((source) => `/automations${tabSearch(pageTab(source))}`, { width: 390 });
      await click(element(".automations-head .btn"));
      await until("New task stayed folded", () => expect(home()).toContain("thread--sheet-open"));
      expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(pageTab())));
    });

    it("brings New task forward when it is chosen, and the page when a page is", async () => {
      const kept = { note: "what the page saved" };
      await mount(
        (source) => ({ pathname: "/", search: tabSearch(pageTab(source)), state: kept }),
        { width: 390 },
      );
      await newTask();
      expect(home()).toContain("thread--sheet-open");
      expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(pageTab())));
      expect(historyState).toMatchObject(kept);
      await click(handle());
      // The page beside it saves something of its own in the same entry.
      const { path: pathname, search } = history.at(-1)!;
      await act(async () =>
        goTo!(
          { pathname, search },
          { replace: true, state: { ...(historyState as object), at: 2 } },
        ),
      );
      expect(home(), "what the page saves opens nothing").toContain("thread--sheet-closed");
      await newTask();
      expect(home()).toContain("thread--sheet-open");
      const other = placeList(client.getSnapshot()).find(
        (item) => item.kind === "page" && item.key !== pageTab().key,
      )!;
      await click(element(`.side-tab[data-place-key="${other.key}"] .side-tab__main`));
      expect(home()).toContain("thread--sheet-closed");
    });

    it("opens New task from a task whose page stays", async () => {
      await mount((source) => `/tasks/${delegating(source)}${tabSearch(pageTab(source))}`, {
        width: 390,
      });
      await newTask();
      expect(history.at(-1)!.path).toBe("/");
      expect(home()).toContain("thread--sheet-open");
    });

    it("alone, New task is no sheet", async () => {
      await mount("/", { width: 390 });
      expect(home()).not.toContain("thread--sheet");
      expect(document.querySelector(".tasks-home .conv-header")).not.toBeNull();
    });
  });
});

describe("native places", () => {
  it("a phone's tab row shows its display through the shared watch reader", async () => {
    await mount("/");
    const phone = placeList(client.getSnapshot()).find((item) => item.kind === "phone")!;
    await click(element(`.side-tab[data-place-key="${phone.key}"] .side-tab__main`));
    await until("The phone's display was never shown", () =>
      expect(element(".place .computer-watch__app").textContent).toBe(phone.title),
    );
    expect(element(".place .computer-watch__stop").textContent).toBe("Stop");
  });
});

describe("a missing task", () => {
  it("explains the gap for a missing message but still offers to retry an unread link", async () => {
    await mount((source) => {
      source.mockMainComputer("restored");
      vi.spyOn(source, "loadEarlierTranscript")
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(true);
      const task = source.getSnapshot().threads.find((thread) => thread.purpose === "task")!;
      return `/tasks/${task.id}?messageId=${createId("message")}`;
    });
    const unavailable = () => element(".ref-unavailable");
    await until("retry", () => expect(unavailable().textContent).toContain("Try again"));
    expect(unavailable().textContent).not.toContain("backup");
    await click(unavailable().querySelector("button")!);
    await until("missing message", () =>
      expect(unavailable().textContent).toContain("between the backup and the restore"),
    );
  });

  it("a missing task says it isn't available, with its place intact, and Back goes home", async () => {
    await mount((source) => {
      const missingId = createId("thread");
      const read = source.getSnapshot.bind(source);
      let held: TranscriptFixtureSnapshot | null = null;
      let published: TranscriptFixtureSnapshot | null = null;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const next = read();
        if (next !== held) {
          held = next;
          published = { ...next, threadLookups: { ...next.threadLookups, [missingId]: "missing" } };
        }
        return published!;
      });
      return `/tasks/${missingId}${tabSearch(pageTab(source))}`;
    });
    const unavailable = () => element(".ref-unavailable").textContent;
    // As soon as this device has read what it still has to send.
    await until("The missing task was never said", () =>
      expect(unavailable()).toContain("This isn't available"),
    );
    expect(unavailable()).toContain("may have been deleted");
    await act(async () => client.mockMainComputer("restored"));
    expect(unavailable()).toContain("between the backup and the restore");
    expect(unavailable()).toMatch(/24.*2026.*:54:45/u);
    expect(unavailable()).not.toContain("deleted");
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(pageTab())));
    expect(element(".place").getAttribute("data-place-key")).toBe(pageTab().key);
    await click(
      [...document.querySelectorAll<HTMLButtonElement>(".ref-unavailable button")].find(
        (button) => button.textContent === "Back",
      )!,
    );
    expect(history.at(-1)!.path).toBe("/");
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(tabSearch(pageTab())));
    expect(element(".place").getAttribute("data-place-key")).toBe(pageTab().key);
  });
});

describe("a link arriving at the start page", () => {
  const address = "https://storage.example/docs/mounts";
  const state = { startId: "reply-link", startAddress: address, startOpen: true, startFrom: null };
  const replyTask = "/tasks/thr_00000000-0000-4000-8000-000000000002";
  function remember(source: MockHostClient, choice: BrowserIdentityChoice) {
    source.browserPreferences.pickBrowser(choice);
  }
  /** A page tab browsing as a profile, as the place a start page covers. */
  function profileTab(source: MockHostClient) {
    const place = placeList(source.getSnapshot()).find(
      (item) => item.kind === "page" && item.identity?.kind === "profile",
    );
    if (place?.identity?.kind !== "profile") throw new Error("The mock lists no profile tab");
    return { key: place.key, profileId: place.identity.profileId };
  }
  async function replyLink() {
    let link!: HTMLAnchorElement;
    await vi.waitFor(
      () => {
        const found = [...document.querySelectorAll<HTMLAnchorElement>(".md-prose a")].find(
          (anchor) => anchor.textContent === "storage mount guide",
        );
        expect(found, "The reply's website link never appeared").toBeDefined();
        link = found!;
      },
      { timeout: 1_000 },
    );
    return link;
  }
  /** Every open answers only when the test releases it, in the order asked. */
  function holdOpens(source: MockHostClient) {
    const gates: ReturnType<typeof deferred<void>>[] = [];
    const real = source.openTab;
    const open = vi.spyOn(source, "openTab").mockImplementation(async (target) => {
      const gate = deferred<void>();
      gates.push(gate);
      await withTimeout(gate.promise, 2_000, {
        timeoutError: () => new Error("A held tab open was never released."),
      });
      return real(target);
    });
    return { open, release: (index: number) => act(async () => gates[index]!.resolve()) };
  }

  it("only the newest of rapid reply links shows its tab, even when an older one answers first", async () => {
    let held!: ReturnType<typeof holdOpens>;
    await mount((source) => {
      remember(source, { kind: "profile", profileId: profileTab(source).profileId });
      held = holdOpens(source);
      return replyTask;
    });
    const link = await replyLink();
    // Each click asks in its own turn.
    act(() => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    act(() => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(held.open).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[aria-label="Opening tab"]')?.textContent).toContain(address);
    expect(document.querySelector('[aria-label="Opening tab"] .spinner')).not.toBeNull();
    const before = history.length;
    // The older answer lands first: it shows nothing, and it spoils nothing for the newer one.
    await held.release(0);
    const older = await held.open.mock.results[0]!.value;
    // The older tab is listed: that is when it would have been shown.
    await until("The older answer's tab was never listed", () =>
      element(`.side-tab[data-place-key="${older.tabId}"]`),
    );
    expect(history.length).toBe(before);
    expect(new URLSearchParams(history.at(-1)!.search).get("tab")).not.toBe(older.tabId);
    await held.release(1);
    const newest = await held.open.mock.results[1]!.value;
    expect(newest.tabId).not.toBe(older.tabId);
    await vi.waitFor(
      () =>
        expect(
          new URLSearchParams(history.at(-1)!.search).get("tab"),
          "The newest link's tab was never shown",
        ).toBe(newest.tabId),
      { timeout: 1_000 },
    );
  });

  it("opens once in StrictMode, consumes only its trigger, and never pulls back a person who left", async () => {
    let held!: ReturnType<typeof holdOpens>;
    await mount(
      (source) => {
        // A profile has its own computer; Guest with two to choose from would be asked which.
        remember(source, { kind: "profile", profileId: profileTab(source).profileId });
        held = holdOpens(source);
        return { pathname: "/", search: "?panel=browser", state };
      },
      { strict: true },
    );
    // An address the person typed is typed in their history too.
    expect(held.open).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "page", url: address }),
      { typed: true },
    );
    expect(historyState).toEqual({ ...state, startOpen: false });
    expect(element<HTMLInputElement>(".start-page__input").value).toBe(address);
    // Leaving before the answer is a newer choice: the late tab is not shown.
    await act(async () => goTo!("/"));
    const before = history.length;
    await held.release(0);
    const late = await held.open.mock.results[0]!.value;
    // The late tab is listed: that is when it would have been shown.
    await until("The late answer's tab was never listed", () =>
      element(`.side-tab[data-place-key="${late.tabId}"]`),
    );
    expect(history.length).toBe(before);
    expect(new URLSearchParams(history.at(-1)!.search).has("panel")).toBe(false);
    // Back to the consumed arrival: its address again, never a second open.
    await act(async () => goTo!(-1));
    await until("Back never returned to the arrival's address", () =>
      expect(element<HTMLInputElement>(".start-page__input").value).toBe(address),
    );
    expect(held.open).toHaveBeenCalledTimes(1);
  });

  it("consumes an unavailable arrival but keeps its address and refusal", async () => {
    let open!: MockInstance<MockHostClient["openTab"]>;
    await mount((source) => {
      open = vi.spyOn(source, "openTab");
      // Nothing here can browse: no profile, and no computer to lend one.
      const snapshot = source.getSnapshot();
      vi.spyOn(source, "getSnapshot").mockReturnValue({
        ...snapshot,
        browserAvailable: false,
        browserPlacements: [],
        browserProfiles: [],
      });
      return { pathname: "/", search: "?panel=browser", state };
    });
    expect(open).not.toHaveBeenCalled();
    expect(element<HTMLInputElement>(".start-page__input").value).toBe(address);
    expect(document.querySelector(".start-page__refusal")).not.toBeNull();
    expect(historyState).toEqual({ ...state, startOpen: false });
  });

  it.each(["a profile tab", "a tab an AI engine signed in with"])(
    "browses as this device does, not as %s the start page covers",
    async (covering) => {
      let open!: MockInstance<MockHostClient["openTab"]>;
      let chosen!: string;
      await mount((source) => {
        const covered = profileTab(source);
        const snapshot = source.getSnapshot();
        const engine = covering !== "a profile tab";
        if (engine)
          vi.spyOn(source, "getSnapshot").mockReturnValue({
            ...snapshot,
            browserProfiles: snapshot.browserProfiles.filter(({ id }) => id !== covered.profileId),
            engineSignInProfiles: snapshot.browserProfiles.filter(
              ({ id }) => id === covered.profileId,
            ),
          });
        chosen = snapshot.browserProfiles.find(
          ({ id, name }) => id !== covered.profileId && (name === "Work" || name === "Personal"),
        )!.id;
        // Chosen by the person, or the one this device would choose for them.
        if (!engine) remember(source, { kind: "profile", profileId: chosen });
        open = vi.spyOn(source, "openTab");
        return {
          pathname: "/",
          search: "?panel=browser",
          state: { ...state, startFrom: `panel=browser&tab=${covered.key}` },
        };
      });
      await vi.waitFor(() => expect(open, "The arrival never opened").toHaveBeenCalled(), {
        timeout: 1_000,
      });
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ url: address, profileId: chosen }),
        { typed: true },
      );
    },
  );

  it("a reply link from an open start page opens with the person's choice, not the covered tab's", async () => {
    let open!: MockInstance<MockHostClient["openTab"]>;
    let chosen!: string;
    await mount((source) => {
      const covered = profileTab(source);
      chosen = source
        .getSnapshot()
        .browserProfiles.find(
          ({ id, name }) => id !== covered.profileId && (name === "Work" || name === "Personal"),
        )!.id;
      remember(source, { kind: "profile", profileId: chosen });
      open = vi.spyOn(source, "openTab");
      return {
        pathname: replyTask,
        search: "?panel=browser",
        state: { startId: "new-tab", startFrom: `panel=browser&tab=${covered.key}` },
      };
    });
    await click(await replyLink());
    expect(open).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: address, profileId: chosen }),
      { typed: true },
    );
  });

  it("keeps the profile a person began typing with when its computer goes offline", async () => {
    const listeners = new Set<() => void>();
    let shown: TranscriptFixtureSnapshot | null = null;
    await mount((source) => {
      const read = source.getSnapshot;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => shown ?? read());
      const subscribe = source.subscribe;
      vi.spyOn(source, "subscribe").mockImplementation((listener) => {
        listeners.add(listener);
        const off = subscribe(listener);
        return () => {
          listeners.delete(listener);
          off();
        };
      });
      return "/?panel=browser";
    });
    const pill = () => element(".start-page__pill").textContent;
    const before = pill();
    const live = client.getSnapshot();
    const main = live.machines.find(({ name }) => name === "Mac mini")!;
    const offline = {
      ...live,
      machines: live.machines.map((machine) =>
        machine.id === main.id ? { ...machine, status: "offline" as const } : machine,
      ),
      browserPlacements: live.browserPlacements.map((placement) =>
        placement.label === main.name ? { ...placement, available: false } : placement,
      ),
    };
    await typeInto(element<HTMLInputElement>(".start-page__input"), "example.com");
    await act(async () => {
      shown = offline;
      for (const listener of listeners) listener();
    });
    expect(pill()).toBe(before);
    const open = vi.spyOn(client, "openTab");
    await pressEnter(element(".start-page__input"));
    expect(open).not.toHaveBeenCalled();
    expect(element(".start-page__refusal").textContent).toContain("Mac mini");
    expect(client.browserPreferences.browserChoice).toBeNull();
  });
});

it("keeps the person on their tab when a docked task moves tabs, and jumps from its live card", async () => {
  await mount((source) => {
    const places = placeList(source.getSnapshot());
    const acting = places.find((place) => place.title === "Le Petit Jardin")!;
    const threadId = taskOf(acting.occupants[0]!);
    return `/tasks/${threadId}?panel=browser&tab=${acting.key}`;
  });
  const places = placeList(client.getSnapshot());
  const acting = places.find((place) => place.title === "Le Petit Jardin")!;
  const reading = places.find((place) => place.title === "Your reading list")!;
  const threadId = taskOf(acting.occupants[0]!);
  const shownTab = () => element<HTMLElement>(".browser-view").dataset.browserTab;
  const liveCard = () => document.querySelector(".conv-header .viewfinder");
  const composer = element("[data-composer-input]");
  const run = client
    .getSnapshot()
    .runQueue.find((entry) => entry.threadId === threadId && entry.status === "running")!;
  const actingViewer = client.tabViewer(acting.key);
  if (actingViewer?.kind !== "page") throw new Error("Expected page viewer");

  await act(async () => {
    client.actInPlace(threadId, reading.key);
    client.enterPlace(run.id, threadId, {
      place: {
        kind: "browser",
        sessionId: BrowserSessionIdSchema.parse(actingViewer.sessionId),
        surfaceId: BrowserSurfaceIdSchema.parse(reading.key),
      },
      title: reading.title,
      site: null,
    });
  });

  expect(shownTab(), "The stage must stay on the person's tab").toBe(acting.key);
  expect(liveCard()?.getAttribute("aria-label")).toContain(`Show ${reading.title}`);

  await click(liveCard()!);
  expect(shownTab()).toBe(reading.key);
  expect(element("[data-composer-input]")).toBe(composer);
});
