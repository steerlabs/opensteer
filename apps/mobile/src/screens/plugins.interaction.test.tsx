// @vitest-environment happy-dom
import * as Clipboard from "expo-clipboard";
import { Alert } from "react-native";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceIdSchema } from "@opensteer/core";
import { MockHostClient, mockCompanyState } from "@opensteer/client/mock";
import { HostClientRequestError, shareApp, type HostClient } from "@opensteer/client/host";
import type { InstalledPluginView } from "@opensteer/protocol";
import { homeOff } from "./home-off.test-support.js";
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
 * - a plugin says it is installed but not whether it works, or what it needs is said with no way
 *   to do it, or with a button for something only its Mac can do;
 * - a rule changed for one computer or account changes another's.
 */

const state = vi.hoisted(() => ({
  host: null as HostClient | null,
  pages: [] as NativeSettingsPageProps[],
  /** The gate stands in the page's place. */
  gate: false,
  navigate: vi.fn(),
  setOptions: vi.fn(),
  /** The words of the last question asked, which is always answered yes. */
  confirmed: null as object | null,
  header: null as { right: { label: string; onPress: () => void } } | null,
}));
// One object, as the real one is while its screen stands.
const navigation = vi.hoisted(() => ({
  navigate: (...to: unknown[]) => state.navigate(...to),
  setOptions: (options: object) => state.setOptions(options),
  goBack: () => undefined,
}));
vi.mock("../navigation-header.js", () => ({
  headerActions: (actions: { right: { label: string; onPress: () => void } }) => {
    state.header = actions;
    return {};
  },
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Platform: { OS: "ios" } }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => navigation,
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => {
    state.gate = true;
    return null;
  },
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
vi.mock("./confirm.js", () => {
  const confirm = ({ onConfirm, ...words }: { readonly onConfirm: () => void }) => {
    state.confirmed = words;
    onConfirm();
  };
  return { confirm, confirmDestructive: confirm };
});
vi.mock("../thread/app-frame.js", () => ({ AppFrame: () => null }));
vi.mock("../thread/conversation-links.js", () => ({
  ConversationLinksProvider: (props: { children?: unknown }) => props.children,
}));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    state.pages.push(props);
    // The sheet went, as the native one says once it is away.
    useEffect(() => props.sheet?.onGone?.(), [props.sheet?.onGone]);
    return null;
  },
}));
const { PluginDetailScreen } = await import("./plugin-detail.js");
const { PluginAccountsScreen } = await import("./plugin-accounts.js");
const { PluginCatalogScreen, PluginsScreen } = await import("./plugins.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let client: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  client?.dispose();
  state.pages = [];
  state.gate = false;
  state.host = null;
  state.confirmed = null;
  state.navigate.mockClear();
  state.setOptions.mockClear();
});

