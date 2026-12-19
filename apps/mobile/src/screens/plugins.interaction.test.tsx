// @vitest-environment happy-dom
import { act } from "react";
import { IphoneAppsProvider } from "../iphone-apps/context.js";
import { IphoneAppsController } from "../iphone-apps/controller.js";
import { createFakeIphoneApps } from "../iphone-apps/fake-bridge.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceIdSchema } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import { HostClientRequestError, type HostClient } from "@opensteer/client/host";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";

/*
 * The phone's Plugins screens reach the background controls a person needs,
 * over the mock Host: endpoints existed for these while no screen offered them.
 *
 * What can go wrong:
 * - a manual webhook setup shows its instructions but has nothing to finish
 *   it with, or a setup that asks for nothing has no "Done";
 * - a saved account outlives every plugin that used it with nowhere to remove it;
 * - a live workflow run that isn't among the first rows has no Stop;
 * - an app built into Opensteer, such as iMessage, can't be found in the
 *   catalog, which says nothing matches;
 * - the Host lists plugins by name, so one that needs the person sits wherever
 *   its name falls unless the screen itself puts it first.
 */

const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  pages: [] as NativeSettingsPageProps[],
  navigate: vi.fn(),
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Platform: { OS: "ios" } }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate, setOptions: vi.fn(), goBack: () => undefined }),
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => null,
}));
const mobile = vi.hoisted(() => ({
  // One object, as the real context gives: a new one each render re-runs every read.
  client: { getSnapshot: () => ({ selection: { hostClient: state.host } }) },
}));
vi.mock("../ui/mobile-client-context.js", () => ({ useMobileClient: () => mobile.client }));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
}));
vi.mock("./confirm.js", () => ({
  confirmDestructive: (input: { readonly onConfirm: () => void }) => input.onConfirm(),
}));
vi.mock("../thread/app-frame.js", () => ({ AppFrame: () => null }));
vi.mock("../thread/conversation-links.js", () => ({
  ConversationLinksProvider: (props: { children?: unknown }) => props.children,
}));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.pages.push(props);
    return null;
  },
}));
const { PluginDetailScreen } = await import("./plugin-detail.js");
const { DeviceDataToolsScreen } = await import("./device-data-tools.js");
const { PluginAccountsScreen } = await import("./plugin-accounts.js");
const { PluginCatalogScreen, PluginsScreen } = await import("./plugins.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  state.pages = [];
  state.host = null;
  state.navigate.mockClear();
});

async function host(accessRulesAvailable = false) {
  client = new MockHostClient({ latencyMs: 0, accessRulesAvailable });
  await client.load();
  // The mock engine takes a moment to start on its first read, as the real one does.
  await client.rpc["plugins.accounts.list"]({});
  state.host = client;
  return client;
}
async function render(element: React.ReactElement) {
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(element));
}
/** The latest render of the main page, or of the sheet titled `sheet`. */
function page(sheet?: string) {
  const found = state.pages.findLast((props) =>
    sheet ? props.sheet?.title === sheet : !props.sheet,
  );
  if (!found) throw new Error(`No page${sheet ? ` ${sheet}` : ""}`);
  return found;
}
const rows = (props: NativeSettingsPageProps) => props.sections.flatMap((section) => section.rows);
function row(props: NativeSettingsPageProps, test: (row: NativeSettingsRow) => boolean) {
  return rows(props).find(test);
}
async function until(condition: () => boolean, what: string) {
  await vi.waitFor(
    async () => {
      await act(async () => undefined);
      if (!condition()) throw new Error(`${what} never happened`);
    },
    { timeout: 4_000 },
  );
}
const has = (sheet: string | undefined, label: string) => {
  try {
    return rows(page(sheet)).some((candidate) => candidate.label === label);
  } catch {
    return false;
  }
};
async function press(sheet: string | undefined, label: string) {
  const found = row(page(sheet), (candidate) => candidate.label === label);
  if (found?.kind !== "button" && found?.kind !== "primary" && found?.kind !== "choice")
    throw new Error(`No button ${label}`);
  if (found.disabled) throw new Error(`${label} is disabled`);
  await act(async () => found.onPress());
}
async function enter(sheet: string, label: string, value: string) {
  const found = row(page(sheet), (candidate) => candidate.label === label);
  if (found?.kind !== "input") throw new Error(`No field ${label}`);
  await act(async () => found.onChange(value));
}
async function webhookStep(pluginId: string, webhookId: string) {
  const setup = await client!.rpc["plugins.webhook.setup.get"]({ pluginId, webhookId });
  if (!setup.ok) throw new Error("setup read failed");
  return setup.data.step;
}
const detail = (pluginId: string) => (
  <PluginDetailScreen route={{ params: { deploymentId: "dep_fixture", pluginId } } as never} />
);

