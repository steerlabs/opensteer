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
 * Runner rather than a hand-built environment: each installed engine as one
 * card with one status line, the engines this computer could install folded
 * into one line, and the computer's one automatic-updates switch.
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
    readonly environment?: Partial<Environment>;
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
    ...main,
    ...options.environment,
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
          onAddAccount={vi.fn()}
          onAuthenticate={vi.fn()}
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

function engineCard(container: HTMLElement, driverKind: string): HTMLElement {
  const card = container.querySelector<HTMLElement>(
    `[aria-labelledby="settings-engine-${driverKind}"]`,
  );
  if (!card) throw new Error(`No ${driverKind} card`);
  return card;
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

function chips(card: HTMLElement): string[] {
  return [...card.querySelectorAll(".settings-engine__chip")].map((chip) => spoken(chip));
}

function automaticSwitch(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>(
    'input[role="switch"][aria-label="Update engines automatically"]',
  );
}

function installList(container: HTMLElement) {
  const toggle = container.querySelector<HTMLButtonElement>(".settings-engines__toggle");
  const list = container.querySelector<HTMLElement>("#settings-engines-more");
  if (!toggle || !list) throw new Error("No list of engines to install");
  return { list, toggle };
}

function installRow(container: HTMLElement, engineName: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>(".settings-engines__installable")].find(
    (candidate) => candidate.querySelector(".card__row-title")?.textContent === engineName,
  );
  if (!row) throw new Error(`No install row for ${engineName}`);
  return row;
}