async function host() {
  client = new MockHostClient({ latencyMs: 0 });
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
async function retryCopy(sheet: string | undefined, label: string, copied: string) {
  vi.mocked(Alert.alert).mockClear();
  vi.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error("blocked"));
  await press(sheet, label);
  await press(sheet, label);
  expect(has(sheet, copied)).toBe(true);
  expect(
    page(sheet).sections.some(({ footer }) => footer?.text.startsWith("Copy was blocked")),
  ).toBe(false);
  expect(Alert.alert).toHaveBeenCalledWith("Copy unavailable", expect.any(String));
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
/** `plugins.get` for one plugin, as `change` makes it. */
async function patched(
  pluginId: string,
  change: (data: InstalledPluginView) => InstalledPluginView,
) {
  const client = await host();
  const get = client.rpc["plugins.get"];
  Object.defineProperty(client.rpc, "plugins.get", {
    configurable: true,
    value: async (input: Parameters<typeof get>[0]) => {
      const read = await get(input);
      return read.ok && input.pluginId === pluginId ? { ...read, data: change(read.data) } : read;
    },
  });
  return client;
}
const studioMac = DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");
const macBookPro = DeviceIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333");
const detail = (pluginId: string) => (
  <PluginDetailScreen route={{ params: { deploymentId: "dep_fixture", pluginId } } as never} />
);

it("says why with the gate when a plugin was never read and its Home can't be reached", async () => {
  const client = await host();
  Object.defineProperty(client.rpc, "plugins.get", { value: () => new Promise(() => undefined) });
  vi.spyOn(client.connection, "getSnapshot").mockReturnValue({
    ...client.connection.getSnapshot(),
    phase: "connecting",
    showInterruption: true,
  });
  await render(detail("plg_linear"));
  await until(() => state.gate, "the gate stood");
  expect(state.pages).toEqual([]);
});

it.each([
  { page: "plugin", element: () => detail("plg_linear"), section: "about" },
  {
    page: "list of plugins",
    element: () => <PluginsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
    section: "installed",
  },
  {
    page: "list of accounts",
    element: () => (
      <PluginAccountsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />
    ),
    section: "own-apps",
  },
  {
    page: "catalog",
    element: () => (
      <PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />
    ),
    section: "catalog",
  },
])(
  "says why while its Home is off, not that the $page couldn't load, and loads once it is back",
  async ({ element, section }) => {
    const { back } = homeOff(
      await host(),
      "plugins.get",
      "plugins.installed.list",
      "plugins.accounts.list",
      "plugins.catalog.list",
    );
    await render(element());
    await until(() => state.gate, "the gate stood");
    expect(state.pages).toEqual([]);
    await act(back);
    await until(
      () =>
        page().sections.some(
          ({ key, rows }) =>
            key === section && rows.some(({ kind }) => kind === "button" || kind === "status"),
        ),
      "it loaded by itself",
    );
  },
);

it("has the stack's bar, with its title and Back, while the gate stands for the catalog", async () => {
  const { back } = homeOff(await host(), "plugins.catalog.list");
  await render(
    <PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  await until(() => state.gate, "the gate stood");
  expect(state.setOptions).toHaveBeenLastCalledWith({ headerShown: true });
  await act(back);
  // The page's own bar is back, and never two.
  await until(() => state.pages.length > 0, "the page was drawn");
  expect(state.setOptions).toHaveBeenLastCalledWith({ headerShown: false });
});

it("keeps the catalog and its search field once it was listed, though its Home is off", async () => {
  const client = await host();
  await render(
    <PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  const catalog = () => page().sections.find(({ key }) => key === "catalog");
  await until(() => catalog()?.rows.some(({ kind }) => kind === "button") === true, "it listed");
  await act(async () => void homeOff(client, "plugins.catalog.list"));
  await act(async () => page().search!.onChange("zzz"));
  await until(() => catalog()?.title === "Matching “zzz”", "the search was taken");
  expect(state.gate).toBe(false);
  expect(page().search?.value).toBe("zzz");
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
  await retryCopy(sheet, "Copy the address to give the service", "Address copied");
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
  await press(undefined, "Live account");
  await press("Edit account", "Remove");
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

it("lists each plugin once, with whether it works or the first thing it needs", async () => {
  const client = await host();
  const read = await client.rpc["plugins.installed.list"]({});
  if (!read.ok || !read.data.plugins) throw new Error("installed read failed");
  await render(<PluginsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />);
  await until(() => has(undefined, "Messages"), "the installed list loaded");
  const installed = page().sections.find(({ key }) => key === "installed")!;
  expect(installed.rows.slice(0, read.data.plugins.length).map(({ label }) => label)).toEqual(
    read.data.plugins.map(({ name }) => name),
  );
  const said = (label: string) => {
    const found = row(page(), (candidate) => candidate.label === label);
    return found?.kind === "button" ? found : null;
  };
  expect(said("Notes search")?.detail).toMatch(/^Working · /u);
  expect(said("Weather notes")?.detail).toMatch(/^Off · /u);
  const { accounts } = read.data.plugins.find(({ name }) => name === "GitHub")!;
  if (accounts.some(({ readiness }) => readiness === "required-but-missing"))
    expect(said("GitHub")).toMatchObject({
      detail: expect.stringMatching(/^Connect an account · /u),
      tone: "attention",
    });
  await press(undefined, "Messages");
  expect(state.navigate).toHaveBeenCalledWith("PluginDetail", {
    deploymentId: "dep_fixture",
    pluginId: "plg_apple_messages",
  });
});

it("says once that each Mac plugin is its own app now, and where to turn it on", async () => {
  await host();
  await render(<PluginsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />);
  const note = () => page().sections.find(({ key }) => key === "mac-apps");
  await until(() => note() !== undefined, "the note showed");
  expect(note()!.rows[0]!.label).toBe(
    "Calendar is a small app of its own, so macOS asks for it. On Alex's MacBook Pro, open Opensteer, go to Settings › Plugins and press Turn on.",
  );
  await press(undefined, "Dismiss");
  expect(note()).toBeUndefined();
});

it("lists only the plugins on one computer, from its page", async () => {
  await host();
  await render(
    <PluginsScreen
      route={{ params: { deploymentId: "dep_fixture", deviceId: macBookPro } } as never}
    />,
  );
  await until(() => has(undefined, "Calendar"), "the computer's plugins loaded");
  expect(
    page()
      .sections.find(({ key }) => key === "installed")!
      .rows.map((r) => r.label),
  ).toEqual(["Calendar", "Messages"]);
  // Adding one is in the bar, never under a long list.
  expect(state.header?.right.label).toBe("Add a plugin");
  state.header!.right.onPress();
  expect(state.navigate).toHaveBeenLastCalledWith("PluginCatalog", { deploymentId: "dep_fixture" });
  expect(has(undefined, "Connected accounts")).toBe(false);
});

it("offers what the company gives while the catalog can't be reached, and says so once", async () => {
  const client = await host();
  const found = await client.rpc["plugins.catalog.list"]({ limit: 30, search: "reminders" });
  if (!found.ok) throw new Error("catalog read failed");
  let company: { required: boolean } | undefined = { required: false };
  const list = vi.fn(async () => ({
    ...found,
    data: {
      items: found.data.items.map((entry) => ({
        ...entry,
        ...(company ? { company } : {}),
      })),
      cursor: null,
      catalog: "unavailable" as const,
    },
  }));
  Object.defineProperty(client.rpc, "plugins.catalog.list", { value: list });
  const catalog = () => page().sections.find(({ key }) => key === "catalog");
  const line = "The plugin catalog can't be reached right now.";
  const open = () =>
    render(<PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />);
  await open();
  await until(() => has(undefined, "Reminders"), "the company's entry");
  expect(catalog()!.footer).toMatchObject({ text: line, link: { label: "Try again" } });
  await press(undefined, "Reminders");
  await until(() => page("Install Reminders?") !== null, "the install opened");
  // Whoever has no company sees what they always did, also with entries the Home still has.
  company = undefined;
  act(() => root!.unmount());
  state.pages = [];
  await open();
  await until(() => JSON.stringify(state.pages.at(-1)).includes(line), "the catalog said so");
  expect(has(undefined, "Reminders")).toBe(false);
});

it("says what a catalog plugin needs before installing it, on the Mac chosen for it", async () => {
  const client = await host();
  await render(
    <PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  await until(() => !!page().search, "the catalog loaded");
  expect(page().search).toMatchObject({ returnsTo: "Plugins", title: "Catalog" });
  await act(async () => page().search!.onChange("reminders"));
  await until(() => has(undefined, "Reminders"), "the search settled");
  expect(row(page(), (r) => r.label === "Reminders")).toMatchObject({
    detail: expect.stringMatching(/^Needs a Mac · /u),
  });
  // One already installed opens, and is never installed twice.
  await act(async () => page().search!.onChange("messages"));
  await until(() => has(undefined, "Messages"), "the search settled");
  expect(row(page(), (r) => r.label === "Messages")).toMatchObject({
    detail: expect.stringMatching(/^Installed · /u),
  });
  await press(undefined, "Messages");
  expect(state.navigate).toHaveBeenCalledWith(
    "PluginDetail",
    expect.objectContaining({ pluginId: "plg_apple_messages" }),
  );
  await act(async () => page().search!.onChange("reminders"));
  await until(() => has(undefined, "Reminders"), "the search settled");
  const dispatch = vi.spyOn(client, "dispatch");
  await press(undefined, "Reminders");
  const sheet = "Install Reminders?";
  expect(
    rows(page(sheet)).some(({ label }) => label.startsWith("Needs your OK in macOS for")),
  ).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();
  await press(sheet, "Alex's MacBook Pro");
  await press(sheet, "Install");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.install",
      source: { kind: "catalog", catalogId: "apple-reminders" },
      deviceId: macBookPro,
    }),
  );
  await until(
    () => state.navigate.mock.calls.some(([name], index) => index > 0 && name === "PluginDetail"),
    "the installed plugin opened",
  );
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

it("warns if a private page becomes shared while the phone alert is open", async () => {
  const client = await host();
  const plugin = client.enginePlugins.plugins.find(({ name }) => name === "Ferry tracker")!;
  await render(detail(plugin.id));
  await until(() => has(undefined, "Only you"), "the private page loaded");
  const older = row(page(), ({ label }) => label.startsWith("Version 1"))!;
  await press(undefined, older.label);
  expect(state.confirmed).toMatchObject({
    title: "Use this version?",
    message: expect.stringMatching(
      /if sharing is on when you switch.*publish.*anyone with the link/iu,
    ),
  });
});

it("warns about a shared server's temporary data in Cloud copy and before switching versions", async () => {
  const client = await host();
  const pluginId = client.enginePlugins.plugins.find(({ name }) => name === "Ferry tracker")!.id;
  await shareApp(client, pluginId);
  await render(detail(pluginId));
  await until(() => has(undefined, "Copy link"), "the shared page loaded");
  expect(has(undefined, "Live")).toBe(true);
  const cloud = page().sections.find(({ key }) => key === "hosted")!;
  expect
    .soft(cloud.rows.map(({ label }) => label))
    .toContain("An update can clear files saved on this cloud server.");
  const older = row(page(), ({ label }) => label.startsWith("Version 1"))!;
  await press(undefined, older.label);
  expect.soft(state.confirmed).toMatchObject({
    title: "Use this version?",
    message: expect.stringMatching(
      /automatically publish shareable pages to anyone with the link/iu,
    ),
  });
  expect(state.confirmed).toMatchObject({ message: expect.stringMatching(/clear|deleted/iu) });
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
  await retryCopy(undefined, "Copy link", "Link copied");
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
  // The app is on version 3 while the link still serves version 2.
  expect(has(undefined, "The link shows a different version")).toBe(true);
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

it("says what macOS keeps off, and that only that Mac can turn it on", async () => {
  await patched("plg_apple_messages", (data) => ({
    ...data,
    plugin: {
      ...data.plugin,
      server: {
        ...data.plugin.server!,
        installations: data.plugin.server!.installations.map((place) => ({
          ...place,
          permissions: place.permissions.map((entry) => ({
            ...entry,
            state: place.deviceId === macBookPro ? ("denied" as const) : ("granted" as const),
          })),
        })),
      },
    },
  }));
  await render(detail("plg_apple_messages"));
  await until(() => has(undefined, "What agents can do") || rows(page()).length > 3, "loaded");
  const needs = page().sections.find(({ key }) => key === "needs")!;
  expect(needs.rows).toHaveLength(1);
  expect(needs.rows[0]).toMatchObject({
    kind: "status",
    tone: "attention",
    label: "Off in macOS on Alex's MacBook Pro",
    detail:
      "On Alex's MacBook Pro, open Opensteer, go to Settings › Plugins › Messages and press Turn on.",
  });
  expect(row(page(), (r) => r.key === "state")).toMatchObject({ label: "Working on Mac mini" });
});

it("gives each need the one button that does it", async () => {
  const client = await patched("plg_linear", (data) => ({
    ...data,
    requirements: data.requirements.map((requirement) => ({
      ...requirement,
      readiness: "required-but-missing" as const,
    })),
    plugin: {
      ...data.plugin,
      update: "available",
      accounts: [
        {
          requirement: "linear",
          scope: "user",
          providerName: "Linear",
          readiness: "required-but-missing",
        },
      ],
    },
  }));
  const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({
    type: "plugins.update",
  } as never);
  await render(detail("plg_linear"));
  await until(() => has(undefined, "Connect your Linear account"), "its needs loaded");
  expect(row(page(), (r) => r.key === "state")).toMatchObject({ label: "Not set up" });
  await press(undefined, "Connect");
  expect(state.navigate).toHaveBeenCalledWith("PluginConnect", {
    deploymentId: "dep_fixture",
    pluginId: "plg_linear",
    requirement: "linear",
    scope: "user",
  });
  state.navigate.mockClear();
  await press(undefined, "Update");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "plugins.update", pluginId: "plg_linear" }),
  );
  // It asks for its account again, so the sign-in opens by itself.
  await vi.waitFor(() =>
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith("PluginConnect", {
      deploymentId: "dep_fixture",
      pluginId: "plg_linear",
      requirement: "linear",
      scope: expect.any(String),
    }),
  );
});

it("says what the chosen version waits for, and lets the one in use be kept instead", async () => {
  const client = await patched("plg_apple_messages", (data) => {
    const [version] = data.versions;
    const server = data.plugin.server!;
    return {
      ...data,
      plugin: {
        ...data.plugin,
        chosenVersion: 3,
        version: 2,
        server: {
          ...server,
          installations: server.installations.slice(0, 1).map((place) => ({
            ...place,
            state: "running" as const,
            version: 2,
            refusal: { version: 3, reason: "Messages did not open on this Mac." },
          })),
        },
      },
      versionCount: 3,
      versions: [3, 2, 1].map((number) => ({
        ...version!,
        id: `ver_${number}`,
        version: number,
        active: number === 2,
      })),
    };
  });
  const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({
    type: "plugins.version.activate",
  } as never);
  await render(detail("plg_apple_messages"));
  const versions = () => page().sections.find(({ key }) => key === "versions")?.rows ?? [];
  await until(() => versions().length > 2, "its versions loaded");
  const [chosen, used, older] = versions();
  expect(chosen).toMatchObject({
    kind: "button",
    detail: expect.stringMatching(/^Couldn’t be installed on .+ · Try again · /u),
  });
  expect(used).toMatchObject({ kind: "button", detail: expect.stringMatching(/^In use · /u) });
  expect(older).toMatchObject({ kind: "button" });
  await act(async () => (used as { onPress: () => void }).onPress());
  expect(state.confirmed).toEqual({
    title: "Keep this version?",
    message: "Messages stays on version 2.",
    confirm: "Keep this version",
  });
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "plugins.version.activate", version: 2 }),
  );
  // One press tries the refused one there again, with nothing to confirm.
  state.confirmed = null;
  await act(async () => (versions()[0] as { onPress: () => void }).onPress());
  expect(state.confirmed).toBeNull();
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "plugins.version.activate", version: 3 }),
  );
});