it("says on a plugin's page which Mac keeps it off in macOS, and where to turn it on", async () => {
  const client = await host(true);
  const [studio, air] = (await client.getAccess()).devices;
  const machine = client.getSnapshot().machines.find(({ id }) => id === air!.deviceId)!;
  Object.assign(machine, { facts: { permissions: { calendars: "denied" } } });
  await render(detail("apple-calendar"));
  await until(() => has(undefined, air!.name), "the plugin's devices loaded");
  const source = (label: string) => row(page(), (candidate) => candidate.label === label);
  expect(source(air!.name)).toMatchObject({ detail: `Off · Turn it on from ${air!.name}.` });
  expect(source(studio!.name)).toMatchObject({ detail: "Ask first · All tools" });
});

it("finishes a manual webhook setup with the secret and field the service gave", async () => {
  await host();
  await render(detail("plg_linear"));
  await until(() => has(undefined, "Finish setting up Project updates"), "the plugin loaded");
  await press(undefined, "Finish setting up Project updates");
  const sheet = "Set up Project updates";
  await until(() => has(sheet, "Done"), "the setup sheet opened");
  expect(
    row(page(sheet), (candidate) => candidate.key === "url")?.kind === "button" &&
      rows(page(sheet)).some(
        (candidate) =>
          "detail" in candidate &&
          candidate.detail?.startsWith("https://hooks.opensteer.example/hooks/v1/plugins/") ===
            true &&
          "addressIn" in candidate &&
          candidate.addressIn === "detail",
      ),
  ).toBe(true);
  expect(row(page(sheet), (candidate) => candidate.label === "Done")).toMatchObject({
    disabled: true,
  });
  await enter(sheet, "Signing secret from the service", "whsec_from_linear");
  await enter(sheet, "Workspace ID", "acme");
  await press(sheet, "Done");
  await until(() => !has(undefined, "Finish setting up Project updates"), "the row updated");
  expect(await webhookStep("plg_linear", "whk_linear_projects")).toBe("done");
});

it("finishes a manual webhook setup that asks for nothing with Done", async () => {
  await host();
  await render(detail("plg_stripe"));
  await until(() => has(undefined, "Finish setting up Payment events"), "the plugin loaded");
  await press(undefined, "Finish setting up Payment events");
  const sheet = "Set up Payment events";
  await until(() => has(sheet, "Done"), "the setup sheet opened");
  expect(rows(page(sheet)).some((candidate) => candidate.kind === "input")).toBe(false);
  await press(sheet, "Done");
  await until(() => !has(undefined, "Finish setting up Payment events"), "the row updated");
  expect(await webhookStep("plg_stripe", "whk_stripe_payments")).toBe("done");
});

