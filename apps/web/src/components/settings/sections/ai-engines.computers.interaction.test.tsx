// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { threadPlacementOptions, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient, mockCompanyState } from "@opensteer/client/mock";

/*
 * How Settings → AI could show another computer's accounts than the reader thinks:
 * - it opens on the computer whose random id sorts first, or stays there once the rest load;
 * - a link from the composer, or the next one, is ignored;
 * - the choice or its state is missing, or goes to the wrong one;
 * - Refresh all asks another computer, or is answered from what was read a moment ago;
 * - Add a model server and Background models don't say which computer they are about.
 */

const shell = vi.hoisted(() => ({ current: null as unknown, hereId: null as string | null }));
vi.mock("../../app-shell.js", () => ({
  useOptionalShell: () => shell.current,
  useShell: () => shell.current,
}));
vi.mock("../../computers/here.js", () => ({ useHereId: () => shell.hereId }));

const { AiEnginesSection } = await import("./ai-engines.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  shell.hereId = null;
});

type Machine = HostSnapshot["machines"][number];
type Environment = HostSnapshot["environments"][number];

const mainId = "env_00000000-0000-4000-8000-000000000001";
const studioId = "env_00000000-0000-4000-8000-000000000002";
const macBookId = "env_00000000-0000-4000-8000-000000000003";
const runners = {
  main: "rnr_11111111-1111-4111-8111-111111111111",
  studio: "rnr_44444444-4444-4444-8444-444444444444",
  macBook: "rnr_33333333-3333-4333-8333-333333333333",
};

interface Setup {
  readonly here?: string;
  readonly link?: string;
  /** The computers as the Home sends them: by default the main one last. */
  readonly only?: readonly string[];
  readonly environment?: (environment: Environment) => Environment;
  readonly machine?: (machine: Machine) => Machine;
  readonly starting?: readonly string[];
}

async function mount({
  here,
  link,
  only = [macBookId, studioId, mainId],
  environment = (value) => value,
  machine = (value) => value,
  starting = [],
}: Setup = {}) {
  const client = new MockHostClient();
  clients.push(client);
  shell.hereId = here ?? null;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  let navigate: NavigateFunction | undefined;
  function Page() {
    navigate = useNavigate();
    return <AiEnginesSection />;
  }
  const render = async (sent: readonly string[]) => {
    const snapshot = client.getSnapshot();
    const environments = sent.map((id) =>
      environment(snapshot.environments.find((candidate) => candidate.id === id)!),
    );
    shell.current = {
      addHarnessAccount: vi.fn(),
      hostClient: client,
      openHarnessAuthentication: vi.fn(),
      placements: threadPlacementOptions(environments, snapshot.harnesses),
      snapshot: { ...snapshot, environments, machines: snapshot.machines.map(machine) },
      startingEnvironmentIds: new Set(starting),
    };
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[`/settings/ai${link ? `?location=${link}` : ""}`]}>
          <Page />
        </MemoryRouter>,
      ),
    );
  };
  await render(only);
  const tabs = () => [...container.querySelectorAll<HTMLButtonElement>(".ai-bar__pills button")];
  const group = (id: string) => container.querySelector(`section[aria-labelledby="${id}"]`);
  const named = (button: Element) => button.textContent ?? "";
  const dropdown = () => container.querySelector<HTMLButtonElement>(".ai-computer--menu");
  const list = () => document.querySelector<HTMLElement>('[aria-label="Choose a computer"]');
  return {
    client,
    container,
    dropdown,
    list,
    openList: async () => act(async () => dropdown()!.click()),
    /** The computer shown, as its tab names it. */
    chosen: () =>
      tabs()
        .filter((tab) => tab.getAttribute("aria-pressed") === "true")
        .map(named),
    choose: async (name: string) =>
      act(async () =>
        tabs()
          .find((tab) => named(tab).startsWith(name))!
          .click(),
      ),
    follow: async (id: string) => act(async () => navigate?.(`/settings/ai?location=${id}`)),
    note: () => group("background-models")?.querySelector(".settings-footnote")?.textContent,
    options: () => tabs().map(named),
    render,
    /** Opens the dialog that adds a model server, which names the computer it connects from. */
    addServer: async () => {
      const press = (scope: ParentNode, label: string) =>
        act(async () =>
          [...scope.querySelectorAll("button")]
            .find(({ textContent }) => textContent === label)!
            .click(),
        );
      await press(container, "Add account");
      await press(document.querySelector('[role="menu"]')!, "Model server");
      const dialog = document.querySelector('[aria-labelledby="add-model-server-title"]')!;
      return {
        close: () => press(dialog, "Cancel"),
        words: dialog.textContent,
      };
    },
    /** The one computer there is to show, with nothing to choose. */
    only: () => container.querySelector("p.ai-computer")?.textContent ?? null,
  };
}