it("changes what agents may do with one account and leaves the other as it is", async () => {
  const client = await host();
  await render(detail("plg_gmail"));
  await until(() => has(undefined, "alex@work.example"), "its accounts loaded");
  const rules = () => page().sections.find(({ key }) => key === "rules")!.rows;
  const account = () => rules().find(({ label }) => label === "alex@work.example");
  expect(account()).toMatchObject({ detail: "Ask first, read-only", expanded: false });
  await act(async () => (account() as { onPress: () => void }).onPress());
  await act(async () =>
    (rules().find(({ label }) => label === "Specific tools") as { onPress: () => void }).onPress(),
  );
  await until(() => rules().some((r) => r.kind === "choice" && r.multiple === true), "its tools");
  const refuse = () =>
    rules().find((r) => r.kind === "choice" && r.label === "Don’t allow") as {
      disabled: boolean;
      onPress: () => void;
    };
  await until(() => refuse().disabled === false, "the tools were saved");
  await act(async () => refuse().onPress());
  await until(
    () => (account() as { detail?: string }).detail === "Don’t allow",
    "the refusal was saved",
  );
  // Refused, it has no tools to choose.
  expect(rules().some((r) => r.kind === "choice" && r.multiple === true)).toBe(false);
  const { sources } = (await client.getAccess()).plugins.find((p) => p.pluginId === "plg_gmail")!;
  expect(sources.map((source) => [source.name, source.decision, source.tools.kind])).toEqual([
    ["alex@example.com", "allow", "all"],
    ["alex@work.example", "refuse", "selected"],
  ]);
});