it("disables every account access control until a pending edit is saved", async () => {
  const client = await host();
  const plugin = client.enginePlugins.find("plg_linear")!;
  plugin.requirements = plugin.requirements.map((r) => ({
    ...r,
    scope: "user",
    cardinality: "many",
  }));
  plugin.links.push({ requirement: "linear", account: "acc_linear_home" });
  plugin.accountAccess = [{ accountId: "acc_linear_work", access: "read" }];
  await render(detail("plg_linear"));
  const access = () => page().sections.find((s) => s.key === "access")!.rows;
  await until(
    () => has(undefined, "Allow all current and future accounts"),
    "loaded account selection",
  );
  const work = access().find((r) => r.key === "access-acc_linear_work");
  if (work?.kind !== "chips") throw new Error("Account picker missing");
  const gate = Promise.withResolvers<void>();
  const dispatch = client.dispatch.bind(client);
  vi.spyOn(client, "dispatch").mockImplementationOnce(async (...args) => {
    await gate.promise;
    return dispatch(...args);
  });
  try {
    await act(async () => work.onChange("read-write"));
    expect(client.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "plugins.access.set",
        expectedAccountAccess: [{ accountId: "acc_linear_work", access: "read" }],
      }),
    );
    expect(access().map((r) => r.key)).toEqual(
      expect.arrayContaining([
        "access",
        "access-acc_linear_work",
        "access-acc_linear_home",
        "all-accounts",
      ]),
    );
    for (const control of access()) expect(control).toMatchObject({ disabled: true });
  } finally {
    gate.resolve();
  }
  await until(
    () => access().every((r) => !("disabled" in r && r.disabled)),
    "account controls enabled",
  );
  expect(plugin.accountAccess).toEqual([{ accountId: "acc_linear_work", access: "read-write" }]);
});