const away = (id: string) => (value: Environment) =>
  value.id === id
    ? { ...value, can: { executeTasks: false }, connected: false, status: "disconnected" as const }
    : value;
/** The computer as its Home reports it once its Run tasks switch is off. */
const tasksOff = (...ids: readonly string[]): Pick<Setup, "environment" | "machine"> => ({
  environment: (value) =>
    ids.includes(value.id) ? { ...value, can: { executeTasks: false } } : value,
  machine: (value) => {
    const off = ids.some((id) => value.id === (id === studioId ? runners.studio : runners.macBook));
    return off && value.access
      ? {
          ...value,
          access: { ...value.access, policy: { ...value.access.policy, agents: false } },
          capabilities: value.capabilities?.map((entry) =>
            entry.id === "agents"
              ? { ...entry, allowed: false, reason: { kind: "access-off" as const } }
              : entry,
          ),
        }
      : value;
  },
});

describe("the computer Settings → AI opens on", () => {
  it("is the main one though the Home sent another first", async () => {
    const page = await mount();
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
    expect(page.options()).toEqual(["Mac mini (Main)", "Alex's MacBook Pro", "Studio iMac"]);
    expect(page.container.textContent).toContain("OpenRouter");
    expect(page.container.textContent).not.toContain("Work location");
  });

  it("is the main one when computers load after the page, whichever arrives first", async () => {
    const page = await mount({ only: [] });
    expect(page.container.textContent).toContain("No computer is attached to this Opensteer yet.");
    await page.render([macBookId]);
    await page.render([macBookId, studioId, mainId]);
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
  });

  it("is the one a link names, until the person picks another or follows the next link", async () => {
    const page = await mount({ link: studioId });
    expect(page.chosen()).toEqual(["Studio iMac"]);
    await page.choose("Alex's MacBook Pro");
    expect(page.chosen()).toEqual(["Alex's MacBook Pro"]);
    await page.follow(mainId);
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
    await page.follow(studioId);
    expect(page.chosen()).toEqual(["Studio iMac"]);
  });

  it("opens on an offline Cloud Computer main computer and keeps its offline guidance", async () => {
    const page = await mount({
      environment: (value) =>
        value.id === mainId
          ? {
              ...value,
              can: { executeTasks: false },
              connected: false,
              managedWorkspace: true,
              status: "disconnected",
            }
          : value,
    });
    expect(page.chosen()[0]).toMatch(/Main/);
    expect(page.chosen()[0]).toMatch(/Not responding/);
    expect(page.container.textContent).toContain("Cloud Computer is offline");
  });

  it("wakes a sleeping Cloud Computer from the page where its person signs in to an AI", async () => {
    const page = await mount({
      environment: (value) =>
        value.id === mainId
          ? {
              ...value,
              can: { executeTasks: true, wakeWorkspace: true },
              connected: false,
              managedWorkspace: true,
              status: "disconnected",
            }
          : value,
    });
    expect(page.chosen()[0]).toMatch(/Asleep/);
    const note = () => page.container.querySelector(".settings-footnote[role=status]");
    expect(note()?.textContent).toContain("Your Cloud Computer is asleep. Wake it to sign in");
    const wake = vi.fn(() => new Promise<never>(() => {}));
    const client = clients.at(-1)!;
    const rpc = new Proxy(client.rpc, {
      get: (target, name) =>
        name === "machines.wakeWorkspace" ? wake : (Reflect.get(target, name) as unknown),
    });
    Object.defineProperty(client, "rpc", { value: rpc });
    await act(async () => note()?.querySelector("button")?.click());
    expect(wake).toHaveBeenCalledWith({ environmentId: mainId });
    expect(note()?.textContent).toContain("Waking your computer…");
  });

  it("can be one whose tasks were turned off, which says so", async () => {
    const page = await mount({ ...tasksOff(studioId), link: studioId });
    expect(page.chosen()).toEqual(["Studio iMac · Tasks turned off"]);
    await page.choose("Mac mini");
    expect(page.options()).toEqual(["Mac mini (Main)", "Alex's MacBook Pro"]);
  });

  it("closes computer-specific dialogs when navigation changes computers", async () => {
    const page = await mount({ link: macBookId });
    await page.addServer();
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).not.toBeNull();

    // Browser Back/Forward changing ?location= closes the open server dialog so a
    // check run on one computer can never be submitted against another.
    await page.follow(mainId);
    expect(page.chosen()).toEqual(["Mac mini (Main)"]);
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).toBeNull();

    // Navigating back to the first computer keeps the dialog closed.
    await page.follow(macBookId);
    expect(document.querySelector('[aria-labelledby="add-model-server-title"]')).toBeNull();
  });
});

