// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { MemoryRouter } from "react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import type { App } from "@opensteer/core";
import { AppShareFor } from "./app-share.js";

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

const unavailable =
  "Sharing publishes a copy to Opensteer's cloud, which needs an Opensteer Account.";

/** Closes the dialog shown so the next one in the same test starts fresh. */
function reset() {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
}

it("never shares from this computer: without Opensteer's cloud, no app can be shared", async () => {
  for (const name of ["Trip budget", "Ferry tracker"]) {
    const { access, status } = await shown(name, (app) => ({
      ...app,
      access: { available: true, entries: [] },
    }));
    expect(access().disabled).toBe(true);
    expect(status()).toBe(unavailable);
    reset();
  }
});

it("publishes a page app to the cloud before its link is made, from the one choice", async () => {
  const { app, dialog, choose, button, status } = await shown("Trip budget", (held) => ({
    ...held,
    access: { available: false, hostedAvailable: true, entries: [] },
  }));
  expect(dialog.querySelector("h2")?.textContent).toBe("Share Trip budget");
  expect(status()).toBe("Only you can open it");
  expect(button("Copy link")?.disabled).toBe(true);
  // Nothing in the cloud yet, so nothing more to do behind ⋯.
  expect(dialog.querySelector('button[aria-label="More"]')).toBeNull();

  const deploy = vi.spyOn(client!, "deployHostedApp").mockResolvedValue(app);
  const share = vi.spyOn(client!, "shareApp").mockResolvedValue("accessId");
  await choose("Anyone with the link");
  await vi.waitFor(() => expect(share).toHaveBeenCalledWith(app.appId));
  expect(deploy).toHaveBeenCalledWith(app.appId, {});
  expect(deploy.mock.invocationCallOrder[0]).toBeLessThan(share.mock.invocationCallOrder[0]!);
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
  expect(status()).toMatch(/^Publishing… 0:0\dCancel$/u);
  expect(button("Copy link")?.disabled).toBe(false);
});

it("cancels a first publish, and says so while the cloud stops it", async () => {
  const at = new Date().toISOString();
  const publishing = await shown(
    "Ferry tracker",
    hostedServer({
      status: "draft",
      operation: { stage: "uploading", sourceVersion: 3, startedAt: at },
    }),
  );
  const cancel = vi
    .spyOn(client!, "cancelHostedApp")
    .mockImplementation(async (appId) => client!.getApp(appId));
  await act(async () => publishing.button("Cancel")!.click());
  expect(cancel).toHaveBeenCalledWith(publishing.app.appId);

  reset();
  const cancelling = await shown(
    "Ferry tracker",
    hostedServer({
      status: "draft",
      operation: { stage: "uploading", sourceVersion: 3, startedAt: at, cancelling: true },
    }),
  );
  expect(cancelling.status()).toBe("Cancelling…");
  expect(cancelling.button("Cancel")).toBeUndefined();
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
  // Visitors keep v3 until v4 answers, and the update can still be stopped.
  expect(status()).toBe("Live v3·Updating to v4…Cancel");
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
  // The app declares whether ./data lasts: Settings says so and offers no switch.
  expect(dialog.querySelector('[role="switch"]')).toBeNull();
  expect(dialog.textContent).toContain(
    "What people save in this app is cleared each time you update it. The app decides this.",
  );
  expect(dialog.textContent).toContain("Delete the cloud copy? Its links stop working.");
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
  expect(status()).toMatch(/^Only you can open it·Publishing… 0:0\dCancel$/u);
});

const day = (at: string) =>
  new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });

it("keeps a copy made private until its cleanup, and shares it again without publishing", async () => {
  const cleanupAt = new Date(Date.UTC(2026, 11, 12, 12)).toISOString();
  const { app, access, choose, status } = await shown("Ferry tracker", (held) => ({
    ...hostedServer({
      status: "unshared",
      live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
      unsharedAt: new Date().toISOString(),
      cleanupAt,
    })(held),
    shared: false,
  }));
  expect(access().textContent).toBe("Only you");
  expect(status()).toBe(`Only you can open it·Cloud copy kept until ${day(cleanupAt)}`);

  const deploy = vi.spyOn(client!, "deployHostedApp");
  const share = vi.spyOn(client!, "shareApp").mockResolvedValue("accessId");
  await choose("Anyone with the link");
  await vi.waitFor(() => expect(share).toHaveBeenCalledWith(app.appId));
  expect(deploy).not.toHaveBeenCalled();
});