it("keeps the legacy account actions on an older Home", async () => {
  const client = await host();
  vi.spyOn(client, "pluginAccountAccessAvailable").mockReturnValue(false);
  await render(
    <PluginAccountsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  await until(() => has(undefined, "Live account"), "accounts loaded");
  const account = row(page(), (candidate) => candidate.label === "Live account");
  if (account?.kind !== "button") throw new Error("Account missing");
  expect(account.actions?.map((action) => action.label)).toEqual(["Remove"]);
});

it("edits the name and description of a linked account on mobile", async () => {
  const client = await host();
  await render(
    <PluginAccountsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  await until(() => has(undefined, "Live account"), "accounts loaded");
  await press(undefined, "Live account");
  await enter("Edit account", "Name", "Sales");
  await enter("Edit account", "Description (optional)", "Customer payments");
  await press("Edit account", "Save");
  await until(() => has(undefined, "Sales"), "the saved name appeared");
  const result = await client.rpc["plugins.accounts.list"]({});
  expect(result.ok && result.data.accounts.find((a) => a.id === "acc_stripe_live")).toMatchObject({
    label: "Sales",
    description: "Customer payments",
    links: [expect.objectContaining({ pluginId: "plg_stripe" })],
  });
});

it("removes a saved account after every plugin is gone, from Plugins", async () => {
  const client = await host();
  // As on the Host, live runs and webhooks are cleaned up before a plugin can go.
  await client.enginePlugins.removeEverything();
  await render(<PluginsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />);
  await until(() => has(undefined, "No plugins yet"), "the empty Plugins list loaded");
  await press(undefined, "Connected accounts");
  expect(state.navigate).toHaveBeenCalledWith("PluginAccounts", { deploymentId: "dep_fixture" });
  act(() => root!.unmount());
  state.pages = [];
  await render(
    <PluginAccountsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  await until(() => has(undefined, "Live account"), "the saved accounts loaded");
  expect(row(page(), (candidate) => candidate.label === "Live account")).toMatchObject({
    detail: "Stripe · Not used by any plugin",
  });
  const account = row(page(), (candidate) => candidate.label === "Live account");
  if (account?.kind !== "button") throw new Error("Account control missing");
  expect(account.actions?.map((action) => action.label)).toEqual(["Edit", "Remove"]);
  await act(async () => account.actions!.find((action) => action.label === "Remove")!.onPress());
  await until(() => !has(undefined, "Live account"), "the account left the list");
  const accounts = await client.rpc["plugins.accounts.list"]({});
  if (!accounts.ok) throw new Error("accounts read failed");
  expect(accounts.data.accounts.some(({ id }) => id === "acc_stripe_live")).toBe(false);
});

it("stops a live workflow run the Host lists past the first six", async () => {
  const client = await host();
  await render(detail("plg_linear"));
  const live = () =>
    rows(page()).find(
      (candidate) =>
        candidate.kind === "button" &&
        candidate.key === "wfr_6a8" &&
        candidate.actions?.some(({ label }) => label === "Stop"),
    );
  await until(() => live() !== undefined, "the live run was offered with Stop");
  const stop = live();
  if (stop?.kind !== "button") throw new Error("not a button");
  await act(async () => stop.actions!.find(({ label }) => label === "Stop")!.onPress());
  await until(() => live() === undefined, "the run stopped");
  const runs = await client.rpc["plugins.workflow.runs"]({ pluginId: "plg_linear" });
  if (!runs.ok) throw new Error("runs read failed");
  expect(runs.data.runs.find(({ id }) => id === "wfr_6a8")?.status).toBe("terminated");
});

it("offers Try again under a catalog that could not be read, and reloads it", async () => {
  const client = await host();
  const loaded = await client.rpc["plugins.catalog.list"]({ limit: 30 });
  if (!loaded.ok) throw new Error("catalog read failed");
  const busy = {
    ok: false,
    error: { code: "unavailable", message: "Host busy", retryable: true },
  } as never;
  // The read tries twice more by itself before it says so.
  const list = vi
    .fn()
    .mockResolvedValueOnce(busy)
    .mockResolvedValueOnce(busy)
    .mockResolvedValueOnce(busy)
    .mockResolvedValue(loaded);
  Object.defineProperty(client.rpc, "plugins.catalog.list", { value: list });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await render(
      <PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
    );
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    const catalog = page().sections.find(({ key }) => key === "catalog")!;
    expect(list).toHaveBeenCalledTimes(3);
    expect(rows(page()).some(({ label }) => label === "The catalog is empty.")).toBe(false);
    expect(catalog.footer?.link?.label).toBe("Try again");
    await act(async () => catalog.footer!.link!.onPress());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(list).toHaveBeenCalledTimes(4);
    expect(rows(page()).some(({ label }) => label === loaded.data.items[0]!.name)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps device data tools out of the plugin catalog", async () => {
  await host();
  await render(
    <PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  await until(() => !!page().search, "the catalog loaded");
  expect(page().search).toMatchObject({ returnsTo: "Plugins", title: "Catalog" });
  await act(async () => page().search!.onChange("imessage"));
  await until(
    () => rows(page()).some(({ label }) => label === "Nothing in the catalog matches “imessage”."),
    "the plugin search settled",
  );
  expect(rows(page()).some(({ label }) => label === "Apple Messages")).toBe(false);
});

/** Plugin detail as a Home shows it with no cloud copy yet, and `share` as it says. */
async function privateApp(share: {
  available: boolean;
  hostedAvailable: boolean;
  hostedBlocker?: "signed-out";
}) {
  const client = await host();
  const get = client.rpc["plugins.get"];
  Object.defineProperty(client, "rpc", {
    value: {
      ...client.rpc,
      "plugins.get": async (input: { pluginId: string }) => {
        const read = await get(input);
        if (!read.ok) return read;
        return {
          ...read,
          data: {
            ...read.data,
            plugin: { ...read.data.plugin, version: 3 },
            hosted: null,
            share: { ...share, entries: [] },
          },
        };
      },
    },
  });
  const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({ type: "ok" } as never);
  await render(detail("plg_linear"));
  await until(() => has(undefined, "Anyone with the link"), "private app loaded");
  return dispatch;
}

it("shares a private app in one step", async () => {
  const dispatch = await privateApp({ available: false, hostedAvailable: true });
  const choice = (label: string) => row(page(), (candidate) => candidate.label === label);
  expect(choice("Only you")).toMatchObject({ kind: "choice", selected: true });
  expect(has(undefined, "Copy link")).toBe(false);
  await press(undefined, "Anyone with the link");
  expect(dispatch.mock.calls.map(([command]) => command)).toMatchObject([
    { type: "plugins.share.grant", pluginId: "plg_linear", kind: "link" },
  ]);
});

it("says what keeps an app from sharing", async () => {
  const dispatch = await privateApp({
    available: false,
    hostedAvailable: false,
    hostedBlocker: "signed-out",
  });
  expect(row(page(), (candidate) => candidate.label === "Anyone with the link")).toMatchObject({
    disabled: true,
    detail: "Sign in to share",
  });
  await expect(press(undefined, "Anyone with the link")).rejects.toThrow(/disabled/u);
  expect(dispatch).not.toHaveBeenCalled();
});

it("manages one plugin's name, sharing, cloud copy and versions, and offers no approval mode", async () => {
  const client = await host();
  const get = client.rpc["plugins.get"];
  const logs = vi.fn(async () => ({
    ok: true as const,
    data: {
      pluginId: "plg_linear",
      deploymentId: "hst_linear",
      logs: "listening on 8080",
      truncated: false,
    },
  }));
  const createdAt = "2026-11-16T09:00:00.000Z";
  const current = {
    id: "hdp_11111111-1111-4111-8111-111111111111",
    sourceVersion: 2,
    kind: "server" as const,
    sourceSha256: "a".repeat(64),
    persistentData: false,
  };
  Object.defineProperty(client, "rpc", {
    value: {
      ...client.rpc,
      "plugins.get": async (input: { pluginId: string }) => {
        const read = await get(input);
        if (!read.ok) return read;
        return {
          ok: true,
          data: {
            ...read.data,
            share: {
              available: true,
              entries: [
                {
                  accessId: "00000000-0000-4000-8000-0000000000a1",
                  kind: "link",
                  link: "https://home.example/s/abc",
                  createdAt,
                  grantedBy: { kind: "person" },
                  lastUsedAt: null,
                  expiresAt: null,
                },
              ],
            },
            hosted: {
              deploymentId: "hst_linear",
              kind: "server",
              url: "https://linear.cloud.example",
              live: { sourceVersion: 2, deployedAt: createdAt },
              operation: null,
              failure: null,
              persistentData: false,
              envKeys: [],
              releases: { current, previous: null, hasVolume: false },
              updatedAt: createdAt,
            },
          },
        };
      },
      "plugins.hosted.logs": logs,
    },
  });
  const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({ type: "ok" } as never);
  await render(detail("plg_linear"));
  await until(() => has(undefined, "Copy link"), "the plugin loaded with its sharing");
  // Schedules run under whoever turned them on: no "ask me" mode to choose.
  expect(rows(page()).some((candidate) => candidate.label === "When it runs")).toBe(false);
  expect(has(undefined, "Sync assigned issues")).toBe(true);

  await press(undefined, "Rename");
  await enter("Rename", "Name", "Linear issues");
  await press("Rename", "Save");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.rename",
      pluginId: "plg_linear",
      name: "Linear issues",
    }),
  );

  expect(row(page(), (candidate) => candidate.label === "Anyone with the link")).toMatchObject({
    selected: true,
  });
  expect(has(undefined, "Live")).toBe(true);
  expect(has(undefined, "Send link")).toBe(true);

  await press(undefined, "Restart server");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.hosted.deploy",
      pluginId: "plg_linear",
      version: 2,
      reuse: { id: current.id, expectedCurrentId: current.id },
    }),
  );

  await press(undefined, "Only you");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "plugins.share.revoke", pluginId: "plg_linear" }),
  );

  await press(undefined, "Show logs");
  await until(() => has("Linear logs", "listening on 8080"), "the logs were read");
  expect(logs).toHaveBeenCalledWith({ pluginId: "plg_linear" });
});

