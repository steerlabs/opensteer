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
    plugin: {
      ...detail.data.plugin,
      name,
      version: 3,
      hasPage: true,
      server:
        name === "Trip budget"
          ? null
          : {
              kind: "start",
              app: null,
              platforms: null,
              multiple: false,
              installations: [],
              secretCount: 0,
            },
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
            ...hostedServer({ kind: data.plugin.server ? "server" : "static" })(data).hosted!,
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
        // Sharing is one step: the Home publishes an app with no cloud copy first.
        data = standing(
          data.hosted?.live
            ? data
            : hostedServer({
                kind: data.plugin.server ? "server" : "static",
                live: { sourceVersion: 3, deployedAt: new Date().toISOString() },
              })(data),
        );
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
  /** One of the two audiences, by its name. */
  const option = (label: string) =>
    [...section.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (b) => b.querySelector(".picker__label")?.textContent === label,
    )!;
  const choose = async (label: string) => act(async () => option(label).click());
  const status = () => section.querySelector(".app-share__status")?.textContent ?? "";
  const commands = () => dispatch.mock.calls.map(([command]) => command);
  return {
    pluginId: data.plugin.id,
    section,
    button,
    click,
    option,
    choose,
    status,
    commands,
    logs,
  };
}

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

const at = new Date().toISOString();
const live = { sourceVersion: 3, deployedAt: at };

it("offers the link only where it can be shared, and says what keeps it off", async () => {
  const cases = [
    { hostedBlocker: "signed-out", words: "Sign in to share" },
    { hostedBlocker: "unavailable", words: "Not available right now" },
    // A Home from before it named the reason.
    { hostedBlocker: undefined, words: "Not available right now" },
  ] as const;
  for (const { hostedBlocker, words } of cases) {
    const { option, choose, commands, button } = await shown("Trip budget", (data) => ({
      ...data,
      share: {
        available: true,
        hostedAvailable: false,
        ...(hostedBlocker ? { hostedBlocker } : {}),
        entries: [],
      },
    }));
    const link = option("Anyone with the link");
    expect(link.getAttribute("aria-disabled")).toBe("true");
    expect(link.textContent).toContain(words);
    await choose("Anyone with the link");
    expect(commands()).toEqual([]);
    expect(button("Copy link")?.disabled).toBe(true);
    reset();
  }
});

it("shares in one step, and the link is ready to copy", async () => {
  const { pluginId, option, choose, button, commands, status } = await shown("Trip budget");
  expect(option("Only you").getAttribute("aria-checked")).toBe("true");
  expect(status()).toBe("");
  expect(button("Copy link")?.disabled).toBe(true);
  await choose("Anyone with the link");
  expect(commands()).toEqual([
    expect.objectContaining({ type: "plugins.share.grant", pluginId, kind: "link" }),
  ]);
  expect(option("Anyone with the link").getAttribute("aria-checked")).toBe("true");
  expect(status()).toBe("Live");
  expect(button("Copy link")?.disabled).toBe(false);
});

it("stops sharing with Only you", async () => {
  const { pluginId, choose, option, button, commands, status } = await shown(
    "Ferry tracker",
    hostedServer({ live }),
  );
  await choose("Only you");
  expect(commands()).toEqual([expect.objectContaining({ type: "plugins.share.revoke", pluginId })]);
  expect(option("Only you").getAttribute("aria-checked")).toBe("true");
  expect(status()).toBe("");
  expect(button("Copy link")?.disabled).toBe(true);
});

it("says the link is on its way while a server's first version starts, and lets it be copied", async () => {
  const { button, status } = await shown(
    "Ferry tracker",
    hostedServer({ operation: { stage: "building", sourceVersion: 3, startedAt: at } }),
  );
  expect(status()).toBe("Getting your link ready…");
  expect(button("Copy link")?.disabled).toBe(false);
});

it.each([4, 2])(
  "keeps the link usable before active version %i starts publishing",
  async (version) => {
    const { button, commands, section, status } = await shown(
      "Trip budget",
      hostedServer({ kind: "static", status: "live", live }, version),
    );
    expect(status()).toBe("The link shows a different version");
    expect(section.querySelector(".app-share__status .spinner")).toBeNull();
    expect(button("Copy link")?.disabled).toBe(false);
    expect(commands()).toEqual([]);
  },
);

it("ignores a past failure while a different version waits to publish", async () => {
  const { status } = await shown(
    "Ferry tracker",
    hostedServer(
      { live, failure: { stage: "building", sourceVersion: 4, message: "Build failed", at } },
      5,
    ),
  );
  expect(status()).toBe("The link shows a different version");
});

it("keeps the current link live during a private preview", async () => {
  const { status } = await shown(
    "Ferry tracker",
    hostedServer({
      live,
      operation: { stage: "checking", sourceVersion: 4, startedAt: at },
      releases: {
        current: null,
        previous: null,
        hasVolume: false,
        preview: { operationId: crypto.randomUUID(), sourceVersion: 4, state: "checking" },
      },
    }),
  );
  expect(status()).toBe("Live");
});