it("limits a plugin's tools on every computer, and says so on each", async () => {
  const client = await host();
  await render(detail("plg_apple_messages"));
  await until(() => has(undefined, "Every computer"), "the rules loaded");
  const rules = () => page().sections.find(({ key }) => key === "rules")!.rows;
  const labels = () => rules().map(({ label }) => label);
  // A computer is named elsewhere on the page too, so each is pressed among the rules.
  const choose = (label: string) =>
    act(async () =>
      (rules().find((row) => row.label === label) as { onPress: () => void }).onPress(),
    );
  await choose("Every computer");
  await choose("Read-only tools");
  const messages = async () =>
    (await client.getAccess()).plugins.find((p) => p.pluginId === "plg_apple_messages")!;
  await vi.waitFor(async () => expect((await messages()).limit).toEqual({ kind: "readOnly" }));
  await choose("Mac mini");
  await until(
    () => labels().includes("Every computer is limited to read-only tools."),
    "it said what limits it",
  );
  expect(labels()).not.toContain("All tools");
  await choose("Change it for every computer");
  expect(labels()).toContain("All tools");
});

it.each([
  ["requires", true, "Acme set this up, so it can’t be changed or removed here."],
  ["offers", false, "Acme set this up, so it can’t be changed here."],
])(
  "says of a plugin that the company %s whose it is, and offers no rename or version",
  async (_, required, kept) => {
    const client = await host();
    const { provides } = mockCompanyState("joined")!;
    const item = { ...provides.plugins[0]!, required };
    client.mockCompany("joined", { provides: { ...provides, plugins: [item] } });
    await render(<PluginsScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />);
    await until(
      () =>
        rows(page()).some(
          (candidate) => "detail" in candidate && candidate.detail?.includes("From Acme"),
        ),
      "the company's plugin was listed",
    );
    act(() => root?.unmount());
    state.pages = [];
    await render(detail(item.id!));
    await until(() => rows(page()).some(({ key }) => key === "kept"), "the page loaded");
    expect(row(page(), ({ key }) => key === "state")).toMatchObject({
      detail: expect.stringMatching(/^From Acme/u),
    });
    expect(row(page(), ({ key }) => key === "kept")?.label).toBe(kept);
    expect(rows(page()).some(({ key }) => key === "rename")).toBe(false);
    expect(page().sections.some(({ key }) => key === "versions")).toBe(false);
    // Only one it requires stays whatever the person does.
    expect(rows(page()).some(({ key }) => key === "remove")).toBe(!required);
  },
);