it("puts the plugins that need the person first, whatever order the Host lists them in", async () => {
  const client = await host();
  const read = await client.rpc["plugins.installed.list"]({});
  if (!read.ok || !read.data.plugins) throw new Error("installed read failed");
  const listed = read.data.plugins;
  const needs = listed.filter(({ status }) => status !== "ready").map(({ name }) => name);
  const ready = listed.filter(({ status }) => status === "ready").map(({ name }) => name);
  // The Host's order is by name: a ready plugin comes before one that needs the person.
  expect(needs.length).toBeGreaterThan(0);
  expect(listed.findIndex(({ status }) => status === "ready")).toBeLessThan(
    listed.findLastIndex(({ status }) => status !== "ready"),
  );
  await render(<PluginsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />);
  await until(() => has(undefined, needs[0]!), "the installed list loaded");
  const groups = page()
    .sections.filter(({ key }) => key === "attention" || key === "installed")
    .map((section) => ({ title: section.title, names: section.rows.map(({ label }) => label) }));
  expect(groups).toEqual([
    { title: "Needs attention", names: needs },
    { title: "Installed", names: ready },
  ]);
});

it("opens built-in and installed plugins together and keeps account management", async () => {
  await host(true);
  await render(<PluginsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />);
  await until(() => has(undefined, "Calendar") && has(undefined, "Gmail"), "access list");
  await press(undefined, "Calendar");
  expect(state.navigate).toHaveBeenCalledWith(
    "PluginDetail",
    expect.objectContaining({ pluginId: "apple-calendar" }),
  );
});
it.each([
  ["apple-calendar", "Studio Mac", "Find events"],
  ["plg_gmail", "tim@work.example", "Read mail"],
])("edits tools for just one source of %s", async (id, source, tool) => {
  const home = await host(true);
  await render(detail(id));
  const item = (label: string) => row(page(), (r) => r.label === label);
  await until(() => has(undefined, source), "source");
  expect(item("Agent access")).toBeUndefined();
  if (!(item(source) as { expanded: boolean }).expanded) await press(undefined, source);
  await press(undefined, "Specific tools");
  await until(() => has(undefined, tool), "tools");
  const checked = () => {
    const r = item(tool);
    return r?.kind === "choice" && !r.disabled ? r.selected : null;
  };
  await until(() => checked() !== null, "selection ready");
  const before = checked();
  await press(undefined, tool);
  await until(() => checked() === !before, "saved selection");
  const plugin = (await home.getAccess()).plugins.find((p) => p.pluginId === id)!;
  expect(plugin.sources.filter((s) => s.tools.kind === "selected")).toHaveLength(1);
  await press(undefined, "Don’t allow");
  await until(() => !has(undefined, tool), "refused");
  await until(() => has(undefined, "Codex"), "who can use it");
  await press(undefined, "Codex");
  expect(state.navigate).toHaveBeenCalledWith(
    "ConnectedAgent",
    expect.objectContaining({ pluginId: id }),
  );
});

