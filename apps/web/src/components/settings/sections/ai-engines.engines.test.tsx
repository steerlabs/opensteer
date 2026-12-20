// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { threadPlacementOptions } from "@opensteer/client/host";
import { AiEngineSettings } from "./ai-engines.js";

/**
 * The engines as a work location actually reports them, through the mock
 * Runner rather than a hand-built environment: each engine in use with its
 * accounts, what waits for a sign-in, what else this computer could use, and
 * what an open one says about its version, its step and its updates.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

type Snapshot = ReturnType<MockHostClient["getSnapshot"]>;
type Environment = Snapshot["environments"][number];
type Driver = Environment["harnessDrivers"][number];
type Installation = NonNullable<Extract<Driver, { installation?: unknown }>["installation"]>;

/**
 * The work locations as the mock reports them, the main one's engines as
 * `edit` leaves them. Only the main one unless `secondComputer` adds the
 * other, with the same engines.
 */
async function mount(
  edit: (driver: Driver) => Driver = (driver) => driver,
  options: {
    readonly environment?: Partial<Environment> | ((main: Environment) => Environment);
    readonly onAddAccount?: () => void;
    readonly onAuthenticate?: () => void;
    readonly harness?: (harness: Snapshot["harnesses"][number]) => boolean;
    readonly secondComputer?: boolean;
    readonly updatesAvailable?: boolean;
  } = {},
) {
  const client = new MockHostClient();
  clients.push(client);
  const snapshot = client.getSnapshot();
  const main = snapshot.environments[0]!;
  const environment: Environment = {
    ...(typeof options.environment === "function"
      ? options.environment(main)
      : { ...main, ...options.environment }),
    harnessDrivers: main.harnessDrivers.map(edit),
  };
  const environments = [environment];
  if (options.secondComputer) {
    environments.push({ ...snapshot.environments[1]!, harnessDrivers: environment.harnessDrivers });
  }
  const harnesses = snapshot.harnesses.filter(options.harness ?? (() => true));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = (shown: readonly Environment[]) =>
    root.render(
      <MemoryRouter>
        <AiEngineSettings
          client={client}
          environments={shown}
          harnesses={harnesses}
          onAddAccount={options.onAddAccount ?? vi.fn()}
          onAuthenticate={options.onAuthenticate ?? vi.fn()}
          onError={vi.fn()}
          placements={threadPlacementOptions(shown, harnesses)}
          updatesAvailable={options.updatesAvailable ?? true}
        />
      </MemoryRouter>,
    );
  await act(async () => render(environments));
  /** The page again, with the next snapshot's drivers. */
  const rerender = (next: (driver: Driver) => Driver) =>
    act(async () =>
      render([
        { ...environment, harnessDrivers: environment.harnessDrivers.map(next) },
        ...environments.slice(1),
      ]),
    );
  return { client, container, environment, rerender };
}

/** Every work location the mock reports, as the settings page receives them. */
async function mountAll() {
  const client = new MockHostClient();
  clients.push(client);
  const snapshot = client.getSnapshot();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AiEngineSettings
          client={client}
          environments={snapshot.environments}
          harnesses={snapshot.harnesses}
          onAddAccount={vi.fn()}
          onAuthenticate={vi.fn()}
          onError={vi.fn()}
          placements={threadPlacementOptions(snapshot.environments, snapshot.harnesses)}
          updatesAvailable
        />
      </MemoryRouter>,
    );
  });
  return { client, container };
}

/** One engine's installation as given. */
const withInstallation =
  (driverKind: string, installation: Partial<Installation>) =>
  (driver: Driver): Driver =>
    driver.driverKind === driverKind && "installation" in driver && driver.installation
      ? { ...driver, installation: { ...driver.installation, ...installation } }
      : driver;

/** An engine as the Runner reports it when Opensteer cannot keep it current by itself. */
const notPinnable =
  (driverKinds?: readonly string[]) =>
  (driver: Driver): Driver => {
    if (!("installation" in driver) || !driver.installation) return driver;
    if (driverKinds && !driverKinds.includes(driver.driverKind)) return driver;
    const { automaticUpdates: _, ...installation } = driver.installation;
    return { ...driver, installation };
  };

