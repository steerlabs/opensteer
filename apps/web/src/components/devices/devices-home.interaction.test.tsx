// @vitest-environment happy-dom
import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import { cloudSuggestionStorageKey, hostsDeployment } from "@opensteer/client/computers";
import type { ToolEntry } from "@opensteer/client/host";
import {
  MockCloudComputerAccount,
  MockHostClient,
  mockCloudComputerDeploymentId,
  mockMainComputerStatus,
  type MockMainComputerScene,
  withToolStep,
} from "@opensteer/client/mock";
import type { MachineSummary } from "@opensteer/protocol";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellContext, useShell } from "../app-shell.js";
import { AsleepStepLine, GateAsleepLine } from "../asleep-moment.js";
import { ConnectionGateView } from "../connection-shell.js";
import { SetupOpensteerSection } from "../settings/sections/setup-opensteer.js";
import { DevicesSection } from "./devices-page.js";
import { HomeFacts } from "./home-facts.js";
import { MainComputerHeldNotice } from "./main-computer-card.js";
import { createBrowserHostClient } from "../../host/browser-host-client.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let host: MockHostClient | undefined;
beforeEach(() => localStorage.clear());
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.dispose();
  host = undefined;
  vi.useRealTimers();
  localStorage.clear();
  document.body.replaceChildren();
});

type Snapshot = ReturnType<MockHostClient["getSnapshot"]>;

/** A Devices-sized shell: the mock Host's own snapshot, with only what a case changes. */
async function render(
  element: ReactNode,
  options: {
    readonly exposure?: "loopback" | "networked";
    readonly deploymentId?: string;
    readonly onThisComputer?: boolean;
    readonly cloud?: MockCloudComputerAccount;
    readonly machines?: (machines: readonly MachineSummary[]) => readonly MachineSummary[];
    readonly patch?: (snapshot: Snapshot) => Partial<Snapshot>;
    /** This Mac runs this Opensteer, which no account holds, and nobody is signed in. */
    readonly inviting?: boolean;
    /** What the Home says about its main computer: a move, a pause. */
    readonly main?: MockMainComputerScene;
    /** This is the computer it switches to, and it needs a new sign-in: what its button does. */
    readonly signInHere?: () => Promise<void>;
  } = {},
) {
  host = new MockHostClient({ latencyMs: 0 });
  if (options.main) host.mockMainComputer(options.main);
  const base = host.getSnapshot();
  const identityConfig = base.identityConfig
    ? {
        ...base.identityConfig,
        exposure: options.exposure ?? "loopback",
        // A Home now says what it is; it matches its exposure here.
        homeKind: options.exposure === "networked" ? ("server" as const) : ("mac" as const),
      }
    : null;
  const snapshot: Snapshot = {
    ...base,
    identityConfig,
    deploymentId: options.deploymentId ?? base.deploymentId,
    machines: options.machines ? options.machines(base.machines) : base.machines,
    ...options.patch?.(base),
  } as Snapshot;
  const cloud = options.cloud;
  const context = {
    hostClient: host,
    placements: [],
    snapshot,
    desktopBridge: cloud
      ? {
          cloudComputerRead: () => cloud.read(),
          cloudComputerAct: (input: Parameters<MockCloudComputerAccount["act"]>[0]) =>
            cloud.act(input),
          openExternalUrl: vi.fn(async () => undefined),
        }
      : null,
    desktopDeployment: options.inviting
      ? { id: snapshot.deploymentId, kind: "personal", name: "Studio", onThisComputer: true }
      : options.onThisComputer === undefined
        ? null
        : { id: snapshot.deploymentId, onThisComputer: options.onThisComputer },
    deploymentAccess: options.inviting
      ? {
          account: { available: true, status: "signed-out" },
          deployments: [],
          personalAccountLink: { status: "unlinked" },
        }
      : { deployments: [] },
  } as unknown as React.ContextType<typeof ShellContext>;
  if (options.inviting && !cloud) (context as { desktopBridge: unknown }).desktopBridge = {};
  if (options.signInHere)
    Object.assign(context as object, {
      desktopBridge: { reauthorize: options.signInHere },
      deploymentAccess: {
        account: { available: true, status: "signed-in" },
        deployments: [],
        mainComputer: { move: { problem: "sign-in" } },
      },
    });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <ShellContext value={context}>{element}</ShellContext>
      </MemoryRouter>,
    ),
  );
  return { container, snapshot };
}