describe("choosing between computers", () => {
  it("says which one it is showing down the whole page", async () => {
    const page = await mount({ environment: away(studioId) });
    const onMain = await page.addServer();
    expect(onMain.words).toContain("Mac mini connects to it");
    await onMain.close();
    const note = "Runs on Mac mini (Main). Ask your agent to change these.";
    expect(page.note()).toBe(note);

    await page.choose("Studio iMac");
    expect(page.chosen()).toEqual(["Studio iMac · Asleep"]);
    expect(page.note()).toBe(note);
    // The computer says it once, and each of its accounts doesn't say it again.
    expect(page.container.querySelector(".ai-list .ai-status")).toBeNull();
    expect(page.container.querySelectorAll(".ai-bar__pills .ai-dot--offline")).toHaveLength(1);

    await page.choose("Alex's MacBook Pro");
    expect((await page.addServer()).words).toContain("Alex's MacBook Pro connects to it");
  });

  it("says a computer that is being started is starting, not offline", async () => {
    const page = await mount({ environment: away(studioId), starting: [studioId] });
    expect(page.options()).toContain("Studio iMac · Starting");
  });

  it("names the one the person is at", async () => {
    const page = await mount({ here: runners.macBook });
    expect(page.options()).toEqual([
      "Mac mini (Main)",
      "Alex's MacBook Pro (This Mac)",
      "Studio iMac",
    ]);
  });

  it("calls a Windows computer this computer", async () => {
    const page = await mount({
      here: runners.macBook,
      machine: (value) =>
        value.id === runners.macBook && value.device
          ? { ...value, device: { ...value.device, platform: "windows" } }
          : value,
    });
    expect(page.options()).toContain("Alex's MacBook Pro (This computer)");
  });

  it.each([false, true])(
    "matches Devices on a guest Cloud Computer (offline Mac %s)",
    async (withMac) => {
      const page = await mount({
        only: [mainId],
        environment: (env) => ({ ...env, managedWorkspace: true, guestComputer: true }),
      });
      const current = shell.current as { snapshot: HostSnapshot };
      const { identityConfig, machines } = current.snapshot;
      shell.current = {
        ...current,
        snapshot: {
          ...current.snapshot,
          identityConfig: { ...identityConfig!, homeKind: "cloud-computer" },
          machines: machines.filter(
            (m) => m.kind === "home" || (withMac && m.status === "offline"),
          ),
        },
      };
      await page.follow(mainId);
      expect(page.only()).not.toBeNull();
      const link = page.container.querySelector('[aria-label="Connect another computer"]');
      expect(link?.getAttribute("href")).toBe(withMac ? "/settings/devices" : undefined);
      expect(page.container.textContent).toContain("Add account");
    },
  );

  it("leads to the computers themselves", async () => {
    const page = await mount();
    const link = page.container.querySelector<HTMLAnchorElement>('a[href="/settings/devices"]');
    expect(link?.getAttribute("aria-label")).toBe("Connect another computer");
    // The company allows no others: nothing leads on, and it says so.
    page.client.mockCompany("limited");
    await page.render([macBookId, studioId, mainId]);
    expect(page.container.querySelector('a[href="/settings/devices"]')).toBeNull();
    const off = page.container.querySelector<HTMLButtonElement>(
      '[aria-label="Connect another computer: Not allowed by Acme."]',
    );
    expect(off).toMatchObject({ disabled: true, title: off!.getAttribute("aria-label") });
  });

  it("keeps the selected computer in detail URLs and clears invalid detail parameters", async () => {
    const client = new MockHostClient();
    clients.push(client);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const snapshot = client.getSnapshot();
    const environments = [macBookId, studioId, mainId].map((id) =>
      snapshot.environments.find((candidate) => candidate.id === id)!,
    );
    shell.current = {
      addHarnessAccount: vi.fn(),
      hostClient: client,
      openHarnessAuthentication: vi.fn(),
      placements: threadPlacementOptions(environments, snapshot.harnesses),
      snapshot: { ...snapshot, environments },
      startingEnvironmentIds: new Set(),
    };
    let latestSearch = "";
    function Probe() {
      const loc = useLocation();
      latestSearch = loc.search;
      return <AiEnginesSection />;
    }
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/settings/ai"]}>
          <Probe />
        </MemoryRouter>,
      ),
    );
    // Pick Studio iMac and open an unconfigured engine on it.
    const studioTab = [
      ...container.querySelectorAll<HTMLButtonElement>(".ai-bar__pills button"),
    ].find((button) => (button.textContent ?? "").startsWith("Studio iMac"))!;
    await act(async () => studioTab.click());
    expect(latestSearch).toContain(`location=${studioId}`);
    const studioAccount = snapshot.harnesses.find(
      ({ environmentId }) => environmentId === studioId,
    )!;
    const rowButton = container.querySelector<HTMLButtonElement>(".ai-row__open")!;
    await act(async () => rowButton.click());
    expect(latestSearch).toContain(`location=${studioId}`);
    expect(latestSearch).toContain(`account=${studioAccount.id}`);

    // Direct link to an account on Studio iMac returns to Studio iMac on Back.
    await act(async () =>
      root.render(
        <MemoryRouter key="direct" initialEntries={[`/settings/ai?account=${studioAccount.id}`]}>
          <Probe />
        </MemoryRouter>,
      ),
    );
    await act(async () => container.querySelector<HTMLButtonElement>(".ai-back")!.click());
    expect(latestSearch).toBe(`?location=${studioId}`);

    // Invalid account param is cleared once the computer and its accounts are loaded.
    await act(async () =>
      root.render(
        <MemoryRouter
          key="invalid"
          initialEntries={[`/settings/ai?location=${studioId}&account=does-not-exist`]}
        >
          <Probe />
        </MemoryRouter>,
      ),
    );
    expect(latestSearch).toBe(`?location=${studioId}`);

    // A direct account link is preserved while environments load before accounts arrive.
    const partialShell = shell.current as { snapshot: HostSnapshot } & Record<string, unknown>;
    shell.current = {
      ...partialShell,
      snapshot: {
        ...partialShell.snapshot,
        harnesses: [],
        loadedResources: ["environment"],
      },
    };
    await act(async () =>
      root.render(
        <MemoryRouter key="partial" initialEntries={[`/settings/ai?account=${studioAccount.id}`]}>
          <Probe />
        </MemoryRouter>,
      ),
    );
    expect(latestSearch).toBe(`?account=${studioAccount.id}`);
    // Once accounts arrive, the linked account opens on its own page.
    shell.current = partialShell;
    await act(async () =>
      root.render(
        <MemoryRouter key="partial" initialEntries={[`/settings/ai?account=${studioAccount.id}`]}>
          <Probe />
        </MemoryRouter>,
      ),
    );
    expect(container.querySelector(".ai-detail")).not.toBeNull();
    expect(latestSearch).toBe(`?account=${studioAccount.id}`);
  });

  it("shows an attention indicator on an unselected inline computer pill when its accounts need sign-in", async () => {
    const page = await mount({
      environment: (value) =>
        value.id === macBookId
          ? {
              ...value,
              harnessCatalogs: value.harnessCatalogs.map((catalog) => ({
                connections: [],
                detail: "Sign in to continue.",
                driverKind: catalog.driverKind,
                harnessInstanceId: catalog.harnessInstanceId,
                models: [],
                setupMethods: [],
                status: "authentication-required" as const,
                subProviders: [],
              })),
            }
          : value,
    });
    const macBookPill = [
      ...page.container.querySelectorAll<HTMLButtonElement>(".ai-bar__pills button"),
    ].find((tab) => (tab.textContent ?? "").startsWith("Alex's MacBook Pro"))!;
    expect(macBookPill.querySelector(".ai-attention")).not.toBeNull();
  });

  it("does not switch back to an earlier computer when an in-flight server creation finishes late", async () => {
    const page = await mount({ link: mainId });
    const createGate = Promise.withResolvers<Awaited<ReturnType<typeof page.client.dispatch>>>();
    const originalDispatch = page.client.dispatch.bind(page.client);
    const dispatchSpy = vi.spyOn(page.client, "dispatch").mockImplementation((command) => {
      if (command.type === "harness.create") return createGate.promise;
      return originalDispatch(command);
    });
    // Wait for the discovered local server's Connect button on Main and start connecting.
    const connectButton = () =>
      [...page.container.querySelectorAll<HTMLButtonElement>("button")].find(
        ({ textContent }) => textContent === "Connect",
      );
    await vi.waitFor(() => expect(connectButton()).toBeDefined());
    await act(async () => connectButton()!.click());
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ environmentId: mainId, type: "harness.create" }),
    );
    // Switch to MacBook Pro while harness.create is still in flight.
    await page.follow(macBookId);
    expect(page.chosen()).toEqual(["Alex's MacBook Pro"]);
    const snapshot = page.client.getSnapshot();
    const createdHarness = {
      ...snapshot.harnesses.find(({ environmentId }) => environmentId === mainId)!,
      id: "hin_late_server_created",
      name: "oMLX",
    };
    await act(async () => {
      createGate.resolve({ harness: createdHarness, type: "harness.create" } as never);
    });
    // Still on MacBook Pro list — did not open Main's late account!
    expect(page.chosen()).toEqual(["Alex's MacBook Pro"]);
    expect(page.container.querySelector(".ai-detail")).toBeNull();
  });
});