const pipe =
  (...edits: readonly ((driver: Driver) => Driver)[]) =>
  (driver: Driver): Driver =>
    edits.reduce((next, edit) => edit(next), driver);

/** Opens an engine's first account, or the engine where it has none, on its own page. */
async function openEngine(container: HTMLElement, engineName: string): Promise<HTMLElement> {
  await act(async () => firstLine(engineRow(container, engineName)).click());
  return detail(container);
}

function detail(container: HTMLElement): HTMLElement {
  const page = container.querySelector<HTMLElement>(".ai-detail");
  if (!page) throw new Error("No account is open");
  return page;
}

async function backToList(container: HTMLElement) {
  await act(async () => container.querySelector<HTMLButtonElement>(".ai-back")!.click());
}

/** An engine in the list: its own line, or its name over its accounts. */
function engineRow(container: HTMLElement, engineName: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>(".ai-list > li")].find(
    (candidate) => candidate.querySelector(".ai-row__name")?.textContent === engineName,
  );
  if (!row) throw new Error(`${engineName} is not listed`);
  return row;
}

const firstLine = (row: HTMLElement) => row.querySelector<HTMLButtonElement>(".ai-row__open")!;

/** Where focus waits on an engine, in the list or on its page. */
const engineFocus = (scope: HTMLElement) => scope.querySelector<HTMLElement>("[data-engine]")!;

/** What the page's one Add account offers, by name, with what can't be chosen now left out. */
async function addable(container: HTMLElement): Promise<(string | null)[]> {
  const add = button(container.querySelector(".ai-bar")!, "Add account")!;
  if (add.disabled) return [];
  await act(async () => add.click());
  const names = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
  ].map(({ textContent }) => textContent);
  await act(async () => add.click());
  return names;
}

async function chooseComputer(container: HTMLElement, name: string) {
  if (container.querySelector(".ai-back")) await backToList(container);
  const computer = [...container.querySelectorAll<HTMLButtonElement>(".ai-computer")].find(
    (candidate) => candidate.textContent?.startsWith(name),
  );
  if (!computer) throw new Error(`${name} is not offered`);
  await act(async () => computer.click());
}

/** What a screen reader says for a node: its text, without what is hidden from it. */
function spoken(node: Element | null | undefined): string {
  if (!node) return "";
  const copy = node.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll("[aria-hidden]")) hidden.remove();
  return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
}

function statusLine(card: HTMLElement): string {
  return spoken(card.querySelector(".settings-engine__state"));
}

/** The button a screen reader names `name`. */
function button(root: ParentNode, name: string): HTMLButtonElement | null {
  return (
    [...root.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => (candidate.getAttribute("aria-label") ?? spoken(candidate)) === name,
    ) ?? null
  );
}

/** The steps an engine offers beside its version. */
function steps(card: HTMLElement): string[] {
  return [
    ...(card.querySelector('[aria-label="Version"]')?.querySelectorAll(".ai-strip__line button") ??
      []),
  ].map((step) => spoken(step));
}

function automaticSwitch(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>(
    'input[role="switch"][aria-label="Update engines automatically"]',
  );
}

/** One of the page's lists: Connected, Needs sign-in or Available. */
function list(container: HTMLElement, id: string): HTMLElement {
  const group = container.querySelector<HTMLElement>(`[aria-labelledby="${id}"]`);
  if (!group) throw new Error(`${id} is not shown`);
  return group;
}
const available = (container: HTMLElement) => list(container, "ai-available");

const engineNames = (scope: HTMLElement) =>
  [...scope.querySelectorAll(".ai-list > li")].map(
    (row) => row.querySelector(".ai-row__name")?.textContent,
  );