const mainRow = (container: HTMLElement) =>
  container.querySelector(".device-tree__device > .device-tree__row");

describe("Devices: the main computer says what kind it is", () => {
  it.each([true, false])(
    "shows device offers in Devices and Setup according to Mac registration (offline Mac %s)",
    async (withMac) => {
      const sections = (
        <>
          <DevicesSection />
          <SetupOpensteerSection
            view={{
              deployment: null,
              kind: "personal",
              name: "Cloud Computer",
              machineOwner: false,
              facts: { desktop: false, onThisComputer: false, remote: true },
            }}
          />
        </>
      );
      const { container } = await render(sections, {
        patch: ({ environments, identityConfig, machines }) => ({
          identityConfig: { ...identityConfig!, homeKind: "cloud-computer" },
          machines: machines.filter(
            (m) => m.kind !== "computer" || (withMac && m.status === "offline"),
          ),
          environments: environments.map((env) => ({
            ...env,
            ...(withMac && env.kind === "main" ? { guestComputer: true as const } : {}),
          })),
        }),
      });
      expect(mainRow(container)).not.toBeNull();
      expect(container.querySelector(".devices__add button") !== null).toBe(withMac);
      expect(container.textContent).not.toContain("Please use the website for now.");
      expect(container.textContent?.includes("You can’t add devices here right now.")).toBe(
        !withMac,
      );
      expect(container.textContent).toContain("Set up Opensteer");
      expect(container.textContent?.includes("iPhone screen control")).toBe(withMac);
      expect(container.textContent).not.toContain("Add your Mac");
    },
  );

  it.each(["identity", "machine"] as const)(
    "waits for %s before saying whether devices can be added",
    async (missing) => {
      const { container } = await render(<DevicesSection />, {
        patch: ({ identityConfig, loadedResources }) => ({
          identityConfig:
            missing === "identity" ? null : { ...identityConfig!, homeKind: "cloud-computer" },
          loadedResources: loadedResources.filter((kind) => kind !== missing),
          machines: [],
        }),
      });
      expect(container.querySelector(".devices__add button")).toBeNull();
      expect(container.textContent).not.toContain("You can’t add devices here right now.");
      expect(container.textContent).not.toContain("Please use the website for now.");
    },
  );

  it("shows the computer’s own name once, whatever it is called", async () => {
    const { container } = await render(<DevicesSection />, {
      machines: (machines) =>
        machines.map((machine) =>
          hostsDeployment(machine) ? { ...machine, name: "Main computer" } : machine,
        ),
    });
    await vi.waitFor(() =>
      expect(mainRow(container)?.querySelector("a")?.textContent).toBe("Main computer"),
    );
  });

  it("draws its row once it can open: not from the Home's name alone, before the devices come", async () => {
    const early = await render(<DevicesSection />, {
      machines: () => [],
      patch: ({ loadedResources }) => ({
        loadedResources: loadedResources.filter((kind) => kind !== "machine"),
      }),
    });
    expect(mainRow(early.container)).toBeNull();
    expect(early.container.querySelector('[aria-label="Loading devices"]')).not.toBeNull();
    act(() => root?.unmount());
    const { container, snapshot } = await render(<DevicesSection />);
    expect(mainRow(container)?.querySelector("a")?.getAttribute("href")).toContain(
      snapshot.machines.find(hostsDeployment)!.id,
    );
  });

  it.each([true, false])(
    "keeps the named computer first with no positive status, local %s",
    async (onThisComputer) => {
      const { container, snapshot } = await render(<DevicesSection />, { onThisComputer });
      const main = snapshot.machines.find(hostsDeployment)!;
      const first = mainRow(container);
      expect(first?.textContent).toBe(main.name);
      expect(first?.querySelector("a")?.getAttribute("href")).toContain(main.id);
      expect(
        [...container.querySelectorAll(".device-tree__device > .device-tree__row")].filter(
          (row) => row.textContent === main.name,
        ),
      ).toHaveLength(1);
      expect(container.textContent).not.toContain("Your agents run on");
    },
  );

  it("shows a networked server by name without listing permissions on Devices", async () => {
    const { container, snapshot } = await render(<DevicesSection />, { exposure: "networked" });
    expect(mainRow(container)?.textContent).toBe(snapshot.machines.find(hostsDeployment)?.name);
    expect(container.textContent).not.toContain("Full access");
  });

  it("is the Cloud Computer when the Account's view for this deployment says so", async () => {
    const { container } = await render(<DevicesSection />, {
      exposure: "networked",
      deploymentId: mockCloudComputerDeploymentId,
      cloud: new MockCloudComputerAccount("ready"),
    });
    await vi.waitFor(() => expect(mainRow(container)?.textContent).toBe("Cloud Computer"));
    expect(mainRow(container)?.textContent).toContain("Cloud Computer");
    expect(mainRow(container)?.textContent).not.toContain("Home");
    expect(container.textContent).not.toContain("Opensteer runs on");
  });
});