it.each(["Remove Notes search", "Remove from Alex's MacBook Pro"])(
  "warns before %s when the stopped copy is on an offline computer",
  async (label) => {
    const pluginId = "plg_notes_search";
    const client = await patched(pluginId, (data) => {
      const server = data.plugin.server!;
      // A stopped copy still reads as stopped on an offline computer.
      const stopped = {
        ...server.installations[0]!,
        deviceId: macBookPro,
        name: "Alex's MacBook Pro",
        state: "stopped" as const,
        desiredState: "stopped" as const,
      };
      return {
        ...data,
        plugin: {
          ...data.plugin,
          server: { ...server, installations: [...server.installations, stopped] },
        },
      };
    });
    client.setMachineStatus(macBookPro, "offline");
    vi.spyOn(client, "dispatch").mockResolvedValue({ type: "ok" } as never);
    await render(detail(pluginId));
    await until(() => has(undefined, label), "the removal option appeared");
    await press(undefined, label);
    expect.soft(state.confirmed).toMatchObject({
      title:
        label === "Remove Notes search"
          ? "Remove Notes search from every computer?"
          : "Remove Notes search from Alex's MacBook Pro?",
      message: expect.stringContaining("Opensteer tries to delete the plugin data it manages."),
    });
    expect(state.confirmed).toMatchObject({
      message: expect.stringContaining(
        "Files on Alex's MacBook Pro may remain even after it reconnects.",
      ),
    });
  },
);

