// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { accessCopy } from "@opensteer/client/access";
import type { NativeSettingsPageProps } from "../screens/native-settings-page.types.js";
import { createFakeIphoneApps } from "../iphone-apps/fake-bridge.js";
import { IphoneAppsController } from "../iphone-apps/controller.js";
import { IphoneAppsProvider } from "../iphone-apps/context.js";
import { createPhoneSetupFile } from "./setup-file.js";
const state = vi.hoisted(() => ({
  platform: { OS: "ios" },
  reset: vi.fn(),
  back: vi.fn(),
  page: null as NativeSettingsPageProps | null,
  sheet: null as NativeSettingsPageProps | null,
}));
vi.mock("react-native", () => ({ Platform: state.platform }));
vi.mock("../computers/phone-noun.js", () => ({
  get thisPhoneNoun() {
    return state.platform.OS === "ios" ? "iPhone" : "phone";
  },
}));
vi.mock("@react-navigation/native", () => ({
  usePreventRemove: vi.fn(),
  useNavigation: () => ({ setOptions: vi.fn(), goBack: state.back }),
}));
vi.mock("../navigation-ref.js", () => ({ resetToDeployment: state.reset }));
vi.mock("../ui/mobile-client-context.js", () => ({}));
vi.mock("../screens/native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    if (props.sheet) state.sheet = props;
    else state.page = props;
    return null;
  },
}));
const { AccessPhoneSetup } = await import("./access-phone-setup.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, host: MockHostClient, controller: IphoneAppsController;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  controller?.dispose();
  state.page = null;
  state.sheet = null;
  vi.clearAllMocks();
});
const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const row = (key: string, page = state.page) =>
  page?.sections.flatMap((s) => s.rows).find((r) => r.key === key);