describe("Devices: the other devices", () => {
  it("keeps offline devices under More and shows their names without access summaries", async () => {
    const since = new Date(Date.now() - 20 * 60_000).toISOString();
    let names: string[] = [];
    const { container } = await render(<DevicesSection />, {
      machines: (machines) => {
        const others = machines.filter(
          (machine) =>
            !hostsDeployment(machine) && !machine.phoneDisplay && machine.status === "online",
        );
        if (others.length === 0) throw new Error("The mock Host has no other online computer");
        const [first] = others;
        names = ["Sleepy Air", "Away Mini", "Old iMac"];
        return [
          ...machines,
          {
            ...first!,
            id: "rnr_00000000-0000-4000-8000-0000000000a1",
            name: names[0]!,
            status: "offline",
            asleepSince: since,
            lastSeenAt: since,
          },
          {
            ...first!,
            id: "rnr_00000000-0000-4000-8000-0000000000a2",
            name: names[1]!,
            status: "offline",
            asleepSince: null,
          },
          {
            ...first!,
            id: "rnr_00000000-0000-4000-8000-0000000000a3",
            name: names[2]!,
            status: "needs-update",
          },
          {
            ...first!,
            id: "rnr_00000000-0000-4000-8000-0000000000a4",
            name: "Z blocked Mac",
            status: "offline",
            access: {
              activeSessions: [],
              preset: "ask",
              ownerReachAvailable: true,
              revision: 1,
              policy: { use: false, reach: "owner", commands: true, forwarding: true, shares: [] },
            },
          },
        ];
      },
    });
    const row = (name: string) =>
      [...container.querySelectorAll(".device-tree__device > .device-tree__row")].find(
        (entry) => entry.querySelector("bdi")?.textContent === name,
      );
    const more = [...container.querySelectorAll<HTMLButtonElement>(".device-tree__more")].find(
      (button) => button.textContent.includes("More devices"),
    )!;
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(row("Z blocked Mac")?.textContent).toContain("No access");
    await act(async () => more.click());
    expect(more.getAttribute("aria-expanded")).toBe("true");
    for (const name of names) expect(row(name)?.textContent).toContain("Offline");
    expect(row("Alex's MacBook Pro")?.textContent).toBe("Alex's MacBook Pro");
    expect(row("Alex's iPhone")).toBeDefined();
    expect(container.querySelector(".rule-summary")).toBeNull();
    expect(container.textContent).not.toMatch(/Agent Phone|\bServer\b/u);
  });

  it("offers no Linux computer: Add device is a Mac or a phone", async () => {
    const { container } = await render(<DevicesSection />);
    await vi.waitFor(() => expect(container.querySelector(".device-tree__device")).not.toBeNull());
    expect(container.textContent).not.toContain("Linux");
  });
});

