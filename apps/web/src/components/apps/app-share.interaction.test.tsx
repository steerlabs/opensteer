// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { MemoryRouter } from "react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import type { App } from "@opensteer/core";
import { AppShareFor } from "./app-share.js";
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

async function shown(name: string, change?: (app: App) => App) {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const app = (await client.listApps()).find((held) => held.name === name)!;
  if (change) {
    const read = client.getApp.bind(client);
    vi.spyOn(client, "getApp").mockImplementation(async (appId) => change(await read(appId)));
  }
  harness.client = client;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <AppShareFor appId={app.appId} hostClient={client!} />
      </MemoryRouter>,
    ),
  );
  const opener = await vi.waitFor(() => {
    const found = node.querySelector<HTMLButtonElement>("button");
    expect(found).not.toBeNull();
    return found!;
  });
  await act(async () => opener.click());
  const dialog = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(found).not.toBeNull();
    return found!;
  });
  const access = () =>
    dialog.querySelector<HTMLButtonElement>('button[aria-label^="Who can open"]')!;
  /** Picks who can open the app from the access menu. */
  const choose = async (label: "Only you" | "Anyone with the link") => {
    await act(async () => access().click());
    const row = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(
      (item) => item.textContent === label,
    )!;
    await act(async () => row.click());
  };
  const button = (label: string) =>
    [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  const status = () => dialog.querySelector(".app-share__status")?.textContent ?? "";
  return { app, node, dialog, access, choose, button, status };
}

it("shares a page app with anyone who has the link, copies the link, and makes it private again", async () => {
  const { app, node, dialog, access, choose, button, status } = await shown("Trip budget");
  expect(dialog.querySelector("h2")?.textContent).toBe("Share Trip budget");
  expect(access().textContent).toBe("Only you");
  expect(status()).toBe("Only you can open it");
  expect(button("Copy link")?.disabled).toBe(true);
  // A page app has no cloud copy, so nothing more to do behind ⋯.
  expect(dialog.querySelector('button[aria-label="More"]')).toBeNull();

  await choose("Anyone with the link");
  await vi.waitFor(() => expect(access().textContent).toBe("Anyone with the link"));
  expect(status()).toBe("Anyone with the link can open it");
  expect((await client!.getApp(app.appId)).shared).toBe(true);
  // The opener says it is shared.
  expect(node.querySelector("button")?.textContent).toBe("Shared");

  // Copy puts the link on the clipboard.
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await act(async () => button("Copy link")!.click());
  expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/.*\?opensteer-share=/u));
  await vi.waitFor(() => expect(button("Copied")).toBeDefined());

  // Only you: every link ends.
  await choose("Only you");
  await vi.waitFor(() => expect(access().textContent).toBe("Only you"));
  expect((await client!.getApp(app.appId)).shared).toBe(false);
  expect(node.querySelector("button")?.textContent).toBe("Share");
});

it("keeps a server app closed to visitors when cloud hosting is unavailable, with one sentence why", async () => {
  const { access, status } = await shown("Ferry tracker");
  expect(access().disabled).toBe(true);
  expect(status()).toBe(
    "Only page apps can be shared for now: this app runs a server on your computer.",
  );
});

it("says so when no one else can reach this Home", async () => {
  const { access, status } = await shown("Reading list", (app) => ({
    ...app,
    access: { available: false, entries: [] },
  }));
  expect(access().disabled).toBe(true);
  expect(status()).toBe("Other people can't reach this Home, so its apps can't be shared.");
});

const standing = (app: App, count = 1): App => ({
  ...app,
  shared: true,
  access: {
    available: true,
    entries: Array.from({ length: count }, (_, index) => ({
      accessId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
      kind: "link" as const,
      link: `https://example.apps.test/?opensteer-share=11111111-1111-4111-8111-${String(index).padStart(12, "0")}.abc`,
      createdAt: new Date(Date.UTC(2026, 10, 1)).toISOString(),
      grantedBy: { kind: index ? ("person" as const) : ("your-own-agent" as const) },
      lastUsedAt: index ? null : new Date(Date.UTC(2026, 10, 2)).toISOString(),
      expiresAt: null,
    })),
  },
});

const hostedServer =
  (hosted: Partial<NonNullable<App["hosted"]>>, version = 3) =>
  (app: App): App => ({
    ...standing(app),
    version,
    access: { ...standing(app).access!, hostedAvailable: true },
    hosted: {
      deploymentId: "had_11111111-1111-4111-8111-111111111111",
      url: "https://k3x9q2.apps.example.test",
      live: null,
      operation: null,
      failure: null,
      persistentData: false,
      envKeys: [],
      updatedAt: new Date().toISOString(),
      ...hosted,
    },
  });

it("shows a first publish in progress, with the link already copyable for visitors who see Starting", async () => {
  const { access, button, status } = await shown(
    "Ferry tracker",
    hostedServer({
      operation: { stage: "building", sourceVersion: 3, startedAt: new Date().toISOString() },
    }),
  );
  expect(access().textContent).toBe("Anyone with the link");
  expect(status()).toMatch(/^Publishing… 0:0\d$/u);
  expect(button("Copy link")?.disabled).toBe(false);
});

it("says a live copy is live", async () => {
  const { button, status } = await shown(
    "Ferry tracker",
    hostedServer({ live: { sourceVersion: 3, deployedAt: new Date().toISOString() } }),
  );
  expect(status()).toBe("Live");
  expect(button("Copy link")?.disabled).toBe(false);
});

