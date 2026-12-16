// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { threadPlacementOptions } from "@opensteer/client/host";
import { AiEngineSettings } from "./ai-engines.js";

/**
 * The five engines as a work location actually reports them, through the mock
 * Runner rather than a hand-built environment: what "Add account" offers for an
 * engine with many sources, what an engine with an ambient-only source offers,
 * and what an account reads like where its engine cannot run at all.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
});

async function mount(environmentId?: string) {
  const client = new MockHostClient();
  clients.push(client);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const snapshot = client.getSnapshot();
  const environments = environmentId
    ? snapshot.environments.filter((environment) => environment.id === environmentId)
    : snapshot.environments;
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AiEngineSettings
          client={client}
          environments={environments}
          harnesses={snapshot.harnesses}
          onAddAccount={vi.fn()}
          onAuthenticate={vi.fn()}
          onError={vi.fn()}
          placements={threadPlacementOptions(environments, snapshot.harnesses)}
          updatesAvailable
        />
      </MemoryRouter>,
    );
  });
  return { client, container };
}

function engineCard(container: HTMLElement, driverKind: string): HTMLElement {
  const card = container.querySelector<HTMLElement>(
    `[aria-labelledby="settings-engine-${driverKind}"]`,
  );
  if (!card) throw new Error(`No ${driverKind} card`);
  return card;
}

describe("the engines a work location reports", () => {
  it("puts accounts in catalog order before model servers", async () => {
    const { container } = await mount();

    expect(
      [...container.querySelectorAll(".settings-engine__title")].map((node) => node.textContent),
    ).toEqual(["Codex", "Claude Code", "OpenCode", "Pi", "Cursor", "Model servers"]);
  });

  it("switches the account list and available actions with the work location", async () => {
    const { container } = await mount();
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

  it("explains how a bundled engine updates without offering a CLI change", async () => {
    const { container } = await mount();
    const card = engineCard(container, "pi");
    expect(card.querySelector(".settings-engine__version")?.textContent).toMatch(/^\d+\.\d+\.\d+$/);
    expect(card.textContent).toContain("Included with Opensteer");
    expect(card.querySelector(".settings-engine__update")).toBeNull();
    expect(card.querySelector('[role="switch"]')).toBeNull();
  });

  it("shows the installed version and offers a capability-gated update", async () => {
    const { client, container } = await mount();
    const card = engineCard(container, "codex");
    expect(card.querySelector(".settings-engine__version")?.textContent).toBe("Version 0.163.0");
    expect(card.querySelector(".settings-engine__state")?.textContent).toBe("0.166.0 available");
    const update = card.querySelector<HTMLButtonElement>(".settings-engine__update");
    if (!update) throw new Error("Codex Update button missing");
    const dispatch = vi.spyOn(client, "dispatch");
    const refreshed = Promise.withResolvers<void>();
    const refresh = vi.spyOn(client, "refresh").mockReturnValue(refreshed.promise);
    await act(async () => update.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ driverKind: "codex", type: "harness.update" }),
    );
    // A plain update never names the automatic-updates switch.
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("automaticUpdates");
    expect(refresh).toHaveBeenCalledOnce();
    expect(card.querySelector(".settings-engine__state")?.textContent).toBe("Updating to 0.166.0…");
    expect(card.querySelector(".settings-engine__update")).toBeNull();
    await act(async () => refreshed.resolve());
    expect(
      card.querySelector<HTMLButtonElement>(".settings-engine__update")?.disabled,
      "The engine update never cleared its pending state",
    ).toBe(false);
  });

  it("lists every source an engine offers, each with what it talks to", async () => {
    const { container } = await mount();
    const add = engineCard(container, "opencode").querySelector<HTMLButtonElement>(
      ".settings-engine__add",
    );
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
    const { container } = await mount("env_00000000-0000-4000-8000-000000000002");
    const card = engineCard(container, "cursor");

    expect(card.textContent).toContain(
      "Cursor's CLI is not installed on this computer. Install it from https://cursor.com/install",
    );
    expect(card.querySelector(".chip--bad")?.textContent).toBe("Needs attention");
    // The engine advertises no sources at all here, which is not the same as
    // an engine that dropped the one this account names.
    expect(card.textContent).not.toContain("no longer offers");
  });

  it("offers an in-place Install button for an unavailable engine that supports automatic install", async () => {
    const client = new MockHostClient();
    clients.push(client);
    const snapshot = client.getSnapshot();
    const environment = {
      ...snapshot.environments[0]!,
      harnessDrivers: snapshot.environments[0]!.harnessDrivers.map((driver) =>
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
      ),
    };
    const dispatch = vi.spyOn(client, "dispatch").mockResolvedValue({
      install: { status: "installing" },
      type: "harness.install",
    } as never);
    const refresh = vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AiEngineSettings
            client={client}
            environments={[environment]}
            harnesses={snapshot.harnesses}
            onAddAccount={vi.fn()}
            onAuthenticate={vi.fn()}
            onError={vi.fn()}
            placements={threadPlacementOptions([environment], snapshot.harnesses)}
            updatesAvailable
          />
        </MemoryRouter>,
      );
    });
    const installButton = [...engineCard(container, "claude").querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Install",
    );
    expect(installButton).toBeDefined();
    await act(async () => installButton?.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        driverKind: "claude",
        environmentId: environment.id,
        type: "harness.install",
      }),
    );
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("replaces manual website copy with retry and command fallback when automatic install fails", async () => {
    const client = new MockHostClient();
    clients.push(client);
    const snapshot = client.getSnapshot();
    const environment = {
      ...snapshot.environments[0]!,
      harnessDrivers: snapshot.environments[0]!.harnessDrivers.map((driver) =>
        driver.driverKind === "cursor"
          ? {
              driverKind: "cursor",
              install: {
                detail: "Could not install because curl is not available on this computer.",
                manualCommand: "curl -fsSL https://cursor.com/install | bash",
                status: "failed" as const,
              },
              readiness: "unavailable" as const,
              reason:
                "Cursor's CLI is not installed on this computer. Install it from https://cursor.com/install.",
            }
          : driver,
      ),
    };
    const harnesses = snapshot.harnesses.filter((harness) => harness.driverKind !== "cursor");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AiEngineSettings
            client={client}
            environments={[environment]}
            harnesses={harnesses}
            onAddAccount={vi.fn()}
            onAuthenticate={vi.fn()}
            onError={vi.fn()}
            placements={threadPlacementOptions([environment], harnesses)}
            updatesAvailable
          />
        </MemoryRouter>,
      );
    });
    const card = engineCard(container, "cursor");
    expect(card.querySelector(".settings-engine__state")?.textContent).toBe("Install failed");
    expect(card.querySelector(".settings-engine__install")?.textContent).toBe("Retry install");
    expect(card.querySelector(".settings-engine__detail--bad")?.textContent).toBe(
      "Could not install because curl is not available on this computer.",
    );
    // The command stands whole and copyable, never folded into a sentence.
    expect(card.querySelector(".settings-engine__command code")?.textContent).toBe(
      "curl -fsSL https://cursor.com/install | bash",
    );
    expect(card.textContent).not.toContain("Install it from https://cursor.com/install");
  });
});

describe("an installed engine's version and updates", () => {
  type Environment = ReturnType<MockHostClient["getSnapshot"]>["environments"][number];
  type Installation = NonNullable<
    Extract<Environment["harnessDrivers"][number], { installation?: unknown }>["installation"]
  >;

  /** The main work location with Codex's installation as given. */
  async function mountInstallation(
    installation: Partial<Installation>,
    options: {
      readonly environment?: Partial<Environment>;
      readonly secondComputer?: boolean;
      readonly updatesAvailable?: boolean;
    } = {},
  ) {
    const client = new MockHostClient();
    clients.push(client);
    const snapshot = client.getSnapshot();
    const environment: Environment = {
      ...snapshot.environments[0]!,
      ...options.environment,
      harnessDrivers: snapshot.environments[0]!.harnessDrivers.map((driver) =>
        driver.driverKind === "codex" && "installation" in driver && driver.installation
          ? { ...driver, installation: { ...driver.installation, ...installation } }
          : driver,
      ),
    };
    const environments = [environment];
    if (options.secondComputer) {
      const other = snapshot.environments[1]!;
      environments.push({ ...other, harnessDrivers: environment.harnessDrivers });
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <AiEngineSettings
            client={client}
            environments={environments}
            harnesses={snapshot.harnesses}
            onAddAccount={vi.fn()}
            onAuthenticate={vi.fn()}
            onError={vi.fn()}
            placements={threadPlacementOptions(environments, snapshot.harnesses)}
            updatesAvailable={options.updatesAvailable ?? true}
          />
        </MemoryRouter>,
      );
    });
    const card = engineCard(container, "codex");
    return {
      card,
      container,
      client,
      toggle: () => card.querySelector<HTMLInputElement>('input[role="switch"]'),
    };
  }

  it("shows pending update progress only on the computer being updated", async () => {
    const { client, card, container } = await mountInstallation(
      { update: "available" },
      { secondComputer: true },
    );
    const location = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Work location"]',
    )!;
    const gate = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(gate.promise);
    try {
      await act(async () =>
        card.querySelector<HTMLButtonElement>(".settings-engine__update")!.click(),
      );
      expect(card.textContent).toContain("Updating to 0.166.0…");
      await act(async () => {
        location.value = client.getSnapshot().environments[1]!.id;
        location.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(engineCard(container, "codex").textContent).toContain("0.166.0 available");
    } finally {
      await act(async () => gate.resolve());
    }
  });

  it("keeps account creation and update preferences disabled during maintenance", async () => {
    const { card, toggle } = await mountInstallation({
      automaticUpdates: true,
      update: "updating",
    });
    expect(toggle()?.disabled).toBe(true);
    expect(card.querySelector<HTMLButtonElement>(".settings-engine__add")?.disabled).toBe(true);
  });

  it("offers automatic updates only where the installation advertises them", async () => {
    const { card, toggle } = await mountInstallation({ update: "current" });
    expect(toggle()).toBeNull();
    expect(card.textContent).not.toContain("Update automatically");
  });

  it("turns automatic updates on with the update command and says what they do", async () => {
    const { card, client, toggle } = await mountInstallation({
      automaticUpdates: false,
      latestVersion: "0.163.0",
      update: "current",
    });
    const input = toggle();
    if (!input) throw new Error("Automatic updates switch missing");
    expect(input.checked).toBe(false);
    expect(input.getAttribute("aria-label")).toBe("Update Codex automatically");
    const description = document.getElementById(input.getAttribute("aria-describedby")!);
    expect(description?.textContent).toBe(
      "Waits 24 hours, then updates this computer’s shared Codex CLI when Opensteer is idle.",
    );
    expect(card.querySelector(".settings-engine__state")?.textContent).toBe("Up to date");
    const dispatch = vi.spyOn(client, "dispatch");
    const refreshed = Promise.withResolvers<void>();
    vi.spyOn(client, "refresh").mockReturnValue(refreshed.promise);
    await act(async () => input.click());
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      automaticUpdates: true,
      driverKind: "codex",
      type: "harness.update",
    });
    // The switch holds the asked-for value, and waits, until the snapshot catches up.
    expect(toggle()?.checked).toBe(true);
    expect(toggle()?.disabled).toBe(true);
    await act(async () => refreshed.resolve());
  });

  it("turns automatic updates off with an explicit false", async () => {
    const { client, toggle } = await mountInstallation({
      automaticUpdates: true,
      update: "current",
    });
    expect(toggle()?.checked).toBe(true);
    const dispatch = vi.spyOn(client, "dispatch");
    vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    await act(async () => toggle()?.click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      automaticUpdates: false,
      type: "harness.update",
    });
  });

  it("shows the switch but sends nothing where updates are not allowed", async () => {
    for (const options of [
      { updatesAvailable: false },
      { environment: { harnessAuthenticationAllowed: false } },
      { environment: { connected: false } },
    ]) {
      const { card, client, toggle } = await mountInstallation(
        { automaticUpdates: true, update: "available" },
        options,
      );
      expect(toggle()?.disabled, JSON.stringify(options)).toBe(true);
      expect(card.querySelector(".settings-engine__update"), JSON.stringify(options)).toBeNull();
      const dispatch = vi.spyOn(client, "dispatch");
      await act(async () => toggle()?.click());
      expect(dispatch).not.toHaveBeenCalled();
      for (const root of roots.splice(0)) act(() => root.unmount());
      document.body.replaceChildren();
    }
  });

  it("keeps a failed update's detail beside Retry and the command to run by hand", async () => {
    const { card } = await mountInstallation({
      detail: "The updated CLI still reports 0.163.0, so the update could not be verified.",
      manualCommand: "npm install -g @openai/codex@latest",
      update: "failed",
    });
    expect(card.querySelector(".settings-engine__state")?.textContent).toBe("Update failed");
    expect(card.querySelector(".settings-engine__detail--bad")?.textContent).toBe(
      "The updated CLI still reports 0.163.0, so the update could not be verified.",
    );
    expect(card.querySelector(".settings-engine__update")?.textContent).toBe("Retry update");
    expect(card.querySelector(".settings-engine__command strong")?.textContent).toBe(
      "To update it yourself, run",
    );
    expect(card.querySelector(".settings-engine__command code")?.textContent).toBe(
      "npm install -g @openai/codex@latest",
    );
  });

  it("explains a blocked copy and clears the message after a successful retry", async () => {
    const manualCommand = "brew upgrade codex";
    const { card } = await mountInstallation({ manualCommand, update: "manual" });
    const button = card.querySelector<HTMLButtonElement>(".settings-engine__command button")!;
    const copy = vi.fn().mockRejectedValueOnce(new Error("blocked")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    try {
      await act(async () => button.click());
      expect(card.textContent).toContain("Select the text to copy it.");
      await act(async () => button.click());
      expect(copy).toHaveBeenLastCalledWith(manualCommand);
      expect(button.textContent).toBe("Copied");
      expect(card.textContent).not.toContain("Copy was blocked");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("guides a copy another tool installed, with no switch or button it would refuse", async () => {
    const { card, toggle } = await mountInstallation({
      automaticUpdates: false,
      detail: "Installed with Homebrew.",
      manualCommand: "brew upgrade codex",
      update: "manual",
    });
    expect(card.querySelector(".settings-engine__state")?.textContent).toBe("0.166.0 available");
    expect(card.querySelector(".settings-engine__update")).toBeNull();
    expect(toggle()).toBeNull();
    expect(card.querySelector(".settings-engine__command code")?.textContent).toBe(
      "brew upgrade codex",
    );
  });

  it("says once why an update matters for the models", async () => {
    const hint = "Update Codex to use the newest models.";
    const { card } = await mountInstallation({ modelUpdateHint: hint });
    expect(card.querySelectorAll(".settings-engine__hint")).toHaveLength(1);
    expect(card.querySelector(".settings-engine__hint")?.textContent).toBe(hint);
    expect(card.textContent?.split(hint)).toHaveLength(2);
  });
});