describe("Devices: the main computer card", () => {
  const card = mainRow;
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((item) => item.textContent === label);

  it("says where your agents run, and says nothing about backups", async () => {
    const { container } = await render(<DevicesSection />, { main: "ok", onThisComputer: true });
    await vi.waitFor(() => expect(card(container)?.textContent).toBeTruthy());
    expect(card(container)?.textContent).not.toMatch(/back(ed|ing)? ?up/iu);
    // Another computer has Switch on its own page.
    expect(button("Switch")).toBeUndefined();
  });

  /** The other computer's row, under the main one: its words and its buttons. */
  const switchRow = (container: HTMLElement) =>
    container.querySelector(".devices-extra .devices-list__item");
  const both = (
    <>
      <MainComputerHeldNotice />
      <DevicesSection />
    </>
  );

  it("counts a live pause independently of the clock and names where to stop", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(new Date("2026-12-29T23:59:05Z"));
      const { container } = await render(both, {
        patch: () => ({
          mainComputer: {
            ...mockMainComputerStatus("moving-waiting"),
            pausedForMs: 0,
            pause: "minute",
          },
          mainComputerPauseStart: performance.now(),
        }),
      });
      const detail = () => container.querySelector(".composer-notice")?.textContent;
      expect(detail()).toContain("Agents pause for about a minute.");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(115_000);
      });
      expect(detail()).toContain("paused for about 2 minutes");
      expect(detail()).toContain("“Stop switch” in Devices");
      expect(button("Stop switch")).toBeDefined();
      vi.setSystemTime(new Date("2026-12-28T00:01:00Z"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(detail()).toContain("paused for about 3 minutes");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says stopping above the message box while a paused switch stops", async () => {
    const { container } = await render(<MainComputerHeldNotice />, {
      patch: () => ({
        mainComputer: {
          ...mockMainComputerStatus("moving-waiting"),
          change: { step: "stopping" },
          pausedForMs: 300_000,
        },
      }),
    });
    expect(container.textContent).toContain("Stopping…");
    expect(container.textContent).toContain("Waiting for your account to confirm.");
    expect(container.textContent).not.toContain("Switching to");
  });

  it("keeps a cached switch unconfirmed while disconnected", async () => {
    const { container } = await render(<MainComputerHeldNotice />, {
      patch: () => ({
        connection: "offline",
        mainComputer: { ...mockMainComputerStatus("moving-waiting"), pausedForMs: 300_000 },
      }),
    });
    expect(container.textContent).toContain("Can’t check the switch right now.");
    expect(container.textContent).not.toMatch(/minutes|Stop switch/u);
  });

  // The mock's tasks use Codex, and a sign-in stays where it was made.
  const waits =
    "Codex isn’t signed in on your Cloud Computer. Tasks that use it wait until you sign in there.";
  it.each([
    ["cloud-copying", `Cloud ComputerCopying your files · ${waits}Stop copyingSwitch`],
    ["cloud-ready", `Cloud Computer${waits}Switch`],
    [
      "cloud-stayed",
      new RegExp(`^Cloud ComputerCouldn’t switch\\. Free up space on .+\\. ${waits}Switch$`, "u"),
    ],
  ] as const)("%s: one row, and nothing above the message box", async (main, words) => {
    const { container } = await render(both, { main, onThisComputer: true });
    await vi.waitFor(() => expect(switchRow(container)?.textContent).toMatch(words));
    expect(container.querySelector(".composer-notice")).toBeNull();
    // The computer agents run on keeps its own row.
    expect(card(container)?.textContent).toBeTruthy();
  });

  it("shows the Account's reason on a disabled Switch before starting a move", async () => {
    const cloud = new MockCloudComputerAccount("waiting");
    const result = await cloud.read();
    if (!result.ok) throw new Error("Missing test computer");
    const reason =
      "Bringing an Opensteer into the cloud isn't open yet. Taking yours home to your Mac is.";
    vi.spyOn(cloud, "read").mockResolvedValue({
      ok: true,
      data: {
        ...result.data,
        computers: result.data.computers.map((one) => ({
          ...one,
          status: "needs_attention" as const,
          reason,
        })),
      },
    });
    const { container } = await render(both, {
      main: "ok",
      onThisComputer: true,
      deploymentId: mockCloudComputerDeploymentId,
      cloud,
    });
    await vi.waitFor(() => expect(switchRow(container)?.textContent).toContain(reason));
    expect(button("Switch")?.disabled).toBe(true);
    expect(button("Switch")?.title).toBe(reason);
  });

  it("switches on one press, with no question first", async () => {
    await render(both, { main: "cloud-copying", onThisComputer: true });
    await vi.waitFor(() => expect(button("Switch")).toBeDefined());
    const dispatch = vi.spyOn(host!, "dispatch");
    await act(async () => button("Switch")!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: expect.any(String),
      type: "mainComputer.change.start",
      target: { kind: "cloud-computer", computerId: "cc_mock_ready" },
    });
    expect(host!.getSnapshot().mainComputer?.change).toEqual({ step: "preparing" });
  });

  it("stops files that go ahead without a question", async () => {
    await render(both, { main: "cloud-copying", onThisComputer: true });
    await vi.waitFor(() => expect(button("Stop copying")).toBeDefined());
    expect(button("Stop copying")!.getAttribute("aria-label")).toMatch(
      /^Stop copying\. Your agents stay on /u,
    );
    const dispatch = vi.spyOn(host!, "dispatch");
    await act(async () => button("Stop copying")!.click());
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "mainComputer.change.cancel",
        startedAt: mockMainComputerStatus("cloud-copying").startedAt,
      }),
    );
  });

  it.each([
    ["moving", "Copying files · You can keep working", false],
    ["moving-copying", "Switches in about 20 minutes", false],
    ["moving-packing", "Switching · Agents paused", true],
    ["moving-waiting", "Switching · Agents paused", true],
  ] as const)(
    "%s: the row says when, the message box only that agents rest, and Stop stops at once",
    async (main, words, rests) => {
      const { container } = await render(both, { main, onThisComputer: true });
      await vi.waitFor(() =>
        expect(switchRow(container)?.textContent).toBe(`Alex's MacBook Pro${words}Stop switch`),
      );
      // One computer, one row.
      expect(container.textContent!.split("Alex's MacBook Pro")).toHaveLength(rests ? 3 : 2);
      expect(container.querySelector(".composer-notice")?.textContent).toBe(
        rests ? "Switching to Alex's MacBook Pro.Agents are paused." : undefined,
      );
      const dispatch = vi.spyOn(host!, "dispatch");
      await act(async () => button("Stop switch")!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({
        idempotencyKey: expect.any(String),
        type: "mainComputer.change.cancel",
        // Never one that began after this row was drawn.
        startedAt: mockMainComputerStatus(main).startedAt,
      });
    },
  );

  it("on the computer it switches to, says what that waits for and signs in from the row", async () => {
    const signIn = vi.fn(async () => undefined);
    const { container } = await render(<DevicesSection />, { main: "moving", signInHere: signIn });
    await vi.waitFor(() =>
      expect(switchRow(container)?.textContent).toBe(
        "Alex's MacBook ProSign in to Opensteer to finish switchingStop switchSign in",
      ),
    );
    await act(async () => button("Sign in")!.click());
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("offers no Stop once it is stopping", async () => {
    const { container } = await render(<DevicesSection />, {
      main: "stopping",
      onThisComputer: true,
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Stopping…"));
    expect(button("Stop switch")).toBeUndefined();
  });

  it("says Opensteer is paused in the exact words, with no button", async () => {
    const { container } = await render(<DevicesSection />, {
      main: "paused",
      onThisComputer: true,
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Opensteer is paused"));
    const status = container.querySelector(".main-hold")!;
    expect(status.textContent).toContain(
      "It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
    );
    expect(status.querySelector("button")).toBeNull();
  });
});

describe("the Home page's own facts", () => {
  const home = (machines: readonly MachineSummary[]) => machines.find(hostsDeployment)!;

  it("says a server's address, version and that you're its owner", async () => {
    const { container } = await render(<Facts />, {
      exposure: "networked",
      machines: (machines) =>
        machines.map((machine) =>
          hostsDeployment(machine) ? { ...machine, runtimeVersion: "1.42.0" } : machine,
        ),
      patch: () => ({ deploymentShape: { kind: "personal" } }),
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Version"));
    expect(container.textContent).toContain("1.42.0");
    expect(container.textContent).toContain("Address");
    expect(container.textContent).toContain("Signed in as owner");
  });

  it("says it runs on this computer only when it does, and nothing for a Cloud Computer", async () => {
    const here = await render(<Facts />, { onThisComputer: true });
    await vi.waitFor(() =>
      expect(here.container.textContent).toContain("Running on this computer"),
    );
    act(() => root?.unmount());
    const cloud = await render(<Facts />, {
      exposure: "networked",
      deploymentId: mockCloudComputerDeploymentId,
      cloud: new MockCloudComputerAccount("ready"),
    });
    await act(async () => undefined);
    await vi.waitFor(() => expect(cloud.container.textContent).not.toContain("Signed in as owner"));
    expect(cloud.container.textContent).not.toContain("Running on this computer");
  });

  function Facts() {
    const machine = home(useShell().snapshot.machines);
    return <HomeFacts machine={machine} />;
  }
});

describe("the asleep moment on the gate", () => {
  const unreachable: ClientConnectionState = {
    epoch: 1,
    issue: { code: "connection", reason: "unreachable" },
    lastConnectedAt: null,
    name: "Studio Mac",
    network: "online",
    pathRevision: 0,
    phase: "recovering",
    readyRevision: 1,
    route: null,
    scope: null,
    showInterruption: true,
    target: "computer",
    trying: false,
    visibility: "foreground",
  };
  const connection = (state: ClientConnectionState) =>
    ({
      getSnapshot: () => state,
      subscribe: () => () => undefined,
      retry: () => undefined,
    }) as unknown as ClientConnection;
  const line = (
    homeKind: "mac" | "cloud" | "server",
    deploymentId = "dep_00000000-0000-4000-8000-000000000001",
  ) => <GateAsleepLine deploymentId={deploymentId} homeKind={homeKind} onOpen={() => undefined} />;
  const mountPlain = async (element: ReactNode) => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(element));
    return container;
  };

  it("says the Mac Home is asleep with the offer under it, and nothing when known not asleep, for this computer, or offline", async () => {
    const gate = await mountPlain(
      <ConnectionGateView
        connection={connection(unreachable)}
        scope="app"
        unreachableAside={line("mac")}
      />,
    );
    expect(gate.textContent).toContain("Studio Mac is asleep");
    expect(gate.textContent).toContain("Wake it to use your agents.");
    // The whole window waits on it, so it can be asked again now, and how to wake it.
    expect(gate.textContent).toContain("Try again");
    expect(gate.textContent).toContain("Can’t wake it?");
    expect(gate.textContent).toContain("Keep agents working while your computer sleeps");
    act(() => root?.unmount());
    localStorage.clear();
    const outage = await mountPlain(
      <ConnectionGateView
        connection={connection({
          ...unreachable,
          asleep: false,
          issue: { asleep: false, code: "connection", reason: "unreachable" },
        })}
        scope="app"
        unreachableAside={line("mac")}
      />,
    );
    expect(outage.textContent).toContain("Can't reach Studio Mac");
    expect(outage.textContent).toContain("Try again");
    expect(outage.textContent).not.toContain("asleep");
    expect(outage.textContent).not.toContain("Keep agents working");
    act(() => root?.unmount());
    localStorage.clear();
    const same = await mountPlain(
      <ConnectionGateView
        connection={connection({
          ...unreachable,
          issue: { code: "connection", reason: "unreachable", route: "same-computer" },
        })}
        scope="app"
        unreachableAside={line("mac")}
      />,
    );
    expect(same.textContent).not.toContain("asleep");
    expect(same.textContent).not.toContain("Keep agents working");
    act(() => root?.unmount());
    const offline = await mountPlain(
      <ConnectionGateView
        connection={connection({
          ...unreachable,
          issue: { code: "connection", reason: "offline" },
        })}
        scope="app"
        unreachableAside={line("mac")}
      />,
    );
    expect(offline.textContent).not.toContain("Keep agents working");
  });

  it("never appears for a Cloud Computer or a server", async () => {
    for (const kind of ["cloud", "server"] as const) {
      const container = await mountPlain(line(kind));
      expect(container.textContent).toBe("");
      act(() => root?.unmount());
    }
    expect(localStorage.getItem(cloudSuggestionStorageKey)).toBeNull();
  });

  it("keeps 'is asleep' and the Cloud Computer offer with the real browser client's omitted asleep flag", async () => {
    vi.useFakeTimers();
    const browserClient = createBrowserHostClient({
      baseUrl: "https://studio.opensteer.test",
      capabilities: null,
      fetch: (async () => {
        throw new TypeError("Failed to fetch");
      }) as typeof fetch,
      presentation: { name: "Studio Mac", route: "connect", target: "computer" },
      webSocketFactory: () => {
        throw new TypeError("Failed to connect");
      },
    });
    try {
      browserClient.connection.start();
      await vi.advanceTimersByTimeAsync(5_500);
      expect(browserClient.connection.getSnapshot().asleep).toBeUndefined();
      expect(browserClient.connection.getSnapshot().issue).toMatchObject({
        code: "connection",
        reason: "unreachable",
      });
      const gate = await mountPlain(
        <ConnectionGateView
          connection={browserClient.connection}
          scope="app"
          unreachableAside={line("mac")}
        />,
      );
      expect(gate.textContent).toContain("Studio Mac is asleep");
      expect(gate.textContent).toContain("Wake it to use your agents.");
      expect(gate.textContent).toContain("Keep agents working while your computer sleeps");
    } finally {
      browserClient.dispose();
      vi.useRealTimers();
    }
  });

  it("goes with Not now and waits 14 days before another moment may show it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-20T12:00:00.000Z"));
    const first = await mountPlain(line("mac"));
    const notNow = [...first.querySelectorAll("button")].find(
      (button) => button.textContent === "Not now",
    )!;
    await act(async () => notNow.click());
    expect(first.textContent).toBe("");
    act(() => root?.unmount());
    vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
    const soon = await mountPlain(line("mac", "dep_00000000-0000-4000-8000-000000000002"));
    expect(soon.textContent).toBe("");
    act(() => root?.unmount());
    vi.setSystemTime(new Date("2026-12-04T12:00:01.000Z"));
    const later = await mountPlain(line("mac", "dep_00000000-0000-4000-8000-000000000002"));
    expect(later.textContent).toContain("Keep agents working while your computer sleeps");
  });

  it("shows once in 14 days even without Not now: a second moment stays quiet", async () => {
    const first = await mountPlain(line("mac"));
    expect(first.textContent).toContain("Keep agents working while your computer sleeps");
    act(() => root?.unmount());
    const again = await mountPlain(line("mac"));
    expect(again.textContent).toContain("Keep agents working while your computer sleeps");
    act(() => root?.unmount());
    const other = await mountPlain(line("mac", "dep_00000000-0000-4000-8000-000000000003"));
    expect(other.textContent).toBe("");
  });
});

describe("the asleep line in a task's activity", () => {
  const asleepTool = (computerId: string): ToolEntry =>
    withToolStep({
      arguments: { computerId },
      callId: "call_1",
      createdAt: "2026-11-20T12:00:00.000Z",
      id: "tool_1",
      integration: null,
      isError: true,
      kind: "tool",
      output: {
        text: JSON.stringify({
          error: { code: "computer_asleep", message: "It is asleep.", next: null },
        }),
      },
      runId: null,
      state: "failed",
      streamText: "",
      tool: null,
    }) as unknown as ToolEntry;

  it.each([false, true])(
    "names the sleeping Device without using the Mac Home's offer (sign-in invite: %s)",
    async (inviting) => {
      const other = (machines: readonly MachineSummary[]) =>
        machines.find((machine) => !hostsDeployment(machine) && !machine.phoneDisplay)!;
      function Step() {
        return <AsleepStepLine tool={asleepTool(other(useShell().snapshot.machines).id)} />;
      }
      const { container, snapshot } = await render(<Step />, { inviting });
      expect(container.textContent).toBe(`Couldn’t reach ${other(snapshot.machines).name}: asleep`);
      expect(localStorage.getItem(cloudSuggestionStorageKey)).toBeNull();
    },
  );

  it("says what happened but offers nothing on a server or Cloud Computer Home", async () => {
    const { container } = await render(<AsleepStepLine tool={asleepTool("rnr_unknown")} />, {
      exposure: "networked",
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Couldn’t reach a device: asleep"),
    );
    expect(container.textContent).not.toContain("Keep agents working");
  });
});