describe("many computers", () => {
  const names = ["Office Mac mini", "Linux GPU Box", "Staging VPS"];
  const manyIds = names.map((_, index) => `env_00000000-0000-4000-8000-00000000001${index}`);
  /** The mock's three computers, and three more like the Studio, the last with a refused account. */
  async function mountMany() {
    const page = await mount();
    const current = shell.current as { snapshot: HostSnapshot } & Record<string, unknown>;
    const { snapshot } = current;
    const studio = snapshot.environments.find(({ id }) => id === studioId)!;
    const account = snapshot.harnesses.find(({ environmentId }) => environmentId === studioId)!;
    const catalog = studio.harnessCatalogs.find(
      ({ harnessInstanceId }) => harnessInstanceId === account.id,
    )!;
    const environments = [
      ...snapshot.environments.map((environment) => ({ ...environment, harnessCatalogs: [] })),
      ...names.map((name, index) => ({
        ...studio,
        harnessCatalogs: [
          {
            ...catalog,
            connections: [],
            harnessInstanceId: `${account.id}-${index}`,
            models: [],
            setupMethods: [
              { connectionSlot: "primary", kind: "browser-code", label: "Plan", methodId: "plan" },
            ],
            status: "ready",
          },
        ],
        id: manyIds[index]!,
        kind: "local",
        name,
        runnerId: `rnr_${index}`,
      })),
    ] as unknown as HostSnapshot["environments"];
    const harnesses = [
      ...snapshot.harnesses,
      ...names.map((_, index) => ({
        ...account,
        environmentId: manyIds[index]!,
        id: `${account.id}-${index}`,
        reportedSignedOut: index === 2,
      })),
    ] as unknown as HostSnapshot["harnesses"];
    shell.current = {
      ...current,
      placements: threadPlacementOptions(environments, harnesses),
      snapshot: { ...snapshot, environments, harnesses },
      startingEnvironmentIds: new Set(),
    };
    await page.follow(mainId);
    const options = () =>
      [...page.list()!.querySelectorAll<HTMLButtonElement>(".ai-computer-option")].map(
        (option) => ({
          name: option.querySelector(".picker__label")!.textContent,
          note: option.querySelector(".ai-computer-option__note")!.textContent,
          option,
        }),
      );
    return { ...page, rows: options };
  }

  it("waits for the Cloud Computer’s device list before offering to connect in the menu", async () => {
    const page = await mountMany();
    const current = shell.current as { snapshot: HostSnapshot };
    const { identityConfig, loadedResources } = current.snapshot;
    shell.current = {
      ...current,
      snapshot: {
        ...current.snapshot,
        identityConfig: { ...identityConfig!, homeKind: "cloud-computer" },
        loadedResources: loadedResources.filter((kind) => kind !== "machine"),
      },
    };
    await page.follow(mainId);
    await page.openList();
    expect(page.rows()).toHaveLength(6);
    expect(page.list()!.textContent).not.toContain("Connect another computer");
  });

  it("say in their list that the company allows no others", async () => {
    const page = await mountMany();
    const { snapshot } = shell.current as { snapshot: HostSnapshot };
    const company = mockCompanyState("limited");
    shell.current = { ...(shell.current as object), snapshot: { ...snapshot, company } };
    await page.follow(mainId);
    await page.openList();
    expect(page.list()!.querySelector("a")).toBeNull();
    const add = [...page.list()!.querySelectorAll("button")].at(-1)!;
    expect(add).toMatchObject({ disabled: true, textContent: "Connect another computer" });
    expect(page.list()!.textContent).toContain("Not allowed by Acme.");
  });

  it("take one button, marked when another of them has an account to sign in to", async () => {
    const page = await mountMany();
    expect(page.options()).toEqual([]);
    expect(page.dropdown()!.textContent).toContain("Mac mini (Main)");
    expect(page.dropdown()!.querySelector(".ai-computer__count")!.textContent).toBe("6 computers");
    expect(page.dropdown()!.querySelector(".ai-attention")).not.toBeNull();

    await page.openList();
    const rows = page.rows();
    expect(rows).toHaveLength(6);
    expect(rows[0]!.option.getAttribute("aria-pressed")).toBe("true");
    expect(rows[0]!.option.querySelector(".ai-pill")!.textContent).toBe("Main");
    expect(rows.find(({ name }) => name === "Office Mac mini")!.note).toBe("1 connected");
    const refused = rows.find(({ name }) => name === "Staging VPS")!;
    expect(refused.note).toBe("1 sign-in expired");
    expect(refused.option.querySelector(".is-waiting")).not.toBeNull();
    expect(page.list()!.querySelector("a")!.getAttribute("href")).toBe("/settings/devices");

    // Shown, that computer's own accounts say it, so the button has nothing to add.
    await act(async () => refused.option.click());
    expect(page.list()).toBeNull();
    expect(page.dropdown()!.textContent).toContain("Staging VPS");
    expect(page.dropdown()!.querySelector(".ai-attention")).toBeNull();
    expect(page.container.querySelector(".ai-list .ai-row__sub--warn")!.textContent).toContain(
      "Sign-in expired",
    );
  });

  it("are found by name", async () => {
    const page = await mountMany();
    await page.openList();
    const filter = page.list()!.querySelector("input")!;
    expect(document.activeElement).toBe(filter);
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          filter,
          value,
        );
        filter.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("gpu");
    expect(page.rows().map(({ name }) => name)).toEqual(["Linux GPU Box"]);
    await type("nowhere");
    expect(page.rows()).toEqual([]);
    expect(page.list()!.textContent).toContain("No computers match “nowhere”.");
  });
});

