// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { MemoryRouter } from "react-router";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import type { HostClient } from "@opensteer/client/host";
import type { InstalledPluginView } from "@opensteer/protocol";
import { PluginSharing } from "./plugin-sharing.js";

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

async function shown(
  name: string,
  change: (data: InstalledPluginView) => InstalledPluginView = (data) => data,
) {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  await host.load();
  await host.rpc["plugins.accounts.list"]({});
  const installed = await host.rpc["plugins.installed.list"]({});
  if (!installed.ok || !installed.data.plugins?.length) throw new Error("Missing mock plugins");
  const detail = await host.rpc["plugins.get"]({ pluginId: installed.data.plugins[0]!.id });
  if (!detail.ok) throw new Error("Missing mock plugin");
  let data = change({
    ...detail.data,
    plugin: { ...detail.data.plugin, name, version: 3, hasPage: true },
    server:
      name === "Trip budget"
        ? null
        : {
            kind: "start",
            state: "running",
            desiredState: "running",
            computerId: null,
            lastError: null,
            secretCount: 0,
          },
    share: { available: false, hostedAvailable: true, entries: [] },
  });
  const logs = vi.fn<HostClient["rpc"]["plugins.hosted.logs"]>(async ({ pluginId }) => {
    if (!data.hosted) throw new Error("No hosted copy");
    return {
      ok: true,
      data: {
        pluginId,
        deploymentId: data.hosted.deploymentId,
        truncated: false,
        logs: "Ferry tracker listening on :8080",
      },
    };
  });
  Object.defineProperty(host, "rpc", {
    value: new Proxy(host.rpc, {
      get: (rpc, name) => (name === "plugins.hosted.logs" ? logs : Reflect.get(rpc, name)),
    }),
  });
  const other = host.dispatch.bind(host);
  const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
    switch (command.type) {
      case "plugins.hosted.deploy": {
        const version = command.version ?? 3;
        data = {
          ...data,
          hosted: {
            ...hostedServer({ kind: data.server ? "server" : "static" })(data).hosted!,
            live: { sourceVersion: version, deployedAt: new Date().toISOString() },
            envKeys: [...(data.hosted?.envKeys ?? []), ...Object.keys(command.env ?? {})],
          },
        };
        return { type: command.type, version, operationId: crypto.randomUUID() };
      }
      case "plugins.hosted.cancel":
        return { type: command.type };
      case "plugins.hosted.remove":
        data = { ...privateCopy(data), hosted: null };
        return { type: command.type };
      case "plugins.share.grant":
        data = standing(data);
        return {
          type: command.type,
          pluginId: command.pluginId,
          shared: true,
          accessId: data.share!.entries[0]!.accessId,
          createdAt: new Date().toISOString(),
          expiresAt: null,
          next: "Read the plugin to see the link.",
        };
      case "plugins.share.revoke": {
        const revoked = data.share?.entries.length ?? 0;
        data = privateCopy(data);
        return { type: command.type, revoked };
      }
      default:
        return other(command);
    }
  });
  harness.client = host;
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const render = () => {
    root!.render(
      <MemoryRouter>
        <PluginSharing data={data} reload={render} />
      </MemoryRouter>,
    );
  };
  await act(async () => render());
  const section = node.querySelector<HTMLElement>('[aria-label="Sharing"]')!;
  const button = (label: string) =>
    [...section.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  const click = async (label: string) => act(async () => button(label)!.click());
  const status = () => section.querySelector(".plugin-sharing__status")?.textContent ?? "";
  const commands = () => dispatch.mock.calls.map(([command]) => command);
  return { pluginId: data.plugin.id, section, button, click, status, commands, logs };
}

const unavailable = "Sharing uses Opensteer’s cloud and requires an Opensteer Account.";