it("removes a plugin, saying what the person would miss", async () => {
  const client = await host();
  const dispatch = vi.spyOn(client, "dispatch");
  await render(detail("plg_apple_messages"));
  await until(() => has(undefined, "Remove Messages"), "the plugin loaded");
  await press(undefined, "Remove Messages");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "plugins.remove", pluginId: "plg_apple_messages" }),
  );
});

it("manages the computers a plugin runs on: add, stop, secrets, remove and refusal", async () => {
  const home = await host();
  // Its secret on Mac mini is set, so the second computer's sheet has to say its own is not.
  await home.dispatch({
    type: "plugins.server.secrets.set",
    pluginId: "plg_notes_search",
    deviceId: studioMac,
    secrets: { NOTES_TOKEN: "sk-studio-only" },
    idempotencyKey: "seed-studio-secret",
  });
  const dispatch = vi.spyOn(home, "dispatch");
  const add = "Add to another computer";
  await render(detail("plg_notes_search"));
  await until(() => has(undefined, add), "its computers loaded");
  // One computer needs no naming on its buttons.
  expect(has(undefined, "Stop")).toBe(true);
  await press(undefined, add);
  await until(() => has(add, "Alex's MacBook Pro"), "the computers to choose from opened");
  await press(add, "Alex's MacBook Pro");
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugins.server.install",
      pluginId: "plg_notes_search",
      deviceId: macBookPro,
    }),
  );
  await until(() => has(undefined, "Stop on Alex's MacBook Pro"), "the second computer appeared");
  await press(undefined, "Stop on Alex's MacBook Pro");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.stop",
      pluginId: "plg_notes_search",
      deviceId: macBookPro,
    }),
  );
  await until(
    () =>
      (
        row(page(), (r) => r.label === "Edit secrets on Alex's MacBook Pro") as {
          disabled?: boolean;
        }
      )?.disabled === false,
    "stopped",
  );
  await press(undefined, "Edit secrets on Alex's MacBook Pro");
  const secrets = "Secrets on Alex's MacBook Pro";
  await until(() => has(secrets, "Save"), "its secrets opened");
  expect(has(secrets, "Notes API token · not set")).toBe(true);
  await enter(secrets, "Notes API token · not set", "sk-mobile-macbook");
  await press(secrets, "Save");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "plugins.server.secrets.set",
      deviceId: macBookPro,
      secrets: { NOTES_TOKEN: "sk-mobile-macbook" },
    }),
  );
  await press(undefined, "Edit secrets on Mac mini");
  await until(() => has("Secrets on Mac mini", "Notes API token"), "the first's secrets opened");
  await act(async () => page("Secrets on Mac mini").sheet!.onClose());

  await press(undefined, "Remove from Alex's MacBook Pro");
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "plugins.server.uninstall", deviceId: macBookPro }),
  );
  await until(() => !has(undefined, "Remove from Alex's MacBook Pro"), "the second one left");

  const refusal = "This plugin runs on linux. Choose a compatible computer.";
  dispatch.mockRejectedValueOnce(
    new HostClientRequestError({
      code: "conflict",
      message: refusal,
      provenance: "host",
      status: 409,
    }),
  );
  await press(undefined, add);
  await until(() => has(add, "Alex's MacBook Pro"), "the computers to choose from opened");
  await press(add, "Alex's MacBook Pro");
  await until(
    () => page(add).sections.some((section) => section.footer?.text === refusal),
    "the Home's refusal was said",
  );
});

