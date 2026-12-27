// @vitest-environment happy-dom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  AuthSessionIdSchema,
  DeploymentIdSchema,
  DeviceIdSchema,
  RunnerIdSchema,
} from "@opensteer/core";
import { accessRead } from "@opensteer/client/access";
import { HttpHostClient } from "@opensteer/client/host";
import { MockHostClient, MockPersonalHost } from "@opensteer/client/mock";
import { useHostSnapshot } from "@opensteer/client/react";
import type { DesktopLocalExecutionStatus } from "@opensteer/protocol/desktop";
import { desktopPreviewBridge } from "../../desktop/desktop-preview-bridge.js";
import { desktopSummaryFromAccess } from "../../desktop/desktop-deployment-selection.js";
import { observeLocalExecutionStatus } from "../../desktop/local-execution-status.js";
import { ShellContext } from "../app-shell.js";
import { DeviceRemovedScreen } from "./device-removed.js";
import { PopUpProvider } from "../pop-up.js";
import { FinishSetup, SetUpThisMac } from "./set-up-this-mac.js";
import { useThisDeviceLifecycle, type ThisDevice } from "./this-device.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
const laptopId = "rnr_33333333-3333-4333-8333-333333333333";
let root: Root | null = null;
let client: MockHostClient | null = null;
const container = () => document.body.querySelector("#root")!;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  client?.dispose();
  client = null;
  localStorage.clear();
  document.body.innerHTML = "";
});

function unboundSession() {
  const at = "2026-11-12T12:00:00.000Z";
  return {
    absoluteExpiresAt: at,
    createdAt: at,
    current: true,
    deviceId: null,
    deviceLabel: "Opensteer for Mac",
    expiresAt: at,
    form: "computer" as const,
    id: AuthSessionIdSchema.parse("ses_00000000-0000-4000-8000-000000000001"),
    lastSeenAt: at,
  };
}

async function attach(input: {
  readonly remote: "off" | "connect";
  readonly runnerId: string | null;
}) {
  const host = new MockHostClient({
    latencyMs: 0,
    ...(input.runnerId ? {} : { sessions: [unboundSession()] }),
  });
  client = host;
  if (input.remote === "connect")
    host.setPersonalRemoteAccessStatus({
      accountLink: null,
      generation: 1,
      mode: "connect",
      route: null,
      schemaVersion: 2,
    });
  const bridge = desktopPreviewBridge("?desktop-preview=first-run", true, {
    attached: {
      id: deploymentId,
      name: "Alex’s Opensteer",
      origin: "https://alex.connect.opensteer.invalid",
      hosting: null,
      runnerId: input.runnerId,
    },
    connectRunner: (token) => host.connectLocalRunner(token),
    host: host.rpc,
    leaveDevice: async () => {
      const result = await host.rpc["sessions.list"]({});
      if (!result.ok) throw new Error(result.error.message);
      const runnerId =
        input.runnerId ?? result.data.sessions.find((session) => session.current)?.deviceId;
      if (!runnerId) throw new Error("No device to remove");
      const removed = await host.rpc["commands.dispatch"]({
        type: "machine.revoke",
        machineId: runnerId,
        idempotencyKey: `preview-leave:${runnerId}`,
      });
      if (!removed.ok) throw new Error(removed.error.message);
    },
    transitionDelayMs: 0,
  })!;
  const access = await bridge.getDeploymentAccessSnapshot();
  const deployment = desktopSummaryFromAccess(access.deployments[0]!);
  vi.spyOn(bridge, "leaveDeployment");
  return { access, bridge, deployment, host };
}