it("publishes an archived copy again for its owner, with no logs to read meanwhile", async () => {
  const archivedAt = new Date(Date.UTC(2026, 10, 20, 12)).toISOString();
  const { app, dialog, button, status } = await shown("Ferry tracker", (held) => ({
    ...hostedServer({ status: "archived", archivedAt })(held),
    shared: false,
  }));
  expect(status()).toBe(`Only you can open it·Archived ${day(archivedAt)}Publish again`);
  expect(button("Copy link")?.disabled).toBe(true);

  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click(),
  );
  const items = [...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);
  expect(items).toEqual(["Settings", "Delete cloud copy"]);

  const deploy = vi.spyOn(client!, "deployHostedApp").mockResolvedValue(app);
  const share = vi.spyOn(client!, "shareApp").mockResolvedValue("accessId");
  await act(async () => button("Publish again")!.click());
  await vi.waitFor(() => expect(share).toHaveBeenCalledWith(app.appId));
  expect(deploy).toHaveBeenCalledWith(app.appId, {});
  expect(deploy.mock.invocationCallOrder[0]).toBeLessThan(share.mock.invocationCallOrder[0]!);
});

it("wakes an archived copy that is still shared on its same link", async () => {
  const archivedAt = new Date(Date.UTC(2026, 10, 20, 12)).toISOString();
  // What the Home says of an idle app: archived, nothing live, its link entry kept.
  const { app, node, dialog, access, button, status } = await shown(
    "Ferry tracker",
    hostedServer({ status: "archived", live: null, archivedAt }),
  );
  expect(access().textContent).toBe("Anyone with the link");
  expect(node.querySelector("button")?.textContent).toBe("Shared");
  expect(status()).toBe(`Link asleep since ${day(archivedAt)}Publish again`);
  expect(dialog.querySelector(".app-share__mark--live")).toBeNull();
  // Its link is still the one people have, so it can be copied.
  expect(button("Copy link")?.disabled).toBe(false);

  const deploy = vi.spyOn(client!, "deployHostedApp").mockResolvedValue(app);
  const share = vi.spyOn(client!, "shareApp");
  const unshare = vi.spyOn(client!, "unshareApp");
  await act(async () => button("Publish again")!.click());
  await vi.waitFor(() => expect(deploy).toHaveBeenCalledWith(app.appId, {}));
  // The same link wakes: no new grant, nothing revoked.
  expect(share).not.toHaveBeenCalled();
  expect(unshare).not.toHaveBeenCalled();
});

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (found) => found.textContent === label,
  );

it("gives a live page copy settings without an environment, data or logs", async () => {
  const { dialog, status } = await shown("Trip budget", (held) =>
    hostedServer({
      kind: "static",
      status: "live",
      live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
    })(held),
  );
  expect(status()).toBe("Live");
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click(),
  );
  expect(menuItem("Logs")).toBeUndefined();
  await act(async () => menuItem("Settings")!.click());
  expect(dialog.textContent).not.toContain("Environment");
  expect(dialog.textContent).not.toContain("Saved data");
  expect(dialog.textContent).toContain("Delete cloud copy");
});

it("says a server copy keeps its data when the app declares it", async () => {
  const { dialog } = await shown(
    "Ferry tracker",
    hostedServer({
      persistentData: true,
      live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
    }),
  );
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click(),
  );
  await act(async () => menuItem("Delete cloud copy")!.click());
  expect(dialog.textContent).toContain(
    "What people save in this app, like accounts and uploads, stays when you update it. The app decides this.",
  );
  expect(dialog.textContent).not.toContain("./data");
  expect(dialog.querySelector('[role="switch"]')).toBeNull();
  expect(dialog.textContent).toContain("Delete the cloud copy and everything saved in it?");
});
