// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  PresenceCancelledError,
  signInAgainToContinue,
  HostClientRequestError,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { accessCopy as words } from "@opensteer/client/access";
import type { NativeSettingsPageProps } from "./native-settings-page.types.js";
const state = vi.hoisted(() => ({
  host: null as MockHostClient | null,
  page: null as NativeSettingsPageProps | null,
  sheet: null as NativeSettingsPageProps | null,
  navigate: vi.fn(),
  back: vi.fn(),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ setOptions: vi.fn(), navigate: state.navigate, goBack: state.back }),
}));
vi.mock("./deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => null,
}));
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    if (props.sheet) state.sheet = props;
    else state.page = props;
    return null;
  },
}));
const { AccessScreen, ChooseAppsScreen, DevicePluginsScreen } = await import("./access-page.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
afterEach(() => {
  act(() => root?.unmount());
  state.host?.dispose();
  state.host = null;
  state.page = null;
  state.sheet = null;
  vi.clearAllMocks();
});
const rows = (page = state.page) => page?.sections.flatMap((s) => s.rows) ?? [];
const get = (label: string, page = state.page) => rows(page).find((r) => r.label === label);
async function tap(label: string, page = state.page) {
  const row = get(label, page);
  if (
    !row ||
    !(row.kind === "choice" || row.kind === "primary" || row.kind === "button") ||
    row.disabled
  )
    throw new Error(
      "Can't tap " +
        label +
        " among " +
        rows(page)
          .map((r) => r.label)
          .join(","),
    );
  await act(async () => row.onPress());
}
async function change(label: string, value: string, page = state.page) {
  const row = get(label, page);
  if (!row || !(row.kind === "input" || row.kind === "chips"))
    throw new Error("No menu or field " + label);
  await act(async () => row.onChange(value));
}
async function mount(element: ReactElement) {
  await act(async () => root.render(element));
}
async function setup() {
  const host = (state.host = new MockHostClient({
    accessRulesAvailable: true,
    latencyMs: 0,
    iphoneScreen: "ready",
  }));
  await host.load();
  root = createRoot(document.createElement("div"));
  const { devices } = await host.getAccess();
  const [studio, air, phone] = devices;
  const open = (page: string, deviceId = air!.deviceId) =>
    mount(
      <AccessScreen
        route={{ params: { deploymentId: "home", destination: { page, deviceId } } } as never}
      />,
    );
  const picker = () =>
    mount(
      <ChooseAppsScreen
        route={{ params: { deploymentId: "home", deviceId: studio!.deviceId } } as never}
      />,
    );
  const plugins = (deviceId = air!.deviceId) =>
    mount(<DevicePluginsScreen route={{ params: { deploymentId: "home", deviceId } } as never} />);
  return { host, open, picker, plugins, studio: studio!, air: air!, phone: phone! };
}
function installed(host: MockHostClient) {
  const key = "integration.computer.apps.installed";
  const read = vi.fn(host.rpc[key]);
  Object.defineProperty(host.rpc, key, { value: read, configurable: true });
  return read;
}
const shows = async (label: string) => vi.waitFor(() => expect(get(label)).toBeDefined());
it("edits exceptions, removes them and opens the installed app picker", async () => {
  const { open, studio } = await setup();
  await open("apps", studio.deviceId);
  await shows("Slack");
  expect(get("Allow all apps")).toMatchObject({ selected: true });
  expect(get("Messages")).toMatchObject({ kind: "chips", value: "refuse" });
  await change("Messages", "remove");
  await vi.waitFor(() => expect(get("Messages")).toBeUndefined());
  await tap("Specific apps");
  await vi.waitFor(() =>
    expect(get("Specific apps")).toMatchObject({ selected: true, disabled: false }),
  );
  await tap("Choose apps");
  expect(state.navigate).toHaveBeenCalledWith("SettingsChooseApps", {
    deviceId: studio.deviceId,
    deploymentId: "home",
  });
  await tap(words.rule.refuse);
  await vi.waitFor(() => expect(get("Choose apps")).toBeUndefined());
});
it("reads beyond 100, searches the whole Mac, and changes a single app", async () => {
  const { host, picker } = await setup();
  const read = installed(host);
  await picker();
  await shows("Next apps");
  await tap("Next apps");
  await shows("Previous apps");
  await tap("Next apps");
  await shows("Zed");
  expect(read.mock.calls.map(([input]) => input.offset)).toEqual([0, 50, 100]);
  await change("Zed", "ask");
  await vi.waitFor(() => expect(get("Zed")).toMatchObject({ value: "ask", disabled: false }));
  await act(async () => state.page?.search?.onChange("Keynote"));
  await shows("Keynote");
  expect(get("Zed")).toBeUndefined();
  await act(async () => state.page?.search?.onChange("not-an-app"));
  await vi.waitFor(() => expect(rows().some((r) => r.label.includes("No app called"))).toBe(true));
  await tap("Done");
  expect(state.back).toHaveBeenCalledOnce();
});
it("checks only specific apps and handles an offline Mac", async () => {
  const { host, picker, studio } = await setup();
  await host.setAccess({ kind: "apps", deviceId: studio.deviceId, rule: "selected" });
  await picker();
  await shows("Arc");
  expect(get("Arc")).toMatchObject({ selected: false, multiple: true });
  await tap("Arc");
  await vi.waitFor(() => expect(get("Arc")).toMatchObject({ selected: true, disabled: false }));
  await tap("Arc");
  await vi.waitFor(() => expect(get("Arc")).toMatchObject({ selected: false, disabled: false }));
  installed(host).mockResolvedValueOnce({
    ok: true,
    data: { apps: [], total: 0, unavailableReason: "offline" },
  });
  await act(async () => state.page?.search?.onChange("a"));
  await shows("Studio Mac is offline.");
  await tap("Try again");
  await shows("Arc");
});
it("offers only the three screen decisions and closes editing when the phone is off", async () => {
  const { host, open, phone } = await setup();
  await open("apps", phone.deviceId);
  await shows("Ask first");
  expect(rows().map((r) => r.label)).toEqual(["Allow", "Ask first", "Don’t allow"]);
  await tap("Allow");
  await vi.waitFor(() => expect(get("Allow")).toMatchObject({ selected: true, disabled: false }));
  await act(async () => {
    await host.setAccess({ kind: "device", deviceId: phone.deviceId, access: "none" });
  });
  expect(rows()).toHaveLength(0);
  expect(state.page?.sections.at(-1)?.footer?.text).toContain("No access");
});
it("checks folder overlaps and persists modes, removal and where tasks run", async () => {
  const { open, host } = await setup();
  await open("files");
  await shows("Run tasks here");
  const tasks = get("Run tasks here");
  if (tasks?.kind !== "toggle") throw new Error("no tasks");
  await act(async () => tasks.onChange(true));
  await vi.waitFor(() =>
    expect(get("Run tasks here")).toMatchObject({ value: true, disabled: false }),
  );
  await tap("Specific folders");
  await shows("Add a folder");
  await tap("Add a folder");
  const add = async (path: string) => {
    await change("Folder path", path, state.sheet);
    await tap("Add a folder", state.sheet);
  };
  await add("Documents");
  expect(state.sheet?.sections[0]?.footer?.text).toContain("full folder path");
  await add("/Users/tim/Documents");
  await shows("/Users/tim/Documents");
  expect(get("/Users/tim/Documents")).toMatchObject({ value: "read" });
  await change("/Users/tim/Documents", "read-write");
  await vi.waitFor(() =>
    expect(get("/Users/tim/Documents")).toMatchObject({ value: "read-write", disabled: false }),
  );
  await tap("Add a folder");
  for (const [path, text] of [
    ["/Users/tim/Documents", "already picked"],
    ["/Users/tim/Documents/Taxes", "is inside"],
    ["/Users/tim", "Remove that one first"],
  ] as const) {
    await add(path);
    expect(state.sheet?.sections[0]?.footer?.text).toContain(text);
  }
  await act(async () => state.sheet?.sheet?.onClose());
  await change("/Users/tim/Documents", "remove");
  await vi.waitFor(async () =>
    expect((await host.getAccess()).devices[1]?.files?.folders).toEqual([]),
  );
  expect(state.page?.sections.at(-1)?.footer?.text).toContain("Tasks run on Studio Mac");
});
it("shows held access after a conflict, without silently resubmitting", async () => {
  const { open, host } = await setup();
  await open("files");
  await shows("Specific folders");
  const save = vi.spyOn(host, "setAccess").mockResolvedValueOnce({
    outcome: "conflict",
    type: "access.set",
    message: words.conflict,
    decision: null,
    revision: null,
  });
  await tap("Specific folders");
  await vi.waitFor(() =>
    expect(state.page?.sections.some((s) => s.footer?.text === words.conflict)).toBe(true),
  );
  expect(get("All files and commands")).toMatchObject({ selected: true });
  expect(save).toHaveBeenCalledTimes(1);
});
it("changes, finds and opens the plugins on the device in view", async () => {
  const { host, plugins, air } = await setup();
  await plugins();
  await shows("Calendar");
  expect(state.page?.search).toMatchObject({ title: "Plugins", returnsTo: air.name });
  expect(state.page?.sections.map((s) => s.title)).toContain("Comes with this Mac");
  await change("Calendar", "ask");
  await vi.waitFor(() => expect(get("Calendar")).toMatchObject({ value: "ask", disabled: false }));
  await act(async () => state.page?.search?.onChange("calen"));
  expect(rows().map((r) => r.label)).toEqual(["Calendar", "See all plugins"]);
  await act(async () => state.page?.search?.onChange("nothing like it"));
  expect(rows()[0]?.label).toBe("No plugins match your search.");
  await act(async () => state.page?.search?.onChange(""));
  const calendar = get("Calendar");
  if (calendar?.kind !== "chips") throw new Error("Calendar has no choice");
  await act(async () => calendar.thing!.onOpen());
  expect(state.navigate).toHaveBeenCalledWith("PluginDetail", {
    deploymentId: "home",
    pluginId: "apple-calendar",
    source: { kind: "device", deviceId: air.deviceId },
  });
  await tap("See all plugins");
  expect(state.navigate).toHaveBeenCalledWith("SettingsPlugins", { deploymentId: "home" });
  // Where the device is off there is nothing to choose, and a plugin still opens.
  await act(async () => {
    await host.setAccess({ kind: "device", deviceId: air.deviceId, access: "none" });
  });
  await vi.waitFor(() =>
    expect(get("Calendar")).toMatchObject({ kind: "button", detail: "Don’t allow" }),
  );
});

it("says which plugins macOS keeps off, and where to turn them on", async () => {
  const { host, plugins, air } = await setup();
  const machine = host.getSnapshot().machines.find(({ id }) => id === air.deviceId)!;
  Object.assign(machine, { facts: { permissions: { calendars: "denied", contacts: "granted" } } });
  await plugins();
  await shows("Calendar");
  expect(get("Calendar")).toMatchObject({
    value: "allow",
    thing: { detail: "Off in macOS. Turn it on from MacBook Air." },
  });
  for (const on of ["Contacts", "Reminders"])
    expect(get(on)).toMatchObject({ value: "allow", thing: { detail: null } });
});

it("rolls back a cancelled presence check, and says when sign-in is required", async () => {
  const { host, open } = await setup();
  await open("files");
  await shows("Specific folders");
  const save = vi
    .spyOn(host, "setAccess")
    .mockRejectedValueOnce(new PresenceCancelledError())
    .mockRejectedValueOnce(signInAgainToContinue());
  await tap("Specific folders");
  await vi.waitFor(() =>
    expect(get("All files and commands")).toMatchObject({ selected: true, disabled: false }),
  );
  expect(state.page?.sections.find((s) => s.key === "access-save")).toBeUndefined();
  await tap("Specific folders");
  await vi.waitFor(() =>
    expect(state.page?.sections.find((s) => s.key === "access-save")?.footer?.text).toContain(
      "Sign in again",
    ),
  );
  expect(save).toHaveBeenCalledTimes(2);
  expect(get("All files and commands")).toMatchObject({ selected: true });
});
it("never fills a failed read with defaults and can retry it", async () => {
  const { host, open } = await setup();
  vi.spyOn(host, "getAccess").mockRejectedValueOnce(
    new HostClientRequestError({ code: "internal", status: 503, message: "failed" }),
  );
  await open("files");
  const retry = () => state.page?.sections.find((s) => s.key === "access-read")?.footer?.link;
  await vi.waitFor(() => expect(retry()?.label).toBe("Try again"));
  expect(get("All files and commands")).toBeUndefined();
  await act(async () => retry()!.onPress());
  await shows("All files and commands");
});
it("does not send twice while a change is being confirmed", async () => {
  const { host, open } = await setup();
  await open("files");
  await shows("Specific folders");
  const original = host.setAccess.bind(host);
  const pending = Promise.withResolvers<void>();
  const save = vi.spyOn(host, "setAccess").mockImplementationOnce(async (...args) => {
    await pending.promise;
    return original(...args);
  });
  const row = get("Specific folders");
  if (row?.kind !== "choice") throw new Error("no folders");
  await act(async () => {
    row.onPress();
    row.onPress();
  });
  expect(get("Specific folders")).toMatchObject({ selected: true, disabled: true });
  await act(async () => pending.resolve());
  await vi.waitFor(() =>
    expect(get("Specific folders")).toMatchObject({ selected: true, disabled: false }),
  );
  expect(save).toHaveBeenCalledOnce();
});
