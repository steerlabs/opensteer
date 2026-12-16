// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { DesktopCloudComputerReadResult } from "@opensteer/protocol/desktop";
import { CloudComputerIdSchema, type LinuxWorkspace } from "@opensteer/control-plane-protocol";
import {
  CloudComputerSessionProvider,
  useCloudComputer,
  useCloudComputerSession,
} from "@opensteer/client/react";
import {
  MockCloudComputerAccount,
  mockCloudComputerAddress,
  mockCloudComputerDeploymentId,
  mockCloudComputerId,
  type MockCloudComputerScene,
} from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopPlacesProvider, type DesktopPlaces } from "../../../desktop/places-context.js";
import {
  CloudHomeSelectionProvider,
  useCloudHomeDestination,
  useCloudHomeSelection,
} from "../../../desktop/cloud-home-selection.js";
import { ShellContext } from "../../app-shell.js";
import { SettingsDestination } from "../primitives.js";
import { SettingsNavigation } from "../settings-navigation.js";
import * as files from "../../file-actions.js";
import { cloudComputerAccountFor, CloudComputerPage, cloudComputerPath } from "./cloud-computer.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let path = "";
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Where({ deploymentId }: { deploymentId?: string | undefined }) {
  useCloudHomeDestination(deploymentId);
  path = useLocation().pathname;
  return null;
}

function WithSearch({ showPage = true }: { readonly showPage?: boolean }) {
  const location = useLocation();
  return (
    <>
      <SettingsNavigation
        view={{
          name: "Desktop",
          deployment: null,
          kind: "personal",
          machineOwner: false,
          facts: { desktop: true, onThisComputer: true, remote: false },
        }}
        mobile={false}
        open={false}
        onOpen={() => {}}
        onDismiss={() => {}}
      />
      <SettingsDestination value={location}>
        {showPage ? <CloudComputerPage /> : null}
      </SettingsDestination>
    </>
  );
}

async function enterText(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const cloudDeployment = mockCloudComputerDeploymentId;

function bridgeFor(account: MockCloudComputerAccount | null, listed = true) {
  return {
    ...(account
      ? {
          cloudComputerRead: vi.fn(() => account.read()),
          cloudComputerAct: vi.fn((input: Parameters<MockCloudComputerAccount["act"]>[0]) =>
            account.act(input),
          ),
        }
      : {}),
    openExternalUrl: vi.fn(async () => ({ opened: true as const })),
    refreshDirectory: vi.fn(async (): Promise<void> => undefined),
    directoryFailure: null as { detail: string } | null,
    select: vi.fn(async (): Promise<void> => undefined),
    canonicalOrigin: mockCloudComputerAddress,
    activeOrigin: mockCloudComputerAddress,
    authorityKey: "cloud-authority",
    issuer: "https://accounts.example.test",
    subject: "owner",
    selected: cloudDeployment as string | null,
    listed,
  };
}

// The desktop window survives while Electron closes the old Host and mounts
// a fresh app and router keyed by the new deployment and its active origin.
function DesktopWindow({ context, withSearch }: { context: ShellContext; withSearch: boolean }) {
  const { desktopBridge, deploymentAccess } = context;
  const { screen } = useCloudComputer(cloudComputerAccountFor(desktopBridge));
  const readyId = screen.kind === "computer" ? (screen.computer.deploymentId ?? null) : null;
  const selection = useCloudHomeSelection(desktopBridge, deploymentAccess, readyId);
  const selected = deploymentAccess?.selectedDeploymentId;
  const origin = deploymentAccess?.deployments.find(({ id }) => id === selected)?.activeOrigin;
  return (
    <CloudHomeSelectionProvider value={selection}>
      {selected !== null ? (
        <MemoryRouter key={`${selected}:${origin}`} initialEntries={[cloudComputerPath]}>
          <ShellContext value={context}>
            <Where deploymentId={selected} />
            <Routes>
              <Route
                path="/settings/account/cloud-computer"
                element={withSearch ? <WithSearch /> : <CloudComputerPage />}
              />
              <Route path="*" element={null} />
            </Routes>
          </ShellContext>
        </MemoryRouter>
      ) : null}
    </CloudHomeSelectionProvider>
  );
}

async function mount(
  bridge: ReturnType<typeof bridgeFor> | null,
  options: {
    readonly portalOrigin?: string | null;
    readonly deploymentId?: string;
    readonly withSearch?: boolean;
    readonly accountDeployments?: readonly { id: string; source: "account" | "manual" }[];
  } = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const context = {
    desktopBridge: bridge,
    hostClient: {},
    deploymentAccess: {
      get account() {
        return { status: "signed-in", issuer: bridge?.issuer, subject: bridge?.subject };
      },
      get selectedDeploymentId() {
        return bridge?.selected;
      },
      get directoryFailure() {
        return bridge?.directoryFailure;
      },
      get deployments() {
        return [
          ...(bridge?.listed
            ? [
                {
                  id: cloudDeployment,
                  canonicalOrigin: bridge.canonicalOrigin,
                  activeOrigin: bridge.activeOrigin,
                  authorityKey: bridge.authorityKey,
                  status: bridge.selected === cloudDeployment ? "connected" : "idle",
                },
              ]
            : []),
          ...(bridge?.selected && bridge.selected !== cloudDeployment
            ? [
                {
                  id: bridge.selected,
                  activeOrigin: "http://127.0.0.1:4333",
                  canonicalOrigin: "http://127.0.0.1:4333",
                  source: "manual",
                  status: "connected",
                },
              ]
            : []),
          ...(options.accountDeployments ?? []),
        ];
      },
    },
    snapshot: {
      ...(options.deploymentId ? { deploymentId: options.deploymentId } : {}),
      identityConfig: {
        portalOrigin:
          options.portalOrigin === undefined
            ? "https://app.opensteer.example"
            : options.portalOrigin,
      },
    },
  } as unknown as ShellContext;
  const render = () =>
    act(async () =>
      root!.render(<DesktopWindow context={context} withSearch={options.withSearch ?? false} />),
    );
  await render();
  await vi.waitFor(() => expect(container.textContent).not.toContain("Loading…"));
  return Object.assign(container, { render });
}

function button(container: HTMLElement, text: string) {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === text,
  );
  if (!found) throw new Error(`No button ${text} in ${container.textContent}`);
  return found;
}
const scene = (name: MockCloudComputerScene) => new MockCloudComputerAccount(name);

async function openWorkspace(
  overrides: Partial<LinuxWorkspace> = {},
  withSearch = false,
  personalLinux = false,
) {
  const account = scene("ready");
  const current = await account.read();
  if (!current.ok) throw new Error("Expected active Account");
  const computer = current.data.computers[0]!;
  if (computer.status !== "ready") throw new Error("Expected ready computer");
  let workspace: LinuxWorkspace = {
    revision: 8,
    state: "running",
    keys: [],
    alwaysOn: false,
    activeWorkers: 0,
    workerLimit: 4,
    idleMinutes: 30,
    ...overrides,
  };
  const bridge = bridgeFor(account);
  const read = bridge.cloudComputerRead!;
  const acted = bridge.cloudComputerAct!;
  let id = computer.id;
  const latest = () => ({
    ...computer,
    id,
    workspace,
    ...(personalLinux ? { personalLinux: true as const } : {}),
  });
  read.mockImplementation(async () => ({
    ok: true,
    data: { ...current.data, computers: [latest()] },
  }));
  acted.mockImplementation(async () => ({ ok: true, data: latest() }));
  const page = await mount(bridge, { withSearch });
  return {
    bridge,
    page,
    acted,
    read,
    update: async (patch: Partial<LinuxWorkspace>, computerId = id) => {
      id = computerId;
      workspace = { ...workspace, ...patch };
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
    },
  };
}

const runningWorker = {
  id: "d1fd792c-152d-442b-85d3-a8919a8e03d4",
  startedAt: "2026-12-12T01:00:00.000Z",
  state: "running",
} as const;
const startingWorker = {
  id: "1b3948df-3cd1-4515-b80a-602216f75e2a",
  startedAt: "2026-12-12T01:01:00.000Z",
  state: "starting",
} as const;
const parallelWorkers = {
  activeWorkers: 2,
  workerAccess: { limit: 3, revision: 6 },
  workers: [runningWorker, startingWorker],
};

