// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { rpcSuccess } from "@opensteer/protocol";
import type { DesktopCloudComputerReadResult } from "@opensteer/protocol/desktop";
import {
  CloudComputerIdSchema,
  supportEmail,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import {
  CloudComputerSessionProvider,
  useCloudComputer,
  useCloudComputerSession,
} from "@opensteer/client/react";
import {
  MockCloudComputerAccount,
  MockHostClient,
  mockCloudComputerAddress,
  mockCloudComputerDeploymentId,
  mockCloudComputerId,
  type MockCloudComputerScene,
} from "@opensteer/client/mock";
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
import { cloudComputerAccountFor } from "../../cloud-computer-account.js";
import { CloudComputerPage, cloudComputerPath } from "./cloud-computer.js";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let path = "";
const host = new MockHostClient({ latencyMs: 0 });
afterAll(() => host.dispose());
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
      <SettingsNavigation mobile={false} open={false} onOpen={() => {}} onDismiss={() => {}} />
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
    readonly cloudHome?: boolean;
    readonly deploymentId?: string;
    readonly withSearch?: boolean;
    readonly cloud?: MockHostClient;
    readonly accountDeployments?: readonly {
      id: string;
      source: "account" | "manual" | "this-device";
    }[];
    /** The account's Opensteer runs on another computer than this one. */
    readonly elsewhere?: { deploymentId: string; kind: "computer" };
  } = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const context = {
    desktopBridge: bridge,
    hostClient: options.cloud ?? host,
    deploymentAccess: {
      mainComputer: { elsewhere: options.elsewhere ?? null },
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
      browserProfiles: ["Local", "Personal", "Work", "Travel", "Shopping", "News"].map(
        (name, id) => ({ id: String(id), name }),
      ),
      browserPlacements: [
        {
          hosted: { profileId: "1" },
          hostedOthers: ["2", "3", "4", "5"].map((profileId) => ({ profileId })),
        },
      ],
      environments: [],
      loadedResources: ["identity", "machine"],
      machines: [],
      identityConfig: {
        homeKind: options.cloud || options.cloudHome ? "cloud-computer" : "mac",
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

describe("Opensteer Cloud Computer on desktop", () => {
  it("says what it is, its price from the Account's plan, and what changes", async () => {
    const page = await mount(bridgeFor(scene("none")));
    expect(page.textContent).toContain("Your Opensteer, always on in the cloud.");
    expect(page.textContent).toContain("Works while your computer sleeps");
    expect(page.textContent).toContain(
      "Only those that work with files on your computer need it awake.",
    );
    expect(page.querySelector(".cloud-computer__price .card__row-title")?.textContent).toBe(
      "$20.00 a month",
    );
    expect(page.textContent).toContain(
      "If Opensteer runs on one of your computers, everything in it is copied to your Cloud Computer while you work: tasks, messages, automations, connected apps and your agents’ files. You switch when you like, in Devices. Sign in to your AI accounts once on your Cloud Computer.",
    );
  });

  it("lists a browser only while what is sold gets one, and promises nothing from a copy", async () => {
    const account = scene("none");
    const result = await account.read();
    if (!result.ok) throw new Error("Expected an offer");
    const without = await mount(bridgeFor(account));
    expect(without.textContent).not.toContain("A browser of its own");
    expect(without.textContent).toContain("A saved copy of each disk");
    expect(without.textContent).toContain("can’t promise to bring anything back from one");
    expect(without.textContent).not.toContain("support can bring back");
    const selling = scene("none");
    vi.spyOn(selling, "read").mockResolvedValue({
      ok: true,
      data: { ...result.data, offer: { ...result.data.plan, browser: true } },
    });
    const withBrowser = await mount(bridgeFor(selling));
    expect(withBrowser.textContent).toContain("A browser of its own");
    expect(withBrowser.textContent).toContain("Sign in to your sites and AI accounts once");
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
      "Opensteer already runs on another computer. To move it there, open Devices and press Switch.",
    );
    expect(
      [...document.querySelectorAll("button")].some(
        (candidate) => candidate.textContent === "Continue to checkout",
      ),
    ).toBe(false);
  });

  it("sends a second computer to the one Opensteer runs on, sells it there and says where to switch", async () => {
    const offered = () =>
      [...document.querySelectorAll("button")].some(
        ({ textContent }) => textContent === "Continue to checkout",
      );
    const second = await mount(bridgeFor(scene("none")), {
      accountDeployments: [{ id: cloudDeployment, source: "account" }],
      deploymentId: cloudDeployment,
      elsewhere: { deploymentId: cloudDeployment, kind: "computer" },
    });
    expect(second.textContent).toContain(
      "Opensteer already runs on another computer. To get a Cloud Computer, open Opensteer on that computer and go to Account in Settings.",
    );
    expect(second.textContent).not.toContain("press Switch");
    expect(offered()).toBe(false);
    act(() => root!.unmount());
    second.remove();

    const account = scene("none");
    const there = await mount(bridgeFor(account), {
      accountDeployments: [{ id: cloudDeployment, source: "this-device" }],
      deploymentId: cloudDeployment,
    });
    await act(async () => button(there, "Continue to checkout").click());
    vi.spyOn(account, "read").mockResolvedValue(await scene("waiting").read());
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => expect(there.textContent).toContain("until you switch, in Devices."));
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

  async function currentCloud(
    options: {
      given?: boolean;
      ownBrowser?: boolean;
      noBrowser?: boolean;
      silent?: boolean;
      disk?: string;
      other?: boolean;
      noUbuntu?: boolean;
      ubuntuFree?: number;
    } = {},
  ) {
    const account = scene("ready");
    const result = await account.read();
    if (!result.ok) throw new Error("Expected ready computer");
    const computer = result.data.computers[0]!;
    let reported = true;
    const workspace: LinuxWorkspace = {
      revision: 1,
      state: "running",
      device: "online",
      alwaysOn: false,
      keys: [],
      activeWorkers: 3,
      workers: ["a", "b", "c"].map((id) => ({
        id,
        state: "running",
        startedAt: "2026-12-22T10:00:00Z",
      })),
      workerAccess: { limit: 4, revision: 1 },
      workerLimit: 4,
      workersTodayUsd: 0.418,
    };
    vi.spyOn(account, "read").mockImplementation(async () => ({
      ok: true,
      data: {
        ...result.data,
        computers: [
          {
            ...computer,
            ...(options.given && { given: true as const }),
            ...(options.ownBrowser && { ownBrowser: true as const, egress: "pending" as const }),
            ...(options.noBrowser && { noBrowser: true as const, egress: "pending" as const }),
            ...(options.silent && { silent: true as const }),
            ...(!options.noUbuntu && {
              personalLinux: true as const,
              workspace: reported ? workspace : undefined,
            }),
          },
        ],
      },
    }));
    const body = JSON.stringify({
      schema: 1,
      home: "cloud-computer",
      version: "0.2.287",
      disk: options.disk ?? "under-70",
      lastUpdate: {
        result: "waiting",
        at: "2026-12-22T10:00:00Z",
        fromVersion: "0.2.287",
        toVersion: "0.2.290",
      },
    });
    const cloud = new MockHostClient({ latencyMs: 0 });
    const read = vi.fn(async () =>
      rpcSuccess({
        reporting: { destination: "operator" },
        problems: [],
        body,
        ...(options.ubuntuFree !== undefined
          ? {
              workspaceDisk: {
                freeBytes: options.ubuntuFree,
                folders: [{ name: "private folder", bytes: 300 }],
              },
            }
          : {}),
      }),
    );
    Object.assign(cloud, { rpc: { "problems.get": read } });
    onTestFinished(() => cloud.dispose());
    const page = await mount(bridgeFor(account), {
      cloud,
      deploymentId: options.other ? "elsewhere" : cloudDeployment,
    });
    const update = async (patch: Partial<LinuxWorkspace> | null) => {
      reported = patch !== null;
      if (patch) Object.assign(workspace, patch);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
    };
    return { page, update, read, cloud };
  }

  it("leaves connection details closed without a hosted IP for the Home's own browser", async () => {
    const { page } = await currentCloud({ ownBrowser: true });
    expect(page.querySelector("#cloud-details-body[hidden]")).not.toBeNull();
    expect(page.textContent).not.toMatch(/Browser IP|This computer has no browser until then/u);
  });

  it("asks for no attention, and names no extra computers, for one that gets neither", async () => {
    const guest = await currentCloud({ given: true, noBrowser: true });
    expect(guest.page.textContent).not.toMatch(
      /Browser IP|This computer has no browser until then/u,
    );
    // No browser, no profiles, and no empty card where they were.
    expect(guest.page.textContent).not.toContain("Browser profiles");
    expect(guest.page.querySelector("#cloud-computer-status")).toBeNull();
    for (const card of guest.page.querySelectorAll(".card"))
      expect(card.textContent?.trim()).not.toBe("");
    const attention = (page: HTMLElement) =>
      page.querySelector("#cloud-details")?.outerHTML.replace(/<div[^]*$/u, "");
    const own = await currentCloud({ given: true, ownBrowser: true });
    expect(attention(guest.page)).toBe(attention(own.page));
    expect(own.page.textContent).toContain("Browser profiles");
    await guest.update({
      activeWorkers: 0,
      workers: [],
      workerLimit: 0,
      workerAccess: { revision: 2, limit: 0 },
    });
    await act(async () => button(guest.page, "Suspend").click());
    const dialog = document.querySelector('[role="dialog"]')?.textContent;
    expect(dialog).toContain("This stops running work and closes sessions.");
    expect(dialog).not.toContain("extra computers");
  });

  it("offers to keep it running only where its owner may", async () => {
    const { page, update } = await currentCloud({ given: true });
    const row = () =>
      page.querySelector('input[role="switch"][aria-label="Keep computer running"]');
    expect(row()).not.toBeNull();
    for (const state of ["running", "stopped", "failed"] as const) {
      await update({ keepRunningOff: true, state });
      expect(row()).toBeNull();
      expect(page.textContent).not.toMatch(/Keep computer running|keeps it running/u);
      // Its power control stays.
      expect(page.querySelector("#linux-workspace")).not.toBeNull();
    }
    expect(button(page, "Start computer")).toBeDefined();
  });

  it("names extra computers on Suspend for a computer that has some", async () => {
    const { page } = await currentCloud();
    await act(async () => button(page, "Suspend").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "erases any extra computers",
    );
  });

  it("shows the Ubuntu left behind after a move without a hosted IP or its alert", async () => {
    const account = scene("suspended");
    const result = await account.read();
    if (!result.ok) throw new Error("Expected suspended computer");
    vi.spyOn(account, "read").mockResolvedValue({
      ok: true,
      data: {
        ...result.data,
        computers: [
          {
            id: mockCloudComputerId,
            personalLinux: true,
            ownBrowser: true,
            given: true,
            canReturn: true,
            left: true,
            lapseDeletesAt: "2027-01-08T12:00:00.000Z",
            status: "suspended",
            reason: "Opensteer moved to another computer.",
            egress: "pending",
          },
        ],
      },
    });
    const page = await mount(bridgeFor(account));
    expect(page.textContent).toContain("with whatever files are still on it");
    expect(page.textContent).not.toMatch(/Browser IP|This computer has no browser until then/u);
  });

  it("says tasks wait for a computer that has gone offline", async () => {
    const { page, update } = await currentCloud();
    await update({ device: "offline" });
    expect(page.textContent).toContain("Reconnecting");
    expect(page.textContent).toContain("Tasks wait until your computer answers again.");
    expect(page.textContent).not.toContain("Ubuntu is running");
  });

  it("shows this Home once with only its hosted profiles and no guessed update", async () => {
    const { page, read, update } = await currentCloud();
    expect(page.querySelector("h1")?.textContent).toBe("Cloud Computer · 0.2.287");
    expect(read).toHaveBeenCalledOnce();
    expect(page.textContent).not.toMatch(
      /0.2.290|Open Opensteer|Set up AI|Manage devices|Cloud Computer is ready/,
    );
    expect(page.textContent?.match(/Running/g)).toHaveLength(1);
    expect(page.textContent).toContain("Personal, Work, Travel and 2 more");
    expect(page.querySelector('a[href="/settings/sign-ins/browsers"]')).not.toBeNull();
    expect(page.textContent).not.toMatch(/Local|Shopping|News/);
    expect(page.querySelector("#cloud-details-body[hidden]")?.textContent).toContain(
      "Under 70% full",
    );
    expect(page.textContent).toContain("3 at work now · $0.42 today");
    expect(page.textContent).toContain("Manage billing");
    await act(async () => page.querySelector<HTMLButtonElement>("#cloud-details button")!.click());
    expect(page.querySelector("#cloud-details-body:not([hidden])")?.textContent).toContain(
      mockCloudComputerAddress,
    );
    await update({ alwaysOn: true });
    expect(page.textContent).not.toContain("Sleeps when");
    await update({ alwaysOn: false, activeWorkers: 0, workerAccess: { limit: 0, revision: 2 } });
    expect(page.textContent).toContain("Tests and builds");
    expect(page.textContent).not.toContain("$0.42");
    await update({ idleBlocker: "ssh" });
    expect(page.textContent).toContain("SSH connection");
    await update({ state: "stopped", autoWake: true, device: "offline" });
    expect(page.textContent?.match(/Sleeping/g)).toHaveLength(1);
    expect(button(page, "Wake computer")).toBeDefined();
    await update({ state: "starting", startsAnew: true });
    expect(page.textContent).toContain("starts anew");
    expect(page.textContent).toContain("Programs that were open have closed.");
    await update({ state: "failed", startsAnew: undefined, device: "offline" });
    expect(page.textContent).toContain("Your computer isn’t answering.");
    expect(page.textContent).toContain("write to us at tim@opensteer.com");
    await update({ workerLimit: 0 });
    expect(page.textContent).toContain(
      "Choose Shut down, wait until it says Stopped (this can take a few minutes)",
    );
    expect(page.textContent).toContain("the last few seconds of saving can be missing");
    expect(button(page, "Shut down").disabled).toBe(false);
    expect(button(page, "Start computer").disabled).toBe(false);
    await update({ state: "available" });
    expect(page.textContent).toContain("Setting up Ubuntu");
  });

  it("drops shutdown advice and an open confirmation while waiting for Google capacity", async () => {
    const { page, update } = await openWorkspace({ state: "failed", workerLimit: 0 }, false, true);
    await act(async () => button(page, "Shut down").click());
    await update({ noMachine: true });
    expect(page.textContent).toContain("No computer is free at Google right now.");
    expect(page.textContent).not.toMatch(/Shut down|Start computer|isn’t answering/u);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await update({ noMachine: undefined });
    expect(button(page, "Start computer").disabled).toBe(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("offers growth only for a size the computer can take", async () => {
    const { page, update } = await currentCloud({ given: true });
    const now = { memoryGiB: 16, processors: 4, usdPerHour: 0.26 };
    await update({ size: { now, mayGrowBig: false } });
    expect(page.querySelector("#linux-size")?.textContent).toContain("16 GB");
    expect(page.querySelector("#linux-growth")).toBeNull();
    const larger = { memoryGiB: 64, processors: 16, usdPerHour: 0.79 };
    await update({ size: { now, larger, mayGrowBig: false } });
    expect(page.querySelector("#linux-growth")?.textContent).toContain("May grow big");
  });

  it("keeps billing off a given computer and keeps space warnings in view", async () => {
    const { page, update } = await currentCloud({ given: true, disk: "85-95" });
    expect(page.textContent).not.toMatch(/billing|Renews|\$/);
    expect(page.textContent).toContain("3 at work now");
    expect(page.querySelector(".settings-section__header")?.textContent).toContain(
      `Opensteer's disk is low on space. Write to us: ${supportEmail}. We answer as soon as we can.`,
    );
    expect(page.querySelector(".settings-section__header")?.textContent).not.toMatch(
      /ask your agent|Agent home/iu,
    );
    await update({ state: "stopped", autoWake: true, device: "offline", activeWorkers: 0 });
    expect(page.textContent).not.toMatch(/charg|billing|\$/);
    await update({
      activeWorkers: 0,
      workers: [],
      workerLimit: 0,
      workerAccess: { revision: 2, limit: 0 },
      workerDayMostUsd: 5,
    });
    expect(page.textContent).not.toContain("Extra computers for heavy work");
    await act(async () => button(page, "Delete Cloud Computer").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toMatch(
      /Stripe|subscription|workers|three days|refund/,
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "We delete your Cloud Computer, its disks and their copies. This takes a while.",
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Save your files to another computer first. Export in Settings doesn’t include Ubuntu files outside Agent home or unsent drafts. Keep the download private. Don’t share it.",
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Your Opensteer account stays.",
    );
  });

  it("shows help for a full workspace even when the agent cannot start", async () => {
    const { page } = await currentCloud({ ubuntuFree: 0, disk: "over-95" });
    const header = page.querySelector(".settings-section__header")?.textContent;
    expect(header).toContain(
      `This computer's disk is full, so new work may not start. If your agent can still answer, ask it what takes up the space. Otherwise write to us: ${supportEmail}. We answer as soon as we can.`,
    );
    expect(header).toContain(
      `Opensteer's disk is low on space. Write to us: ${supportEmail}. We answer as soon as we can.`,
    );
    expect(header).toContain("\n\nOpensteer's disk");
    expect(header).not.toMatch(/nothing new can start|try again|private folder|almost full/iu);
  });

  it("offers help for less than one MiB without calling the disk full", async () => {
    const { page } = await currentCloud({ ubuntuFree: 4096 });
    const header = page.querySelector(".settings-section__header")?.textContent;
    expect(header).toContain("Less than 1 MiB free");
    expect(header).toContain(supportEmail);
    expect(header).not.toContain("disk is full");
  });

  it("keeps both low disks visible and gives separate advice", async () => {
    const { page } = await currentCloud({ ubuntuFree: 1024 ** 2, disk: "85-95" });
    await act(async () => page.querySelector<HTMLButtonElement>("#cloud-details button")!.click());
    expect(page.querySelector("#cloud-details-body")?.textContent).toContain("Opensteer's disk");
    const header = page.querySelector(".settings-section__header")?.textContent;
    expect(header).toContain(
      "Ubuntu's disk is almost full. Ask your agent to show you large files before you decide what to remove.",
    );
    expect(header).toContain(
      `Opensteer's disk is low on space. Write to us: ${supportEmail}. We answer as soon as we can.`,
    );
  });

  it("keeps a good disk reading during the next ordinary refresh", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { page, read } = await currentCloud({ ubuntuFree: 0 });
      expect(page.textContent).toContain("disk is full");
      const before = read.mock.calls.length;
      read.mockImplementationOnce(() => new Promise<never>(() => {}));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(read.mock.calls.length).toBeGreaterThan(before);
      expect(page.textContent).toContain("disk is full");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed reading hidden on retry and reconnect until another good reading", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { page, read, cloud } = await currentCloud({ ubuntuFree: 0 });
      const original = read.getMockImplementation()!;
      expect(page.textContent).toContain("disk is full");
      read.mockRejectedValueOnce(new Error("Unavailable"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(page.textContent).not.toContain("disk is full");
      let finish!: () => void;
      read.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(original());
          }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(page.textContent).not.toContain("disk is full");
      await act(async () => {
        finish();
      });
      expect(page.textContent).toContain("disk is full");
      read.mockRejectedValueOnce(new Error("Unavailable"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      await act(async () => {
        cloud.goOffline();
      });
      read.mockImplementation(() => new Promise<never>(() => {}));
      await act(async () => {
        await cloud.load();
      });
      expect(page.textContent).not.toContain("disk is full");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a full warning when the next report shows space again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const options: { ubuntuFree?: number } = { ubuntuFree: 0 };
    const { page } = await currentCloud(options);
    expect(page.textContent).toContain("disk is full");
    options.ubuntuFree = 1024 ** 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(page.textContent).toContain("Ubuntu's disk is almost full");
    expect(page.textContent).not.toContain("disk is full");
    delete options.ubuntuFree;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(page.textContent).not.toMatch(/disk is full|Ubuntu's disk is almost full/iu);
  });

  it("keeps another computer's disk reading off the page", async () => {
    const { page } = await currentCloud({ ubuntuFree: 0, disk: "over-95", other: true });
    expect(page.textContent).not.toMatch(/disk is full|almost full|private folder/iu);
  });

  it("keeps the Ubuntu warning separate from the Home and leaves folders in Diagnostics", async () => {
    const { page } = await currentCloud({ ubuntuFree: 1024 ** 2 });
    expect(page.textContent).toContain(
      "Ubuntu's disk is almost full. Ask your agent to show you large files before you decide what to remove.",
    );
    expect(page.textContent).not.toMatch(/private folder|Agent home/);
  });

  it.each([false, true])(
    "shows the shared folder observation with Home silent=%s",
    async (silent) => {
      const { page, update } = await currentCloud({ silent });
      const since = "2026-12-29T04:30:00.000Z";
      const warning = () => page.querySelector('.notice--caution[role="status"]')?.textContent;
      expect(warning()).toBeUndefined();
      await update({ sharedFolder: { state: "stopped", since } });
      expect(warning()).toContain("Saving in ~/projects has stopped");
      if (silent) expect(page.textContent).toContain("Not responding");
      expect(page.textContent).toContain("Running");
      const text = page.textContent!;
      expect(text.indexOf("Saving in ~/projects")).toBeLessThan(
        text.indexOf(silent ? "Not responding" : "Running"),
      );
      await update({ sharedFolder: null });
      expect(warning()).toBeUndefined();
      await update({ sharedFolder: { state: "silent", since } });
      expect(warning()).toContain("isn’t answering");
    },
  );

  it("does not recommend shutdown in Suspend while shared folder saving is stopped", async () => {
    const { page, update } = await currentCloud({});
    await update({ sharedFolder: { state: "stopped", since: "2026-12-29T04:30:00.000Z" } });
    expect(page.textContent).toContain("Don't shut down, restart or resize your computer.");
    expect(page.textContent).not.toContain("choose Shut down instead");
    await update({ sharedFolder: null });
    expect(page.textContent).toContain("choose Shut down instead");
  });

  it("withdraws sleep and shutdown tips from Linux and SSH settings until saving recovers", async () => {
    const fingerprint = "SHA256:" + "B".repeat(43);
    const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
    const { page, update } = await openWorkspace({
      keys: [fingerprint],
      ssh: { address: "192.0.2.1", port: 2222, user: "opensteer", hostKey, fingerprint },
      device: "offline",
      sharedFolder: { state: "stopped", since: "2026-12-29T04:30:00.000Z" },
    });
    await act(async () => button(page, "Connect T3 Code").click());
    expect(page.textContent).not.toContain("pcc sleep allow");
    expect(page.textContent).not.toContain("Stop Linux manually");
    await act(async () => button(page, "Remove").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).not.toContain("Stop Linux to disconnect");
    expect(dialog.textContent).toContain("existing sessions");
    await act(async () => button(page, "Cancel").click());
    await update({ sharedFolder: null });
    expect(page.textContent).toContain("pcc sleep allow");
    expect(page.textContent).toContain("Stop Linux manually");
  });

  it("keeps a silent Home distinct from its running Ubuntu", async () => {
    const { page, update } = await currentCloud({ silent: true });
    expect(page.textContent).toContain("Not responding");
    expect(page.textContent).toContain("write to us at tim@opensteer.com");
    expect(button(page, "Check status")).toBeDefined();
    expect(page.textContent).toContain("Running");
    expect(page.textContent).toContain("3 at work now · $0.42 today");
    const activity = () => page.querySelector("#linux-workers-detail")?.textContent;
    const workers = (...states: ("running" | "starting" | "unavailable")[]) =>
      update({
        activeWorkers: states.length,
        workers: states.map((state, i) => ({
          id: String(i),
          state,
          startedAt: "2026-12-22T10:00:00Z",
        })),
      });
    await workers("running", "starting", "unavailable");
    expect(activity()).toBe("1 at work now · $0.42 today");
    await workers("starting", "unavailable");
    expect(activity()).toBe("1 starting");
    await workers("unavailable");
    expect(activity()).toBe("$0.42 today");
    await update({ workers: undefined });
    expect(activity()).toBe("$0.42 today");
    await workers();
    expect(activity()).toBe("$0.42 today");
    await update(null);
    expect(page.textContent).not.toMatch(
      /Your agents’ computer|Running|Shut down|at work now|0\.42/,
    );
    expect(page.querySelector('[role="switch"]')).toBeNull();
    await update({ state: "stopped", device: "offline", activeWorkers: 0, autoWake: true });
    expect(page.textContent).toContain("Sleeping");
    expect(button(page, "Wake computer").disabled).toBe(false);
    await update({ state: "failed", workerLimit: 0, activeWorkers: 0 });
    expect(page.textContent).toContain("at night that can be the next morning.");
    expect(page.textContent).not.toContain("Choose Shut down");
  });

  it("changes the size on the person's word, after naming what that ends", async () => {
    const { page, update } = await currentCloud({});
    expect(page.querySelector("#linux-size")).toBeNull();
    const now = { memoryGiB: 16, processors: 4, usdPerHour: 0.26 };
    const next = { memoryGiB: 64, processors: 16, usdPerHour: 0.79 };
    await update({ idleBlocker: "opensteer", size: { now, larger: next, mayGrowBig: false } });
    expect(page.querySelector("#linux-size")?.textContent).toContain("16 GB, 4 processors");
    expect(page.querySelector("#linux-growth")?.textContent).toContain("about $0.79 an hour");
    await update({ size: { now, next, larger: next, mayGrowBig: true } });
    expect(page.textContent).toContain("Bigger from its next start: 64 GB");
    await act(async () => button(page, "Restart now").click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Possibly programs we can’t see");
    expect(button(dialog, "Restart now").disabled).toBe(false);
    // Once there is nothing to change to, nobody can agree to it any more.
    await update({ size: { now: next, larger: next, mayGrowBig: true } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Without the leave it can't stay that big, and its owner can still make it small at once.
    await update({ size: { now: next, next: now, larger: next, mayGrowBig: false } });
    expect(page.querySelector("#linux-size")?.textContent).not.toContain("Stay big");
    await act(async () => button(page, "Restart now").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Smaller from its");
  });

  it.each([false, true])(
    "shows the notice at the first status and offers Start after rest (other Home %s)",
    async (other) => {
      const { page, update } = await currentCloud({ given: true, other });
      const trafficNotice = "This computer rests until 2027-01-08 00:00 UTC.";
      await update({
        state: "stopped",
        device: "offline",
        activeWorkers: 0,
        workers: [],
        trafficToday: { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00Z", rest: "person" },
        trafficNotice,
        workerDayUsd: 5,
        workerDayMostUsd: 5,
      });
      const heading = other ? "#cloud-computer-status" : "#linux-workspace";
      const reset = "your time (2027-01-08 00:00 UTC).";
      expect(page.querySelector(heading)?.closest("section")?.textContent).toContain(reset);
      expect(page.textContent?.split("2027-01-08 00:00 UTC")).toHaveLength(2);
      expect(page.textContent).not.toMatch(
        /Start computer|Wake computer|Sleeping|until you start it again|\$|At most a day/u,
      );
      expect(page.querySelector("#linux-workers")?.textContent).toContain(
        "There is a daily limit.",
      );
      await update({ trafficToday: undefined, trafficNotice: undefined });
      expect(button(page, "Start computer")).toBeDefined();
      expect(page.textContent).not.toContain(reset);
    },
  );

  it("keeps the Account’s warning with a running computer and limits daily choices", async () => {
    const { page, update } = await currentCloud();
    const trafficNotice = "We can't measure your computer's traffic right now.";
    await update({ trafficNotice, workerDayUsd: 5, workerDayMostUsd: 8 });
    expect(page.textContent).toContain(trafficNotice);
    expect(button(page, "Shut down")).toBeDefined();
    const picker = page.querySelector<HTMLSelectElement>("#linux-workers-day select")!;
    expect([...picker.options].map(({ value }) => value)).toEqual(["5", "8"]);
    expect(page.querySelector("#linux-workers-day")?.textContent).toContain(
      "Running ones still take commands, but end within an hour.",
    );
  });

  it("lets its owner choose what extra computers may cost a day", async () => {
    const { page, update } = await currentCloud({});
    expect(page.querySelector("#linux-workers-day")).toBeNull();
    const workers = { workerLimit: 32, workerAccess: { revision: 2, limit: 32 } };
    await update({ ...workers, workersTodayUsd: 1.5, workerDayUsd: 10 });
    expect(page.querySelector("#linux-workers")?.textContent).toContain("$1.50 of $10 today");
    const choice = page.querySelector<HTMLSelectElement>("#linux-workers-day select")!;
    expect(choice.value).toBe("10");
    expect([...choice.options].map(({ text }) => text)).toEqual([
      "$5",
      "$10",
      "$20",
      "$50",
      "$100",
    ]);
    await update({ ...workers, workerAccess: { revision: 3, limit: 0 }, workerDayUsd: 10 });
    expect(page.querySelector("#linux-workers-day")).toBeNull();
  });

  it("does not invent a sleeping computer when Ubuntu is absent", async () => {
    const { page } = await currentCloud({ noUbuntu: true });
    expect(page.textContent).toContain("Cloud Computer · 0.2.287");
    expect(page.textContent).not.toMatch(/Keep computer running|Shut down/);
  });

  it("never reports this window’s version or profiles on another computer", async () => {
    const { page, read } = await currentCloud({ other: true });
    expect(read).not.toHaveBeenCalled();
    expect(page.textContent).toContain("Open Opensteer");
    expect(page.textContent).not.toMatch(/0.2.287|Travel/);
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
    expect(page.textContent).toContain("Your agents’ computer");
    expect(page.textContent).not.toContain("Open AI settings");
    await update({ device: "online" });
    expect(page.textContent).toContain("Cloud Computer is ready");
    expect(page.textContent).not.toContain("Linux workspace");
    expect(page.textContent).not.toContain("Connect your agents again");
    expect(page.textContent).not.toContain("Add SSH key");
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

  it("offers to move to a given computer", async () => {
    const account = scene("waiting");
    const result = await account.read();
    if (!result.ok) throw new Error("Expected a waiting computer");
    vi.spyOn(account, "read").mockResolvedValue({
      ok: true,
      data: {
        ...result.data,
        computers: result.data.computers.map((computer) => ({ ...computer, given: true as const })),
      },
    });
    const page = await mount(bridgeFor(account), { deploymentId: cloudDeployment });
    expect(page.textContent).toContain("until you switch, in Devices");
    expect(page.textContent).not.toMatch(/subscription|you pay|renew|billing/iu);
  });

  it("offers to move on the current Mac Home, and starts nothing by itself", async () => {
    const bridge = bridgeFor(scene("waiting"));
    const page = await mount(bridge, { deploymentId: cloudDeployment });
    expect(page.textContent).toContain("until you switch, in Devices");
    expect(page.textContent).toContain("Your subscription has started");
    expect(page.textContent).not.toContain("Switch");
    expect(page.querySelector('a[href*="devices"]')?.textContent).toBe("Devices");
    expect(bridge.select).not.toHaveBeenCalled();
    expect(bridge.cloudComputerAct).not.toHaveBeenCalled();
  });

  it("lets another Home check for a move without directing it to the wrong Devices", async () => {
    const account = scene("waiting");
    const bridge = bridgeFor(account);
    const page = await mount(bridge, { deploymentId: "other" });
    expect(page.textContent).not.toContain("Switch");
    expect(page.textContent).toContain("goes on running where it is until you switch");
    vi.spyOn(account, "read").mockResolvedValue(await scene("preparing").read());
    await act(async () => button(page, "Check status").click());
    expect(page.textContent).toContain("Setting up your computer");
    expect(bridge.refreshDirectory).not.toHaveBeenCalled();
    expect(bridge.select).not.toHaveBeenCalled();
  });

  it("shows a failed renewal with the UTC deadline and a link to the Account", async () => {
    const account = scene("ready");
    const current = await account.read();
    if (!current.ok) throw new Error("Expected active Account");
    const computer = current.data.computers[0]!;
    vi.spyOn(account, "read").mockResolvedValue({
      ...current,
      data: {
        ...current.data,
        computers: [
          {
            ...computer,
            renewalFailed: true,
            billingGraceUntil: "2027-01-09T00:05:00.000Z",
          },
        ],
      },
    });
    const bridge = bridgeFor(account);
    const page = await mount(bridge);
    expect(page.textContent).toContain("Renewal failed.");
    expect(page.textContent).toContain("00:05 UTC");
    await act(async () => button(page, "Account").click());
    expect(bridge.openExternalUrl).toHaveBeenLastCalledWith({
      url: "https://app.opensteer.example/account",
    });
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
      "its sessions end and its extra computers are erased.",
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
        hostClient: host,
        deploymentAccess: { account: { status } },
        snapshot: { environments: [], machines: [] },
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
      activeWorkers: 1,
      workerAccess: { limit: 1, revision: 1 },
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
        hostClient: host,
        deploymentAccess: {
          account: owner,
          deployments: issuer === first ? [{ id: cloudDeployment }] : [],
        },
        snapshot: { environments: [], machines: [] },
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
    await act(async () =>
      page.querySelector<HTMLButtonElement>('#linux-workers [role="switch"]')!.click(),
    );
    const stale = button(page, "Turn off");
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
    expect(page.textContent).not.toContain("Your Cloud Computer is ready");
  });

  const extraComputers = (page: HTMLElement) =>
    page.querySelector<HTMLInputElement>('#linux-workers input[role="switch"]')!;

  it("turns extra computers on and off with one switch and shows what they cost today", async () => {
    const { page, acted, update } = await openWorkspace({
      workerAccess: { limit: 0, revision: 6 },
      workersTodayUsd: 0.418,
    });
    expect(page.textContent).toContain("Tests and builds take turns on this computer.");
    expect(page.textContent).toContain("Today: $0.42.");
    expect(extraComputers(page).checked).toBe(false);
    await act(async () => extraComputers(page).click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(acted).toHaveBeenLastCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: {
        revision: 8,
        change: { kind: "allow-workers", accessRevision: 6, limit: 4, durationHours: null },
      },
    });
    await update({ workerAccess: { limit: 4, revision: 7 } });
    expect(extraComputers(page).checked).toBe(true);
    await act(async () => extraComputers(page).click());
    expect(acted).toHaveBeenLastCalledWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 8, change: { kind: "stop-workers", accessRevision: 7 } },
    });
  });

  it("asks only when turning them off would lose the work of running commands", async () => {
    const working = { workerAccess: { limit: 4, revision: 2 }, activeWorkers: 2 };
    const { page, acted, update } = await openWorkspace(working);
    expect(page.textContent).toContain("2 at work now.");
    await act(async () => extraComputers(page).click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "You lose their results.",
    );
    await act(async () => button(page, "Cancel").click());
    expect(acted).not.toHaveBeenCalled();
    // The question goes when its reason does, and a changed permission closes it.
    await act(async () => extraComputers(page).click());
    await update({ activeWorkers: 0 });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await update(working);
    await act(async () => extraComputers(page).click());
    await update({ workerAccess: { limit: 4, revision: 3 } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Off stays possible when the Account has no more to give and Linux has failed.
    await update({ workerLimit: 0, state: "failed" });
    await act(async () => extraComputers(page).click());
    await act(async () => button(page, "Turn off").click());
    expect(acted).toHaveBeenCalledExactlyOnceWith({
      action: "workspace",
      id: mockCloudComputerId,
      request: { revision: 8, change: { kind: "stop-workers", accessRevision: 3 } },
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
    expect(page.textContent).toContain("Start Linux to run tasks or connect again.");
    expect(page.textContent).not.toContain("Your apps and files are saved");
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
      "cost money",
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
    expect(sshPanel.textContent).toContain("keeps the computer awake, which can cost money");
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
      "stops and erases all running extra computers",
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
      workerAccess: { limit: 4, revision: 2 },
    });
    expect(page.textContent).toContain("may still be running");
    expect(page.textContent).not.toContain("saved files stay");
    expect(page.textContent).toContain("1 at work now.");
    expect(button(page, "Start Linux").disabled).toBe(false);
    expect(button(page, "Stop Linux").disabled).toBe(false);
    expect(page.querySelector<HTMLInputElement>('input[role="switch"]')?.disabled).toBe(true);
    await act(async () => button(page, "Stop Linux").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("programs and SSH sessions");
    expect(dialog.textContent).toContain("You can lose unsaved work.");
    expect(dialog.textContent).toContain("stops and erases all running extra computers");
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
    expect(notice).toContain("cost money");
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
    ).toContain("cost money");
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
    expect(dialog.textContent).toContain(
      "If your Cloud Computer includes a Linux workspace (Ubuntu)",
    );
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
    expect(lapsed.textContent).toContain(
      "If your Cloud Computer includes a Linux workspace (Ubuntu)",
    );
    expect(lapsed.textContent).toMatch(
      /Unless the payment is fixed, we can delete the computer, its disks and their copies from .*2027\. This takes a while\. You can’t count on getting anything back\./u,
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

  it("keeps the website link without suggesting a computer join a Cloud Home without a Mac", async () => {
    const page = await mount(null, { cloudHome: true });
    expect(page.textContent).not.toContain("Your computer can join it");
    expect(page.textContent).toContain("Please use the website for now.");
    expect(page.textContent).toContain("A saved copy of each disk");
    expect(button(page, "Open the Opensteer website")).toBeDefined();
  });

  it("sends a browser tab, which holds no Account credential, to the Opensteer website", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const page = await mount(null);
    expect(page.textContent).toContain("Your computer can join it");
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

  it("uses Main computer and sandboxes heading, reads plan.size, and hides dollars for a monthly plan", async () => {
    const { page } = await openWorkspace(
      {
        alwaysOn: false,
        workerLimit: 4,
        workerAccess: { revision: 1, limit: 20 },
        plan: {
          size: { now: { memoryGiB: 6, processors: 3 }, next: { memoryGiB: 12, processors: 6 } },
          diskGb: 37,
          nextDiskGb: 73,
          timeZone: "America/New_York",
          sandbox: {
            usedCpuSeconds: 28_800,
            included: 144_000,
            resetsAt: "2027-01-07T18:00:00.000Z",
          },
          alone: {
            usedSeconds: 18_000,
            included: 82_800,
            resetsAt: "2027-02-01T00:00:00.000Z",
            awakeSeconds: 32_400,
          },
        },
      },
      false,
      true,
    );
    const card = page.querySelector("#linux-workspace")!.parentElement!;
    expect(card.textContent).toContain("Main computer and sandboxes");
    expect(card.textContent).toContain("6 GB, 3 processors, 37 GB disk");
    expect(card.textContent).toContain("Restart now");
    expect(card.textContent).toContain("For your own programs, like a website or a bot");
    expect(card.textContent).not.toContain("Your agents’ computer");
    expect(card.textContent).not.toContain("Stay small");
    expect(card.textContent).not.toContain("May grow big");
    expect(card.textContent).not.toContain("$");
  });

  it("offers no checkout without a website to open it on", async () => {
    const page = await mount(bridgeFor(scene("none")), { portalOrigin: null });
    expect(button(page, "Continue to checkout").disabled).toBe(true);
  });
});