it("keeps the link live while the latest version publishes", async () => {
  const { status } = await shown(
    "Ferry tracker",
    hostedServer({ live, operation: { stage: "checking", sourceVersion: 4, startedAt: at } }, 4),
  );
  expect(status()).toBe("Updating to the latest version…");
});

it("names a version that didn't publish, with Try again and Fix", async () => {
  const failed = await shown(
    "Ferry tracker",
    hostedServer(
      {
        live,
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
  expect(failed.status()).toBe("Version 4 didn't publishTry againFix");
  await failed.click("Try again");
  expect(failed.commands()).toEqual([
    expect.objectContaining({
      type: "plugins.hosted.deploy",
      pluginId: failed.pluginId,
      version: 4,
    }),
  ]);

  reset();
  const first = await shown(
    "Ferry tracker",
    hostedServer({
      failure: { stage: "building", sourceVersion: 3, message: "No matching distribution", at },
    }),
  );
  expect(first.status()).toBe("Didn't publishTry againFix");

  // Made current again, the live version is what the link follows: version 4's failure is past.
  reset();
  const rolledBack = await shown(
    "Ferry tracker",
    hostedServer({
      live,
      failure: { stage: "checking", sourceVersion: 4, message: "No module named 'flask'", at },
    }),
  );
  expect(rolledBack.status()).toBe("Live");
});

it("manages a server's cloud copy: logs, environment, restart and deletion", async () => {
  const current = {
    id: "hdp_11111111-1111-4111-8111-111111111111",
    sourceVersion: 3,
    kind: "server" as const,
    sourceSha256: "a".repeat(64),
    persistentData: false,
  };
  const { pluginId, section, button, click, commands, logs } = await shown(
    "Ferry tracker",
    hostedServer({
      kind: "server",
      live,
      releases: { current, previous: null, hasVolume: false },
    }),
  );
  expect(logs).not.toHaveBeenCalled();
  await click("Logs");
  expect(logs).toHaveBeenCalledWith({ pluginId });
  expect(section.querySelector("pre")?.textContent).toContain("Ferry tracker listening on :8080");
  await click("Logs");
  expect(section.querySelector("pre")).toBeNull();

  await click("Restart");
  expect(commands().at(-1)).toMatchObject({
    type: "plugins.hosted.deploy",
    pluginId,
    version: 3,
    reuse: { id: current.id, expectedCurrentId: current.id },
  });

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
  expect(section.textContent).toContain("An update can clear files saved on this cloud server.");

  await click("Delete cloud copy");
  expect(section.textContent).toContain("Delete the cloud copy? Its links stop working.");
  await click("Delete");
  expect(commands().at(-1)).toMatchObject({ type: "plugins.hosted.remove", pluginId });
  expect(button("Delete cloud copy")).toBeUndefined();
});

it("shows a static copy without a server's environment, saved data, restart or logs", async () => {
  const { section, button, status } = await shown(
    "Trip budget",
    hostedServer({ kind: "static", status: "live", live }),
  );
  expect(status()).toBe("Live");
  expect(button("Logs")).toBeUndefined();
  expect(button("Restart")).toBeUndefined();
  expect(section.textContent).not.toContain("Environment");
  expect(section.textContent).not.toContain("Saved data");
  expect(section.textContent).toContain("Delete cloud copy");
});

it("warns that deleting a server with saved data removes it", async () => {
  const { section, click } = await shown(
    "Ferry tracker",
    hostedServer({ persistentData: true, live }),
  );
  expect(section.textContent).toContain(
    "Only files in the cloud server’s ./data folder use persistent storage.",
  );
  await click("Delete cloud copy");
  expect(section.textContent).toContain("Delete the cloud copy and everything saved in it?");
});

it("warns about temporary files even when a saved disk is detached", async () => {
  const { section } = await shown(
    "Ferry tracker",
    hostedServer({ live, releases: { current: null, previous: null, hasVolume: true } }),
  );
  expect(section.textContent).toContain("saved disk is detached");
  expect(section.textContent).toContain("can clear files saved on this cloud server");
});

it("shares an archived copy again in the one step, waking it on the Home", async () => {
  const archivedAt = new Date(Date.UTC(2026, 10, 20, 12)).toISOString();
  const { pluginId, button, choose, commands } = await shown("Ferry tracker", (data) =>
    privateCopy(hostedServer({ status: "archived", archivedAt })(data)),
  );
  expect(button("Logs")).toBeUndefined();
  expect(button("Delete cloud copy")).toBeDefined();
  await choose("Anyone with the link");
  expect(commands()).toEqual([
    expect.objectContaining({ type: "plugins.share.grant", pluginId, kind: "link" }),
  ]);
});
