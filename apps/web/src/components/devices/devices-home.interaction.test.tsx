// @vitest-environment happy-dom
import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import { cloudSuggestionStorageKey, hostsDeployment } from "@opensteer/client/computers";
import type { ToolEntry } from "@opensteer/client/host";
import {
  MockCloudComputerAccount,
  MockHostClient,
  mockCloudComputerDeploymentId,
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
  container.querySelector("section.devices-main .devices-main__inner");

describe("Devices: the main computer says what kind it is", () => {
  it("shows the computer’s own name once, whatever it is called", async () => {
    const { container } = await render(<DevicesSection />, {
      machines: (machines) =>
        machines.map((machine) =>
          hostsDeployment(machine) ? { ...machine, name: "Main computer" } : machine,
        ),
    });
    await vi.waitFor(() =>
      expect(container.querySelector("#devices-main-title")?.textContent).toBe("Main computer"),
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

  it("is this computer when this window runs on the main computer", async () => {
    const { container } = await render(<DevicesSection />, { onThisComputer: true });
    await vi.waitFor(() =>
      expect(mainRow(container)?.textContent).toContain("This computer · Awake"),
    );
    // The summary names the computer once; it is not said again in a lead above it.
    expect(container.textContent).not.toContain("Opensteer runs on");
    expect(container.querySelector("#devices-main-lead")?.textContent).toBe("Your agents run on");
    expect(container.querySelector("section.devices-main")?.getAttribute("aria-labelledby")).toBe(
      "devices-main-lead devices-main-title",
    );
    expect(container.textContent).not.toMatch(/main computer/iu);
    const firstComputer = container.querySelector(".devices-row, .devices-main__inner");
    expect(firstComputer).toBe(mainRow(container));
    expect(firstComputer?.textContent).toContain("Your agents run on");
    const name = firstComputer?.querySelector(".devices-row__name")?.textContent;
    expect(name).toBeTruthy();
    expect(
      [...container.querySelectorAll(".devices-row__name")].filter(
        (row) => row.textContent === name,
      ),
    ).toHaveLength(1);
  });

  it("is another Mac, awake, from anywhere else", async () => {
    const { container } = await render(<DevicesSection />);
    await vi.waitFor(() => expect(mainRow(container)?.textContent).toMatch(/AwakeFull access$/u));
    expect(mainRow(container)?.textContent).not.toContain("Home");
  });

  it("is a plain server that is On when the Host is networked and the Account doesn't list it", async () => {
    const { container } = await render(<DevicesSection />, { exposure: "networked" });
    await vi.waitFor(() => expect(mainRow(container)?.textContent).toMatch(/OnFull access$/u));
    expect(mainRow(container)?.textContent).not.toMatch(/Home|Server/u);
  });

  it("is the Cloud Computer when the Account's view for this deployment says so", async () => {
    const { container } = await render(<DevicesSection />, {
      exposure: "networked",
      deploymentId: mockCloudComputerDeploymentId,
      cloud: new MockCloudComputerAccount("ready"),
    });
    await vi.waitFor(() =>
      expect(mainRow(container)?.textContent).toContain("Cloud Computer · On"),
    );
    expect(mainRow(container)?.textContent).toContain("Cloud Computer");
    expect(mainRow(container)?.textContent).not.toContain("Home");
    expect(container.textContent).not.toContain("Opensteer runs on");
  });
});

describe("Devices: the other devices", () => {
  it("shows asleep in amber, offline quietly, an update by name, and what's on when online", async () => {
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
        ];
      },
    });
    const row = (name: string) =>
      [...container.querySelectorAll(".devices-row--machine")].find(
        (entry) => entry.querySelector(".devices-row__name")?.textContent === name,
      );
    await vi.waitFor(() => expect(row(names[0]!)?.textContent).toContain("Asleep · seen 20m"));
    expect(row(names[0]!)?.querySelector(".status-dot--warn")).not.toBeNull();
    // A computer that doesn't answer is asleep too; only the dot says it has been a while.
    expect(row(names[1]!)?.textContent).toMatch(/Asleep · seen |Asleep$/u);
    expect(row(names[1]!)?.querySelector(".status-dot--muted")).not.toBeNull();
    expect(row(names[2]!)?.textContent).toContain(`Update Opensteer on ${names[2]}`);
    // How it is, and at the end of its row what agents may use there.
    const online = row("Alex's MacBook Pro");
    expect(online?.querySelector(".devices-row__status")?.textContent).toBe("Awake");
    expect(online?.querySelector(".rule-summary")?.textContent).toBe("Ask first");
    expect(row("Alex's iPhone")).toBeDefined();
    expect(container.textContent).not.toMatch(/Agent Phone|\bServer\b/u);
  });

  it("offers no Linux computer: Add device is a Mac or a phone", async () => {
    const { container } = await render(<DevicesSection />);
    await vi.waitFor(() => expect(container.querySelector(".devices-row--machine")).not.toBeNull());
    expect(container.textContent).not.toContain("Linux");
  });
});

