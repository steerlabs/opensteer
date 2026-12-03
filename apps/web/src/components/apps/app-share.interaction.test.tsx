// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { MemoryRouter } from "react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import type { App } from "@opensteer/core";
import { AppShareFor, AppSharePanel } from "./app-share.js";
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
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root!.render(<AppShareFor appId={app.appId} hostClient={client!} />));
  const button = await vi.waitFor(() => {
    const found = node.querySelector<HTMLButtonElement>("button");
    expect(found).not.toBeNull();
    return found!;
  });
  await act(async () => button.click());
  const dialog = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(found).not.toBeNull();
    return found!;
  });
  const option = (label: string) =>
    [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (radio) => radio.textContent === label,
    )!;
  return { app, node, dialog, option };
}

it("shares a page app with anyone who has the link, shows the link to copy, and makes it private again", async () => {
  const { app, node, dialog, option } = await shown("Trip budget");
  expect(dialog.querySelector("h2")?.textContent).toBe("Share Trip budget");
  expect(option("Only you").getAttribute("aria-checked")).toBe("true");
  expect(option("Anyone with the link").getAttribute("aria-disabled")).toBe("false");
  expect(dialog.querySelector("code")).toBeNull();

  await act(async () => option("Anyone with the link").click());
  const link = await vi.waitFor(() => {
    const code = dialog.querySelector("code");
    expect(code?.textContent).toMatch(/^https:\/\/.*\?opensteer-share=/u);
    return code!.textContent!;
  });
  expect(option("Anyone with the link").getAttribute("aria-checked")).toBe("true");
  expect((await client!.getApp(app.appId)).shared).toBe(true);
  expect(dialog.textContent).toContain("without an Opensteer account");
  // When it was turned on, by whom, and whether anyone has opened it.
  expect(dialog.textContent).toMatch(/Turned on .+ by you\. Not opened yet\./u);
  // The opener says it is shared.
  expect(node.querySelector("button")?.textContent).toBe("Shared");

  // Copy puts the link on the clipboard.
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const copy = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
  await act(async () => copy.click());
  expect(writeText).toHaveBeenCalledWith(link);
  await vi.waitFor(() =>
    expect([...dialog.querySelectorAll("button")].some((b) => b.textContent === "Copied")).toBe(
      true,
    ),
  );

  // Only you: every link ends, and the link is gone from the control.
  await act(async () => option("Only you").click());
  await vi.waitFor(() => expect(option("Only you").getAttribute("aria-checked")).toBe("true"));
  expect(dialog.querySelector("code")).toBeNull();
  expect((await client!.getApp(app.appId)).shared).toBe(false);
  expect(node.querySelector("button")?.textContent).toBe("Share");
});

it("keeps a server app closed to visitors, with one sentence why", async () => {
  const { dialog, option } = await shown("Ferry tracker");
  expect(option("Anyone with the link").getAttribute("aria-disabled")).toBe("true");
  expect(dialog.textContent).toContain(
    "Only page apps can be shared for now: this app runs a server on your computer.",
  );
  await act(async () => option("Anyone with the link").click());
  expect(option("Only you").getAttribute("aria-checked")).toBe("true");
});

it("says so when no one else can reach this Home", async () => {
  const { dialog, option } = await shown("Reading list", (app) => ({
    ...app,
    access: { available: false, entries: [] },
  }));
  expect(option("Anyone with the link").getAttribute("aria-disabled")).toBe("true");
  expect(dialog.textContent).toContain(
    "Other people can't reach this Home, so its apps can't be shared.",
  );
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

it("says who turned a link on and when it was last opened, and how many other links exist", async () => {
  const { dialog } = await shown("Reading list", (app) => standing(app, 3));
  expect(dialog.textContent).toMatch(/Turned on .+ by an agent\. Last opened .+\./u);
  expect(dialog.textContent).toContain("2 other links also open this app.");
  expect(dialog.querySelectorAll("code")).toHaveLength(1);
});

it("shows a server app only why it cannot be shared, never a link beside it", async () => {
  // The review's probe: a page shared, then republished as a server (whose publish ends its links;
  // here a list still holding one, as a stale read would).
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const server = (await client.listApps()).find((app) => app.server !== null)!;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(<AppSharePanel app={standing(server)} hostClient={client!} />),
  );
  expect(node.textContent).toContain("Only page apps can be shared for now");
  expect(node.textContent).not.toContain("Anyone who has this link");
  expect(node.querySelector("code")).toBeNull();
  expect(
    [...node.querySelectorAll('[role="radio"]')]
      .find((radio) => radio.textContent === "Only you")
      ?.getAttribute("aria-checked"),
  ).toBe("true");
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

it("hosts a server app in the cloud, shares its link, views logs, and removes it from the cloud", async () => {
  const { app, dialog, option } = await shown("Ferry tracker", (held) => ({
    ...held,
    access: {
      available: Boolean(held.hosted),
      hostedAvailable: true,
      entries: held.access?.entries ?? [],
    },
  }));
  expect(dialog.textContent).toContain("Host an isolated copy in Opensteer’s cloud");
  const hostAndShare = [...dialog.querySelectorAll("button")].find(
    (b) => b.textContent === "Host in cloud & share",
  )!;
  expect(hostAndShare).toBeDefined();

  await act(async () => hostAndShare.click());
  const link = await vi.waitFor(() => {
    const code = dialog.querySelector("code");
    expect(code?.textContent).toMatch(/^https:\/\/.*\?opensteer-share=/u);
    return code!.textContent!;
  });
  expect(link).toContain("opensteer-share=");
  expect(option("Anyone with the link").getAttribute("aria-checked")).toBe("true");
  expect((await client!.getApp(app.appId)).hosted?.state).toBe("running");

  const logsBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Logs")!;
  await act(async () => logsBtn.click());
  await vi.waitFor(() =>
    expect(dialog.querySelector("pre")?.textContent).toContain("Ferry tracker listening on :8080"),
  );

  const removeBtn = [...dialog.querySelectorAll("button")].find(
    (b) => b.textContent === "Remove cloud",
  )!;
  await act(async () => removeBtn.click());
  await vi.waitFor(() => expect(dialog.querySelector("code")).toBeNull());
  expect((await client!.getApp(app.appId)).hosted).toBeNull();
});