/** The shell's own wiring of the lifecycle, without the rest of the workspace. */
function Shell({ setup }: { readonly setup: Awaited<ReturnType<typeof attach>> }) {
  const { snapshot } = useHostSnapshot(setup.host, () => false);
  const [status, setStatus] = useState<DesktopLocalExecutionStatus | null>(null);
  useEffect(
    () =>
      observeLocalExecutionStatus(setup.bridge, setup.deployment.id, setStatus, () => undefined),
    [setup],
  );
  const device = useThisDeviceLifecycle({
    bridge: setup.bridge,
    deployment: setup.deployment,
    hostClient: setup.host,
    hostingRunnerId: null,
    localStatus: status,
    onLocalStatus: setStatus,
    snapshot,
  });
  if (!device) return <p>Not a device</p>;
  if (device.membership.state === "removed")
    return (
      <DeviceRemovedScreen
        bridge={setup.bridge}
        deploymentId={device.deploymentId}
        name={device.opensteerName}
        onConnectAgain={device.openSetup}
        unconfirmed={status?.membership?.leaveUnconfirmed === true}
      />
    );
  if (device.step)
    return (
      <ShellContext
        value={
          {
            desktopBridge: setup.bridge,
            desktopDeployment: setup.deployment,
            hostClient: setup.host,
            snapshot,
          } as unknown as ShellContext
        }
      >
        <SetUpThisMac bridge={setup.bridge} device={device} />
      </ShellContext>
    );
  return (
    <PopUpProvider>
      <FinishSetup device={device} />
      <p data-testid="membership">{device.membership.state}</p>
      <p data-testid="cause">{device.cause?.kind ?? "none"}</p>
      <p>{device.cause && "detail" in device.cause ? device.cause.detail : null}</p>
      <button onClick={() => void device.leave()} type="button">
        Sign out and remove this computer
      </button>
    </PopUpProvider>
  );
}

async function render(setup: Awaited<ReturnType<typeof attach>>) {
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(container());
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <Shell setup={setup} />
      </MemoryRouter>,
    );
  });
}

async function waitForText(text: string | RegExp, what: string) {
  await vi.waitFor(
    () => {
      const content = document.body.textContent ?? "";
      if (typeof text === "string" ? !content.includes(text) : !text.test(content))
        throw new Error(`Never showed ${what}: ${content}`);
    },
    { timeout: 3_000 },
  );
}