describe("the engines a work location reports", () => {
  it("lists engines in use in catalog order, each named once, then what else there is", async () => {
    const { container } = await mount();
    expect(engineNames(list(container, "ai-connected"))).toEqual([
      "Codex",
      "Claude Code",
      "OpenCode",
      "Pi",
      "Cursor",
    ]);
    expect(engineNames(available(container))).toEqual(["Grok", "Kiro", "oMLX", "Ollama"]);
    // An engine with several accounts is named over them, for a screen reader too.
    const codex = engineRow(container, "Codex");
    expect(codex.querySelector(".ai-group__count")?.textContent).toBe("3 accounts");
    expect(codex.querySelector("ul")?.getAttribute("aria-label")).toBe("Codex accounts");
    expect(codex.querySelectorAll("ul > li")).toHaveLength(3);
  });

  it("puts an engine with no account, and one never signed in, under Needs sign-in", async () => {
    const onAddAccount = vi.fn();
    const onAuthenticate = vi.fn();
    const { container } = await mount(undefined, {
      environment: (main) => ({
        ...main,
        harnessCatalogs: main.harnessCatalogs.map((catalog) =>
          catalog.driverKind === "claude"
            ? ({
                ...catalog,
                connections: [],
                detail: "Sign in",
                models: [],
                setupMethods: [
                  {
                    connectionSlot: "primary",
                    kind: "browser-code",
                    label: "Claude",
                    methodId: "browser",
                  },
                ],
                status: "authentication-required",
              } as never)
            : catalog,
        ),
      }),
      harness: ({ driverKind }) => driverKind !== "cursor",
      onAddAccount,
      onAuthenticate,
    });
    const waiting = list(container, "ai-needs-sign-in");
    expect(engineNames(waiting)).toEqual(["Claude Code", "Cursor"]);
    expect(engineNames(list(container, "ai-connected"))).not.toContain("Claude Code");
    expect(waiting.textContent).toContain("Not signed in");

    const signIn = [...waiting.querySelectorAll("button")].filter(
      ({ textContent }) => textContent === "Sign in",
    );
    expect(signIn).toHaveLength(2);
    await act(async () => signIn[0]!.click());
    expect(onAuthenticate).toHaveBeenCalledOnce();
    await act(async () => signIn[1]!.click());
    expect(onAddAccount).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ driverKind: "cursor" }) }),
    );
    // Its line opens the engine, which offers the same.
    const card = await openEngine(container, "Cursor");
    expect(card.textContent).toContain("Sign in to use Cursor here");
    await act(async () => button(card, "Sign in")!.click());
    expect(onAddAccount).toHaveBeenCalledTimes(2);
  });

  it("says nothing about an account that is ready, and opens none by itself", async () => {
    const { container } = await mount();
    expect(container.querySelector(".ai-detail")).toBeNull();
    const connected = list(container, "ai-connected");
    expect(connected.textContent).not.toContain("Ready");
    expect(connected.querySelector(".ai-status, .ai-dot")).toBeNull();
  });

  it("takes the update on the list, once per engine, and on the account's page", async () => {
    const { client, container } = await mount();
    const updates = () =>
      [...container.querySelectorAll("button")].filter(
        (candidate) => candidate.getAttribute("aria-label") === "Update Codex to 0.166.0",
      );
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.textContent).toBe("Update 0.166.0");
    await openEngine(container, "Codex");
    expect(updates()).toHaveLength(1);
    await backToList(container);

    const dispatch = vi.spyOn(client, "dispatch");
    const refreshed = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(refreshed.promise);
    await act(async () => updates()[0]!.click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      driverKind: "codex",
      type: "harness.update",
    });
    const codex = engineRow(container, "Codex");
    expect(spoken(codex.querySelector(".ai-status"))).toBe("Updating to 0.166.0…");
    expect(document.activeElement).toBe(engineFocus(codex));
    await act(async () => refreshed.resolve());
  });

  it("switches the account list and available actions with the work location", async () => {
    const { container } = await mountAll();
    expect((await openEngine(container, "Cursor")).textContent).not.toContain("not installed");
    await backToList(container);
    expect(await addable(container)).toContain("Cursor");
    await chooseComputer(container, "Studio iMac");
    expect((await openEngine(container, "Cursor")).textContent).toContain(
      "Cursor's CLI is not installed",
    );
    await backToList(container);
    expect(await addable(container)).not.toContain("Cursor");
  });

  it("says a bundled engine comes with Opensteer, with no step to take", async () => {
    const { container } = await mount();
    const card = await openEngine(container, "Pi");
    expect(statusLine(card)).toMatch(/^Included with Opensteer \d+\.\d+\.\d+$/);
    expect(steps(card)).toEqual([]);
  });

  it("offers an update on the status line and keeps the engine in view while it runs", async () => {
    const { client, container, environment } = await mount();
    const card = await openEngine(container, "Codex");
    // The person's own CLI, not Opensteer's bundled copy beside it.
    expect(statusLine(card)).toBe("Update available 0.163.0 to 0.166.0");
    const update = button(card, "Update Codex to 0.166.0");
    if (!update) throw new Error("Codex Update chip missing");
    expect(spoken(update)).toBe("Update");
    expect(update.classList).toContain("ai-step");
    const dispatch = vi.spyOn(client, "dispatch");
    const refreshed = Promise.withResolvers<void>();
    const refresh = vi.spyOn(client, "refresh").mockReturnValue(refreshed.promise);

    await act(async () => update.click());
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![0]).toEqual({
      driverKind: "codex",
      environmentId: environment.id,
      idempotencyKey: expect.any(String),
      type: "harness.update",
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(statusLine(card)).toBe("Updating to 0.166.0… 0.163.0");
    expect(card.querySelector('[aria-label="Version"] .spinner')).not.toBeNull();
    expect(steps(card)).toEqual([]);
    // The chip went away, so focus stays with its engine rather than the page.
    expect(document.activeElement).toBe(engineFocus(card));

    await act(async () => refreshed.resolve());
    expect(
      button(card, "Update Codex to 0.166.0")?.disabled,
      "The engine update never cleared its pending state",
    ).toBe(false);
  });

  it("offers the engine's own check where there is no release to compare with", async () => {
    const { client, container } = await mount((driver) => {
      if (driver.driverKind !== "cursor" || driver.readiness === "unavailable") return driver;
      const { managedRuntime: _, ...rest } = driver;
      return {
        ...rest,
        installation: {
          latestVersion: null,
          manualCommand: "agent update",
          scope: "all" as const,
          update: "unknown" as const,
          version: "2026.09.15-d2fe57e",
        },
      };
    });
    const card = await openEngine(container, "Cursor");
    // No state to claim: the version alone, its build hash left to the tooltip.
    expect(card.querySelector(".settings-engine__label")).toBeNull();
    expect(statusLine(card)).toBe("2026.09.15");
    expect(card.querySelector(".settings-engine__version")?.getAttribute("title")).toBe(
      "2026.09.15-d2fe57e",
    );
    const check = button(card, "Check for Cursor updates");
    if (!check) throw new Error("Cursor's Check for updates chip missing");
    expect(spoken(check)).toBe("Check for updates");
    expect(check.classList).not.toContain("ai-step");
    const dispatch = vi.spyOn(client, "dispatch");
    vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    await act(async () => check.click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      driverKind: "cursor",
      type: "harness.update",
    });
  });

  it("lists every source an engine offers, each with what it talks to", async () => {
    const { container } = await mount();
    await act(async () => button(container.querySelector(".ai-bar")!, "Add account")!.click());
    await act(async () => button(document.querySelector('[role="menu"]')!, "OpenCode")!.click());

    const titles = (scope: ParentNode) =>
      [...scope.querySelectorAll(".settings-choice__title")].map((node) => node.textContent);
    const groups = [...document.querySelectorAll(".add-account section")];
    expect(groups.map((group) => [group.querySelector("h3")?.textContent, titles(group)])).toEqual([
      ["Direct", ["OpenAI", "Anthropic"]],
      ["Gateways", ["OpenCode Zen", "OpenCode Go", "OpenRouter"]],
    ]);
    // A source's own sentence is what tells it apart from the lab beside it.
    expect(document.querySelector(".add-account")?.textContent).toContain(
      "The OpenCode Go plan, billed by OpenCode.",
    );
    // A model server is added under Model servers, where the computer finds it.
    expect(document.body.textContent).not.toContain("Ollama, LM Studio, oMLX");
  });

  it("offers no account to add for an engine whose only sign-in is the CLI's own", async () => {
    const { container } = await mount((driver) =>
      driver.driverKind === "cursor" && driver.readiness !== "unavailable" && driver.sources
        ? {
            ...driver,
            sources: driver.sources.map((source) => ({
              ...source,
              stateKinds: ["ambient" as const],
            })),
          }
        : driver,
    );

    // An engine whose only source is `ambient` keeps credentials in this
    // computer's local CLI store, so there is nothing for Opensteer to add.
    expect(await addable(container)).not.toContain("Cursor");
  });

  it("gives an account the Runner's own reason when its engine cannot run here", async () => {
    const { container } = await mountAll();
    await chooseComputer(container, "Studio iMac");
    expect(spoken(engineRow(container, "Cursor").querySelector(".ai-status--bad"))).toBe(
      "Needs attention",
    );
    const card = await openEngine(container, "Cursor");

    expect(card.textContent).toContain(
      "Cursor's CLI is not installed on this computer. Install it from https://cursor.com/install",
    );
    expect(card.textContent?.split("Cursor's CLI is not installed")).toHaveLength(2);
    // The engine advertises no sources at all here, which is not the same as
    // an engine that dropped the one this account names.
    expect(card.textContent).not.toContain("no longer offers");
  });

  it("offers Install with an engine's accounts when they wait for it", async () => {
    const { client, container, environment } = await mount((driver) =>
      driver.driverKind === "claude"
        ? {
            driverKind: "claude",
            install: {
              manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
              status: "available" as const,
            },
            readiness: "unavailable" as const,
            reason: "Claude Code is not installed.",
          }
        : driver,
    );
    // The line offers the step itself, in place of a word about what is wrong.
    expect(button(engineRow(container, "Claude Code"), "Install Claude Code")).not.toBeNull();
    expect(engineRow(container, "Claude Code").querySelector(".ai-status")).toBeNull();
    const card = await openEngine(container, "Claude Code");
    expect(statusLine(card)).toBe("Not installed");
    const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    const refresh = vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    await act(async () => button(card, "Install Claude Code")?.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        driverKind: "claude",
        environmentId: environment.id,
        type: "harness.install",
      }),
    );
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe("the engines this computer could install", () => {
  it("lists them last, each with how to install it", async () => {
    const { container } = await mount();
    // Nothing Opensteer can run for them, so the list offers no step it would refuse.
    expect(button(available(container), "Install Grok")).toBeNull();

    expect(spoken(engineRow(container, "Grok"))).toBe("Grok Not installedHow to install");
    // No command to run, so the maker's own install page.
    await act(async () => button(container, "How to install: Grok")!.click());
    const grok = detail(container);
    expect(grok.querySelector('[aria-label="Version"]')?.textContent).toContain(
      "Install it yourself. Opensteer finds it within a minute.",
    );
    expect(grok.querySelector<HTMLAnchorElement>(".settings-link")?.href).toMatch(/^https:\/\//);
  });

  it("shows a command to copy for an engine installed by hand", async () => {
    const command = "curl -fsSL https://cli.kiro.dev/install | bash";
    const { container } = await mount((driver) =>
      driver.driverKind === "kiro" && "install" in driver && driver.install
        ? { ...driver, install: { manualCommand: command, status: "manual" as const } }
        : driver,
    );
    const kiro = await openEngine(container, "Kiro");
    expect(kiro.querySelector("code")?.textContent).toBe(command);
  });

  const grokInstallable = (driver: Driver): Driver =>
    driver.driverKind === "grok"
      ? ({ ...driver, install: { status: "available" as const } } as Driver)
      : driver;
  const grokInstalled = (driver: Driver): Driver =>
    driver.driverKind === "grok"
      ? ({
          ...driver,
          installation: {
            latestVersion: null,
            scope: "all",
            update: "unknown",
            version: "1.0.0",
          },
        } as Driver)
      : driver;

  it("installs one in a press from the list and shows it installing", async () => {
    const { client, container, environment } = await mount(grokInstallable);
    const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    const refreshed = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(refreshed.promise);

    await act(async () => button(available(container), "Install Grok")?.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        driverKind: "grok",
        environmentId: environment.id,
        type: "harness.install",
      }),
    );
    expect(spoken(engineRow(container, "Grok").querySelector('[role="status"]'))).toBe(
      "Installing…",
    );
    expect(button(container, "Install Grok")).toBeNull();
    await act(async () => refreshed.resolve());
  });

  it("keeps keyboard focus on an engine installed from the list, then once it is installed", async () => {
    const { client, container, rerender } = await mount(grokInstallable);
    vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    vi.spyOn(client, "refresh").mockResolvedValue(undefined as never);
    const install = button(available(container), "Install Grok")!;
    install.focus();

    await act(async () => install.click());
    // Install went away; focus waits on the engine's name while its status reports progress.
    expect(document.activeElement).toBe(engineFocus(engineRow(container, "Grok")));
    expect(document.activeElement?.textContent).toContain("Grok");

    await rerender(grokInstalled);
    expect(document.activeElement).toBe(engineFocus(engineRow(container, "Grok")));
    expect(list(container, "ai-needs-sign-in").contains(document.activeElement)).toBe(true);
  });

  it("leaves focus where the person moved it while an engine installed", async () => {
    const { client, container, rerender } = await mount(grokInstallable);
    vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    vi.spyOn(client, "refresh").mockResolvedValue(undefined as never);
    await act(async () => button(available(container), "Install Grok")!.click());
    const elsewhere = firstLine(engineRow(container, "Codex"));
    elsewhere.focus();

    await rerender(grokInstalled);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("shows a failed install with the reason, Try again and the command to run", async () => {
    const command = "curl -fsSL https://cursor.com/install | bash";
    const { client, container } = await mount(
      (driver) =>
        driver.driverKind === "cursor"
          ? {
              driverKind: "cursor",
              install: {
                detail: "Could not install because curl is not available on this computer.",
                manualCommand: command,
                status: "failed" as const,
              },
              readiness: "unavailable" as const,
              reason:
                "Cursor's CLI is not installed on this computer. Install it from https://cursor.com/install.",
            }
          : driver,
      { harness: (harness) => harness.driverKind !== "cursor" },
    );
    const row = engineRow(container, "Cursor");
    expect(spoken(row.querySelector(".ai-status--bad"))).toBe("Install failed");
    expect(button(row, "Try installing Cursor again")).not.toBeNull();
    const cursor = await openEngine(container, "Cursor");
    expect(statusLine(cursor)).toBe("Install failed");
    const reason = cursor.querySelector(".settings-engine__detail");
    expect(reason?.textContent).toBe(
      "Could not install because curl is not available on this computer.",
    );
    expect(reason?.classList).toContain("settings-engine__detail--bad");
    // The command stands whole and copyable, never folded into a sentence.
    const code = cursor.querySelector(".settings-engine__command code");
    expect(code?.textContent).toBe(command);
    expect(cursor.textContent).not.toContain("Install it from https://cursor.com/install");

    const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    await act(async () => button(cursor, "Try installing Cursor again")?.click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      driverKind: "cursor",
      type: "harness.install",
    });
  });
});