describe("Devices: the main computer card", () => {
  const card = (container: HTMLElement) => container.querySelector("section.devices-main");
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((item) => item.textContent === label);

  it("says where your agents run with Change…, and says nothing about backups", async () => {
    const { container } = await render(<DevicesSection />, { main: "ok", onThisComputer: true });
    await vi.waitFor(() => expect(card(container)?.textContent).toContain("Your agents run on"));
    expect(card(container)?.textContent).not.toMatch(/back(ed|ing)? ?up/iu);
    expect(button("Change…")).toBeDefined();
  });

  it("offers no Change… where the Home says nothing about its main computer", async () => {
    const { container } = await render(<DevicesSection />, { onThisComputer: true });
    await vi.waitFor(() => expect(card(container)).not.toBeNull());
    expect(button("Change…")).toBeUndefined();
  });

  it("lists other Macs, an asleep one not choosable, no phone, and always a Cloud Computer; Move Opensteer sends the Mac chosen", async () => {
    const since = new Date(Date.now() - 20 * 60_000).toISOString();
    const mac = (machine: MachineSummary, id: string, name: string, patch = {}) =>
      ({
        ...machine,
        id,
        name,
        kind: "computer",
        phoneDisplay: undefined,
        device: { ...machine.device, form: "laptop", platform: "macos" },
        ...patch,
      }) as MachineSummary;
    const air = "dev_00000000-0000-4000-8000-0000000000a1";
    await render(<DevicesSection />, {
      main: "ok",
      onThisComputer: true,
      machines: (machines) => {
        const first = machines.find((machine) => !hostsDeployment(machine))!;
        return [
          ...machines.filter((machine) => hostsDeployment(machine) || machine.phoneDisplay),
          mac(first, air, "MacBook Air", { status: "online" }),
          mac(first, "dev_00000000-0000-4000-8000-0000000000a2", "Mac mini", {
            status: "offline",
            asleepSince: since,
          }),
        ];
      },
    });
    const dispatch = vi.spyOn(host!, "dispatch");
    await act(async () => button("Change…")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Change where your agents run");
    expect(dialog.textContent).toContain("Where should your agents run?");
    const radios = [...dialog.querySelectorAll('input[type="radio"]')] as HTMLInputElement[];
    expect(radios.map((radio) => radio.closest("label")?.textContent)).toEqual([
      expect.stringContaining("MacBook Air"),
    ]);
    expect(dialog.textContent).toContain("Mac mini");
    expect(dialog.textContent).toContain("Asleep. Wake it to choose it.");
    expect(dialog.textContent).toContain("Get a Cloud Computer");
    expect(dialog.textContent).toContain("Always on, even when your computer sleeps");
    expect(dialog.textContent).not.toMatch(/phone/iu);
    expect(button("Move Opensteer")!.disabled).toBe(true);
    await act(async () => radios[0]!.click());
    expect(dialog.textContent).toContain(
      "Your files go first, while you work. Then agents pause and running tasks stop until Opensteer has moved. Keep both computers on until it’s done.",
    );
    expect(dialog.querySelectorAll("li")).toHaveLength(4);
    await act(async () => button("Move Opensteer")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mainComputer.change.start",
        target: { kind: "device", deviceId: air },
      }),
    );
  });

  it("offers to copy, never moves or copies just because a computer was offered", async () => {
    const { container } = await render(
      <>
        <MainComputerHeldNotice />
        <DevicesSection />
      </>,
      { main: "cloud-offered", onThisComputer: true },
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Get it ready"));
    const notice = container.querySelector(".composer-notice")!;
    expect(notice.textContent).toContain("Copy Opensteer’s files to your Cloud Computer");
    expect(button("Switch")).toBeFalsy();
    const dispatch = vi.spyOn(host!, "dispatch");
    await act(async () => button("Get it ready")!.click());
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "mainComputer.change.prepare", computerId: "cc_mock_ready" }),
    );
    expect(host!.getSnapshot().mainComputer?.waitingCloudComputer?.copied).toBe(0);
    expect(button("Switch")).toBeFalsy();
  });

  it("lets the person stop even after the last file arrived", async () => {
    await render(<DevicesSection />, { main: "cloud-ready", onThisComputer: true });
    await vi.waitFor(() => expect(button("Stop")).toBeTruthy());
    const dispatch = vi.spyOn(host!, "dispatch");
    await act(async () => button("Stop")!.click());
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "mainComputer.change.cancel", copyTo: "cc_mock_ready" }),
    );
  });

  it("says a Cloud Computer is ready with what happens, and switches on one press", async () => {
    const { container } = await render(
      <>
        <MainComputerHeldNotice />
        <DevicesSection />
      </>,
      { main: "cloud-ready", onThisComputer: true },
    );
    await vi.waitFor(() =>
      expect(container.querySelector(".composer-notice")?.textContent).toContain(
        "Your Cloud Computer is ready",
      ),
    );
    expect(container.querySelectorAll(".devices-main .main-hold")).toHaveLength(1);
    const notice = container.querySelector(".composer-notice")!;
    expect(notice.textContent).toContain("running tasks stop");
    expect(notice.textContent).toContain("Sign in to your AI accounts there once");
    const dispatch = vi.spyOn(host!, "dispatch");
    const press = [...notice.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Switch",
    )!;
    await act(async () => press.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "mainComputer.change.start",
        ifReady: true,
        target: { kind: "cloud-computer", computerId: "cc_mock_ready" },
      }),
    );
  });

  it("asks nothing while the files are on their way, and can be stopped on Devices", async () => {
    const { container } = await render(
      <>
        <MainComputerHeldNotice />
        <DevicesSection />
      </>,
      { main: "cloud-copying", onThisComputer: true },
    );
    await vi.waitFor(() =>
      expect(container.querySelector(".devices-main .main-hold")?.textContent).toContain(
        "Copying your files there while you work · 46%",
      ),
    );
    expect(container.querySelector(".composer-notice")).toBeNull();
    const dispatch = vi.spyOn(host!, "dispatch");
    await act(async () => button("Stop")!.click());
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "mainComputer.change.cancel", copyTo: "cc_mock_ready" }),
    );
  });

  it("goes on saying on Devices what a Cloud Computer put off waits for, and moves to it on a press", async () => {
    const { container } = await render(
      <>
        <MainComputerHeldNotice />
        <DevicesSection />
      </>,
      { main: "cloud-put-off", onThisComputer: true },
    );
    await vi.waitFor(() =>
      expect(container.querySelector(".devices-main .main-hold")).not.toBeNull(),
    );
    expect(container.querySelector(".composer-notice")).toBeNull();
    const dispatch = vi.spyOn(host!, "dispatch");
    await act(async () => button("Switch")!.click());
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "mainComputer.change.start",
        ifReady: true,
        target: { kind: "cloud-computer", computerId: "cc_mock_ready" },
      }),
    );
  });

  it.each([
    ["moving", "Getting ready"],
    ["moving-copying", "Copying your files while you work · 40%"],
    ["moving-packing", "Packing up · 40%"],
    ["moving-waiting", "Waiting for Alex's MacBook Pro · keep both on"],
  ] as const)(
    "says where Opensteer moves in the %s step, and Stop asks once",
    async (scene, step) => {
      const { container } = await render(<DevicesSection />, { main: scene, onThisComputer: true });
      await vi.waitFor(() =>
        expect(container.textContent).toContain("Moving to Alex's MacBook Pro…"),
      );
      expect(container.textContent).toContain(step);
      expect(button("Change…")).toBeUndefined();
      const dispatch = vi.spyOn(host!, "dispatch");
      await act(async () => button("Stop")!.click());
      expect(document.body.textContent).toContain("Stop moving Opensteer?");
      const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(
        (item) => item.textContent === "Stop",
      ) as HTMLButtonElement;
      await act(async () => confirm.click());
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "mainComputer.change.cancel" }),
      );
    },
  );

  it("offers no Stop once the move is stopping", async () => {
    const { container } = await render(<DevicesSection />, {
      main: "stopping",
      onThisComputer: true,
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Stopping…"));
    expect(button("Stop")).toBeUndefined();
  });

  it("says Opensteer is paused in the exact words, with no button", async () => {
    const { container } = await render(<DevicesSection />, {
      main: "paused",
      onThisComputer: true,
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Opensteer is paused"));
    const status = container.querySelector('[data-hold="paused"]')!;
    expect(status.textContent).toContain(
      "It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
    );
    expect(status.querySelector("button")).toBeNull();
  });

  it("says once, on the Mac Opensteer left, where it runs now", async () => {
    const { container } = await render(<DevicesSection />, { main: "moved", onThisComputer: true });
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "Opensteer now runs on Alex's MacBook Pro. This computer is one of your devices.",
      ),
    );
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

  it("names the sleeping Device and offers the Cloud Computer on a Mac Home", async () => {
    let name = "";
    let id = "";
    const { container } = await render(<Step />, {
      machines: (machines) => {
        const other = machines.find(
          (machine) => !hostsDeployment(machine) && !machine.phoneDisplay,
        )!;
        name = other.name;
        id = other.id;
        return machines;
      },
    });
    function Step() {
      return <AsleepStepLine tool={asleepTool(id)} />;
    }
    await vi.waitFor(() =>
      expect(container.textContent).toContain(`Couldn’t reach ${name}: asleep`),
    );
    expect(container.textContent).toContain("Keep agents working while your computer sleeps");
  });

  it("holds the Cloud Computer back while this Mac's Opensteer is invited to sign in", async () => {
    let id = "";
    const { container } = await render(<Step />, {
      inviting: true,
      machines: (machines) => {
        id = machines.find((machine) => !hostsDeployment(machine) && !machine.phoneDisplay)!.id;
        return machines;
      },
    });
    function Step() {
      return <AsleepStepLine tool={asleepTool(id)} />;
    }
    await vi.waitFor(() => expect(container.textContent).toContain("asleep"));
    // One prompt at a time: the sign-in card is the one, so this says what happened only.
    expect(container.textContent).not.toContain("Keep agents working while your computer sleeps");
    expect(localStorage.getItem(cloudSuggestionStorageKey)).toBeNull();
  });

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