it("resolves an older device plugin link to the corresponding source", async () => {
  const home = await host(true);
  const calendar = (await home.getAccess()).plugins.find((p) => p.pluginId === "apple-calendar")!;
  const source = calendar.sources[1]!;
  if (source.grantTarget?.kind !== "device-account") throw new Error("missing device account");
  const id = "app_device_" + source.grantTarget.integrationConnectionId;
  await render(
    <DeviceDataToolsScreen route={{ params: { deploymentId: "dep_fixture", id } } as never} />,
  );
  await until(() => has(undefined, "Specific tools"), "resolved access controls");
  expect(row(page(), (r) => r.label === source.name)).toMatchObject({ expanded: true });
  expect(has(undefined, "Agents may use")).toBe(false);
});

it("offers iOS permission and limited pickers only on this phone’s own source", async () => {
  const home = await host(true);
  const phone = (await home.getAccess()).devices[2]!;
  const { bridge, device } = createFakeIphoneApps({ runnerId: phone.deviceId });
  device.enrolledTo({ deploymentId: "dep_fixture", name: phone.name });
  device.answerPermissionWith("apple-contacts", "limited");
  const controller = new IphoneAppsController({
    bridge,
    shownApprovals: { read: async () => [], write: async () => undefined },
  });
  await controller.load();
  const ask = vi.spyOn(controller, "requestPermission");
  const choose = vi.spyOn(controller, "chooseContacts");
  try {
    await render(
      <IphoneAppsProvider controller={controller}>{detail("apple-contacts")}</IphoneAppsProvider>,
    );
    await until(() => has(undefined, phone.name), "phone source");
    expect(has(undefined, "Allow on this iPhone")).toBe(false);
    await press(undefined, phone.name);
    expect(ask).not.toHaveBeenCalled();
    await press(undefined, "Allow on this iPhone");
    await until(() => has(undefined, "Choose contacts"), "limited access");
    await press(undefined, "Choose contacts");
    expect(choose).toHaveBeenCalledOnce();
    await press(undefined, "Don’t allow");
    await until(() => !has(undefined, "Choose contacts"), "disabled access");
    expect(ask).toHaveBeenCalledOnce();
  } finally {
    controller.dispose();
  }
});