function stopWorkerButton(page: HTMLElement, id: string) {
  return page.querySelector<HTMLButtonElement>(`[aria-label="Stop worker ${id}"]`)!;
}

describe("Opensteer Cloud Computer on desktop", () => {
  it("says what it is, its price from the Account's plan, and what changes", async () => {
    const page = await mount(bridgeFor(scene("none")));
    expect(page.textContent).toContain("Your Opensteer, always on in the cloud.");
    expect(page.textContent).toContain("Works while your Mac sleeps");
    expect(page.textContent).toContain(
      "Tasks and automations assigned to your Mac still need it awake.",
    );
    expect(page.querySelector(".cloud-computer__price .card__row-title")?.textContent).toBe(
      "$20.00 a month",
    );
    expect(page.textContent).toContain(
      "If your Mac runs Opensteer, keep it awake after checkout. Opensteer moves automatically when work finishes, and your Mac stays one of your devices. Sign in to your sites and AI accounts again on the Cloud Computer.",
    );
  });

  it("says Not available yet, and offers no checkout, while the Account sells none", async () => {
    const page = await mount(bridgeFor(scene("not-for-sale")));
    expect(page.querySelector(".cloud-computer__price .card__row-title")?.textContent).toBe(
      "Not available yet",
    );
    expect(page.textContent).not.toContain("$20.00");
    expect(
      [...document.querySelectorAll("button")].some(
        (candidate) => candidate.textContent === "Continue to checkout",
      ),
    ).toBe(false);
  });

  it("says why instead of selling one when the Account lists Opensteer on another computer", async () => {
    const page = await mount(bridgeFor(scene("checkout")), {
      accountDeployments: [{ id: "dep_mac", source: "account" }],
    });
    expect(page.textContent).toContain(
      "Opensteer already runs on another computer. To move it there, choose Change… next to Main computer in Devices.",
    );
    expect(
      [...document.querySelectorAll("button")].some(
        (candidate) => candidate.textContent === "Continue to checkout",
      ),
    ).toBe(false);
  });

  it("opens checkout on the Opensteer website and watches for the computer it creates", async () => {
    const account = scene("checkout");
    const bridge = bridgeFor(account);
    const page = await mount(bridge);
    await act(async () => button(page, "Continue to checkout").click());
    expect(bridge.openExternalUrl).toHaveBeenCalledWith({
      url: "https://app.opensteer.example/cloud-computer/checkout",
    });
    await vi.waitFor(() => expect(page.textContent).toContain("Finish checkout in your browser"));
    expect(button(page, "Open checkout again")).toBeTruthy();
    // Coming back to the app reads the status again; no redirect carries state.
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => expect(page.textContent).toContain("Preparing your Cloud Computer"));
  });

  it.each([true, false])(
    "stops watching from Settings on Not now (still opening %s)",
    async (opening) => {
      const bridge = bridgeFor(scene("none"));
      const page = await mount(bridge);
      const handoff = Promise.withResolvers<{ opened: true }>();
      if (opening) bridge.openExternalUrl.mockReturnValueOnce(handoff.promise);
      vi.useFakeTimers();
      await act(async () => button(page, "Continue to checkout").click());
      if (!opening) expect(page.textContent).toContain("Finish checkout in your browser");
      const back = [...page.querySelectorAll("a")].find((link) => link.textContent === "Not now");
      await act(async () => back!.click());
      expect(path).toBe("/settings/account");
      const reads = bridge.cloudComputerRead!.mock.calls.length;
      if (opening) await act(async () => handoff.resolve({ opened: true }));
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(bridge.cloudComputerRead).toHaveBeenCalledTimes(reads);
      expect(bridge.cloudComputerAct).not.toHaveBeenCalled();
    },
  );

  it("shows the Account's own setup steps while preparing", async () => {
    const page = await mount(bridgeFor(scene("preparing")));
    expect(
      [...page.querySelectorAll(".connected-agent__steps li")].map((li) => [
        li.textContent,
        li.getAttribute("data-state"),
      ]),
    ).toEqual([
      ["Payment confirmed", "done"],
      ["Setting up your computer", "current"],
      ["Starting Opensteer", "pending"],
      ["Adding it to your account", "pending"],
    ]);
    expect(page.textContent).toContain("What changes");
  });

  it("shows one honest step while preparing when the Account reports none", async () => {
    const account = scene("preparing");
    const bridge = bridgeFor(account);
    bridge.cloudComputerRead = vi.fn(async () => {
      const result = await account.read();
      if (!result.ok) return result;
      return {
        ...result,
        data: {
          ...result.data,
          computers: [
            { id: mockCloudComputerId, egress: "pending" as const, status: "preparing" as const },
          ],
        },
      };
    });
    const page = await mount(bridge);
    expect(
      [...page.querySelectorAll(".connected-agent__steps li")].map((li) => [
        li.textContent,
        li.getAttribute("data-state"),
      ]),
    ).toEqual([
      ["Setting up your computer", "current"],
      ["Ready", "pending"],
    ]);
  });

  it("waits for personal Linux without a second setup, then opens AI on that computer", async () => {
    const { page, bridge, acted, update } = await openWorkspace(
      { state: "available", device: "available" },
      false,
      true,
    );
    expect(page.textContent).toContain("Setting up Ubuntu");
    expect(page.textContent).not.toContain("Cloud Computer is ready");
    expect(page.textContent).not.toContain("Set up and connect");
    expect(page.textContent).not.toContain("Add SSH key");
    await update({ state: "running", device: "connecting", revision: 9 });
    expect(page.textContent).toContain("Power and access");
    expect(page.textContent).not.toContain("Open AI settings");
    await update({ device: "online" });
    expect(page.textContent).toContain("Cloud Computer is ready");
    expect(page.textContent).not.toContain("Linux workspace");
    expect(page.textContent).not.toContain("Connect your agents again");
    expect(page.textContent).toContain("Add SSH key");
    expect(acted).not.toHaveBeenCalled();
    expect(bridge.select).not.toHaveBeenCalled();
    await act(async () => button(page, "Open AI settings").click());
    expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: cloudDeployment });
    expect(path).toBe("/settings/ai");
  });

  it("shows sleep and manual stop as states of the personal computer, and reviews an expired setup", async () => {
    const { page, acted, update } = await openWorkspace(
      { state: "stopped", autoWake: true, device: "offline" },
      false,
      true,
    );
    expect(page.textContent).toContain("Sleeping");
    expect(page.textContent).toContain("Wake computer");
    expect(page.textContent).not.toContain("Start Linux");
    await act(async () => button(page, "Shut down").click());
    expect(acted).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "work still in memory",
    );
    expect(page.textContent).not.toContain("Cloud Computer is ready");
    expect(page.textContent).not.toContain("Connect again");
    await update({ autoWake: undefined });
    expect(page.textContent).toContain("Tasks on this computer wait");
    expect(page.textContent).toContain("Start computer");
    expect(page.textContent).not.toContain("Wake computer");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(page.textContent).not.toContain("Keep Linux stopped");
    await update({ state: "running", device: "expired" });
    await act(async () => button(page, "Retry setup").click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("administrator");
    expect(dialog.textContent).not.toContain("remove Linux");
    expect(acted).not.toHaveBeenCalled();
    await act(async () =>
      [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Retry setup")!.click(),
    );
    expect(acted).toHaveBeenCalledWith(
      expect.objectContaining({
        request: { revision: 8, change: { kind: "connect" } },
      }),
    );
  });

  it("is ready: opens the Home, its Connected agents, and this Mac's setup on it", async () => {
    const bridge = bridgeFor(scene("ready"));
    const page = await mount(bridge);
    expect(bridge.refreshDirectory).not.toHaveBeenCalled();
    expect(page.textContent).toContain("Cloud Computer is ready");
    expect(page.textContent).toContain("Running");
    expect(page.textContent).toContain(mockCloudComputerAddress);
    expect(page.textContent).toContain("Browser IP · Assigned");
    expect(page.textContent).toContain("Browser IP203.0.113.24");
    expect(page.textContent).toContain("RegionCouncil Bluffs, Iowa");
    expect(page.textContent).toContain("Renews Dec 20, 2026");
    await act(async () => button(page, "Open it").click());
    expect(bridge.select).toHaveBeenLastCalledWith({ deploymentId: cloudDeployment });
    const starts = () =>
      [...page.querySelectorAll("button")].filter((candidate) => candidate.textContent === "Start");
    await act(async () => starts()[0]!.click());
    expect(path).toBe("/settings/external-agents");
    act(() => root?.unmount());
    const again = await mount(bridge);
    const mac = [...again.querySelectorAll("button")].filter(
      (candidate) => candidate.textContent === "Start",
    )[1]!;
    await act(async () => mac.click());
    expect(path).toBe("/settings/devices");
    expect(bridge.select).toHaveBeenCalledTimes(3);
  });

  it.each([
    [0, "/settings/external-agents"],
    [1, "/settings/devices"],
  ] as const)(
    "carries Start %i through the old app closing and a fresh router on the requested Home",
    async (index, destination) => {
      const bridge = bridgeFor(scene("ready"));
      bridge.selected = "old-home";
      const selected = Promise.withResolvers<void>();
      bridge.select.mockReturnValueOnce(selected.promise);
      const page = await mount(bridge);
      const start = [...page.querySelectorAll("button")].filter(
        (button) => button.textContent === "Start",
      )[index]!;
      await act(async () => start.click());
      bridge.selected = null;
      await page.render();
      expect(page.textContent).toBe("");
      bridge.selected = cloudDeployment;
      await page.render();
      expect(path).toBe(cloudComputerPath);
      const pending = button(page, "Open it").disabled;
      await act(async () => selected.resolve());
      expect(path).toBe(destination);
      expect(pending).toBe(true);
      expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: cloudDeployment });
      // A later reconnect cannot replay the old request.
      bridge.activeOrigin = "https://other-route.example.test";
      await page.render();
      expect(path).toBe(cloudComputerPath);
    },
  );

  it("waits for the target router even if selection resolves before its snapshot arrives", async () => {
    const bridge = bridgeFor(scene("ready"));
    bridge.selected = "old-home";
    const page = await mount(bridge);
    await act(async () => button(page, "Start").click());
    expect(path).toBe(cloudComputerPath);
    bridge.selected = cloudDeployment;
    await page.render();
    expect(path).toBe("/settings/external-agents");
  });

  it.each(["subject", "issuer", "authorityKey", "canonicalOrigin", "selected"] as const)(
    "drops the pending destination when %s changes, even if it changes back",
    async (field) => {
      const bridge = bridgeFor(scene("ready"));
      bridge.selected = "old-home";
      const selected = Promise.withResolvers<void>();
      bridge.select.mockReturnValueOnce(selected.promise);
      const page = await mount(bridge);
      await act(async () => button(page, "Start").click());
      const previous = bridge[field]!;
      bridge[field] = "https://different.example.test";
      await page.render();
      bridge[field] = previous;
      bridge.selected = cloudDeployment;
      await page.render();
      await act(async () => selected.resolve());
      expect(path).toBe(cloudComputerPath);
      expect(button(page, "Open it").disabled).toBe(false);
      expect(bridge.select).toHaveBeenCalledOnce();
    },
  );

  it("doesn't replay an abandoned request when the Home is opened later", async () => {
    const bridge = bridgeFor(scene("ready"));
    bridge.selected = "old-home";
    const selected = Promise.withResolvers<void>();
    bridge.select.mockReturnValueOnce(selected.promise);
    const page = await mount(bridge);
    await act(async () => button(page, "Start").click());
    bridge.selected = cloudDeployment;
    await page.render();
    bridge.selected = null;
    await page.render();
    await act(async () => selected.resolve());
    bridge.selected = cloudDeployment;
    await page.render();
    expect(path).toBe(cloudComputerPath);
    expect(button(page, "Open it").disabled).toBe(false);
  });

  it("keeps the current settings page and offers a retry when opening the new Home fails", async () => {
    const bridge = bridgeFor(scene("ready"));
    const ready = Promise.withResolvers<void>();
    bridge.select.mockImplementationOnce(() => ready.promise);
    const page = await mount(bridge);
    const original = path;
    const start = () =>
      [...page.querySelectorAll("button")].find((candidate) => candidate.textContent === "Start")!;
    await act(async () => start().click());
    expect(button(page, "Open it").disabled).toBe(true);
    expect(start().disabled).toBe(true);
    expect(path).toBe(original);
    await act(async () => ready.reject(new Error("private transport detail")));
    expect(page.textContent).toContain("Couldn’t open your Cloud Computer");
    expect(page.textContent).not.toContain("private transport detail");
    expect(path).toBe(original);
    expect(start().disabled).toBe(false);
    await act(async () => start().click());
    expect(bridge.select).toHaveBeenCalledTimes(2);
    expect(path).toBe("/settings/external-agents");
  });

  it("refreshes a missing Home once on readiness, and never selects it on its own", async () => {
    const account = scene("preparing");
    const bridge = bridgeFor(account, false);
    const waiting = Promise.withResolvers<void>();
    bridge.refreshDirectory.mockReturnValueOnce(waiting.promise);
    const page = await mount(bridge);
    expect(bridge.refreshDirectory).not.toHaveBeenCalled();
    vi.spyOn(account, "read").mockResolvedValue(await scene("ready").read());
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(page.textContent).toContain("It isn’t in your Opensteer list yet.");
    expect(button(page, "Open it").disabled).toBe(true);
    expect(button(page, "Refreshing…").disabled).toBe(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(bridge.refreshDirectory).toHaveBeenCalledTimes(1);
    // Desktop publishes failures in the access snapshot, even when the command resolves.
    bridge.directoryFailure = { detail: "private directory detail" };
    await act(async () => waiting.resolve());
    expect(page.textContent).toContain("Couldn’t refresh your Opensteer list");
    expect(page.textContent).not.toContain("private directory detail");
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(bridge.refreshDirectory).toHaveBeenCalledTimes(1);
    bridge.directoryFailure = null;
    await act(async () => button(page, "Refresh list").click());
    expect(bridge.refreshDirectory).toHaveBeenCalledTimes(2);
    expect(button(page, "Open it").disabled).toBe(true);
    bridge.listed = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(button(page, "Open it").disabled).toBe(false);
    expect(page.textContent).not.toContain("Refresh list");
    expect(bridge.select).not.toHaveBeenCalled();
    await act(async () => button(page, "Open it").click());
    expect(bridge.select).toHaveBeenCalledWith({ deploymentId: cloudDeployment });
  });

  it("refreshes the old Mac entry once even when a move keeps the Home ID and Connect address", async () => {
    const account = scene("waiting");
    const bridge = bridgeFor(account);
    bridge.canonicalOrigin = "http://127.0.0.1:43100";
    const page = await mount(bridge, { deploymentId: cloudDeployment });
    expect(bridge.refreshDirectory).not.toHaveBeenCalled();
    vi.spyOn(account, "read").mockResolvedValue(await scene("ready").read());
    await act(async () => button(page, "Check status").click());
    expect(button(page, "Open it").disabled).toBe(true);
    expect(button(page, "Refresh list").disabled).toBe(false);
    const starts = [...page.querySelectorAll("button")].filter(
      (candidate) => candidate.textContent === "Start",
    );
    expect(starts).toHaveLength(2);
    expect(starts.every((button) => button.disabled)).toBe(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(bridge.refreshDirectory).toHaveBeenCalledTimes(1);

    // The new canonical origin differs from the stable Connect address.
    bridge.canonicalOrigin = "https://host.example.test";
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(page.textContent).not.toContain("Refresh list");
    expect(button(page, "Open it").disabled).toBe(false);
    expect(bridge.refreshDirectory).toHaveBeenCalledTimes(1);
    expect(bridge.select).not.toHaveBeenCalled();
    await act(async () => button(page, "Open it").click());
    expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ deploymentId: cloudDeployment });
  });

  it("checks for a pinned Home without guessing from its address", async () => {
    const account = scene("ready");
    const ready = await account.read();
    if (!ready.ok) throw new Error("Expected ready Account");
    vi.spyOn(account, "read").mockResolvedValueOnce({
      ...ready,
      data: {
        ...ready.data,
        computers: [
          {
            id: mockCloudComputerId,
            status: "ready",
            egress: "assigned",
            address: mockCloudComputerAddress,
          },
        ],
      },
    });
    const bridge = bridgeFor(account);
    const page = await mount(bridge);
    expect(button(page, "Open it").disabled).toBe(true);
    await act(async () => button(page, "Check status").click());
    expect(button(page, "Open it").disabled).toBe(false);
    expect(bridge.refreshDirectory).not.toHaveBeenCalled();
    expect(bridge.select).not.toHaveBeenCalled();
  });

  it("points to Devices on the current Mac Home without starting a move", async () => {
    const bridge = bridgeFor(scene("waiting"));
    const page = await mount(bridge, { deploymentId: cloudDeployment });
    expect(page.textContent).toContain("Change… next to Main computer");
    const devices = page.querySelector<HTMLAnchorElement>('a[href="/settings/devices"]');
    expect(devices?.textContent).toBe("Open Devices");
    await act(async () => devices!.click());
    expect(path).toBe("/settings/devices");
    expect(bridge.select).not.toHaveBeenCalled();
    expect(bridge.cloudComputerAct).not.toHaveBeenCalled();
  });

  it("lets another Home check for a move without directing it to the wrong Devices", async () => {
    const account = scene("waiting");
    const bridge = bridgeFor(account);
    const page = await mount(bridge, { deploymentId: "other" });
    expect(page.textContent).not.toContain("Open Devices");
    expect(page.textContent).toContain("Keep the Mac running Opensteer awake");
    expect(page.textContent).toContain("Moving now can stop running tasks.");
    vi.spyOn(account, "read").mockResolvedValue(await scene("preparing").read());
    await act(async () => button(page, "Check status").click());
    expect(page.textContent).toContain("Setting up your computer");
    expect(bridge.refreshDirectory).not.toHaveBeenCalled();
    expect(bridge.select).not.toHaveBeenCalled();
  });

  it("opens billing on the Opensteer website", async () => {
    const bridge = bridgeFor(scene("ready"));
    const page = await mount(bridge);
    await act(async () => button(page, "Manage billing").click());
    expect(bridge.openExternalUrl).toHaveBeenLastCalledWith({
      url: "https://app.opensteer.example/cloud-computer/billing",
    });
  });

  it("suspends after confirming, then resumes", async () => {
    const bridge = bridgeFor(scene("ready"));
    const page = await mount(bridge);
    await act(async () => button(page, "Suspend").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Suspend Cloud Computer?",
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Linux sessions end and workers are erased.",
    );
    expect(bridge.cloudComputerAct).not.toHaveBeenCalled();
    const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(
      (candidate) => candidate.textContent === "Suspend",
    ) as HTMLButtonElement;
    await act(async () => confirm.click());
    expect(bridge.cloudComputerAct).toHaveBeenCalledWith({
      action: "suspend",
      id: mockCloudComputerId,
    });
    await vi.waitFor(() => expect(page.textContent).toContain("Suspended by you."));
    await act(async () => button(page, "Resume").click());
    expect(bridge.cloudComputerAct).toHaveBeenLastCalledWith({
      action: "resume",
      id: mockCloudComputerId,
    });
  });

  it("keeps Linux controls off local and legacy Accounts", async () => {
    const bridge = bridgeFor(scene("ready"));
    const page = await mount(bridge, { withSearch: true });
    expect(page.textContent).not.toContain("Linux workspace");
    const input = page.querySelector<HTMLInputElement>("input[type=search]")!;
    await enterText(input, "linux");
    expect(page.querySelector("nav")?.textContent).toBe("No settings found");
    await enterText(input, "Cloud Computer");
    expect(page.querySelector("nav a")?.getAttribute("href")).toBe(
      "/settings/account#settings-account-cloud",
    );
    expect(bridge.cloudComputerRead).toHaveBeenCalledOnce();
  });

  it("can search the desktop snapshot before opening Account and drops it on sign-out", async () => {
    const { page, bridge, read } = await openWorkspace({ workerAccess: { limit: 0, revision: 1 } });
    const unopened = bridgeFor(scene("ready"));
    const render = async (status: "signed-in" | "signed-out") => {
      const context = {
        desktopBridge: unopened,
        hostClient: {},
        deploymentAccess: { account: { status } },
        snapshot: {},
      } as unknown as ShellContext;
      await act(async () =>
        root!.render(
          <MemoryRouter>
            <DesktopPlacesProvider value={{ bridge } as unknown as DesktopPlaces}>
              <ShellContext value={context}>
                <WithSearch showPage={false} />
              </ShellContext>
            </DesktopPlacesProvider>
          </MemoryRouter>,
        ),
      );
    };
    await render("signed-in");
    await enterText(page.querySelector<HTMLInputElement>("input[type=search]")!, "workers");
    expect(page.querySelector("nav a")?.getAttribute("href")).toBe(
      `${cloudComputerPath}#linux-workers`,
    );
    await render("signed-out");
    expect(page.querySelector("nav")?.textContent).toBe("No settings found");
    expect(read).toHaveBeenCalledOnce();
    expect(unopened.cloudComputerRead).not.toHaveBeenCalled();
  });

  it("scopes Settings, search and directory recovery to the desktop owner", async () => {
    // The desktop root observes the Places bridge. Settings gets the separate window bridge.
    const { page, bridge, read, acted } = await openWorkspace({
      workerAccess: { limit: 0, revision: 1 },
    });
    const windowBridge = bridgeFor(scene("none"), false);
    const account = cloudComputerAccountFor(bridge as unknown as DesktopPlaces["bridge"]);
    const first = "https://first.example";
    const second = "https://second.example";
    function Session({
      issuer,
      showPage,
      subject,
    }: {
      issuer: string;
      showPage: boolean;
      subject: string;
    }) {
      const owner = { issuer, subject, status: "signed-in" };
      const store = useCloudComputerSession(account, owner);
      const context = {
        desktopBridge: windowBridge,
        hostClient: {},
        deploymentAccess: {
          account: owner,
          deployments: issuer === first ? [{ id: cloudDeployment }] : [],
        },
        snapshot: {},
      } as unknown as ShellContext;
      const places = { bridge, snapshot: { account: owner } } as unknown as DesktopPlaces;
      return (
        <CloudComputerSessionProvider value={store}>
          <MemoryRouter>
            <DesktopPlacesProvider value={places}>
              <ShellContext value={context}>
                <WithSearch showPage={showPage} />
              </ShellContext>
            </DesktopPlacesProvider>
          </MemoryRouter>
        </CloudComputerSessionProvider>
      );
    }
    const render = (issuer: string, showPage: boolean, subject = "owner") =>
      act(async () =>
        root!.render(<Session issuer={issuer} showPage={showPage} subject={subject} />),
      );
    const search = () =>
      enterText(page.querySelector<HTMLInputElement>("input[type=search]")!, "workers");
    await render(first, true);
    expect(page.textContent).toContain(mockCloudComputerAddress);
    // An approval belongs to the current owner, even when the settings match.
    await act(async () => button(page, "Allow workers").click());
    const stale = button(page, "Allow access");
    await render(first, true, "next-owner");
    expect(stale.isConnected).toBe(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => stale.click());
    expect(acted).not.toHaveBeenCalled();
    await render(first, true);
    await search();
    expect(page.querySelector("nav a")?.getAttribute("href")).toBe(
      `${cloudComputerPath}#linux-workers`,
    );
    const reads = read.mock.calls.length;
    await render(first, true);
    expect(read).toHaveBeenCalledTimes(reads);
    const next = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
    read.mockReturnValue(next.promise);
    await render(second, false);
    await search();
    expect(page.querySelector("nav")?.textContent).toBe("No settings found");
    await render(second, true);
    expect(page.textContent).not.toContain(mockCloudComputerAddress);
    expect(windowBridge.refreshDirectory).not.toHaveBeenCalled();
    const empty = await scene("none").read();
    await act(async () => next.resolve(empty));
    expect(read.mock.calls.length).toBeGreaterThan(reads);
    expect(windowBridge.cloudComputerRead).not.toHaveBeenCalled();
    expect(page.textContent).not.toContain("Cloud Computer is ready");
  });

  it("makes workers opt-in and sends only the confirmed limit and duration", async () => {
    const { page, acted, read } = await openWorkspace(
      { workerAccess: { limit: 0, revision: 6 } },
      true,
    );
    expect(page.textContent).toContain("Off.");
    const search = page.querySelector<HTMLInputElement>("input[type=search]")!;
    await enterText(search, "workers");
    expect(page.querySelector("nav a")?.getAttribute("href")).toBe(
      `${cloudComputerPath}#linux-workers`,
    );
    expect(read).toHaveBeenCalledOnce();
    await act(async () => button(page, "Allow workers").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const choices = [...dialog.querySelectorAll("select")];
    expect(dialog.querySelector('[role="switch"]')).toBeNull();
    expect(choices.map((select) => select.value)).toEqual(["1", "8"]);
    expect([...choices[0]!.options].map((option) => option.value)).toEqual(["1", "2", "3", "4"]);
    await act(async () => {
      choices[0]!.value = "2";
      choices[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      choices[1]!.value = "1";
      choices[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dialog.textContent).toContain("up to 2 workers at a time for 1 hour");
    expect(dialog.textContent).toContain("files and sign-ins");
    expect(dialog.textContent).toContain("spending");
    expect(acted).not.toHaveBeenCalled();
    await act(async () => button(page, "Allow access").click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 8,
        change: { kind: "allow-workers", accessRevision: 6, limit: 2, durationHours: 1 },
      },
    });
  });

  it("discards worker reviews when limits change or access expires between refreshes", async () => {
    vi.useFakeTimers();
    const expiresAt = new Date(Date.now() + 1_000).toISOString();
    const access = { revision: 6, limit: 2, expiresAt };
    const { page, acted, update } = await openWorkspace({ workerAccess: access }, false, true);
    await act(async () => button(page, "Change limits").click());
    await update({ workerAccess: { ...access, revision: 7 } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button(page, "Change limits").click());
    const stale = button(page, "Update limits");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_001);
    });
    expect(stale.isConnected).toBe(false);
    await act(async () => stale.click());
    expect(acted).not.toHaveBeenCalled();
  });

  it("keeps worker shutdown available when new admissions close and dismisses stale changes", async () => {
    const { page, update, acted } = await openWorkspace({
      workerAccess: { limit: 3, revision: 1 },
      activeWorkers: 2,
    });
    expect(page.textContent).toContain("Up to 3 at a time");
    expect(page.querySelector("#linux-active-workers")).toBeNull();
    expect(button(page, "Stop Linux").disabled).toBe(false);
    await act(async () => button(page, "Change limits").click());
    const dropdown = document.querySelector<HTMLSelectElement>(
      '[aria-label="Maximum workers at once"]',
    )!;
    expect([...dropdown.options].map((option) => option.value)).toEqual(["2", "3", "4"]);
    await update({ workerAccess: { limit: 4, revision: 2 } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await update({ workerLimit: 0, state: "failed" });
    expect(page.textContent).toContain("New workers are unavailable.");
    await act(async () => button(page, "Turn off workers").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "erases all running workers",
    );
    expect(acted).not.toHaveBeenCalled();
    await act(async () => button(page, "Turn off").click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 8, change: { kind: "stop-workers", accessRevision: 2 } },
    });
  });

  it("shows the full worker ID and stops only that worker while Linux is stopping", async () => {
    const { page, update, acted } = await openWorkspace({
      ...parallelWorkers,
      state: "stopping",
      workerLimit: 0,
    });
    const toggle = button(page, "Active workers");
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(panel.hidden).toBe(true);
    await act(async () => toggle.click());
    expect(panel.hidden).toBe(false);
    const stop = stopWorkerButton(page, startingWorker.id);
    expect(panel.textContent).toContain("Worker 1b3948df");
    expect(panel.textContent).toContain("Starting");
    await act(async () => stop.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(startingWorker.id);
    expect(dialog.textContent).not.toContain(runningWorker.id);
    await act(async () => button(page, "Cancel").click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => stop.click());
    await update({ workers: [startingWorker, runningWorker] });
    expect(acted).not.toHaveBeenCalled();
    await act(async () => button(page, "Stop worker").click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 8,
        change: { kind: "stop-worker", accessRevision: 6, workerId: startingWorker.id },
      },
    });
  });

  it("dismisses a stop when the worker ID, access, workspace or owner changes", async () => {
    const { page, update, acted } = await openWorkspace(parallelWorkers);
    const open = async () => {
      const toggle = button(page, "Active workers");
      if (toggle.getAttribute("aria-expanded") === "false") await act(async () => toggle.click());
      await act(async () => stopWorkerButton(page, runningWorker.id).click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(runningWorker.id);
    };
    await open();
    const replacement = { ...runningWorker, id: "d1fd792c-152d-442b-85d3-a8919a8e03d5" };
    await update({ workers: [replacement, startingWorker] });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(stopWorkerButton(page, replacement.id)).toBeTruthy();
    await update({ workers: parallelWorkers.workers });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await open();
    await update({ workerAccess: { limit: 3, revision: 7 } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await open();
    await update({ revision: 9 });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await open();
    await update({}, CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000c2"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await open();
    await update({ workerAccess: undefined });
    expect(page.querySelector("#linux-active-workers")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(acted).not.toHaveBeenCalled();
  });

  it("blocks additional stops while a worker change is pending and reports refusals", async () => {
    const { page, acted } = await openWorkspace(parallelWorkers);
    const waiting = Promise.withResolvers<Awaited<ReturnType<typeof acted>>>();
    acted.mockReturnValueOnce(waiting.promise);
    await act(async () => button(page, "Active workers").click());
    await act(async () => stopWorkerButton(page, runningWorker.id).click());
    await act(async () => button(page, "Stop worker").click());
    expect(stopWorkerButton(page, runningWorker.id).disabled).toBe(true);
    expect(stopWorkerButton(page, startingWorker.id).disabled).toBe(true);
    expect(button(page, "Turn off workers").disabled).toBe(true);
    await act(async () => stopWorkerButton(page, startingWorker.id).click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () =>
      waiting.resolve({
        ok: false,
        failure: { kind: "refused", message: "Worker already ended." },
      }),
    );
    expect(page.querySelector('[role="alert"]')?.textContent).toBe("Worker already ended.");
    expect(stopWorkerButton(page, startingWorker.id).disabled).toBe(false);
    expect(acted).toHaveBeenCalledOnce();
  });

  it("shows expiry, permits ongoing access only by explicit choice and never authorizes on cancel", async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const { page, acted, update } = await openWorkspace({
      workerAccess: { revision: 9, limit: 1, expiresAt },
    });
    expect(page.textContent).toContain("Up to 1 at a time until");
    await act(async () => button(page, "Change limits").click());
    await act(async () => button(page, "Cancel").click());
    await update({
      workerAccess: { revision: 9, limit: 0, expiresAt },
    });
    expect(page.textContent).toContain("Off.");
    await act(async () => button(page, "Allow workers").click());
    const duration = document.querySelector<HTMLSelectElement>(
      '[aria-label="Worker access duration"]',
    )!;
    await act(async () => {
      duration.value = "always";
      duration.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "until you turn workers off",
    );
    expect(acted).not.toHaveBeenCalled();
    await act(async () => button(page, "Allow access").click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 8,
        change: { kind: "allow-workers", accessRevision: 9, limit: 1, durationHours: null },
      },
    });
  });

  it("opens the SSH key editor in place and returns focus on Escape or Cancel", async () => {
    const { page, acted } = await openWorkspace();
    for (const cancel of ["Escape", "Cancel"]) {
      const open = button(page, "Add SSH key");
      open.focus();
      await act(async () => open.click());
      const input = page.querySelector<HTMLInputElement>("input[placeholder^=ssh]")!;
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("");
      await enterText(input, "unfinished");
      if (cancel === "Escape") {
        const escape = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        });
        await act(async () => {
          input.dispatchEvent(escape);
        });
        expect(escape.defaultPrevented).toBe(true);
      } else {
        await act(async () => button(page, "Cancel").click());
      }
      expect(document.activeElement).toBe(button(page, "Add SSH key"));
      expect(input.isConnected).toBe(false);
    }
    expect(acted).not.toHaveBeenCalled();
  });

  it("accepts a public key on supported computers, sends only the key, and fences the change by revision", async () => {
    const { page, acted } = await openWorkspace({
      revision: 4,
      state: "available",
      workerLimit: 8,
    });
    const add = button(page, "Add key and start Linux");
    expect(add.disabled).toBe(true);
    const input = page.querySelector("input")!;
    expect(input.getAttribute("aria-describedby")).toBe("linux-key-hint");
    expect(page.querySelector("#linux-key-hint")?.textContent).toContain("administrator access");
    await enterText(input, "-----BEGIN OPENSSH PRIVATE KEY-----");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain("linux-key-error");
    expect(page.querySelector("#linux-key-error [role=alert]")?.textContent).toContain("Ed25519");
    expect(add.disabled).toBe(true);
    const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
    await enterText(input, publicKey + " tim@laptop");
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(page.querySelector("#linux-key-error")).toBeNull();
    expect(add.disabled).toBe(false);
    await act(async () => add.click());
    expect(acted).toHaveBeenCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 4, change: { kind: "authorize", publicKey } },
    });
  });

  it("starts and connects to Linux without asking for a public key", async () => {
    const { page, acted } = await openWorkspace({
      revision: 0,
      state: "available",
      device: "available",
    });
    expect(page.querySelector("input")).toBeNull();
    expect(button(page, "Add SSH key").disabled).toBe(false);
    await act(async () => button(page, "Set up and connect").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("No SSH key");
    expect(acted).not.toHaveBeenCalled();
    const confirm = [...dialog.querySelectorAll("button")].find(
      (el) => el.textContent === "Connect Linux",
    )!;
    await act(async () => confirm.click());
    expect(acted).toHaveBeenCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 0, change: { kind: "connect" } },
    });
  });

  it("can keep sleeping Linux stopped without starting it or stopping live work", async () => {
    const { page, update, acted } = await openWorkspace({
      revision: 9,
      state: "stopped",
      device: "offline",
      autoWake: true,
    });
    const keep = button(page, "Keep Linux stopped");
    expect(page.textContent).toContain("until you start Linux");
    expect(page.textContent).toContain("Any work held only in memory is lost.");
    await act(async () => keep.click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 9, change: { kind: "stop" } },
    });
    await update({ revision: 10, autoWake: undefined });
    expect(page.textContent).toContain("Linux is stopped");
    expect(page.textContent).not.toContain("Keep Linux stopped");
    await update({ revision: 11, state: "running", device: "online" });
    expect(page.textContent).not.toContain("Keep Linux stopped");
    await act(async () => keep.click());
    expect(acted).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("distinguishes auto-wake from manual stop (autoWake %s)", async (auto) => {
    const { page, acted } = await openWorkspace({
      revision: 6,
      state: "stopped",
      device: "offline",
      ...(auto ? { autoWake: true as const } : {}),
    });
    expect(page.textContent).toContain(auto ? "Linux is sleeping" : "Linux is stopped");
    expect(page.textContent?.includes("can wake Linux")).toBe(auto);
    expect(page.textContent?.includes("choose Linux and select Wake Linux")).toBe(auto);
    await act(async () => button(page, "Start Linux").click());
    expect(acted).toHaveBeenCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 6, change: { kind: "start" } },
    });
  });

  it("offers SSH while an older Home updates, without offering an unsupported device connection", async () => {
    const { page } = await openWorkspace({
      state: "available",
      revision: 0,
      connectionPendingUpdate: true,
      workerLimit: 1,
    });
    expect(page.textContent).toContain("Waiting for Opensteer");
    expect(page.textContent).not.toContain("Set up and connect");
    expect(button(page, "Add key and start Linux").disabled).toBe(true);
  });

  it("keeps a connected device usable while the SSH address is catching up", async () => {
    const { page, update } = await openWorkspace({
      device: "online",
      keys: ["SHA256:" + "B".repeat(43)],
    });
    expect(page.textContent).toContain("Setting up SSH…");
    expect(page.textContent).toContain("Connected to Opensteer");
    expect(page.textContent).not.toContain("Connect T3 Code");
    await update({ sshDelayed: true });
    expect(page.textContent).toContain("SSH is taking longer than usual");
    expect(page.textContent).toContain("Linux is running");
    expect(page.textContent).not.toContain("Connect T3 Code");
    await update({ keys: [] });
    expect(page.textContent).not.toContain("SSH is taking longer");
  });

  it("reviews one key before exposing a pinned SSH shortcut without waking Linux", async () => {
    const fingerprint = "SHA256:" + "B".repeat(43);
    const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
    const ssh = {
      address: "192.0.2.1",
      port: 2222,
      user: "opensteer",
      hostKey,
      fingerprint: "SHA256:" + "C".repeat(43),
    };
    const origin = "https://account.example";
    const sshWake = { origin, revision: 3, grants: [] };
    const grant = { id: "6e739e56-8bb8-4541-9457-51930a489570", fingerprint };
    const { page, acted, update } = await openWorkspace(
      { keys: [fingerprint], device: "online", ssh },
      true,
      true,
    );
    expect(page.querySelector("#linux-ssh-wake")).toBeNull();
    await update({ sshWake });
    await enterText(page.querySelector<HTMLInputElement>("input[type=search]")!, "SSH shortcut");
    const result = page.querySelector<HTMLAnchorElement>("nav a")!;
    expect(result.getAttribute("href")).toBe(`${cloudComputerPath}#linux-ssh-wake`);
    await act(async () => result.click());
    const panel = page.querySelector<HTMLElement>("#linux-ssh-wake-body")!;
    expect(panel.hidden).toBe(false);
    await act(async () => button(page, "Allow SSH wake").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    for (const text of [
      fingerprint,
      "automatic T3 Code reconnects",
      "incur charges",
      "manual shutdown",
    ])
      expect(dialog.textContent).toContain(text);
    expect(panel.textContent).not.toContain("Download SSH helper");
    await act(async () => button(page, "Cancel").click());
    expect(acted).not.toHaveBeenCalled();

    const accepted = acted.getMockImplementation()!;
    const waiting = Promise.withResolvers<void>();
    acted.mockImplementationOnce(async (input) => {
      await waiting.promise;
      return accepted(input);
    });
    await act(async () => button(page, "Allow SSH wake").click());
    const allow = button(page, "Allow wake");
    await act(async () => {
      allow.click();
      allow.click();
    });
    expect(button(page, "Allow SSH wake").disabled).toBe(true);
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 8,
        change: { kind: "ssh-wake", fingerprint, enabled: true, accessRevision: 3 },
      },
    });
    await update({ sshWake: { origin, revision: 4, grants: [grant] } });
    await act(async () => waiting.resolve());
    await act(async () => button(page, "Set up shortcut").click());
    const alias = "opensteer-linux-6e739e56";
    for (const line of [
      `HostKeyAlias ${alias}`,
      `KnownHostsCommand /bin/echo ${alias} ${hostKey}`,
      "StrictHostKeyChecking yes",
      "ForwardAgent no",
      "IdentitiesOnly yes",
      "HostKeyAlgorithms ssh-ed25519",
      "IdentityFile ~/.ssh/id_ed25519.pub",
      "ProxyUseFdpass yes",
      `ProxyCommand python3 -I -B ~/.ssh/${alias}.py connect-fd ~/.ssh/id_ed25519.pub`,
      `ssh ${alias}`,
    ])
      expect(panel.textContent).toContain(line);
    const save = vi.spyOn(files, "saveFile").mockImplementation(() => {});
    await act(async () => button(page, "Download SSH helper").click());
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), `${alias}.py`);
    const helper = await (save.mock.calls[0]![0] as Blob).text();
    expect(helper).toContain("opensteer-linux-wake-v1");
    expect(JSON.parse(helper.match(/^CONFIG = (.*)$/mu)![1]!)).toEqual({
      origin,
      computerId: mockCloudComputerId,
      path: `/v1/cloud-computers/${mockCloudComputerId}/workspace/ssh-wake`,
      grantId: grant.id,
      fingerprint,
      address: ssh.address,
      port: ssh.port,
      hostKey,
    });
    expect(acted).toHaveBeenCalledOnce();
    await update({ state: "stopped", autoWake: true, ssh: undefined, device: "offline" });
    expect(page.textContent).toContain("approved SSH shortcuts");
    expect(page.textContent).not.toContain("Download SSH helper");
    await act(async () => button(page, "Turn off SSH wake").click());
    expect(acted).toHaveBeenLastCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 8,
        change: { kind: "ssh-wake", fingerprint, enabled: false, accessRevision: 4 },
      },
    });
  });

  it("drops an SSH wake review if permissions, connection or computer change", async () => {
    const fingerprint = "SHA256:" + "B".repeat(43);
    const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
    const ssh = { address: "192.0.2.1", port: 2222, user: "opensteer", hostKey, fingerprint };
    const sshWake = { origin: "https://account.example", revision: 2, grants: [] };
    const { page, acted, update } = await openWorkspace({
      keys: [fingerprint],
      device: "online",
      ssh,
      sshWake,
    });
    const review = async () => {
      const panel = page.querySelector<HTMLElement>("#linux-ssh-wake-body")!;
      if (panel.hidden)
        await act(async () =>
          page.querySelector<HTMLButtonElement>('[aria-controls="linux-ssh-wake-body"]')!.click(),
        );
      await act(async () => button(page, "Allow SSH wake").click());
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    };
    await review();
    await update({ sshWake: { ...sshWake, revision: 3 } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await review();
    await update({ device: "offline" });
    expect(page.querySelector("#linux-ssh-wake")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await update({ device: "online" });
    await review();
    await update({}, CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000c2"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(acted).not.toHaveBeenCalled();
  });

  it("requires a review before letting agents use Linux and offers a pinned T3 connection", async () => {
    const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
    const fingerprint = "SHA256:" + "B".repeat(43);
    const { page, acted } = await openWorkspace({
      revision: 7,
      state: "running",
      keys: [fingerprint],
      activeWorkers: 1,
      device: "available",
      ssh: { address: "192.0.2.1", port: 2222, user: "opensteer", hostKey, fingerprint },
    });
    const t3 = button(page, "Connect T3 Code");
    const sshPanel = document.getElementById(t3.getAttribute("aria-controls")!)!;
    expect(sshPanel.hidden).toBe(true);
    await act(async () => t3.click());
    expect(sshPanel.hidden).toBe(false);
    expect(sshPanel.textContent).toContain("HostName 192.0.2.1\n  Port 2222");
    expect(sshPanel.textContent).toContain("ForwardAgent no");
    expect(sshPanel.textContent).toContain("IdentitiesOnly yes");
    expect(sshPanel.textContent).toContain("IdentityFile ~/.ssh/id_ed25519");
    expect(sshPanel.textContent).toContain(`[192.0.2.1]:2222 ${hostKey}`);
    expect(sshPanel.textContent).toContain("t3 service install");
    expect(sshPanel.textContent).toContain("t3 service status");
    expect(sshPanel.textContent).toContain("pcc sleep allow t3code.service");
    expect(sshPanel.textContent).toContain("pcc sleep status");
    expect(sshPanel.textContent).toContain("keeps the computer awake and can incur charges");
    expect(sshPanel.textContent).toContain("t3 service uninstall");
    expect(page.textContent).toContain("30 minutes");
    expect(button(page, "Stop Linux").disabled).toBe(false);
    await act(async () => button(page, "Connect to Opensteer").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("administrator");
    expect(acted).not.toHaveBeenCalled();
    const confirm = [...dialog.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Connect Linux",
    )!;
    await act(async () => confirm.click());
    expect(acted).toHaveBeenCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 7, change: { kind: "connect" } },
    });
  });

  it("follows enrollment through startup, expiry and recovery without confusing access and connectivity", async () => {
    const { page, update, acted } = await openWorkspace({
      state: "starting",
      device: "connecting",
    });
    expect(page.textContent).toContain("Connecting to Opensteer…");
    expect(page.textContent).not.toContain("Connect to Opensteer");
    await update({ state: "running", device: "expired" });
    expect(page.textContent).toContain("request expired");
    expect(button(page, "Connect to Opensteer").disabled).toBe(false);
    await update({ device: "online" });
    expect(page.textContent).toContain("Connected to Opensteer");
    expect(page.textContent).toContain("Choose AI to sign in on Linux");
    expect(page.textContent).toContain("restore access");
    expect(page.textContent).not.toContain("Connect again");
    await update({ device: "offline" });
    expect(page.textContent).toContain("Stop Linux manually");
    await act(async () => button(page, "Connect again").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("separate device");
    expect(acted).not.toHaveBeenCalled();
    await act(async () => button(page, "Connect Linux").click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 8, change: { kind: "connect" } },
    });
  });

  it("closes stale confirmations when the Home loses support or another device changes Linux", async () => {
    const { page, update, acted } = await openWorkspace({ device: "available" });
    await act(async () => button(page, "Connect to Opensteer").click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await update({ device: undefined, connectionPendingUpdate: true });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(page.textContent).toContain("Waiting for Opensteer");
    expect(page.textContent).not.toContain("Connect to Opensteer");
    await update({ device: "available", connectionPendingUpdate: undefined });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button(page, "Stop Linux").click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await update({ activeWorkers: 1 });
    expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toContain(
      "stops and erases all running workers",
    );
    await update({ revision: 9, state: "stopped" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(acted).not.toHaveBeenCalled();
  });

  it("warns and can stop a failed workspace while workers are running", async () => {
    const { page, acted } = await openWorkspace({
      state: "failed",
      activeWorkers: 1,
      workerLimit: 0,
    });
    expect(page.textContent).toContain("may still be running");
    expect(page.textContent).toContain("1 in use. New workers are unavailable.");
    expect(button(page, "Start Linux").disabled).toBe(false);
    expect(button(page, "Stop Linux").disabled).toBe(false);
    expect(page.querySelector<HTMLInputElement>('input[role="switch"]')?.disabled).toBe(true);
    await act(async () => button(page, "Stop Linux").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("programs and SSH sessions");
    expect(dialog.textContent).toContain("stops and erases all running workers");
    const confirm = [...dialog.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Stop Linux",
    )!;
    await act(async () => confirm.click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 8, change: { kind: "stop" } },
    });
  });

  it("explains why Linux is still awake and retires the notice on a quiet report", async () => {
    const { page, update, acted } = await openWorkspace({ idleBlocker: "ssh" });
    const notice = () => page.querySelector("#linux-availability")?.textContent;
    expect(notice()).toContain("SSH connection");
    await update({ idleBlocker: "program" });
    expect(notice()).toContain("background apps");
    await update({ idleBlocker: "container" });
    expect(notice()).toContain("Docker container");
    await update({ idleBlocker: "keep-running" });
    expect(notice()).toContain("stop Linux manually");
    await update({ idleBlocker: "opensteer" });
    expect(notice()).toContain("tasks and watches");
    await update({ idleBlocker: "unconfirmed" });
    expect(notice()).toContain("protect your work");
    await update({
      idleBlocker: undefined,
      idleCheckAt: new Date(Date.now() + 300_000).toISOString(),
    });
    expect(notice()).toContain("If Linux stays idle");
    expect(acted).not.toHaveBeenCalled();
  });

  it("distinguishes an idle estimate from active work, old readings and continuous service", async () => {
    const check = new Date(Date.now() + 12 * 60_000);
    const { page, update } = await openWorkspace({ idleCheckAt: check.toISOString() });
    const notice = () => page.querySelector("#linux-availability")?.textContent;
    expect(notice()).toContain("If Linux stays idle");
    expect(notice()).toContain(
      check.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
    );
    await update({ activeWorkers: 1 });
    expect(notice()).toContain("while workers run");
    expect(notice()).not.toContain("around");
    await update({ alwaysOn: true });
    expect(notice()).toContain("until you stop it");
    await update({
      activeWorkers: 0,
      alwaysOn: false,
      idleCheckAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(notice()).toContain("30 minutes of inactivity");
    expect(notice()).not.toContain("around");
    await update({ idleCheckAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString() });
    expect(notice()).not.toContain("around");
  });

  it("warns that Keep Linux running can restart idle SSH-only Linux without suggesting a task can wake it", async () => {
    const { page, acted } = await openWorkspace({
      state: "stopped",
      keys: ["SHA256:" + "C".repeat(43)],
      device: "available",
    });
    const notice = page.querySelector("#linux-availability")?.textContent;
    expect(notice).toContain("If Linux stopped after being idle");
    expect(notice).toContain("starts it now");
    expect(notice).toContain("charges");
    expect(page.textContent).not.toContain("can wake Linux");
    expect(acted).not.toHaveBeenCalled();
  });

  it("explains when always-on starts Linux and allows refreshing a rejected workspace action", async () => {
    const { page, update, read, acted } = await openWorkspace({ state: "stopped", autoWake: true });
    expect(page.textContent).toContain("starts Linux now");
    acted.mockResolvedValueOnce({
      ok: false,
      failure: { kind: "refused", message: "Refresh and try again." },
    });
    const keepRunning = page.querySelector<HTMLInputElement>(
      'input[role="switch"][aria-label="Keep Linux running"]',
    )!;
    expect(keepRunning.type).toBe("checkbox");
    expect(keepRunning.checked).toBe(false);
    expect(
      document.getElementById(keepRunning.getAttribute("aria-describedby")!)?.textContent,
    ).toContain("charges");
    await act(async () => keepRunning.click());
    expect(keepRunning.checked).toBe(false);
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 8, change: { kind: "availability", alwaysOn: true } },
    });
    expect(page.querySelector('[role="alert"]')?.textContent).toBe("Refresh and try again.");
    await act(async () => button(page, "Refresh").click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(page.querySelector('[role="alert"]')).toBeNull();
    await update({ autoWake: undefined, alwaysOn: true });
    expect(keepRunning.checked).toBe(true);
    expect(page.textContent).toContain("After you start Linux");
    await act(async () => button(page, "Add SSH key").click());
    expect(button(page, "Add key and start Linux").disabled).toBe(true);
  });

  it("checks an active worker only on screen and never piles up slow reads", async () => {
    vi.useFakeTimers();
    const { read } = await openWorkspace({ activeWorkers: 1 });
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(read).toHaveBeenCalledTimes(1);
      visible.mockReturnValue("visible");
      const next = Promise.withResolvers<DesktopCloudComputerReadResult>();
      read.mockImplementationOnce(() => next.promise);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => next.resolve(await scene("ready").read()));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      visible.mockRestore();
    }
  });

  it("follows controller recovery while visible and stops polling a manual stop", async () => {
    vi.useFakeTimers();
    const { read, update } = await openWorkspace({ state: "failed" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    await update({ state: "stopped" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("revokes SSH access after a warning and leaves the Opensteer connection alone", async () => {
    const fingerprint = "SHA256:" + "B".repeat(43);
    const { page, acted, update } = await openWorkspace({ device: "online", keys: [fingerprint] });
    const remove = button(page, "Remove");
    expect(remove.getAttribute("aria-label")).toBe(`Remove SSH key ${fingerprint}`);
    await act(async () => remove.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(
      "Remove SSH key?",
    );
    expect(dialog.textContent).toContain("disconnect existing sessions");
    expect(dialog.textContent).toContain(fingerprint);
    expect(acted).not.toHaveBeenCalled();
    await act(async () => button(page, "Remove key").click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 8, change: { kind: "revoke", fingerprint } },
    });
    await update({ revision: 9, keys: [] });
    expect(page.textContent).not.toContain(fingerprint);
    expect(page.textContent).toContain("Connected to Opensteer");
  });

  it("deletes only once the word is typed", async () => {
    const bridge = bridgeFor(scene("ready"));
    const page = await mount(bridge);
    await act(async () => button(page, "Delete Cloud Computer").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("If you have a Linux workspace");
    expect(dialog.textContent).toContain("Save any work you need");
    const confirm = [...dialog.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Delete",
    )!;
    expect(confirm.disabled).toBe(true);
    const input = dialog.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "delete",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());
    expect(bridge.cloudComputerAct).toHaveBeenCalledWith({
      action: "delete",
      id: mockCloudComputerId,
      confirmation: `DELETE:${mockCloudComputerId}`,
    });
    await vi.waitFor(() => expect(page.textContent).toContain("Your Cloud Computer was deleted."));
  });

  it("shows the Account's refusal as it is", async () => {
    const page = await mount(bridgeFor(scene("refused")));
    await act(async () => button(page, "Suspend").click());
    const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(
      (candidate) => candidate.textContent === "Suspend",
    ) as HTMLButtonElement;
    await act(async () => confirm.click());
    await vi.waitFor(() =>
      expect(page.querySelector('[role="alert"]')?.textContent).toBe(
        "Cloud Computers can’t be changed right now. Try again later.",
      ),
    );
  });

  it("shows needs attention with the Account's reason, and suspended with Resume", async () => {
    const attention = await mount(bridgeFor(scene("attention")));
    expect(attention.textContent).toContain("Needs attention");
    expect(attention.textContent).toContain("The computer didn’t start in time.");
    expect(attention.textContent).toContain("Browsing unavailable");
    expect(attention.textContent).not.toContain("Cloud Computer is ready");
  });

  it("says the day a computer whose payment failed is deleted", async () => {
    const lapsed = await mount(bridgeFor(scene("lapsed")));
    expect(lapsed.textContent).toContain("Your subscription needs attention.");
    expect(lapsed.textContent).toContain("If you have a Linux workspace");
    expect(lapsed.textContent).toMatch(
      /Unless the payment is fixed, it’s deleted on .*2027 with its disk and snapshots, and nothing on it can be brought back\./u,
    );
    act(() => root?.unmount());
    const suspended = await mount(bridgeFor(scene("suspended")));
    expect(suspended.textContent).not.toContain("Unless the payment is fixed");
  });

  it("says signed out with the way to sign in, and unreachable with Try again", async () => {
    const signedOut = await mount(bridgeFor(scene("signed-out")));
    expect(signedOut.querySelector('[role="alert"]')?.textContent).toContain(
      "Sign in to your Opensteer account",
    );
    expect(signedOut.querySelector('[role="alert"] a[href="/settings/account"]')?.textContent).toBe(
      "Sign in",
    );
    act(() => root?.unmount());
    const account = scene("unreachable");
    const bridge = bridgeFor(account);
    const unreachable = await mount(bridge);
    expect(unreachable.textContent).toContain("We couldn’t reach Opensteer.");
    await act(async () => button(unreachable, "Try again").click());
    expect(bridge.cloudComputerRead).toHaveBeenCalledTimes(2);
  });

  it("sends a browser tab, which holds no Account credential, to the Opensteer website", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const page = await mount(null);
    expect(page.textContent).toContain(
      "Sign in to your Opensteer account on the website to set up and manage your Cloud Computer.",
    );
    await act(async () => button(page, "Open the Opensteer website").click());
    expect(open).toHaveBeenCalledWith(
      "https://app.opensteer.example/cloud-computer",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("offers no checkout without a website to open it on", async () => {
    const page = await mount(bridgeFor(scene("none")), { portalOrigin: null });
    expect(button(page, "Continue to checkout").disabled).toBe(true);
  });
});