it("installs nothing from an address while the company takes no plugin of the person's own", async () => {
  const client = await host();
  await render(
    <PluginCatalogScreen route={{ params: { deploymentId: "dep_fixture" } } as never} />,
  );
  const address = () => page().sections.find(({ key }) => key === "address")!;
  expect(address()).toMatchObject({ rows: [{ label: "Add by address" }] });
  expect(address().rows[0]).not.toHaveProperty("disabled");
  await act(async () => client.mockCompany("limited"));
  expect(address()).toMatchObject({
    rows: [{ kind: "text", label: "Add by address" }],
    footer: { text: "Not allowed by Acme." },
  });
});

it("says that the company doesn't allow a plugin, and offers only what the Home still does with it", async () => {
  const client = await host();
  const { provides } = mockCompanyState("limited")!;
  client.mockCompany("limited", { provides: { ...provides, plugins: [] } });
  await render(detail("plg_linear"));
  await until(() => has(undefined, "Remove Linear"), "the plugin loaded");
  expect(row(page(), ({ key }) => key === "state")).toMatchObject({
    label: "Not allowed by Acme.",
  });
  const pressable = () => rows(page()).filter(({ kind }) => kind === "button");
  const labels = pressable().map(({ label }) => label);
  for (const refused of ["Start Import backlog", "Finish setting up Project updates"])
    expect(labels).not.toContain(refused);
  expect(labels.filter((label) => label.startsWith("Version"))).toEqual([]);
  expect(page().sections.map(({ key }) => key)).not.toContain("needs");
  for (const kept of ["Rename", "Work workspace", "Remove Linear"]) expect(labels).toContain(kept);
  // A webhook that waits for its setup can only be removed.
  await press(undefined, "Project updates");
  const sheet = "Set up Project updates";
  await until(() => has(sheet, "Remove webhook"), "its sheet opened");
  expect(has(sheet, "Done")).toBe(false);
});
