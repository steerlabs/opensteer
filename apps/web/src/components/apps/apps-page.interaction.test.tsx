// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import type { App } from "@opensteer/core";
import { AppsPage } from "./apps-page.js";

const harness = vi.hoisted(() => ({ client: null as unknown as HostClient }));
vi.mock("../app-shell.js", () => ({
  useShell: () => ({
    hostClient: harness.client,
    snapshot: useSyncExternalStore(harness.client.subscribe, harness.client.getSnapshot),
    openMobileNavigation: () => {},
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** The Apps page on a mock Home, once its list has landed. */
async function shown(prepare?: (client: MockHostClient) => void) {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  prepare?.(client);
  harness.client = client;
  const errors: unknown[] = [];
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node, { onUncaughtError: (error) => errors.push(error) });
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <AppsPage />
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(
    () => {
      if (errors.length) throw new Error(`The Apps page failed to render: ${String(errors[0])}`);
      expect(node.textContent).toContain("Ferry tracker");
    },
    { timeout: 2_000 },
  );
  const tile = (name: string) =>
    [...node.querySelectorAll<HTMLElement>(".app-tile")].find(
      (found) => found.querySelector(".app-tile__name")?.textContent === name,
    ) ?? null;
  const names = () =>
    [...node.querySelectorAll(".app-tile__name")].map((name) => name.textContent ?? "");
  const status = (name: string) =>
    tile(name)?.querySelector(".app-tile__line .app-status")?.textContent ?? null;
  /** Opens an app's ⋯ and chooses one of its items. */
  const choose = async (name: string, label: string) => {
    await act(async () =>
      node.querySelector<HTMLButtonElement>(`button[aria-label="${name} options"]`)!.click(),
    );
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (found) => found.querySelector(".picker__label")?.textContent === label,
    );
    if (!item) {
      const offered = [...document.querySelectorAll('[role="menuitem"] .picker__label')].map(
        (found) => found.textContent,
      );
      throw new Error(`No "${label}" in ${name}'s menu: ${offered.join(", ")}`);
    }
    await act(async () => item.click());
  };
  const menuLabels = async (name: string) => {
    await act(async () =>
      node.querySelector<HTMLButtonElement>(`button[aria-label="${name} options"]`)!.click(),
    );
    const labels = [...document.querySelectorAll('[role="menuitem"] .picker__label')].map(
      (found) => found.textContent ?? "",
    );
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    return labels;
  };
  const type = async (input: HTMLInputElement, text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  return { node, errors, tile, names, status, choose, menuLabels, type };
}

it("shows every app with its origin chat, and a status only where a server runs", async () => {
  const { node, errors, status, tile } = await shown();
  expect(errors).toEqual([]);
  // An HTML app has nothing to run, so it says nothing; a server says whether it answers.
  expect(status("Trip budget")).toBeNull();
  expect(status("Ferry tracker")).toBe("Running");
  expect(status("Inventory sync")).toBe("Stopped");
  expect(node.querySelector(".apps-head__summary")?.textContent).toBe("5 apps1 running");
  expect(tile("Reading list")?.querySelector(".app-tile__origin--gone")?.textContent).toBe(
    "Chat deleted",
  );
  expect(tile("Trip budget")?.querySelector("a.app-tile__origin")).not.toBeNull();
  // Every face is painted, whether or not its chat lent it a colour.
  for (const cover of node.querySelectorAll<HTMLElement>(".app-tile__cover"))
    expect(cover.style.getPropertyValue("--app-cover-from")).toMatch(/^#[0-9a-f]{6}$/u);
});

it("filters to running or shared apps and searches by name", async () => {
  const { node, names, type } = await shown();
  const filter = (label: string) =>
    act(async () =>
      [...node.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
        .find((option) => option.textContent === label)!
        .click(),
    );
  await filter("Running");
  expect(names()).toEqual(["Ferry tracker"]);
  await filter("Shared");
  expect(names()).toEqual([]);
  expect(node.querySelector(".apps-empty")?.textContent).toContain("No apps match.");
  await act(async () =>
    [...node.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Show all apps")!
      .click(),
  );
  expect(names()).toHaveLength(5);
  await type(node.querySelector<HTMLInputElement>('input[aria-label="Search apps"]')!, "TRIP");
  expect(names()).toEqual(["Trip budget"]);
});

it("keeps one run control in view: Start beside a stopped server, Stop in its menu", async () => {
  const { tile, status, choose, menuLabels } = await shown();
  expect(
    tile("Ferry tracker")?.querySelector('button[aria-label="Start Ferry tracker"]'),
  ).toBeNull();
  expect(await menuLabels("Ferry tracker")).toEqual([
    "Open",
    "Customize",
    "Share",
    "Stop server",
    "Rename",
    "Delete",
  ]);
  // A page has no server, so neither control.
  expect(await menuLabels("Trip budget")).toEqual([
    "Open",
    "Customize",
    "Share",
    "Rename",
    "Delete",
  ]);

  await choose("Ferry tracker", "Stop server");
  await vi.waitFor(() => expect(status("Ferry tracker")).toBe("Stopped"));
  const start = tile("Ferry tracker")!.querySelector<HTMLButtonElement>(
    'button[aria-label="Start Ferry tracker"]',
  )!;
  await act(async () => start.click());
  await vi.waitFor(() => expect(status("Ferry tracker")).toBe("Running"));
  expect(
    tile("Ferry tracker")?.querySelector('button[aria-label="Start Ferry tracker"]'),
  ).toBeNull();
});

it("renames an app in place from its menu", async () => {
  const { node, names, choose, type } = await shown();
  await choose("Inventory sync", "Rename");
  const input = node.querySelector<HTMLInputElement>('input[aria-label="App name"]')!;
  expect(input.value).toBe("Inventory sync");
  await type(input, "Stock sync");
  await act(async () => input.form!.requestSubmit());
  await vi.waitFor(() => expect(names()).toContain("Stock sync"));
  expect(names()).not.toContain("Inventory sync");
});

it("deletes an app only once the person confirms, and its tile leaves", async () => {
  const { names, choose } = await shown();
  await choose("Reading list", "Delete");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Delete Reading list?");
  expect(dialog.textContent).toContain("Its folder and data stay on its computer.");
  await act(async () =>
    [...dialog.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Delete app")!
      .click(),
  );
  await vi.waitFor(() => expect(names()).not.toContain("Reading list"));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("opens sharing from the menu with the app the list already holds", async () => {
  let getApp: ReturnType<typeof vi.spyOn> | undefined;
  const { choose } = await shown((mock) => {
    getApp = vi.spyOn(mock, "getApp");
  });
  await choose("Trip budget", "Share");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Share Trip budget"),
  );
  await act(async () => undefined);
  expect(getApp).not.toHaveBeenCalled();
});

/** The mock's list, with some apps changed as a Home could hold them. */
function listing(change: Record<string, (app: App) => App>) {
  return (mock: MockHostClient) => {
    const read = mock.listApps.bind(mock);
    vi.spyOn(mock, "listApps").mockImplementation(async () =>
      (await read()).map((app) => change[app.name]?.(app) ?? app),
    );
  };
}

it("says a shared app is shared, and keeps it under Shared", async () => {
  const { node, names, tile } = await shown(
    listing({ "Trip budget": (app) => ({ ...app, shared: true }) }),
  );
  expect(tile("Trip budget")?.querySelector(".app-tile__line")?.textContent).toContain("Shared");
  await act(async () =>
    [...node.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((option) => option.textContent === "Shared")!
      .click(),
  );
  expect(names()).toEqual(["Trip budget"]);
});

it("offers both Start and Stop for a failing server it is still trying to run", async () => {
  const { tile, menuLabels } = await shown(
    listing({
      "Inventory sync": (app) => ({
        ...app,
        state: "failed",
        server: { ...app.server!, desiredState: "running", state: "failed" },
      }),
    }),
  );
  expect(tile("Inventory sync")?.querySelector(".app-status")?.textContent).toBe("Failed");
  expect(
    tile("Inventory sync")?.querySelector('button[aria-label="Start Inventory sync"]'),
  ).not.toBeNull();
  expect(await menuLabels("Inventory sync")).toEqual([
    "Open",
    "Customize",
    "Share",
    "Start server",
    "Stop server",
    "Rename",
    "Delete",
  ]);
});

it("asks for API approval beside an app whose new version waits, and opens its settings", async () => {
  const { tile } = await shown(
    listing({
      "LinkedIn Room": (app) => ({
        ...app,
        apiGrant: { access: "read", approvedVersion: 1, stale: true },
      }),
    }),
  );
  expect(tile("Trip budget")?.querySelector('button[aria-label^="Approve API"]')).toBeNull();
  await act(async () =>
    tile("LinkedIn Room")!
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Approve API access for LinkedIn Room"]',
      )!
      .click(),
  );
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Opensteer API access",
    ),
  );
});

it("returns focus to the app's ⋯ when a dialog opened from its menu closes", async () => {
  const { node, choose } = await shown();
  await choose("Trip budget", "Delete");
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((button) => button.textContent === "Cancel")!
      .click(),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(
    node.querySelector('button[aria-label="Trip budget options"]'),
  );
});

it("sends focus to the search field when the tile that opened a dialog is gone", async () => {
  const { node, choose } = await shown(
    listing({ "Trip budget": (app) => ({ ...app, shared: true }) }),
  );
  const search = node.querySelector<HTMLInputElement>('input[aria-label="Search apps"]')!;
  const filter = (label: string) =>
    act(async () =>
      [...node.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
        .find((option) => option.textContent === label)!
        .click(),
    );
  // Under Shared, the app stops being shown while its Share dialog is open.
  await filter("Shared");
  await choose("Trip budget", "Sharing");
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  await filter("Running");
  expect(node.querySelector('button[aria-label="Trip budget options"]')).toBeNull();
  await act(async () =>
    document
      .querySelector<HTMLElement>('[role="dialog"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(search);

  // A confirmed delete takes the tile, so focus waits in the search field.
  await filter("All");
  await choose("Reading list", "Delete");
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((button) => button.textContent === "Delete app")!
      .click(),
  );
  expect(document.activeElement).toBe(search);
});

it("says a failed read of the apps in its own words, never the failure's text", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  vi.spyOn(client, "listApps").mockRejectedValueOnce(new Error("ECONNRESET /Users/person/secret"));
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <AppsPage />
      </MemoryRouter>,
    ),
  );
  await vi.waitFor(() => expect(node.querySelector('[role="alert"]')).not.toBeNull());
  expect(node.textContent).not.toContain("ECONNRESET");
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("Something went wrong.");
});