it("offers the newer version on this computer", async () => {
  const { status } = await shown(
    "Ferry tracker",
    hostedServer({ live: { sourceVersion: 3, deployedAt: new Date().toISOString() } }, 4),
  );
  expect(status()).toBe("LiveUpdate to v4");
});

it("keeps saying Live while an update runs", async () => {
  const at = new Date().toISOString();
  const { button, status } = await shown(
    "Ferry tracker",
    hostedServer(
      {
        live: { sourceVersion: 3, deployedAt: at },
        operation: { stage: "checking", sourceVersion: 4, startedAt: at },
      },
      4,
    ),
  );
  expect(status()).toBe("Live·Updating to v4…");
  expect(button("Copy link")?.disabled).toBe(false);
});

it("keeps saying Live after an update failed, with Retry and Fix", async () => {
  const at = new Date().toISOString();
  const failed = await shown(
    "Ferry tracker",
    hostedServer(
      {
        live: { sourceVersion: 3, deployedAt: at },
        failure: {
          stage: "checking",
          sourceVersion: 4,
          message: "ModuleNotFoundError: No module named 'flask'",
          at,
        },
      },
      4,
    ),
  );
  expect(failed.status()).toBe("Live·v4 failedRetryFix");
  expect(failed.dialog.querySelector(".app-share__failure")?.getAttribute("title")).toContain(
    "flask",
  );
  const deploy = vi.spyOn(client!, "deployHostedApp");
  await act(async () => failed.button("Retry")!.click());
  expect(deploy).toHaveBeenCalledWith(failed.app.appId, {});
});

it("says why a first publish failed, by its stage", async () => {
  const { status, button } = await shown(
    "Ferry tracker",
    hostedServer({
      failure: {
        stage: "building",
        sourceVersion: 3,
        message: "ERROR: No matching distribution found for torch",
        at: new Date().toISOString(),
      },
    }),
  );
  expect(status()).toBe("Build failedRetryFix");
  expect(button("Copy link")?.disabled).toBe(true);
});

it("reads no app again for its share control on the Apps page: the rows already hold it", async () => {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  harness.client = client;
  const getApp = vi.spyOn(client, "getApp");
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
  await vi.waitFor(() => expect(node.textContent).toContain("Ferry tracker"));
  expect(node.querySelectorAll('button[aria-label^="Share "]').length).toBeGreaterThanOrEqual(3);
  // Every effect the rows' controls run has run: a read of the app would have been asked by now.
  await act(async () => undefined);
  expect(getApp).not.toHaveBeenCalled();
});

it("puts a server app in the cloud from the one choice, then shows its logs, settings and deletes it", async () => {
  const { app, dialog, access, choose, button, status } = await shown("Ferry tracker", (held) => ({
    ...held,
    access: {
      available: Boolean(held.hosted),
      hostedAvailable: true,
      entries: held.access?.entries ?? [],
    },
  }));
  expect(status()).toBe("Only you can open it");

  // One choice deploys the cloud copy and makes the link.
  const deploy = vi.spyOn(client!, "deployHostedApp");
  await choose("Anyone with the link");
  await vi.waitFor(() => expect(status()).toBe("Live"));
  expect(deploy).toHaveBeenCalledTimes(1);
  expect(access().textContent).toBe("Anyone with the link");
  expect(button("Copy link")?.disabled).toBe(false);
  expect((await client!.getApp(app.appId)).hosted?.live).not.toBeNull();

  const more = () => dialog.querySelector<HTMLButtonElement>('button[aria-label="More"]')!;
  const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => item.textContent === label,
    )!;

  // Logs open in place, and Back returns.
  await act(async () => more().click());
  await act(async () => menuItem("Logs").click());
  await vi.waitFor(() =>
    expect(dialog.querySelector("pre")?.textContent).toContain("Ferry tracker listening on :8080"),
  );
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click(),
  );

  // Settings: an environment change is a patch on the live build.
  await act(async () => more().click());
  await act(async () => menuItem("Settings").click());
  await act(async () => button("Add")!.click());
  const name = dialog.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  const value = dialog.querySelector<HTMLInputElement>('input[aria-label="Value"]')!;
  const type = (input: HTMLInputElement, text: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  await act(async () => {
    type(name, "api_token");
    type(value, "s3cret");
  });
  await act(async () => button("Save")!.click());
  expect(deploy).toHaveBeenLastCalledWith(app.appId, { env: { API_TOKEN: "s3cret" } });
  await vi.waitFor(() => expect(dialog.textContent).toContain("API_TOKEN"));

  // Deleting from the ⋯ menu opens confirmation immediately, then removes the cloud copy and links.
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click(),
  );
  await act(async () => more().click());
  await act(async () => menuItem("Delete cloud copy").click());
  expect(dialog.textContent).toContain("Delete the cloud copy and its ./data?");
  await act(async () => button("Delete")!.click());
  await vi.waitFor(async () => expect((await client!.getApp(app.appId)).hosted).toBeNull());
  await vi.waitFor(() =>
    expect(dialog.querySelector("h2")?.textContent).toBe("Share Ferry tracker"),
  );
});

it("still shows an in-progress publish or failure when access is set back to Only you", async () => {
  const { status } = await shown("Ferry tracker", (app) => ({
    ...hostedServer({
      operation: { stage: "building", sourceVersion: 3, startedAt: new Date().toISOString() },
    })(app),
    shared: false,
  }));
  expect(status()).toMatch(/^Only you can open it·Publishing… 0:0\d$/u);
});