function reset() {
  act(() => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
}

function privateCopy(data: InstalledPluginView): InstalledPluginView {
  return { ...data, share: { ...data.share!, entries: [] } };
}

const standing = (data: InstalledPluginView): InstalledPluginView => ({
  ...data,
  share: {
    available: true,
    hostedAvailable: true,
    entries: [
      {
        accessId: "11111111-1111-4111-8111-111111111111",
        kind: "link",
        link: "https://example.apps.test/?opensteer-share=11111111-1111-4111-8111-111111111111.abc",
        createdAt: new Date(Date.UTC(2026, 10, 1)).toISOString(),
        grantedBy: { kind: "person" },
        lastUsedAt: null,
        expiresAt: null,
      },
    ],
  },
});

it("requires cloud availability to share both page and server plugins, and says what keeps it off", async () => {
  const cases = [
    {
      name: "Trip budget",
      hostedBlocker: "signed-out",
      words: "Sign in to your Opensteer Account to share this plugin.",
    },
    {
      name: "Ferry tracker",
      hostedBlocker: "unavailable",
      words: "Sharing isn’t available right now. Try again later.",
    },
    // A Host from before it named the reason.
    { name: "Trip budget", hostedBlocker: undefined, words: unavailable },
  ] as const;
  for (const { name, hostedBlocker, words } of cases) {
    const { button, status } = await shown(name, (data) => ({
      ...data,
      share: {
        available: true,
        hostedAvailable: false,
        ...(hostedBlocker ? { hostedBlocker } : {}),
        entries: [],
      },
    }));
    expect(button("Share with a link")?.disabled).toBe(true);
    expect(status()).toBe(words);
    reset();
  }
});

it("publishes a page plugin to the cloud before granting its link", async () => {
  const { pluginId, button, click, commands, status } = await shown("Trip budget");
  expect(status()).toBe("Only you can open it");
  expect(button("Copy link")).toBeUndefined();
  await click("Share with a link");
  expect(commands()).toEqual([
    expect.objectContaining({ type: "plugins.hosted.deploy", pluginId, version: 3 }),
    expect.objectContaining({ type: "plugins.share.grant", pluginId, kind: "link" }),
  ]);
  expect(status()).toBe("Live");
  expect(button("Copy link")?.disabled).toBe(false);
});

const hostedServer =
  (hosted: Partial<NonNullable<InstalledPluginView["hosted"]>>, version = 3) =>
  (data: InstalledPluginView): InstalledPluginView => ({
    ...standing(data),
    plugin: { ...data.plugin, version },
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
  const { button, status } = await shown(
    "Ferry tracker",
    hostedServer({
      operation: { stage: "building", sourceVersion: 3, startedAt: new Date().toISOString() },
    }),
  );
  expect(button("Stop sharing")?.disabled).toBe(false);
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
  await publishing.click("Cancel");
  expect(publishing.commands()).toEqual([
    expect.objectContaining({ type: "plugins.hosted.cancel", pluginId: publishing.pluginId }),
  ]);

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
  expect(failed.section.querySelector(".plugin-sharing__failure")?.getAttribute("title")).toContain(
    "flask",
  );
  await failed.click("Retry");
  expect(failed.commands()).toEqual([
    expect.objectContaining({
      type: "plugins.hosted.deploy",
      pluginId: failed.pluginId,
      version: 4,
    }),
  ]);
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

it("manages cloud logs, environment values, revocation and deletion on the plugin page", async () => {
  const { pluginId, section, button, click, status, commands, logs } = await shown("Ferry tracker");
  expect(status()).toBe("Only you can open it");

  await click("Share with a link");
  expect(status()).toBe("Live");
  expect(commands().map(({ type }) => type)).toEqual([
    "plugins.hosted.deploy",
    "plugins.share.grant",
  ]);
  expect(button("Copy link")?.disabled).toBe(false);
  expect(logs).not.toHaveBeenCalled();

  await click("Logs");
  expect(logs).toHaveBeenCalledWith({ pluginId });
  expect(section.querySelector("pre")?.textContent).toContain("Ferry tracker listening on :8080");
  await click("Hide logs");
  expect(section.querySelector("pre")).toBeNull();

  await click("Add");
  const name = section.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  const value = section.querySelector<HTMLInputElement>('input[aria-label="Value"]')!;
  const type = (input: HTMLInputElement, text: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  await act(async () => {
    type(name, "api_token");
    type(value, "s3cret");
  });
  await click("Save");
  expect(commands().at(-1)).toMatchObject({
    type: "plugins.hosted.deploy",
    pluginId,
    version: 3,
    env: { API_TOKEN: "s3cret" },
  });
  expect(section.textContent).toContain("API_TOKEN");
  expect(section.textContent).not.toContain("s3cret");

  await click("Stop sharing");
  expect(commands().at(-1)).toMatchObject({ type: "plugins.share.revoke", pluginId });
  expect(button("Copy link")).toBeUndefined();
  expect(status()).toBe("Only you can open it");
  expect(section.textContent).toContain(
    "What people save in this plugin is cleared each time you update it.",
  );

  await click("Delete cloud copy");
  expect(section.querySelector('[role="switch"]')).toBeNull();
  expect(section.textContent).toContain("Delete the cloud copy? Its links stop working.");
  await click("Delete");
  expect(commands().at(-1)).toMatchObject({ type: "plugins.hosted.remove", pluginId });
  expect(button("Delete cloud copy")).toBeUndefined();
});

it("blocks first sharing while a local operation could still be a private check", async () => {
  const { status, button } = await shown("Ferry tracker", (data) =>
    privateCopy(
      hostedServer({
        operation: { stage: "building", sourceVersion: 3, startedAt: new Date().toISOString() },
      })(data),
    ),
  );
  expect(status()).toMatch(/^Only you can open it·Publishing… 0:0\dCancel$/u);
  expect(button("Share with a link")?.disabled).toBe(true);
});

const day = (at: string) =>
  new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });

it("keeps a private copy until its cleanup and shares it again without deploying", async () => {
  const cleanupAt = new Date(Date.UTC(2026, 11, 12, 12)).toISOString();
  const { pluginId, click, commands, status } = await shown("Ferry tracker", (data) =>
    privateCopy(
      hostedServer({
        status: "unshared",
        live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
        unsharedAt: new Date().toISOString(),
        cleanupAt,
      })(data),
    ),
  );
  expect(status()).toBe(`Only you can open it·Cloud copy kept until ${day(cleanupAt)}`);
  await click("Share with a link");
  expect(commands()).toEqual([
    expect.objectContaining({ type: "plugins.share.grant", pluginId, kind: "link" }),
  ]);
});

it("republishes an archived private copy without changing its audience", async () => {
  const archivedAt = new Date(Date.UTC(2026, 10, 20, 12)).toISOString();
  const { pluginId, button, click, commands, status } = await shown("Ferry tracker", (data) =>
    privateCopy(hostedServer({ status: "archived", archivedAt })(data)),
  );
  expect(status()).toBe(`Only you can open it·Archived ${day(archivedAt)}Publish again`);
  expect(button("Copy link")).toBeUndefined();
  expect(button("Logs")).toBeUndefined();
  expect(button("Delete cloud copy")).toBeDefined();
  await click("Publish again");
  expect(commands()).toEqual([
    expect.objectContaining({ type: "plugins.hosted.deploy", pluginId, version: 3 }),
  ]);
});

it("wakes a shared archived copy on its existing link", async () => {
  const archivedAt = new Date(Date.UTC(2026, 10, 20, 12)).toISOString();
  const { pluginId, button, click, commands, status } = await shown(
    "Ferry tracker",
    hostedServer({ status: "archived", live: null, archivedAt }),
  );
  expect(status()).toBe(`Link asleep since ${day(archivedAt)}Publish again`);
  expect(button("Copy link")?.disabled).toBe(false);
  await click("Publish again");
  expect(commands()).toEqual([
    expect.objectContaining({ type: "plugins.hosted.deploy", pluginId, version: 3 }),
  ]);
});

it("shows settings for a static hosted copy with no server environment, volume, or logs", async () => {
  const { section, button, status } = await shown(
    "Trip budget",
    hostedServer({
      kind: "static",
      status: "live",
      live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
    }),
  );
  expect(status()).toBe("Live");
  expect(button("Logs")).toBeUndefined();
  expect(section.textContent).not.toContain("Environment");
  expect(section.textContent).not.toContain("Saved data");
  expect(section.textContent).toContain("Delete cloud copy");
});

it("shows the server's persisted data and warns that deleting the hosted copy removes it", async () => {
  const { section, click } = await shown(
    "Ferry tracker",
    hostedServer({
      persistentData: true,
      live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
    }),
  );
  await click("Delete cloud copy");
  expect(section.textContent).toContain(
    "What people save in this plugin, like accounts and uploads, stays when you update it.",
  );
  expect(section.textContent).not.toContain("./data");
  expect(section.querySelector('[role="switch"]')).toBeNull();
  expect(section.textContent).toContain("Delete the cloud copy and everything saved in it?");
});

it("tests privately and promotes the tested image through the same share action", async () => {
  const operationId = crypto.randomUUID();
  const initial = await shown("Server", (data) =>
    privateCopy(hostedServer({ kind: "server" })(data)),
  );
  await initial.click("Test v3 privately");
  expect(initial.commands()).toEqual([
    expect.objectContaining({
      type: "plugins.hosted.deploy",
      version: 3,
      previewOnly: "test -w ./data",
    }),
  ]);
  const ready = await shown("Server", (data) =>
    privateCopy(
      hostedServer({
        kind: "server",
        releases: {
          current: null,
          previous: null,
          hasVolume: false,
          preview: { state: "verified", sourceVersion: 3, operationId },
        },
      })(data),
    ),
  );
  expect(ready.section.textContent).toContain("v3 passed its private check");
  await ready.click("Share with a link");
  expect(ready.commands()).toEqual([
    expect.objectContaining({
      type: "plugins.hosted.deploy",
      version: 3,
      fromPreview: operationId,
    }),
    expect.objectContaining({ type: "plugins.share.grant" }),
  ]);
});

it("publishes privately and shares the selected cloud copy without pushing another version", async () => {
  const { commands, button, click } = await shown("Trip budget");
  await click("Publish v3 privately");
  expect(commands().map((c) => c.type)).toEqual(["plugins.hosted.deploy"]);
  expect(button("Copy link")).toBeUndefined();
  await click("Share with a link");
  expect(commands().map((c) => c.type)).toEqual(["plugins.hosted.deploy", "plugins.share.grant"]);
});

it("warns about a detached disk and rolls back the exact prior release only after confirmation", async () => {
  const current = {
    id: "hdp_11111111-1111-4111-8111-111111111111",
    sourceVersion: 3,
    kind: "static" as const,
    sourceSha256: "a".repeat(64),
    persistentData: false,
  };
  const previous = {
    ...current,
    id: "hdp_22222222-2222-4222-8222-222222222222",
    kind: "server" as const,
    sourceVersion: 2,
    persistentData: true,
  };
  const { commands, click, section } = await shown(
    "Trip budget",
    hostedServer({
      kind: "static",
      live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
      releases: { current, previous, hasVolume: true },
    }),
  );
  expect(section.textContent).toContain("saved disk is detached");
  await click("Delete cloud copy");
  expect(section.textContent).toContain("everything saved");
  await click("Cancel");
  await click("Roll back to v2");
  expect(commands()).toEqual([]);
  await click("Confirm rollback");
  expect(commands()).toEqual([
    expect.objectContaining({
      type: "plugins.hosted.deploy",
      version: 2,
      reuse: { id: previous.id, expectedCurrentId: current.id },
    }),
  ]);
});