const tap = async (key: string, page = state.page) => {
  const r = row(key, page);
  if (r?.kind === "chips" && r.thing) return act(async () => r.thing!.onOpen());
  if (!r || !(r.kind === "primary" || r.kind === "button" || r.kind === "choice") || r.disabled)
    throw new Error(
      "cannot tap " + key + " in " + page?.sections.flatMap((s) => s.rows.map((r) => r.key)),
    );
  await act(async () => r.onPress());
};
async function open(platform: "ios" | "android" = "ios") {
  state.platform.OS = platform;
  host = new MockHostClient({ accessRulesAvailable: true, latencyMs: 0 });
  await host.load();
  // The mock Home has one phone. Let Add return that disabled device, while
  // exercising real persistence, reads, edits and revision checks.
  const { deviceId } = (await host.getAccess()).devices[2]!;
  await host.setAccess({ kind: "device", deviceId, access: "none", reset: true });
  const fake = createFakeIphoneApps({
    platform,
    offers: platform === "ios" ? ["apple-calendar"] : [],
  });
  const file = createPhoneSetupFile({
    filePath: "phone/setup",
    privateFiles: new MemoryPrivateFilesystem(),
  });
  controller = new IphoneAppsController({
    bridge: fake.bridge,
    setupFile: file,
    shownApprovals: { read: async () => [], write: async () => undefined },
  });
  await controller.load();
  const add = vi.spyOn(controller, "add").mockResolvedValue({ kind: "added", runnerId: deviceId });
  const ask = vi.spyOn(controller, "requestPermission");
  const save = vi.spyOn(host, "setAccess");
  root = createRoot(document.createElement("div"));
  const mount = async (key: number) => {
    await act(async () =>
      root.render(
        <IphoneAppsProvider controller={controller}>
          <AccessPhoneSetup key={key} host={host} deploymentId={deploymentId} />
        </IphoneAppsProvider>,
      ),
    );
    await vi.waitFor(() => expect(row("add")).toBeDefined());
  };
  await mount(1);
  return { deviceId, add, save, ask, file, mount };
}
it.each(["ios", "android"] as const)(
  "edits a %s draft without enrolling or prompting and adds only on confirm",
  async (platform) => {
    const { add, ask, deviceId, save } = await open(platform);
    expect(row("allow")).toMatchObject({ label: "Full access", selected: true });
    expect(row("add")?.label).toBe(platform === "ios" ? "Add this iPhone" : "Add this phone");
    await tap("none");
    expect(row("customize")).toBeUndefined();
    await tap("ask");
    await tap("customize");
    expect(row("ask", state.sheet)).toMatchObject({ selected: true });
    await tap("done", state.sheet);
    expect(add).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await tap("add");
    await vi.waitFor(() => expect(state.reset).toHaveBeenCalledWith(deploymentId));
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        access: expect.objectContaining({ use: false, files: false, commands: false }),
      }),
    );
    expect(save.mock.calls.at(-1)?.[0]).toEqual({ kind: "device", deviceId, access: "ask" });
    expect(ask).not.toHaveBeenCalled();
  },
);
it("restores the customized draft and sends the rules before enabling after a conflict", async () => {
  const { save, add, ask, file, mount, deviceId } = await open();
  await tap("customize");
  await tap("plugins", state.sheet);
  await tap("apple-calendar", state.sheet);
  await tap("refuse", state.sheet);
  await act(async () => state.sheet!.sheet!.onClose());
  expect(row("customize")?.label).toContain("1");
  expect(add).not.toHaveBeenCalled();
  save.mockResolvedValueOnce({
    type: "access.set",
    outcome: "conflict",
    message: accessCopy.conflict,
    revision: null,
    decision: null,
  });
  await tap("add");
  await vi.waitFor(() =>
    expect(state.page?.sections.some((s) => s.footer?.text === accessCopy.conflict)).toBe(true),
  );
  expect((await host.getAccess()).devices[2]?.access).toBe("none");
  expect((await file.read())[deploymentId]?.rules).toHaveLength(2);
  expect(state.reset).not.toHaveBeenCalled();
  await mount(2);
  expect(row("customize")?.label).toContain("1");
  await tap("add");
  await vi.waitFor(() => expect(state.reset).toHaveBeenCalledOnce());
  expect(save.mock.calls.slice(-2).map(([change]) => change)).toMatchObject([
    {
      kind: "plugin",
      pluginId: "apple-calendar",
      source: { kind: "device", deviceId },
      rule: "refuse",
    },
    { kind: "device", deviceId, access: "allow" },
  ]);
  expect(save.mock.calls.every(([, revision]) => !!revision)).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  expect(await file.read()).toEqual({});
});
it("stops before enabling the phone when a restriction it saved is cleared elsewhere", async () => {
  const { deviceId } = await open();
  await tap("customize");
  await tap("plugins", state.sheet);
  await tap("apple-calendar", state.sheet);
  await tap("refuse", state.sheet);
  await act(async () => state.sheet!.sheet!.onClose());
  // Another device clears Calendar's refusal as soon as setup saves it, while the phone is off.
  const dispatch = host.dispatch.bind(host);
  vi.spyOn(host, "dispatch").mockImplementation(async (command, ...rest) => {
    const result = await dispatch(command, ...rest);
    if (
      command.type === "access.set" &&
      command.change.kind === "plugin" &&
      command.change.rule === "refuse"
    )
      await dispatch({
        type: "access.set",
        idempotencyKey: "elsewhere",
        change: { ...command.change, rule: null },
      });
    return result;
  });
  const read = () => host.getAccess();
  await tap("add");
  await vi.waitFor(() =>
    expect(state.page?.sections.some((s) => s.footer?.text === accessCopy.conflict)).toBe(true),
  );
  expect((await read()).devices.find((device) => device.deviceId === deviceId)?.access).toBe(
    "none",
  );
  expect(state.reset).not.toHaveBeenCalled();
});

it("defers without adding a phone or making a change", async () => {
  const { add, save } = await open();
  await tap("later");
  await vi.waitFor(() => expect(state.back).toHaveBeenCalledOnce());
  expect(add).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it("persists No access on Add without asking iOS for permission", async () => {
  const { deviceId, save, ask } = await open("android");
  await tap("none");
  await tap("add");
  await vi.waitFor(() => expect(state.reset).toHaveBeenCalledWith(deploymentId));
  expect(save).toHaveBeenCalledExactlyOnceWith(
    { kind: "device", deviceId, access: "none" },
    expect.any(String),
  );
  expect(ask).not.toHaveBeenCalled();
});
it("never retries over a phone that another device already enabled", async () => {
  const { deviceId, save, file } = await open();
  await act(async () => {
    await host.setAccess({ kind: "device", deviceId, access: "ask" });
  });
  save.mockClear();
  await tap("add");
  await vi.waitFor(() =>
    expect(state.page?.sections.find((s) => s.key === "failure")?.footer?.text).toContain(
      "already enabled",
    ),
  );
  expect(save).not.toHaveBeenCalled();
  expect(await file.read()).toEqual({});
});