it("shows a built-in update need as plain text without OS permission buttons on mobile", async () => {
  const home = await host(true);
  const phone = (await home.getAccess()).devices[2]!;
  const get = home.getAccess.bind(home);
  vi.spyOn(home, "getAccess").mockImplementation(async (signal) => {
    const view = await get(signal);
    return {
      ...view,
      plugins: view.plugins.map((plugin) =>
        plugin.pluginId !== "apple-contacts"
          ? plugin
          : {
              ...plugin,
              tools: [],
              sources: plugin.sources.map((source) =>
                source.source.kind === "device" && source.source.deviceId === phone.deviceId
                  ? {
                      ...source,
                      needs: {
                        kind: "update" as const,
                        title: "Update Opensteer on this iPhone",
                        detail: null,
                      },
                    }
                  : source,
              ),
            },
      ),
    };
  });
  const { bridge, device } = createFakeIphoneApps({ runnerId: phone.deviceId });
  device.enrolledTo({ deploymentId: "dep_fixture", name: phone.name });
  const controller = new IphoneAppsController({
    bridge,
    shownApprovals: { read: async () => [], write: async () => undefined },
  });
  await controller.load();
  try {
    await render(
      <IphoneAppsProvider controller={controller}>{detail("apple-contacts")}</IphoneAppsProvider>,
    );
    await until(() => has(undefined, phone.name), "phone source");
    await press(undefined, phone.name);
    await until(() => has(undefined, "Update Opensteer on this iPhone"), "update need shown");
    expect(row(page(), (r) => r.label === "Update Opensteer on this iPhone")).toMatchObject({
      kind: "status",
      tone: "attention",
    });
    expect(has(undefined, "Set up")).toBe(false);
    expect(has(undefined, "Allow on this iPhone")).toBe(false);
  } finally {
    controller.dispose();
  }
});

const studioMac = DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");
const macBookPro = DeviceIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333");