function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLElement>("button, a")].find(
    (element) => element.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No ${name} control`);
  return found as HTMLButtonElement;
}

it.each([false, true])(
  "leaves setup when the handoff confirms this Mac joined, even after Add failed (%s)",
  async (pressAdd) => {
    const setup = await attach({ remote: "connect", runnerId: null });
    const id = DeploymentIdSchema.parse(deploymentId);
    const status = await setup.bridge.getLocalExecutionStatus({ deploymentId: id });
    const runnerId = RunnerIdSchema.parse(laptopId);
    let update!: (next: DesktopLocalExecutionStatus) => void;
    setup.bridge.onLocalExecutionStatusChanged = (listener) => {
      update = listener;
      return () => undefined;
    };
    const prepare = vi
      .spyOn(setup.bridge, "prepareDeviceSetup")
      .mockRejectedValue(new Error("No answer"));
    const save = vi.spyOn(setup.host, "setAccess");
    await render(setup);
    await waitForText("Add this computer to", "the setup step");
    if (pressAdd) {
      await act(async () => button("Add this computer").click());
      await waitForText(/confirm this computer was added/u, "the missing response");
    }
    const joined: DesktopLocalExecutionStatus = {
      ...status,
      membership: {
        state: "active",
        enrolled: true,
        generation: 1,
        runnerId,
        sessionState: "ready",
      },
      runner: { ...status.runner, state: "running", enrolled: true, runnerId },
    };
    // A prepared key alone isn't enrollment.
    await act(async () => update({ ...joined, runner: { ...joined.runner, enrolled: false } }));
    expect(button("Add this computer")).toBeDefined();
    await act(async () => update(joined));
    await waitForText("ready", "the workspace");
    expect(container().textContent).not.toContain("Add this computer");
    expect(localStorage.getItem(`opensteer.device-setup-deferred.v1:${deploymentId}`)).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(pressAdd ? 1 : 0);
    expect(save).not.toHaveBeenCalled();
  },
);

it("adds a new Mac in one screen, binds this session, then offers to turn on what macOS keeps off", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  await render(setup);
  await waitForText("Add this computer to", "the setup step");
  expect(container().querySelector('input[role="switch"]')).toBeNull();
  const here = container().querySelector(".join-device--here")!;
  expect(here.textContent).toContain("This computer");
  expect(here.querySelector('[role="status"]')?.textContent).toBe("New");
  await act(async () => button("Add this computer").click());
  await waitForText("Allow Computer Use", "the macOS step");

  const joined = setup.host
    .getSnapshot()
    .machines.find((machine) => machine.status === "online" && machine.name === "Preview MacBook");
  expect(joined?.access?.policy).toMatchObject({ browser: true, apps: true, reach: "owner" });
  const sessions = await setup.host.rpc["sessions.list"]({});
  if (!sessions.ok) throw new Error(sessions.error.message);
  expect(sessions.data.sessions.find((session) => session.current)?.deviceId).toBe(joined?.id);

  // The preview's Mac has Screen Recording on already.
  const turnOn = vi.spyOn(setup.bridge, "turnOnPermissions");
  await act(async () => button("Turn on").click());
  expect(turnOn).toHaveBeenCalledWith({ permissions: ["accessibility"] });
  // Allowing it in macOS is the only press it takes: the step sees it and goes on from there.
  await vi.waitFor(() => button("Continue"), { timeout: 3_000 });
  await act(async () => button("Continue").click());
  await waitForText("Sign out and remove this computer", "the workspace");
});

it("leaves macOS for later when it is skipped", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  const turnOn = vi.spyOn(setup.bridge, "turnOnPermissions");
  await render(setup);
  await waitForText("Add this computer to", "the setup step");
  await act(async () => button("Add this computer").click());
  await waitForText("Allow Computer Use", "the macOS step");
  await act(async () => button("Skip for now").click());
  await waitForText("Sign out and remove this computer", "the workspace");
  expect(turnOn).not.toHaveBeenCalled();
});

it("shows Added in place when macOS already allows what was chosen", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  setup.bridge.devicePermissions = async () => ({
    permissions: { accessibility: "granted", "screen-recording": "granted" },
  });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  await act(async () => button("Add this computer").click());
  await waitForText("Added", "the computer added in place");
  expect(container().querySelector(".join-device--here [role='status']")?.textContent).toBe(
    "Added",
  );
  expect(container().textContent).not.toContain("Allow Computer Use");
  expect(container().querySelector(".join-access__pick")?.hasAttribute("disabled")).toBe(true);
  await act(async () => button("Open Opensteer").click());
  await waitForText("Sign out and remove this computer", "the workspace");
});

it("applies what was chosen in the access dialog when this computer is added", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  expect(container().querySelector(".join-access__summary")?.textContent).toBe("Full access");
  await act(async () =>
    container().querySelector<HTMLButtonElement>(".join-access__pick")!.click(),
  );
  const ask = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (input) => input.closest("label")?.textContent?.startsWith("Ask first"),
  )!;
  await act(async () => ask.click());
  await act(async () => {
    [...document.querySelectorAll("button")].find((el) => el.textContent === "Done")!.click();
  });
  expect(container().querySelector(".join-access__summary")?.textContent).toBe("Ask first");
  await act(async () => button("Add this computer").click());
  await waitForText("Allow Computer Use", "the macOS step for apps");

  const joined = setup.host
    .getSnapshot()
    .machines.find((machine) => machine.status === "online" && machine.name === "Preview MacBook");
  const access = await setup.host.getAccess();
  expect(access.devices.find((device) => device.deviceId === joined?.id)?.access).toBe("ask");
});

it.each([true, false])("lets tasks run on an added computer as chosen: %s", async (on) => {
  const setup = await attach({ remote: "connect", runnerId: null });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  await act(async () =>
    container().querySelector<HTMLButtonElement>(".join-access__pick")!.click(),
  );
  const named = (name: string) =>
    [...document.querySelectorAll("button")].find((el) => el.textContent === name)!;
  await act(async () => named("Files and commands").click());
  const tasks = document.querySelector<HTMLInputElement>('input[role="switch"]')!;
  expect(tasks.closest("label")?.textContent).toBe("Run tasks here");
  expect(tasks.checked).toBe(true);
  if (!on) await act(async () => tasks.click());
  await act(async () => named("Done").click());
  await act(async () => button("Add this computer").click());
  await waitForText("Allow Computer Use", "the macOS step");
  const joined = joinedComputer(setup).id;
  expect(
    (await setup.host.getAccess()).devices.find((device) => device.deviceId === joined),
  ).toMatchObject({ access: "allow", files: { rule: "allow", runTasks: on } });
});

it("keeps unsaved choices when Add joined a new computer but lost its reply before applying access", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  const join = setup.bridge.setUpDevice.bind(setup.bridge);
  vi.spyOn(setup.bridge, "setUpDevice").mockImplementationOnce(async (input) => {
    await join(input);
    throw new Error("No answer");
  });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  await act(async () => button("Add this computer").click());
  await waitForText(/confirm this computer was added/u, "the lost reply");
  expect(joinedComputer(setup).access?.policy.use).toBe(false);
  expect(button("Add this computer").disabled).toBe(false);
});

it("keeps Add and Change off while a retry on a joined computer saves its choices", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  const save = setup.host.setAccess.bind(setup.host);
  let release = () => undefined as void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  vi.spyOn(setup.host, "setAccess").mockImplementation(async (change, revision) => {
    calls += 1;
    // The first attempt joins, then its first save is refused; the retry's first save is slow.
    if (calls === 1) throw new Error("No answer");
    if (calls === 2) await held;
    return save(change, revision);
  });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  await act(async () => button("Add this computer").click());
  await vi.waitFor(() => expect(button("Add this computer").disabled).toBe(false), {
    timeout: 3_000,
  });
  // The page stays where the person is.
  expect(container().querySelector(".inline-failure, [role=alert]")).not.toBeNull();
  expect(scrolled).not.toHaveBeenCalled();
  await act(async () => button("Add this computer").click());
  await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3_000 });
  const here = container().querySelector(".join-device--here [role='status']");
  expect(here?.textContent).toBe("Adding…");
  expect(button("Adding…").disabled).toBe(true);
  expect(container().querySelector(".join-access__pick")?.hasAttribute("disabled")).toBe(true);
  await act(async () => release());
  await waitForText("Allow Computer Use", "the macOS step");
});

it("changes nothing on a joined computer it finds already on, and says where to look", async () => {
  // macOS allows nothing yet, as a Mac that just joined.
  const setup = await attach({ remote: "connect", runnerId: null });
  // The first attempt joins, then its first save is refused, leaving the computer off.
  vi.spyOn(setup.host, "setAccess").mockRejectedValueOnce(new Error("No answer"));
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  await act(async () => button("Add this computer").click());
  await vi.waitFor(() => expect(button("Add this computer").disabled).toBe(false), {
    timeout: 3_000,
  });
  // Meanwhile it is turned on from Devices, without apps.
  const joined = DeviceIdSchema.parse(
    setup.host.getSnapshot().machines.find((machine) => machine.name === "Preview MacBook")!.id,
  );
  await act(async () => {
    await setup.host.setAccess({ kind: "apps", deviceId: joined, rule: "refuse" });
    await setup.host.setAccess({ kind: "device", deviceId: joined, access: "ask" });
  });
  expect(container().querySelector(".join-access__summary")?.textContent).toBe("Full access");
  const before = (await setup.host.getAccess()).devices.find((d) => d.deviceId === joined);
  const save = vi.spyOn(setup.host, "setAccess");
  save.mockClear();
  await act(async () => button("Add this computer").click());
  await waitForText("Added", "the computer added in place");
  expect(container().textContent).toContain(
    "This computer was already on, so nothing here changed. Check it in Devices.",
  );
  expect(save).not.toHaveBeenCalled();
  expect((await setup.host.getAccess()).devices.find((d) => d.deviceId === joined)).toEqual(before);
  // What it holds, not the choices that were never applied; and macOS isn't asked for those.
  expect(container().querySelector(".join-access__summary")?.textContent).toBe("Custom");
  expect(container().textContent).not.toContain("Allow Computer Use");
});

it("asks macOS for nothing in a setup picked up again after apps were turned off", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  await act(async () => button("Add this computer").click());
  await waitForText("Allow Computer Use", "the macOS step");
  act(() => root?.unmount());
  await setup.host.setAccess({
    kind: "apps",
    deviceId: DeviceIdSchema.parse(joinedComputer(setup).id),
    rule: "refuse",
  });
  await render(setup);
  await waitForText("Added", "the computer already added");
  await vi.waitFor(() =>
    expect(container().querySelector(".join-access__summary")?.textContent).toBe("Custom"),
  );
  expect(container().textContent).not.toContain("Allow Computer Use");
  await act(async () => button("Open Opensteer").click());
  await waitForText("Sign out and remove this computer", "the workspace");
});

it("asks macOS for nothing when Other apps is Off and no app is allowed", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  await act(async () =>
    container().querySelector<HTMLButtonElement>(".join-access__pick")!.click(),
  );
  const other = document.querySelector<HTMLSelectElement>('select[aria-label="Other apps"]')!;
  await act(async () => {
    other.value = "refuse";
    other.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    [...document.querySelectorAll("button")].find((el) => el.textContent === "Done")!.click();
  });
  await act(async () => button("Add this computer").click());
  await waitForText("Added", "the computer added in place");
  expect(container().textContent).not.toContain("Allow Computer Use");
});

it("offers no macOS permission until it knows what the computer allows", async () => {
  // Setup reopened on its macOS step, where nothing has been read yet and the read fails.
  const { bridge } = await attach({ remote: "connect", runnerId: null });
  const { deviceId } = (await client!.getAccess()).devices.find((device) => device.main)!;
  const reads = vi.spyOn(client!, "getAccess").mockRejectedValue(new Error("No answer"));
  const device = {
    choice: null,
    computerName: "Preview MacBook",
    machine: null,
    machineId: deviceId,
    notice: null,
    platform: "macos",
    settingUp: false,
    step: "macos",
  } as unknown as ThisDevice;
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(container());
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShellContext
          value={
            {
              desktopBridge: bridge,
              hostClient: client,
              snapshot: client!.getSnapshot(),
            } as unknown as ShellContext
          }
        >
          <SetUpThisMac bridge={bridge} device={device} />
        </ShellContext>
      </MemoryRouter>,
    ),
  );
  const offered = () =>
    [...container().querySelectorAll("button")].some(
      (element) => element.textContent === "Turn on" && !element.disabled,
    );
  const untilOffered = () => vi.waitFor(() => expect(offered()).toBe(true), { timeout: 3_000 });
  await waitForText("Couldn't load access settings.", "the failed read");
  expect(offered()).toBe(false);
  reads.mockRestore();
  await act(async () => button("Try again").click());
  await untilOffered();
  // Nor once a later read fails: what it last read may no longer hold.
  const later = vi.spyOn(client!, "getAccess").mockRejectedValue(new Error("No answer"));
  await act(async () => accessRead(client!).refresh());
  await waitForText("Couldn't load access settings.", "the failed refresh");
  expect(container().textContent).toContain("Allow Computer Use");
  expect(offered()).toBe(false);
  // Nor while a retry hasn't answered yet.
  let fail = () => undefined as void;
  later.mockImplementation(
    () => new Promise((_, reject) => (fail = () => reject(new Error("No answer")))),
  );
  await act(async () => button("Try again").click());
  expect(container().textContent).toContain("Allow Computer Use");
  expect(offered()).toBe(false);
  await act(async () => fail());
  await waitForText("Couldn't load access settings.", "the failed retry");
  later.mockRestore();
  await act(async () => button("Try again").click());
  await untilOffered();
});

it("says when it can't read what an added computer allows, and reads it again", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  setup.bridge.devicePermissions = async () => ({
    permissions: { accessibility: "granted", "screen-recording": "granted" },
  });
  // Every choice saves; the read that follows the last one, which turns it on, fails.
  const { getAccess, setAccess } = setup.host;
  const reads = vi.spyOn(setup.host, "getAccess");
  vi.spyOn(setup.host, "setAccess").mockImplementation(async (change, revision) => {
    if (change.kind === "device") reads.mockRejectedValue(new Error("No answer"));
    return setAccess.call(setup.host, change, revision);
  });
  await render(setup);
  await waitForText("What agents can use on this computer", "the access picker");
  await act(async () => button("Add this computer").click());
  await waitForText("Added", "the computer added in place");
  await waitForText("Couldn't load access settings.", "the failed read");
  expect(container().querySelector(".join-access__summary")).toBeNull();
  reads.mockImplementation(getAccess.bind(setup.host));
  await act(async () => button("Try again").click());
  await vi.waitFor(() =>
    expect(container().querySelector(".join-access__summary")?.textContent).toBe("Full access"),
  );
});

const joinedComputer = (setup: Awaited<ReturnType<typeof attach>>) =>
  setup.host.getSnapshot().machines.find((machine) => machine.name === "Preview MacBook")!;

it("opens the workspace with the fix when Home's Remote access is off, minting nothing", async () => {
  const setup = await attach({ remote: "off", runnerId: null });
  const before = setup.host.getSnapshot().machines.length;
  await render(setup);
  await waitForText("Add this computer to", "the setup step");
  await act(async () => button("Add this computer").click());
  await waitForText("use-from-anywhere", "the finish-setup cause");
  expect(setup.host.getSnapshot().machines).toHaveLength(before);
  // A reload keeps the workspace and its bar rather than asking again.
  act(() => root?.unmount());
  await render(setup);
  await waitForText("use-from-anywhere", "the remembered cause");
});

it("finishes a prepared attempt after renderer restart through enrollment instead of bind-only retries", async () => {
  const setup = await attach({ remote: "connect", runnerId: null });
  const prepared = await setup.bridge.prepareDeviceSetup({
    deploymentId: DeploymentIdSchema.parse(deploymentId),
    runnerName: "Prepared Mac",
  });
  const before = setup.host.getSnapshot().machines.length;
  await render(setup);
  await waitForText("This computer isn’t added yet", "the recovered setup bar");
  expect(setup.host.getSnapshot().machines).toHaveLength(before);
  await act(async () => button("Add this computer").click());
  await waitForText("Add this computer to", "the setup form");
  await act(async () => button("Add this computer").click());
  await waitForText("Allow Computer Use", "real enrollment followed by macOS setup");
  expect(
    setup.host.getSnapshot().machines.find((machine) => machine.id === prepared.runnerId)?.status,
  ).toBe("online");
  expect(
    (
      await setup.bridge.getLocalExecutionStatus({
        deploymentId: DeploymentIdSchema.parse(deploymentId),
      })
    ).runner.enrolled,
  ).toBe(true);
});

it("leaves through desktop main and shows the removed screen, which never signs back in by itself", async () => {
  const setup = await attach({ remote: "connect", runnerId: laptopId });
  await render(setup);
  await waitForText("ready", "a ready device");
  await act(async () => button("Sign out and remove this computer").click());
  expect(setup.bridge.leaveDeployment).toHaveBeenCalledWith({ deploymentId });
  await waitForText("This computer was removed from", "the removed screen");
  expect(
    (
      await setup.bridge.getLocalExecutionStatus({
        deploymentId: DeploymentIdSchema.parse(deploymentId),
      })
    ).runner.detail,
  ).not.toContain("unconfirmed");
  localStorage.setItem(`opensteer.device-set-up-again.v1:${deploymentId}`, "1");
  await expect(
    setup.bridge.select({ deploymentId: DeploymentIdSchema.parse(deploymentId) }),
  ).rejects.toThrow("removed");
  // Main must resume authorization before selection can open setup.
  await act(async () => button("Connect again").click());
  await waitForText("Add this computer to", "setup after Connect again");
});

it("sets up a new Mac over HttpHostClient even when the machine resource read is delayed", async () => {
  const seed = new MockHostClient({ latencyMs: 0, sessions: [unboundSession()] });
  client = seed;
  seed.setPersonalRemoteAccessStatus({
    accountLink: null,
    generation: 1,
    mode: "connect",
    route: null,
    schemaVersion: 2,
  });
  await seed.load();
  const home = new MockPersonalHost(seed);
  let gateMachineReads = false;
  const machineReadStarted = Promise.withResolvers<void>();
  const machineReadRelease = Promise.withResolvers<void>();
  const host = new HttpHostClient({
    baseUrl: "http://scoped-host",
    webSocketFactory: () => home.connect(),
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (gateMachineReads && url.pathname.endsWith("/resources.detail.get")) {
        const query = JSON.parse(url.searchParams.get("input")!);
        if (query.kind === "machine") {
          machineReadStarted.resolve();
          await machineReadRelease.promise;
        }
      }
      return home.fetch(input, init);
    },
  });
  try {
    await host.load();
    const bridge = desktopPreviewBridge("?desktop-preview=first-run", true, {
      attached: {
        id: deploymentId,
        name: "Alex’s Opensteer",
        origin: "https://alex.connect.opensteer.invalid",
        hosting: null,
        runnerId: null,
      },
      connectRunner: (token) => seed.connectLocalRunner(token),
      host: host.rpc,
      transitionDelayMs: 0,
    })!;
    const access = await bridge.getDeploymentAccessSnapshot();
    const deployment = desktopSummaryFromAccess(access.deployments[0]!);
    await render({ access, bridge, deployment, host: host as unknown as MockHostClient });
    await waitForText("Add this computer to", "the setup step");
    gateMachineReads = true;
    await act(async () => button("Add this computer").click());
    await machineReadStarted.promise;
    expect(container().textContent).not.toContain("This computer isn’t added yet");
    machineReadRelease.resolve();
    await waitForText("Allow Computer Use", "the macOS step without a false failure banner");

    const joined = await vi.waitFor(() => {
      const machine = host
        .getSnapshot()
        .machines.find(({ status, name }) => status === "online" && name === "Preview MacBook");
      if (!machine) throw new Error("The new Mac never reached the device list");
      return machine;
    });
    expect(joined.access?.preset).toBe("allow");
    expect(localStorage.getItem(`opensteer.device-setup-deferred.v1:${deploymentId}`)).toBeNull();
    const sessions = await seed.rpc["sessions.list"]({});
    if (!sessions.ok) throw new Error(sessions.error.message);
    expect(sessions.data.sessions.find((session) => session.current)?.deviceId).toBe(joined.id);
  } finally {
    host.dispose();
    home.dispose();
  }
});

it("clears stale failed and legacy bind setup state on an already-enrolled Mac", async () => {
  localStorage.setItem(`opensteer.device-setup-deferred.v1:${deploymentId}`, "failed");
  const host = new MockHostClient({ latencyMs: 0, sessions: [unboundSession()] });
  client = host;
  const bridge = desktopPreviewBridge("?desktop-preview=first-run", true, {
    attached: {
      id: deploymentId,
      name: "Alex’s Opensteer",
      origin: "https://alex.connect.opensteer.invalid",
      hosting: null,
      runnerId: laptopId,
    },
    host: host.rpc,
    transitionDelayMs: 0,
  })!;
  const access = await bridge.getDeploymentAccessSnapshot();
  const deployment = desktopSummaryFromAccess(access.deployments[0]!);
  await render({ access, bridge, deployment, host });
  await waitForText("ready", "recovered ready membership");
  expect(container().textContent).not.toContain("This computer isn’t added yet");
  expect(container().textContent).not.toContain("This computer couldn’t confirm your sign-in");
  expect(localStorage.getItem(`opensteer.device-setup-deferred.v1:${deploymentId}`)).toBeNull();
});

it("shows a bind failure from main's sessionState and clears it when retryDeviceConnection succeeds", async () => {
  const setup = await attach({ remote: "connect", runnerId: laptopId });
  const baseStatus = await setup.bridge.getLocalExecutionStatus({
    deploymentId: DeploymentIdSchema.parse(deploymentId),
  });
  let sessionState: "bind-failed" | "ready" = "bind-failed";
  setup.bridge.getLocalExecutionStatus = vi.fn(async () => ({
    ...baseStatus,
    membership: {
      ...baseStatus.membership!,
      sessionState,
      ...(sessionState === "bind-failed" ? { sessionDetail: "network down" } : {}),
    },
  }));
  const retry = vi.fn(async () => {
    sessionState = "ready";
  });
  setup.bridge.retryDeviceConnection = retry;

  await render(setup);
  await waitForText("This computer couldn’t confirm your sign-in", "main bind failure bar");
  await act(async () => button("Try again").click());
  expect(retry).toHaveBeenCalledWith({ deploymentId });
  await waitForText("ready", "ready after bind retry succeeds");
  expect(container().textContent).not.toContain("This computer couldn’t confirm your sign-in");
});

it("shows a Reconnect bar when an enrolled Mac's background Runner stopped and calls retryDeviceConnection", async () => {
  const setup = await attach({ remote: "connect", runnerId: laptopId });
  let runnerState: "failed" | "starting" = "failed";
  const baseStatus = await setup.bridge.getLocalExecutionStatus({
    deploymentId: DeploymentIdSchema.parse(deploymentId),
  });
  setup.bridge.getLocalExecutionStatus = vi.fn(async () => ({
    ...baseStatus,
    runner: {
      ...baseStatus.runner,
      detail: "Background Runner stopped.",
      state: runnerState,
    },
  }));
  const retry = vi.fn(async () => {
    runnerState = "starting";
  });
  setup.bridge.retryDeviceConnection = retry;

  await render(setup);
  await waitForText("This computer’s background connection stopped", "runner offline recovery bar");
  await act(async () => button("Reconnect").click());
  expect(retry).toHaveBeenCalledWith({ deploymentId });
  await vi.waitFor(() =>
    expect(container().textContent).not.toContain("This computer’s background connection stopped"),
  );
});
