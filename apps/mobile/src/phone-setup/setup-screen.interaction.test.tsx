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
import { createPhoneSetupFile } from "./setup-file.js";
const state = vi.hoisted(() => ({
  platform: { OS: "ios" },
  reset: vi.fn(),
  back: vi.fn(),
  page: null as NativeSettingsPageProps | null,
  sheet: null as NativeSettingsPageProps | null,
  settings: vi.fn(async () => undefined),
  host: null as MockHostClient | null,
  /** The gate stands in setup's place. */
  gate: false,
  /** Leaving is prevented, as of what is on screen. */
  held: false,
}));
vi.mock("react-native", () => ({
  Platform: state.platform,
  Linking: { openSettings: state.settings },
}));
vi.mock("../computers/phone-noun.js", () => ({
  get thisPhoneNoun() {
    return state.platform.OS === "ios" ? "iPhone" : "phone";
  },
}));
vi.mock("@react-navigation/native", async () => {
  const { useLayoutEffect } = await import("react");
  return {
    usePreventRemove: (held: boolean) =>
      useLayoutEffect(() => {
        state.held = held;
        return () => void (state.held = false);
      }, [held]),
    useNavigation: () => ({ setOptions: vi.fn(), goBack: state.back }),
  };
});
vi.mock("../navigation-ref.js", () => ({
  // As React Navigation does: nothing happens while leaving is prevented.
  resetToDeployment: (id: string) => void (state.held || state.reset(id)),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useHostValue: (_host: unknown, _select: unknown, fallback: unknown) => fallback,
}));
vi.mock("../ui/integration-icon.js", () => ({ RowMarkIcon: () => null }));
vi.mock("../screens/deployment-gate.js", () => ({
  useAttachedHost: () => state.host,
  DeploymentGate: () => {
    state.gate = true;
    return null;
  },
}));
vi.mock("../screens/native-settings-page.js", () => ({
  NativeSettingsPage: (props: NativeSettingsPageProps) => {
    if (props.sheet) state.sheet = props;
    else state.page = props;
    return null;
  },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, SetUpPhoneScreen: typeof import("./setup-screen.js").SetUpPhoneScreen;
let host: MockHostClient, controller: IphoneAppsController;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  controller?.dispose();
  state.page = null;
  state.sheet = null;
  state.gate = false;
  vi.clearAllMocks();
});
const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const row = (key: string, page = state.page) =>
  page?.sections.flatMap((s) => s.rows).find((r) => r.key === key);
const tap = async (key: string, page = state.page) => {
  const r = row(key, page);
  if (!r || !(r.kind === "primary" || r.kind === "button" || r.kind === "choice") || r.disabled)
    throw new Error(
      "cannot tap " + key + " in " + page?.sections.flatMap((s) => s.rows.map((r) => r.key)),
    );
  await act(async () => r.onPress());
};
const choose = async (key: string, value: string) => {
  const r = row(key, state.sheet);
  if (r?.kind !== "chips") throw new Error("no choice for " + key);
  await act(async () => r.onChange(value));
};
async function open(platform: "ios" | "android" = "ios") {
  state.platform.OS = platform;
  // What the phone shares is decided once, by its platform.
  vi.resetModules();
  ({ SetUpPhoneScreen } = await import("./setup-screen.js"));
  const { IphoneAppsProvider } = await import("../iphone-apps/context.js");
  host = state.host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  // The device the Home enrols, off until setup's own choices are saved.
  const deviceId = host.mockPhoneSignIn({ name: "Alex's phone", platform });
  const fake = createFakeIphoneApps({
    platform,
    ...(platform === "ios" ? {} : { offers: [] }),
  });
  const file = createPhoneSetupFile({
    filePath: "phone/setup",
    privateFiles: new MemoryPrivateFilesystem(),
  });
  controller = new IphoneAppsController({
    bridge: fake.bridge,
    setupFile: file,
    deliverLeave: async () => "removed",
  });
  await controller.load();
  const add = vi.spyOn(controller, "add").mockResolvedValue({ kind: "added", runnerId: deviceId });
  const ask = vi.spyOn(controller, "requestPermission");
  const save = vi.spyOn(host, "setAccess");
  root = createRoot(document.createElement("div"));
  const mount = async (key: number, ready = () => expect(row("add")).toBeDefined()) => {
    await act(async () =>
      root.render(
        <IphoneAppsProvider controller={controller}>
          <SetUpPhoneScreen key={key} route={{ params: { deploymentId } } as never} />
        </IphoneAppsProvider>,
      ),
    );
    await vi.waitFor(ready);
  };
  await mount(1);
  return { deviceId, add, save, ask, file, mount, device: fake.device };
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
    if (platform === "ios") {
      await tap("customize");
      expect(row("ask", state.sheet)).toMatchObject({ selected: true });
      await tap("done", state.sheet);
    } else expect(row("customize")).toBeUndefined();
    expect(add).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await tap("add");
    // An iPhone goes on to what iOS keeps off; an Android phone has nothing to turn on.
    if (platform === "ios") {
      await vi.waitFor(() => expect(row("photos")).toBeDefined());
      await tap("done");
    }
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
  await choose("calendar", "refuse");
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
  expect(
    (await host.getAccess()).devices.find((device) => device.deviceId === deviceId)?.access,
  ).toBe("none");
  expect((await file.read())[deploymentId]?.rules).toHaveLength(2);
  expect(state.reset).not.toHaveBeenCalled();
  await mount(2);
  expect(row("customize")?.label).toContain("1");
  await tap("add");
  await vi.waitFor(() => expect(row("photos")).toBeDefined());
  // What the person refused is not theirs to turn on.
  expect(row("calendar")).toBeUndefined();
  expect(save.mock.calls.slice(-2).map(([change]) => change)).toMatchObject([
    { kind: "calendar", deviceId, rule: "refuse" },
    { kind: "device", deviceId, access: "allow" },
  ]);
  expect(save.mock.calls.every(([, revision]) => !!revision)).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  expect(await file.read()).toEqual({});
});
it("stops before enabling the phone when a restriction it saved is cleared elsewhere", async () => {
  const { deviceId } = await open();
  await tap("customize");
  await choose("calendar", "refuse");
  await act(async () => state.sheet!.sheet!.onClose());
  // Another device clears Calendar's refusal as soon as setup saves it, while the phone is off.
  const dispatch = host.dispatch.bind(host);
  vi.spyOn(host, "dispatch").mockImplementation(async (command, ...rest) => {
    const result = await dispatch(command, ...rest);
    if (
      command.type === "access.set" &&
      command.change.kind === "calendar" &&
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

it("says why there is nothing to choose while the Home can't be reached, not an empty card", async () => {
  const { mount } = await open();
  const away = new MockHostClient({ latencyMs: 0 });
  vi.spyOn(away.connection, "getSnapshot").mockReturnValue({
    ...away.connection.getSnapshot(),
    phase: "connecting",
    showInterruption: true,
  });
  Object.assign(away, { getAccess: () => new Promise(() => undefined) });
  state.host = away;
  state.page = null;
  state.gate = false;
  await mount(2, () => expect(state.gate).toBe(true));
  expect(state.page).toBeNull();
  away.dispose();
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

it("turns on what agents may use one at a time, and says what iOS allowed", async () => {
  const { ask, device } = await open();
  await tap("customize");
  await choose("location", "refuse");
  await act(async () => state.sheet!.sheet!.onClose());
  await tap("add");
  await vi.waitFor(() => expect(row("photos")).toBeDefined());
  expect(ask).not.toHaveBeenCalled();
  expect(
    state.page?.sections[0]?.rows.map((r) => r.kind === "button" && [r.label, r.acts, r.spoken]),
  ).toEqual([
    ["Photos", "Turn on", "Turn on Photos"],
    ["Calendar", "Turn on", "Turn on Calendar"],
    ["Contacts", "Turn on", "Turn on Contacts"],
    ["Reminders", "Turn on", "Turn on Reminders"],
  ]);
  device.answerPermissionWith("photos", "limited");
  await tap("photos");
  expect(row("photos")).toMatchObject({ label: "Photos", detail: "Only the photos you picked" });
  await tap("photos");
  expect(device.calls).toContain("choosePhotos");
  device.answerPermissionWith("calendar", "write-only");
  await tap("calendar");
  expect(row("calendar")).toMatchObject({ detail: "Agents can add, not read" });
  device.answerPermissionWith("contacts", "denied");
  await tap("contacts");
  expect(row("contacts")).toMatchObject({
    detail: "Off in iPhone Settings",
    acts: "Open Settings",
    spoken: "Open Settings for Contacts",
  });
  await tap("contacts");
  expect(state.settings).toHaveBeenCalledOnce();
  await tap("reminders");
  expect(row("reminders")).toMatchObject({ kind: "text", detail: "On" });
  // Turned back on in iPhone Settings, it reads so when the person returns.
  await act(async () => device.setPermission("contacts", "granted"));
  expect(row("contacts")).toMatchObject({ kind: "text", detail: "On" });
  await tap("done");
  expect(state.reset).toHaveBeenCalledWith(deploymentId);
});