it("manages server installations per computer on mobile: add, start/stop, secrets, remove, and refusal", async () => {
  const home = await host();
  // Set the secret on Mac mini first so we can confirm the second computer's sheet lists its own unset state.
  await home.dispatch({
    type: "plugins.server.secrets.set",
    pluginId: "plg_notes_search",
    deviceId: studioMac,
    secrets: { NOTES_TOKEN: "sk-studio-only" },
    idempotencyKey: "seed-studio-secret",
  });
  const dispatch = vi.spyOn(home, "dispatch");
  const secretsList = vi.fn(home.rpc["plugins.server.secrets.list"]);
  Object.defineProperty(home.rpc, "plugins.server.secrets.list", {
    configurable: true,
    value: secretsList,
  });
  await render(detail("plg_notes_search"));
  await until(() => has(undefined, "Add to another computer"), "server section loaded");

  // Add to Alex's MacBook Pro via the picker sheet.
  await press(undefined, "Add to another computer");
  await until(() => has("Add to a computer", "Alex's MacBook Pro"), "computer picker opened");
  await press("Add to a computer", "Alex's MacBook Pro");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.server.install",
      pluginId: "plg_notes_search",
      deviceId: macBookPro,
    }),
  );

  // Two server sections now exist, one per computer, each with its own Stop and Change secrets.
  await until(
    () => page().sections.some((section) => section.key === `server:${macBookPro}`),
    "second computer section appeared",
  );
  const second = () => page().sections.find((section) => section.key === `server:${macBookPro}`)!;
  const secondStop = second().rows.find((candidate) => candidate.label === "Stop");
  if (secondStop?.kind !== "button") throw new Error("Missing Stop on second computer");
  await act(async () => secondStop.onPress());
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.stop",
      pluginId: "plg_notes_search",
      deviceId: macBookPro,
    }),
  );

  // Change secrets for the second computer passes its deviceId on both list and set, and shows its own unset state.
  const secondSecrets = second().rows.find((candidate) => candidate.label === "Change secrets");
  if (secondSecrets?.kind !== "button")
    throw new Error("Missing Change secrets on second computer");
  await act(async () => secondSecrets.onPress());
  const secretSheet = "Notes search’s secrets · Alex's MacBook Pro";
  await until(() => has(secretSheet, "Save"), "per-computer secrets sheet opened");
  expect(secretsList).toHaveBeenCalledWith({
    pluginId: "plg_notes_search",
    deviceId: macBookPro,
  });
  expect(has(secretSheet, "Notes API token · not set")).toBe(true);
  await enter(secretSheet, "Notes API token · not set", "sk-mobile-macbook");
  await press(secretSheet, "Save");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.secrets.set",
      pluginId: "plg_notes_search",
      deviceId: macBookPro,
      secrets: { NOTES_TOKEN: "sk-mobile-macbook" },
    }),
  );

  // Opening Mac mini's secrets passes Mac mini's deviceId and shows its stored state without "· not set".
  const first = () => page().sections.find((section) => section.key === `server:${studioMac}`)!;
  const firstSecrets = first().rows.find((candidate) => candidate.label === "Change secrets");
  if (firstSecrets?.kind !== "button") throw new Error("Missing Change secrets on first computer");
  await act(async () => firstSecrets.onPress());
  const firstSecretSheet = "Notes search’s secrets · Mac mini";
  await until(() => has(firstSecretSheet, "Notes API token"), "first computer secrets loaded");
  expect(secretsList).toHaveBeenLastCalledWith({
    pluginId: "plg_notes_search",
    deviceId: studioMac,
  });
  expect(has(firstSecretSheet, "Notes API token · not set")).toBe(false);
  await act(async () => page(firstSecretSheet).sheet!.onClose());

  // Remove from the second computer dispatches uninstall with deviceId.
  const secondRemove = second().rows.find((candidate) => candidate.label === "Remove");
  if (secondRemove?.kind !== "button") throw new Error("Missing Remove on second computer");
  await act(async () => secondRemove.onPress());
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.uninstall",
      pluginId: "plg_notes_search",
      deviceId: macBookPro,
    }),
  );
  await until(
    () => !page().sections.some((section) => section.key === `server:${macBookPro}`),
    "second computer removed",
  );

  // Home refusal is shown in the sheet footer with the Home's own words.
  const refusalReason = "This plugin runs on linux. Choose a compatible computer.";
  dispatch.mockRejectedValueOnce(
    new HostClientRequestError({
      code: "conflict",
      message: refusalReason,
      provenance: "host",
      status: 409,
    }),
  );
  await press(undefined, "Add to another computer");
  await until(() => has("Add to a computer", "Alex's MacBook Pro"), "computer picker reopened");
  await press("Add to a computer", "Alex's MacBook Pro");
  await until(
    () =>
      page("Add to a computer").sections.some((section) => section.footer?.text === refusalReason),
    "Home refusal shown in picker footer",
  );
  expect(studioMac).toBeTruthy();
});

it("omits Add and Remove for a launch server with multiple: false on mobile", async () => {
  const home = await host();
  const originalGet = home.rpc["plugins.get"];
  Object.defineProperty(home.rpc, "plugins.get", {
    configurable: true,
    value: async (input: Parameters<typeof originalGet>[0]) => {
      const result = await originalGet(input);
      if (!result.ok || !result.data.server) return result;
      return {
        ...result,
        data: {
          ...result.data,
          server: { ...result.data.server, kind: "launch", multiple: false },
        },
      };
    },
  });
  await render(detail("plg_notes_search"));
  await until(() => has(undefined, "Stop"), "single-computer server loaded");
  expect(has(undefined, "Add to another computer")).toBe(false);
  expect(has(undefined, "Remove from Mac mini")).toBe(false);
});