describe("an installed engine's version and updates", () => {
  it("shows pending update progress only on the computer being updated", async () => {
    const { client, container } = await mount(undefined, { secondComputer: true });
    const card = await openEngine(container, "Codex");
    const gate = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(gate.promise);
    try {
      await act(async () => button(card, "Update Codex to 0.166.0")!.click());
      expect(statusLine(card)).toBe("Updating to 0.166.0… 0.163.0");
      await chooseComputer(container, client.getSnapshot().environments[1]!.name);
      expect(statusLine(await openEngine(container, "Codex"))).toBe(
        "Update available 0.163.0 to 0.166.0",
      );
    } finally {
      await act(async () => gate.resolve());
    }
  });

  it("holds account changes while its engine updates, but not the computer's preference", async () => {
    const { container } = await mount(withInstallation("codex", { update: "updating" }));
    const card = await openEngine(container, "Codex");
    expect(statusLine(card)).toBe("Updating to 0.166.0… 0.163.0");
    expect(steps(card)).toEqual([]);
    await backToList(container);
    const offered = await addable(container);
    expect(offered).not.toContain("Codex");
    expect(offered).toContain("Claude Code");
    // The preference changes no running update, so nothing holds it.
    expect(automaticSwitch(container)?.disabled).toBe(false);
  });

  it("offers automatic updates only where an engine can be kept current by itself", async () => {
    const { container } = await mount(notPinnable());
    expect(automaticSwitch(container)).toBeNull();
    expect(container.textContent).not.toContain("automatically");
  });

  it("offers no switch where the computer or its Home predates the one preference", async () => {
    // Its engines may still report a per-engine value, which this page never edits.
    const { container } = await mount(withInstallation("codex", { automaticUpdates: true }), {
      environment: { can: { executeTasks: true } },
    });
    expect(automaticSwitch(container)).toBeNull();
    expect(container.textContent).not.toContain("automatically");
  });

  it("turns automatic updates on for the computer and names what they cover", async () => {
    const { client, container, environment } = await mount();
    const input = automaticSwitch(container);
    if (!input) throw new Error("Automatic updates switch missing");
    expect(input.checked).toBe(false);
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe(
      "When a new version of Codex or Claude Code comes out, Opensteer waits a day, then updates it while no agent is working.",
    );
    const dispatch = vi.spyOn(client, "dispatch");
    const refreshed = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(refreshed.promise);

    await act(async () => input.click());
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![0]).toEqual({
      enabled: true,
      environmentId: environment.id,
      idempotencyKey: expect.any(String),
      type: "harness.automaticUpdates.set",
    });
    // The switch holds the asked-for value, and waits, until the snapshot catches up.
    expect(automaticSwitch(container)?.checked).toBe(true);
    expect(automaticSwitch(container)?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => automaticSwitch(container)?.click());
    expect(dispatch).toHaveBeenCalledOnce();

    // The page's own snapshot is fixed here, so only the hold is left to clear.
    await act(async () => refreshed.resolve());
    expect(automaticSwitch(container)?.hasAttribute("aria-disabled")).toBe(false);
  });

  it("turns automatic updates off with an explicit false", async () => {
    const { client, container } = await mount(
      withInstallation("codex", { automaticUpdates: true }),
    );
    expect(automaticSwitch(container)?.checked).toBe(true);
    const dispatch = vi.spyOn(client, "dispatch");
    vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    await act(async () => automaticSwitch(container)?.click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      enabled: false,
      type: "harness.automaticUpdates.set",
    });
  });

  it("shows the switch and the offer but sends nothing where updates are not allowed", async () => {
    for (const options of [
      { environment: { harnessAuthenticationAllowed: false } },
      { environment: { connected: false } },
    ]) {
      const { client, container } = await mount(
        withInstallation("codex", { automaticUpdates: true }),
        options,
      );
      const label = JSON.stringify(options);
      expect(automaticSwitch(container)?.disabled, label).toBe(true);
      expect(automaticSwitch(container)?.checked, label).toBe(true);
      const card = await openEngine(container, "Codex");
      expect(statusLine(card), label).toBe("Update available 0.163.0 to 0.166.0");
      expect(button(card, "Update Codex to 0.166.0"), label).toBeNull();
      await backToList(container);
      const dispatch = vi.spyOn(client, "dispatch");
      await act(async () => automaticSwitch(container)?.click());
      expect(dispatch, label).not.toHaveBeenCalled();
      for (const root of roots.splice(0)) act(() => root.unmount());
      document.body.replaceChildren();
    }
  });

  it("offers no update where the Home can't take one", async () => {
    const { container } = await mount(undefined, { updatesAvailable: false });
    const card = await openEngine(container, "Codex");
    expect(statusLine(card)).toBe("Update available 0.163.0 to 0.166.0");
    expect(steps(card)).toEqual([]);
    await backToList(container);
    expect(steps(await openEngine(container, "Cursor"))).toEqual([]);
  });

  it("keeps a failed update's reason beside Try again and the command to run by hand", async () => {
    const { container } = await mount(
      withInstallation("codex", {
        detail: "The updated CLI still reports 0.163.0, so the update could not be verified.",
        manualCommand: "npm install -g @openai/codex@latest",
        update: "failed",
      }),
    );
    const card = await openEngine(container, "Codex");
    expect(statusLine(card)).toBe("Update failed 0.163.0");
    expect(card.querySelector(".settings-engine__label--bad")).not.toBeNull();
    expect(card.querySelector(".settings-engine__detail--bad")?.textContent).toBe(
      "The updated CLI still reports 0.163.0, so the update could not be verified.",
    );
    expect(spoken(button(card, "Try updating Codex again"))).toBe("Try again");
    expect(card.querySelector(".settings-engine__command strong")?.textContent).toBe(
      "Run this in Terminal",
    );
    expect(card.querySelector(".settings-engine__command code")?.textContent).toBe(
      "npm install -g @openai/codex@latest",
    );
  });

  it("guides a copy another tool installed, with no step Opensteer would refuse", async () => {
    const { container } = await mount(
      pipe(
        notPinnable(["codex"]),
        withInstallation("codex", {
          detail: "Installed with Homebrew. To update it, run",
          manualCommand: "brew upgrade codex",
          update: "manual",
        }),
      ),
    );
    const card = await openEngine(container, "Codex");
    expect(statusLine(card)).toBe("Update available 0.163.0 to 0.166.0");
    expect(steps(card)).toEqual([]);
    expect(card.querySelector(".settings-engine__command strong")?.textContent).toBe(
      "Installed with Homebrew. To update it, run",
    );
    expect(card.querySelector(".settings-engine__command code")?.textContent).toBe(
      "brew upgrade codex",
    );

    // The computer's switch names only what it can keep current.
    await backToList(container);
    const input = automaticSwitch(container)!;
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe(
      "When a new version of Claude Code comes out, Opensteer waits a day, then updates it while no agent is working.",
    );
  });

  it("explains a blocked copy and clears the message after a successful retry", async () => {
    const manualCommand = "brew upgrade codex";
    const { container } = await mount(
      withInstallation("codex", { manualCommand, update: "manual" }),
    );
    const card = await openEngine(container, "Codex");
    const copyButton = card.querySelector<HTMLButtonElement>(".settings-engine__command button")!;
    const copy = vi.fn().mockRejectedValueOnce(new Error("blocked")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    try {
      await act(async () => copyButton.click());
      expect(card.textContent).toContain("Select the text to copy it.");
      await act(async () => copyButton.click());
      expect(copy).toHaveBeenLastCalledWith(manualCommand);
      expect(copyButton.textContent).toBe("Copied");
      expect(card.textContent).not.toContain("Copy was blocked");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says once why an update matters for the models", async () => {
    const hint = "Update Codex to use the newest models.";
    const { container } = await mount(withInstallation("codex", { modelUpdateHint: hint }));
    const card = await openEngine(container, "Codex");
    expect(card.querySelectorAll(".settings-engine__hint")).toHaveLength(1);
    expect(card.querySelector(".settings-engine__hint")?.textContent).toBe(hint);
    expect(card.textContent?.split(hint)).toHaveLength(2);
  });
});