describe("the engines a work location reports", () => {
  it("puts installed engines in catalog order before model servers", async () => {
    const { container } = await mount();

    expect(
      [...container.querySelectorAll(".settings-engine__title")].map((node) => node.textContent),
    ).toEqual(["Codex", "Claude Code", "OpenCode", "Pi", "Cursor", "Model servers"]);
  });

  it("switches the account list and available actions with the work location", async () => {
    const { container } = await mountAll();
    const location = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Work location"]',
    )!;
    expect(engineCard(container, "cursor").textContent).not.toContain("not installed");
    await act(async () => {
      location.value = "env_00000000-0000-4000-8000-000000000002";
      location.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(engineCard(container, "cursor").textContent).toContain("Cursor's CLI is not installed");
    expect(engineCard(container, "cursor").querySelector(".settings-engine__add")).toBeNull();
  });

  it("says a bundled engine comes with Opensteer, with no step to take", async () => {
    const { container } = await mount();
    const card = engineCard(container, "pi");
    expect(statusLine(card)).toMatch(/^Included with Opensteer \d+\.\d+\.\d+$/);
    expect(chips(card)).toEqual([]);
    expect(card.querySelector(".settings-engine__dot--ok")).not.toBeNull();
  });

  it("offers an update on the status line and keeps the engine in view while it runs", async () => {
    const { client, container, environment } = await mount();
    const card = engineCard(container, "codex");
    // The person's own CLI, not Opensteer's bundled copy beside it.
    expect(statusLine(card)).toBe("Update available 0.163.0 to 0.166.0");
    const update = button(card, "Update Codex to 0.166.0");
    if (!update) throw new Error("Codex Update chip missing");
    expect(spoken(update)).toBe("Update");
    expect(update.classList).toContain("settings-engine__chip--accent");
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
    expect(card.querySelector(".settings-engine__status .spinner")).not.toBeNull();
    expect(chips(card)).toEqual([]);
    // The chip went away, so focus stays with its engine rather than the page.
    expect(document.activeElement).toBe(card.querySelector("#settings-engine-codex"));
    expect(card.querySelector<HTMLButtonElement>(".settings-engine__add")?.disabled).toBe(true);

    await act(async () => refreshed.resolve());
    expect(
      button(card, "Update Codex to 0.166.0")?.disabled,
      "The engine update never cleared its pending state",
    ).toBe(false);
  });

  it("offers the engine's own check where there is no release to compare with", async () => {
    const { client, container } = await mount();
    const card = engineCard(container, "cursor");
    // No state to claim: the version alone, its build hash left to the tooltip.
    expect(card.querySelector(".settings-engine__label")).toBeNull();
    expect(statusLine(card)).toBe("Version 2026.09.15");
    expect(card.querySelector(".settings-engine__version")?.getAttribute("title")).toBe(
      "2026.09.15-d2fe57e",
    );
    const check = button(card, "Check for Cursor updates");
    if (!check) throw new Error("Cursor's Check for updates chip missing");
    expect(spoken(check)).toBe("Check for updates");
    expect(check.classList).not.toContain("settings-engine__chip--accent");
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
    const add = button(engineCard(container, "opencode"), "Add account for OpenCode");
    if (!add) throw new Error("OpenCode has no Add account button");
    await act(async () => add.click());

    const choices = [...document.querySelectorAll(".add-account__sources .settings-choice")];
    expect(
      choices.map((node) => node.querySelector(".settings-choice__title")?.textContent),
    ).toEqual(["OpenCode Zen", "OpenCode Go", "OpenAI", "Anthropic", "OpenRouter"]);
    // A source's own sentence is what tells it apart from the lab beside it.
    expect(choices[1]?.textContent).toContain("The OpenCode Go plan, billed by OpenCode.");
    // A model server is added under Model servers, where the computer finds it.
    expect(document.body.textContent).not.toContain("Ollama, LM Studio, oMLX");
    // One flat group with one question: nothing here groups by `kind`.
    expect(document.querySelectorAll(".add-account__sources")).toHaveLength(1);
    expect(document.querySelectorAll(".add-account__sources legend")).toHaveLength(1);
  });

  it("offers no account to add for an engine whose only sign-in is the CLI's own", async () => {
    const { container } = await mount();

    // Cursor's one source is `ambient`: the credential lives in this
    // computer's keychain, so there is nothing for Opensteer to add.
    expect(engineCard(container, "cursor").querySelector(".settings-engine__add")).toBeNull();
  });

  it("gives an account the Runner's own reason when its engine cannot run here", async () => {
    const { container } = await mountAll();
    const location = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Work location"]',
    )!;
    await act(async () => {
      location.value = "env_00000000-0000-4000-8000-000000000002";
      location.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const card = engineCard(container, "cursor");

    expect(card.textContent).toContain(
      "Cursor's CLI is not installed on this computer. Install it from https://cursor.com/install",
    );
    expect(card.querySelector(".chip--bad")?.textContent).toBe("Needs attention");
    // The engine advertises no sources at all here, which is not the same as
    // an engine that dropped the one this account names.
    expect(card.textContent).not.toContain("no longer offers");
  });

  it("offers Install on the card of an engine whose accounts wait for it", async () => {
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
    const card = engineCard(container, "claude");
    expect(statusLine(card)).toBe("Not installed");
    expect(card.textContent).toContain("Opensteer can install it on this computer.");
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
  it("folds them into one line that opens on request", async () => {
    const { container } = await mount();
    const { list, toggle } = installList(container);
    expect(spoken(toggle)).toBe("2 more engines you can install Grok, Kiro");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(list.id);
    expect(list.hidden).toBe(true);
    // Never a card of their own: the engines in use lead the page.
    expect(container.querySelector('[aria-labelledby="settings-engine-grok"]')).toBeNull();

    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(list.hidden).toBe(false);
    const grok = installRow(container, "Grok");
    expect(grok.querySelector('[role="status"]')?.textContent).toBe(
      "Install it yourself. Opensteer finds it within a minute.",
    );
    // No command to run, so the maker's own install page.
    const guide = grok.querySelector<HTMLAnchorElement>('a[aria-label="How to install Grok"]');
    expect(guide?.href).toMatch(/^https:\/\//);
    expect(button(grok, "Install Grok")).toBeNull();

    await act(async () => toggle.click());
    expect(list.hidden).toBe(true);
  });

  it("shows a command to copy, on request, for an engine installed by hand", async () => {
    const command = "curl -fsSL https://cli.kiro.dev/install | bash";
    const { container } = await mount((driver) =>
      driver.driverKind === "kiro" && "install" in driver && driver.install
        ? { ...driver, install: { manualCommand: command, status: "manual" as const } }
        : driver,
    );
    await act(async () => installList(container).toggle.click());
    const kiro = installRow(container, "Kiro");
    const how = button(kiro, "How to install");
    if (!how) throw new Error("Kiro's How to install button missing");
    const panel = document.getElementById(how.getAttribute("aria-controls")!)!;
    expect(how.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);
    await act(async () => how.click());
    expect(how.getAttribute("aria-expanded")).toBe("true");
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector("code")?.textContent).toBe(command);
  });

  it("installs one in place and keeps it in view while it installs", async () => {
    const { client, container, environment } = await mount((driver) =>
      driver.driverKind === "grok"
        ? { ...driver, install: { status: "available" as const } }
        : driver,
    );
    const { list, toggle } = installList(container);
    await act(async () => toggle.click());
    const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    const refreshed = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(refreshed.promise);
    const grok = installRow(container, "Grok");
    expect(grok.querySelector('[role="status"]')?.textContent).toBe(
      "Opensteer can install it on this computer.",
    );

    await act(async () => button(grok, "Install Grok")?.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        driverKind: "grok",
        environmentId: environment.id,
        type: "harness.install",
      }),
    );
    expect(grok.querySelector('[role="status"]')?.textContent).toBe("Installing…");
    expect(button(grok, "Install Grok")).toBeNull();
    // Closing the list would hide the install's progress, so it stays open.
    await act(async () => toggle.click());
    expect(list.hidden).toBe(false);
    await act(async () => refreshed.resolve());
  });

  it("keeps keyboard focus on an engine installed from the list, then on the card it becomes", async () => {
    const { client, container, rerender } = await mount((driver) =>
      driver.driverKind === "grok"
        ? { ...driver, install: { status: "available" as const } }
        : driver,
    );
    await act(async () => installList(container).toggle.click());
    vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    vi.spyOn(client, "refresh").mockResolvedValue(undefined as never);
    const grok = installRow(container, "Grok");
    const install = button(grok, "Install Grok")!;
    install.focus();

    await act(async () => install.click());
    // Install went away; focus waits on the engine's name while its status reports progress.
    expect(document.activeElement?.textContent).toBe("Grok");
    expect(grok.contains(document.activeElement)).toBe(true);

    await rerender((driver) =>
      driver.driverKind === "grok"
        ? {
            ...driver,
            installation: {
              latestVersion: null,
              scope: "all",
              update: "unknown",
              version: "1.0.0",
            },
          }
        : driver,
    );
    expect(document.activeElement).toBe(engineCard(container, "grok").querySelector("h3"));
  });

  it("leaves focus where the person moved it while an engine installed", async () => {
    const { client, container, rerender } = await mount((driver) =>
      driver.driverKind === "grok"
        ? { ...driver, install: { status: "available" as const } }
        : driver,
    );
    const toggle = installList(container).toggle;
    await act(async () => toggle.click());
    vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    vi.spyOn(client, "refresh").mockResolvedValue(undefined as never);
    await act(async () => button(installRow(container, "Grok"), "Install Grok")!.click());
    toggle.focus();

    await rerender((driver) =>
      driver.driverKind === "grok"
        ? {
            ...driver,
            installation: {
              latestVersion: null,
              scope: "all",
              update: "unknown",
              version: "1.0.0",
            },
          }
        : driver,
    );
    expect(document.activeElement).toBe(toggle);
  });

  it("opens on a failed install with the reason, Try again and the command to run", async () => {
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
    const { list, toggle } = installList(container);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(list.hidden).toBe(false);
    const cursor = installRow(container, "Cursor");
    const reason = cursor.querySelector('[role="status"]');
    expect(reason?.textContent).toBe(
      "Could not install because curl is not available on this computer.",
    );
    expect(reason?.classList).toContain("settings-engine__detail--bad");
    // The command stands whole and copyable, never folded into a sentence.
    const panel = cursor.querySelector<HTMLElement>(".settings-engines__command");
    expect(panel?.hidden).toBe(false);
    expect(panel?.querySelector("code")?.textContent).toBe(command);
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
    const card = engineCard(container, "codex");
    const location = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Work location"]',
    )!;
    const gate = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(gate.promise);
    try {
      await act(async () => button(card, "Update Codex to 0.166.0")!.click());
      expect(statusLine(card)).toBe("Updating to 0.166.0… 0.163.0");
      await act(async () => {
        location.value = client.getSnapshot().environments[1]!.id;
        location.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(statusLine(engineCard(container, "codex"))).toBe(
        "Update available 0.163.0 to 0.166.0",
      );
    } finally {
      await act(async () => gate.resolve());
    }
  });

  it("holds account changes while its engine updates, but not the computer's preference", async () => {
    const { container } = await mount(withInstallation("codex", { update: "updating" }));
    const card = engineCard(container, "codex");
    expect(statusLine(card)).toBe("Updating to 0.166.0… 0.163.0");
    expect(chips(card)).toEqual([]);
    expect(card.querySelector<HTMLButtonElement>(".settings-engine__add")?.disabled).toBe(true);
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
      const card = engineCard(container, "codex");
      expect(statusLine(card), label).toBe("Update available 0.163.0 to 0.166.0");
      expect(button(card, "Update Codex to 0.166.0"), label).toBeNull();
      const dispatch = vi.spyOn(client, "dispatch");
      await act(async () => automaticSwitch(container)?.click());
      expect(dispatch, label).not.toHaveBeenCalled();
      for (const root of roots.splice(0)) act(() => root.unmount());
      document.body.replaceChildren();
    }
  });

  it("offers no update where the Home can't take one", async () => {
    const { container } = await mount(undefined, { updatesAvailable: false });
    const card = engineCard(container, "codex");
    expect(statusLine(card)).toBe("Update available 0.163.0 to 0.166.0");
    expect(chips(card)).toEqual([]);
    expect(chips(engineCard(container, "cursor"))).toEqual([]);
  });

  it("keeps a failed update's reason beside Try again and the command to run by hand", async () => {
    const { container } = await mount(
      withInstallation("codex", {
        detail: "The updated CLI still reports 0.163.0, so the update could not be verified.",
        manualCommand: "npm install -g @openai/codex@latest",
        update: "failed",
      }),
    );
    const card = engineCard(container, "codex");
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
    const card = engineCard(container, "codex");
    expect(statusLine(card)).toBe("Update available 0.163.0 to 0.166.0");
    expect(chips(card)).toEqual(["How to update"]);
    // The computer's switch names only what it can keep current.
    const input = automaticSwitch(container)!;
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe(
      "When a new version of Claude Code comes out, Opensteer waits a day, then updates it while no agent is working.",
    );

    const how = button(card, "How to update")!;
    const panel = document.getElementById(how.getAttribute("aria-controls")!)!;
    expect(how.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);
    await act(async () => how.click());
    expect(how.getAttribute("aria-expanded")).toBe("true");
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector("strong")?.textContent).toBe(
      "Installed with Homebrew. To update it, run",
    );
    expect(panel.querySelector("code")?.textContent).toBe("brew upgrade codex");
  });

  it("explains a blocked copy and clears the message after a successful retry", async () => {
    const manualCommand = "brew upgrade codex";
    const { container } = await mount(
      withInstallation("codex", { manualCommand, update: "manual" }),
    );
    const card = engineCard(container, "codex");
    await act(async () => button(card, "How to update")?.click());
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
    const card = engineCard(container, "codex");
    expect(card.querySelectorAll(".settings-engine__hint")).toHaveLength(1);
    expect(card.querySelector(".settings-engine__hint")?.textContent).toBe(hint);
    expect(card.textContent?.split(hint)).toHaveLength(2);
  });
});