describe("Refresh all", () => {
  const refreshButton = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.title === "Refresh all",
    );

  it("asks every account on the computer shown again, past the Home's freshness floor", async () => {
    const page = await mount({ link: macBookId });
    const gate = Promise.withResolvers<void>();
    const original = page.client.rpc;
    const refresh = vi.fn(async (input: { environmentId: string }) => {
      await gate.promise;
      return original["harness.catalog.refresh"](input as never);
    });
    Object.defineProperty(page.client, "rpc", {
      value: new Proxy(original, {
        get: (target, key) =>
          key === "harness.catalog.refresh" ? refresh : Reflect.get(target, key),
      }),
    });

    await act(async () => refreshButton(page.container)!.click());
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ environmentId: macBookId, force: true });
    // It waits by itself; the rest of the page stays usable.
    expect(refreshButton(page.container)!.disabled).toBe(true);
    const add = [...page.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Add account",
    )!;
    expect(add.disabled).toBe(false);
    await act(async () => gate.resolve());
    expect(refreshButton(page.container)!.disabled).toBe(false);
  });

  it("says when the computer was last asked, by its oldest answer", async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const page = await mount({
      environment: (value) => ({
        ...value,
        harnessCatalogs: value.harnessCatalogs.map((catalog, index) => ({
          ...catalog,
          capturedAt: ago(index === 1 ? 7 : 2),
        })),
      }),
    });
    expect(page.container.querySelector(".ai-bar__checked")?.textContent).toBe("Checked 7m ago");
    expect(refreshButton(page.container)?.getAttribute("aria-label")).toBe(
      "Checked 7m ago. Refresh all",
    );
  });

  it("is not offered for an offline computer's accounts to fail at", async () => {
    const page = await mount({ environment: away(studioId), link: studioId });
    expect(refreshButton(page.container)!.disabled).toBe(true);
  });
});

describe("only the main computer running tasks", () => {
  it("names it, with nothing to choose", async () => {
    const page = await mount({ ...tasksOff(studioId, macBookId), here: runners.macBook });
    expect(page.options()).toEqual([]);
    expect(page.only()).toBe("Mac mini (Main)");
    expect(page.note()).toBe("Runs on Mac mini (Main). Ask your agent to change these.");
  });
});
