// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import {
  threadPlacementOptions,
  type ThreadPlacementOption,
  type EnvironmentSummary,
  type HarnessSummary,
} from "@opensteer/client/host";
import {
  HarnessModelDescriptorSchema,
  type HarnessObservedUsageWindow,
  type HostApiCommandOutput,
} from "@opensteer/protocol";
import { ShellContext } from "../../app-shell.js";
import { AiEngineSettings, DefaultModelSettings, ModelAccessSettings } from "./ai-engines.js";
import { ExtraModels } from "./ai-account-models.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const onAddAccount = vi.fn();
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function mount(personalLinux = false) {
  const client = new MockHostClient();
  clients.push(client);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onAuthenticate = vi.fn();
  const onError = vi.fn();
  const render = async (
    transform?: (placement: ThreadPlacementOption) => ThreadPlacementOption,
    locations?: readonly EnvironmentSummary[],
    accounts?: readonly HarnessSummary[],
  ) => {
    const snapshot = client.getSnapshot();
    const environments = (locations ?? snapshot.environments).map((environment) => ({
      ...environment,
      harnessDrivers: environment.harnessDrivers.map((driver) =>
        driver.readiness === "unavailable"
          ? driver
          : {
              ...driver,
              sources: driver.sources.filter((source) => source.kind === "first-party"),
            },
      ),
    }));
    const placements = threadPlacementOptions(environments, snapshot.harnesses);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ShellContext value={{ hostClient: client, snapshot } as unknown as ShellContext}>
            <AiEngineSettings
              client={client}
              company={snapshot.company ?? null}
              environments={environments}
              harnesses={accounts ?? snapshot.harnesses}
              onAddAccount={onAddAccount}
              onAuthenticate={onAuthenticate}
              onError={onError}
              placements={transform ? placements.map(transform) : placements}
            />
          </ShellContext>
        </MemoryRouter>,
      );
    });
  };
  if (personalLinux) {
    const { environments } = client.getSnapshot();
    const main = environments.find(({ kind }) => kind === "main")!;
    const laptop = environments.find(({ kind }) => kind === "local")!;
    await render(undefined, [laptop, { ...main, managedWorkspace: true, name: "Cloud Computer" }]);
  } else await render();
  return { client, container, onAuthenticate, onError, render };
}

/** Chooses an engine, or a model server, from the page's one Add account. */
async function addAccount(container: HTMLElement, to: string) {
  const add = [...container.querySelectorAll<HTMLButtonElement>(".ai-bar button")].find(
    ({ textContent }) => textContent === "Add account",
  );
  if (!add) throw new Error("Add account is missing");
  await act(async () => add.click());
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    ({ textContent }) => textContent === to,
  );
  if (!item) throw new Error(`${to} is not offered`);
  await act(async () => item.click());
}

/** The line of the account with this name. */
function accountRow(container: HTMLElement, name: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>(".ai-row")].find(
    (candidate) => candidate.querySelector(".ai-row__name")?.textContent === name,
  );
  if (!row) throw new Error(`${name} is not listed`);
  return row;
}

async function openAccount(container: HTMLElement, name: string) {
  await act(async () =>
    accountRow(container, name).querySelector<HTMLButtonElement>(".ai-row__open")!.click(),
  );
}

async function backToList(container: HTMLElement) {
  await act(async () => container.querySelector<HTMLButtonElement>(".ai-back")!.click());
}

it("dates models kept through a failed check by when they were read, not checked", async () => {
  const { client, container, render } = await mount();
  const now = new Date().toISOString();
  const environments = client.getSnapshot().environments.map((environment) => ({
    ...environment,
    harnessCatalogs: environment.harnessCatalogs.map((catalog) =>
      catalog.status === "ready"
        ? {
            ...catalog,
            capturedAt: now,
            lastReadyAt: new Date(Date.now() - 15 * 60_000).toISOString(),
            retained: true,
          }
        : { ...catalog, capturedAt: now },
    ),
  }));
  await render(undefined, environments);
  expect(container.querySelector(".ai-bar__checked")?.textContent).toBe(
    "Saved models · from 15m ago",
  );
});

it("offers only what the Home still does with an account the company rules out", async () => {
  const { client, container, render } = await mount();
  const name = "demo@opensteer.test";
  // New work starts on it, until the company allows none there.
  expect(accountRow(container, name).textContent).toContain("Default");
  client.mockCompany("limited");
  await render();
  expect(accountRow(container, name).textContent).toContain("Not allowed by Acme.");
  expect(accountRow(container, name).textContent).not.toContain("Default");
  await openAccount(container, name);
  expect(container.querySelector(".ai-detail")!.textContent).not.toContain("Default");
  const page = container.querySelector<HTMLElement>(".ai-detail")!;
  expect(page.textContent).toContain("Not allowed by Acme.");
  expect(page.querySelector('[role="switch"]')).toBeNull();
  await act(async () =>
    page.querySelector<HTMLButtonElement>('[aria-label^="More actions for"]')!.click(),
  );
  const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
  expect(items).toEqual(["Rename", "Change color", "Sign out", "Remove account"]);
});

it("says at Add account that the company takes none, and offers no other way in", async () => {
  const { client, container, render } = await mount();
  const buttons = (label: RegExp) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].filter((button) =>
      label.test(button.getAttribute("aria-label") ?? button.textContent ?? ""),
    );
  // With no Codex account here, Codex waits for one.
  const noCodex = () =>
    client.getSnapshot().harnesses.filter(({ driverKind }) => driverKind !== "codex");
  await render(undefined, undefined, noCodex());
  expect(buttons(/^Sign in to Codex$/u)).toHaveLength(1);
  client.mockCompany("limited");
  await render(undefined, undefined, noCodex());
  const [add] = buttons(/^Add account$/u);
  expect(add!.disabled).toBe(true);
  expect(document.getElementById(add!.getAttribute("aria-describedby")!)?.textContent).toBe(
    "Not allowed by Acme.",
  );
  const ways = buttons(/^(?:Sign in|Install|Connect)/u);
  expect(ways.filter(({ disabled }) => !disabled)).toEqual([]);
});

describe("adding an account", () => {
  it("opens account setup on personal Linux when a laptop appears first", async () => {
    const { client, container } = await mount(true);
    const main = client.getSnapshot().environments.find(({ kind }) => kind === "main")!;
    await addAccount(container, "Codex");
    expect(onAddAccount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ environmentId: main.id }),
      }),
    );
    onAddAccount.mockClear();
  });
  it("hands one press to the sign-in dialog, named with the next free name", async () => {
    const { container } = await mount();
    await addAccount(container, "Codex");
    expect(onAddAccount).toHaveBeenCalledTimes(1);
    expect(onAddAccount.mock.calls[0]![0]).toMatchObject({
      request: {
        driverKind: "codex",
        name: "Codex 3",
        stateKind: "isolated",
        type: "harness.create",
      },
      title: "Add Codex account",
    });
  });
});

describe("a model server account", () => {
  type Catalog = EnvironmentSummary["harnessCatalogs"][number];

  async function mountServer(catalogFor: (current: Catalog) => Catalog) {
    const client = new MockHostClient();
    clients.push(client);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const server = client
      .getSnapshot()
      .harnesses.find(({ sourceId }) => sourceId === "openai-compatible");
    if (!server) throw new Error("Mock compatible-endpoint account missing");
    const onAuthenticate = vi.fn();
    const onError = vi.fn();
    /**
     * Renders the page as a later bootstrap would, with this account's catalog,
     * revision and saved limits — and, for an account added since, its catalog.
     */
    const render = async (
      next: (current: Catalog) => Catalog,
      {
        connected = true,
        created,
        modelSettings,
        runtimeRevision = server.runtimeRevision,
      }: {
        readonly connected?: boolean;
        readonly created?: Catalog;
        readonly modelSettings?: HarnessSummary["modelSettings"];
        readonly runtimeRevision?: number;
      } = {},
    ) => {
      const snapshot = client.getSnapshot();
      const environments = snapshot.environments.map((environment) => ({
        ...environment,
        connected,
        harnessCatalogs: [
          ...environment.harnessCatalogs
            .filter((catalog) => catalog.harnessInstanceId !== created?.harnessInstanceId)
            .map((catalog) => (catalog.harnessInstanceId === server.id ? next(catalog) : catalog)),
          ...(created && environment.id === server.environmentId ? [created] : []),
        ],
        harnessDrivers: environment.harnessDrivers.map((driver) =>
          driver.readiness === "unavailable"
            ? driver
            : {
                ...driver,
                sources: driver.sources.map((source) =>
                  source.sourceId === "openai-compatible"
                    ? { ...source, modelSettings: true }
                    : source,
                ),
              },
        ),
      }));
      const harnesses = snapshot.harnesses.map((harness) =>
        harness.id === server.id ? { ...harness, modelSettings, runtimeRevision } : harness,
      );
      await act(async () =>
        root.render(
          <MemoryRouter>
            <AiEngineSettings
              client={client}
              environments={environments}
              harnesses={harnesses}
              onAddAccount={onAddAccount}
              onAuthenticate={onAuthenticate}
              onError={onError}
              placements={threadPlacementOptions(environments, harnesses)}
            />
          </MemoryRouter>,
        ),
      );
    };
    await render(catalogFor);
    await openAccount(container, server.name);
    const row = container.querySelector<HTMLElement>(".ai-detail")!;
    return { client, container, onAuthenticate, onError, render, row, server };
  }

  const needsContext = (modelId: string, nativeModelId = modelId) =>
    HarnessModelDescriptorSchema.parse({
      displayName: modelId,
      isDefault: false,
      modelId,
      nativeModelId,
      needsContextWindow: true,
      options: [],
      providerId: "custom",
      unavailableReason: "Effective context window is unknown",
    });
  const notLoaded = HarnessModelDescriptorSchema.parse({
    displayName: "phi-4",
    isDefault: false,
    modelId: "phi-4",
    options: [],
    providerId: "custom",
    unavailableReason: "Model is not loaded",
  });
  const onlyModels =
    (...models: ReturnType<typeof needsContext>[]) =>
    (catalog: Catalog): Catalog =>
      catalog.status === "ready" ? { ...catalog, models } : catalog;
  const addModels =
    (...models: ReturnType<typeof needsContext>[]) =>
    (catalog: Catalog): Catalog =>
      catalog.status === "ready" ? { ...catalog, models: [...catalog.models, ...models] } : catalog;
  const preparing = (catalog: Catalog): Catalog => ({
    connections: [],
    driverKind: catalog.driverKind,
    harnessInstanceId: catalog.harnessInstanceId,
    models: [],
    setupMethods: [],
    status: "preparing",
    detail: "Reading models",
  });
  const unreachable = (catalog: Catalog): Catalog => ({
    connections: [],
    driverKind: catalog.driverKind,
    harnessInstanceId: catalog.harnessInstanceId,
    models: [],
    setupMethods: [],
    status: "error",
    subProviders: [],
    detail: "Could not reach http://localhost:11434/v1",
  });

  function dialog(): HTMLElement {
    const match = document.querySelector<HTMLElement>('[role="dialog"]');
    if (!match) throw new Error("Models dialog closed");
    return match;
  }

  function buttonIn(scope: ParentNode, label: string): HTMLButtonElement {
    const match = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) => candidate.textContent === label,
    );
    if (!match) throw new Error(`${label} button missing`);
    return match;
  }

  const labels = (scope: ParentNode) =>
    [...scope.querySelectorAll("button")].map((candidate) => candidate.textContent);

  function withRefresh(client: MockHostClient) {
    const rpc = client.rpc;
    const refresh = vi.fn(rpc["harness.catalog.refresh"]);
    Object.defineProperty(client, "rpc", {
      value: new Proxy(rpc, {
        get: (target, key) =>
          key === "harness.catalog.refresh" ? refresh : Reflect.get(target, key),
      }),
    });
    return refresh;
  }

  it("says the server cannot be reached and offers to try again rather than a sign-in", async () => {
    const { client, onAuthenticate, row, server } = await mountServer(unreachable);
    expect(row.textContent).toContain("Could not reach http://localhost:11434/v1");
    expect(labels(row)).not.toContain("Sign in");
    const refresh = withRefresh(client);
    await act(async () => buttonIn(row, "Try again").click());
    expect(refresh).toHaveBeenCalledWith({
      environmentId: server.environmentId,
      harnessInstanceId: server.id,
    });
    expect(onAuthenticate).not.toHaveBeenCalled();
  });

  it("leads to setup whenever typing a context size would make a model usable", async () => {
    const { container, row, server } = await mountServer(onlyModels(needsContext("qwen3:8b")));
    expect(row.textContent).toContain("Tell Opensteer each model’s context size");
    // An account that already needed setup is not interrupted on render.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => buttonIn(row, "Set up models").click());
    expect(dialog().querySelector("input")).not.toBeNull();
    // Its line offers the same step.
    await backToList(container);
    expect(labels(accountRow(container, server.name))).toContain("Set up models");

    const { row: mixed } = await mountServer(addModels(needsContext("llama3.2:3b")));
    expect(mixed.textContent).not.toContain("Tell Opensteer");
    expect(labels(mixed)).toContain("Set up models");
  });

  it("leaves a model only the server can fix to the models list, without a nudge", async () => {
    const { row } = await mountServer(addModels(notLoaded));
    expect(row.querySelector(".ai-models")?.textContent).toContain("Model is not loaded");
    expect(row.textContent).not.toContain("context size");
    expect(labels(row)).not.toContain("Set up models");
    await act(async () => buttonIn(row, "Context sizes").click());
    expect(dialog().textContent).toContain("Model is not loaded");
  });

  it("is a line of its own, not one of the engine's that talks to it", async () => {
    const { container, row, server } = await mountServer((catalog) => catalog);
    expect(row.querySelector("h1")?.textContent).toBe(server.name);
    expect(row.querySelector(".ai-detail__meta")?.textContent).toMatch(
      /^Model server · .*Runs with /u,
    );
    // Its version is the engine's to say.
    expect(row.querySelector('[aria-label="Version"]')).toBeNull();
    await backToList(container);
    const line = accountRow(container, server.name);
    expect(line.closest(".ai-group")).toBeNull();
    expect(line.querySelector(".ai-row__sub")?.textContent).toMatch(/^Model server · /u);
  });

  it("shows saved sizes, without offering edits, while the server is re-read or offline", async () => {
    const { render, row } = await mountServer(onlyModels(needsContext("qwen3:8b")));
    const modelSettings = { "qwen3:8b": { contextWindow: 8_192 } };
    await render(preparing, { modelSettings });
    await act(async () => buttonIn(row, "Context sizes").click());
    expect(dialog().textContent).toContain("qwen3:8b");
    expect(dialog().textContent).toContain("8,192 tokens");
    expect(dialog().textContent).toContain("Checking the server’s models");
    expect(labels(dialog())).not.toContain("Change");
    expect(dialog().querySelector("input")).toBeNull();
    await act(async () => buttonIn(dialog(), "Done").click());
    await render(preparing, { connected: false, modelSettings });
    await act(async () => buttonIn(row, "Context sizes").click());
    expect(dialog().textContent).toMatch(/offline/i);
    expect(dialog().textContent).toContain("qwen3:8b");
  });

  describe("just added", () => {
    async function connectNewServer() {
      const scope = await mountServer((catalog) => catalog);
      await backToList(scope.container);
      const before = new Set(scope.client.getSnapshot().harnesses.map(({ id }) => id));
      // The computer found its oMLX by itself; connecting it is one click.
      await act(async () => buttonIn(scope.container, "Connect").click());
      const created = scope.client.getSnapshot().harnesses.find(({ id }) => !before.has(id));
      if (!created) throw new Error("Expected created server account");
      const catalog = (status: "ready" | "authentication-required"): Catalog =>
        status === "ready"
          ? ({
              connections: [],
              continuationIdentity: null,
              driverKind: created.driverKind,
              harnessInstanceId: created.id,
              models: [needsContext("qwen3:8b")],
              setupMethods: [],
              status: "ready",
            } as unknown as Catalog)
          : ({
              connections: [],
              detail: "127.0.0.1:11434 needs an API key",
              driverKind: created.driverKind,
              harnessInstanceId: created.id,
              models: [],
              setupMethods: [
                {
                  connectionSlot: "primary",
                  inputLabel: "API key",
                  kind: "secret-input",
                  label: "API key",
                  methodId: "api-key",
                },
              ],
              status: "authentication-required",
            } as unknown as Catalog);
      return { ...scope, catalog, created };
    }

    it("is named for the server it is, and opens its models when one needs a size", async () => {
      const { catalog, created, onAuthenticate, onError, render } = await connectNewServer();
      expect(created.name).toBe("oMLX");
      expect(created.driverKind).toBe("pi");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await render((current) => current, { created: catalog("ready") });
      expect(onError).not.toHaveBeenCalled();
      // A server that answers without a key asks for none.
      expect(onAuthenticate).not.toHaveBeenCalled();
      expect(dialog().textContent).toContain("qwen3:8b");
    });

    it("asks for a key only when the server refuses without one, then opens its models once", async () => {
      const { catalog, onAuthenticate, render } = await connectNewServer();
      await render((current) => current, { created: catalog("authentication-required") });
      expect(onAuthenticate).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await render((current) => current, { created: catalog("ready") });
      expect(dialog().textContent).toContain("qwen3:8b");
      await act(async () => buttonIn(dialog(), "Done").click());
      await render((current) => current, { created: catalog("ready") });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
  });

  describe("while a size is saved", () => {
    const qwen = HarnessModelDescriptorSchema.parse({
      displayName: "Qwen3 8B",
      isDefault: false,
      modelId: "qwen3-8b",
      nativeModelId: "qwen3:8b",
      needsContextWindow: true,
      options: [],
      providerId: "qwen",
      unavailableReason: "Effective context window is unknown",
    });
    const withQwen = (model: typeof qwen) => (catalog: Catalog) =>
      catalog.status === "ready" ? { ...catalog, models: [model] } : catalog;

    async function saveQwen(context: string) {
      const scope = await mountServer(withQwen(qwen));
      const revision = scope.server.runtimeRevision + 1;
      const dispatch = vi.spyOn(scope.client, "dispatch").mockResolvedValue({
        harness: { ...scope.server, runtimeRevision: revision },
        type: "harness.model.configure",
      } as unknown as HostApiCommandOutput);
      await act(async () => buttonIn(scope.row, "Set up models").click());
      const input = dialog().querySelector<HTMLInputElement>("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          context,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => buttonIn(dialog(), "Save").click());
      expect(dispatch).toHaveBeenCalledTimes(1);
      const modelSettings = { "qwen3:8b": { contextWindow: Number(context) } };
      return { ...scope, modelSettings, revision };
    }

    it("stays open on the models it last read while the server is re-read, then shows the result", async () => {
      const { modelSettings, render, revision } = await saveQwen("8192");
      await render(preparing, { modelSettings, runtimeRevision: revision });
      expect(dialog().textContent).toContain("Qwen3 8B");
      expect(dialog().textContent).toContain("8,192 tokens");
      expect(labels(dialog())).not.toContain("Change");

      const { unavailableReason: _reason, needsContextWindow: _needs, ...configured } = qwen;
      await render(withQwen({ ...configured, contextWindow: 8_192 }), {
        modelSettings,
        runtimeRevision: revision,
      });
      expect(dialog().querySelector("input")).toBeNull();
      expect(dialog().textContent).toContain("8,192 tokens");
      expect(labels(dialog())).toContain("Change");
    });

    it("keeps the saved size and offers to try again when the server can’t be re-read", async () => {
      const { client, modelSettings, render, revision, server } = await saveQwen("8192");
      await render(unreachable, { modelSettings, runtimeRevision: revision });
      expect(dialog().textContent).toContain("Could not reach http://localhost:11434/v1");
      expect(dialog().textContent).toContain("8,192 tokens");
      const refresh = withRefresh(client);
      await act(async () => buttonIn(dialog(), "Try again").click());
      expect(refresh).toHaveBeenCalledWith({
        environmentId: server.environmentId,
        harnessInstanceId: server.id,
      });
    });

    it("says the computer is offline rather than closing when it disconnects", async () => {
      const { modelSettings, render, revision } = await saveQwen("8192");
      await render(preparing, { connected: false, modelSettings, runtimeRevision: revision });
      expect(dialog().textContent).toMatch(/offline/i);
      expect(dialog().textContent).toContain("8,192 tokens");
    });
  });
});

describe("an account's own settings", () => {
  type Snapshot = ReturnType<MockHostClient["getSnapshot"]>;
  type ReadyCatalog = Extract<
    EnvironmentSummary["harnessCatalogs"][number],
    { readonly status: "ready" }
  >;

  async function mountAccounts({
    catalog = (value) => value,
    harness = (value) => value,
    opened = true,
  }: {
    readonly catalog?: (catalog: ReadyCatalog) => ReadyCatalog;
    readonly harness?: (harness: HarnessSummary) => HarnessSummary;
    /** Whether the account is opened first. */
    readonly opened?: boolean;
  } = {}) {
    const client = new MockHostClient();
    clients.push(client);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const onAuthenticate = vi.fn();
    const onError = vi.fn();
    const snapshot = client.getSnapshot();
    const main = snapshot.environments[0]!;
    const codex = snapshot.harnesses.find(
      ({ driverKind, environmentId }) => driverKind === "codex" && environmentId === main.id,
    )!;
    const environments = [
      {
        ...main,
        harnessCatalogs: main.harnessCatalogs.map((entry) =>
          entry.harnessInstanceId === codex.id && entry.status === "ready" ? catalog(entry) : entry,
        ),
      },
    ];
    const harnesses = snapshot.harnesses.map((entry) =>
      entry.id === codex.id ? harness(entry) : entry,
    );
    const render = (preferences: Snapshot["executionPreferences"] = {} as never) =>
      act(async () =>
        root.render(
          <MemoryRouter>
            <AiEngineSettings
              client={client}
              environments={environments}
              harnesses={harnesses}
              onAddAccount={onAddAccount}
              onAuthenticate={onAuthenticate}
              onError={onError}
              placements={threadPlacementOptions(environments, harnesses)}
              preferences={{ ...snapshot.executionPreferences, ...preferences }}
            />
          </MemoryRouter>,
        ),
      );
    await render();
    const open = () =>
      act(async () => container.querySelector<HTMLButtonElement>(".ai-row__open")!.click());
    if (opened) await open();
    const row = container.querySelector<HTMLElement>(opened ? ".ai-detail" : ".ai-row")!;
    const labelled = (label: string) =>
      row.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    /** What the account's menu holds, once it is open. */
    const menu = async () => {
      await act(async () =>
        row.querySelector<HTMLButtonElement>('[aria-label^="More actions for"]')!.click(),
      );
      const panel = document.querySelector<HTMLElement>('[role="menu"]')!;
      return {
        items: [...panel.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent),
        press: (label: string) =>
          act(async () =>
            [...panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
              .find(({ textContent }) => textContent === label)!
              .click(),
          ),
      };
    };
    return { client, codex, container, labelled, menu, onAuthenticate, onError, open, render, row };
  }

  it("says who the account is once, and opens on its version before its models", async () => {
    const { container, open, row } = await mountAccounts({ opened: false });
    const line = row.querySelector<HTMLButtonElement>(".ai-row__open")!;
    const name = row.querySelector(".ai-row__name")!.textContent!;
    expect(container.querySelector(".ai-detail")).toBeNull();
    await open();
    // The account takes the page's place, and reading starts at the way back.
    expect(container.querySelector(".ai-list, .ai-bar")).toBeNull();
    const page = container.querySelector(".ai-detail")!;
    expect(document.activeElement).toBe(page.querySelector(".ai-back"));
    expect(page.querySelector("h1")?.textContent).toBe(name);
    expect(page.textContent?.split(name)).toHaveLength(2);
    expect(page.querySelector(".ai-detail__meta")?.textContent).toMatch(/^Codex · .+ · /u);
    const version = page.querySelector('[aria-label="Version"]')!;
    const models = page.querySelector(".ai-models")!;
    expect(version.compareDocumentPosition(models) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await backToList(container);
    expect(container.querySelector(".ai-detail")).toBeNull();
    expect(document.activeElement?.id).toBe(line.id);
  });

  const withUsage =
    (windows: HarnessObservedUsageWindow[], limitReached = false) =>
    (value: ReadyCatalog): ReadyCatalog => ({
      ...value,
      connections: value.connections.map((connection) => ({
        ...connection,
        usage: { limitReached, observedAt: new Date().toISOString(), windows },
      })),
    });

  it("shows the limit closest to running out on the line, and every limit once open", async () => {
    const resetsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1_000).toISOString();
    const usage = withUsage([
      { label: "5h", usedPercent: 12, resetsAt },
      { label: "weekly", usedPercent: 81, resetsAt },
    ]);
    const { container, open, row } = await mountAccounts({ catalog: usage, opened: false });
    expect(row.querySelector(".ai-row__usage")?.textContent).toBe("81% used");
    await open();
    expect([...container.querySelectorAll("dt")].map(({ textContent }) => textContent)).toEqual([
      "5h",
      "Weekly",
    ]);
    expect(container.querySelector("dl")?.textContent).toContain("12% used · resets ");
  });

  it("drops each expired window from the account line while Settings stays open", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-22T12:00:00Z") });
    const catalog = withUsage(
      [
        { label: "weekly", usedPercent: 31, resetsAt: "2026-12-22T12:00:10Z" },
        { label: "5h", usedPercent: 100, resetsAt: "2026-12-22T12:00:03Z" },
      ],
      true,
    );
    const { row } = await mountAccounts({ catalog, opened: false });
    await act(async () => vi.advanceTimersByTimeAsync(2_999));
    expect(row.textContent).toContain("Limit reached");
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(row.textContent).not.toContain("Limit reached");
    expect(row.querySelector(".ai-row__usage")?.textContent).toBe("31% used");
    await act(async () => vi.advanceTimersByTimeAsync(7_000));
    expect(row.querySelector(".ai-row__usage")).toBeNull();
  });

  it.each(["visibilitychange", "focus", "pageshow"])(
    "keeps only unexpired usage when returning to the open account on %s",
    async (event) => {
      vi.useFakeTimers({ now: new Date("2026-12-22T12:00:00Z") });
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const catalog = withUsage([
        { label: "5h", usedPercent: 92, resetsAt: "2026-12-22T13:00:00Z" },
        { label: "weekly", usedPercent: 28, resetsAt: null },
      ]);
      const { row } = await mountAccounts({ catalog });
      expect(row.querySelector("dl")?.textContent).toContain("92% used");
      if (event === "visibilitychange") {
        visibility.mockReturnValue("hidden");
        await act(async () => void document.dispatchEvent(new Event(event)));
      }
      // Wall time advanced while the page's timers were suspended.
      vi.setSystemTime(new Date("2026-12-22T14:00:00Z"));
      visibility.mockReturnValue("visible");
      const target = event === "visibilitychange" ? document : window;
      await act(async () => void target.dispatchEvent(new Event(event)));
      expect([...row.querySelectorAll("dt")].map(({ textContent }) => textContent)).toEqual([
        "Weekly",
      ]);
      expect(row.querySelector("dd")?.textContent).toBe("28% used");
    },
  );

  it("keeps the rare changes in one menu, and never the color or a sign-out on the page", async () => {
    const { menu, row } = await mountAccounts();
    expect(row.querySelector(".accent-swatches")).toBeNull();
    expect(row.textContent).not.toContain("Sign out");
    const { items } = await menu();
    expect(items).toEqual([
      "Sign in again",
      "Refresh models",
      "Rename",
      "Change color",
      "Sign out",
      "Remove account",
    ]);
  });

  const withSetup = (value: ReadyCatalog): ReadyCatalog => ({
    ...value,
    setupMethods: [
      { connectionSlot: "primary", kind: "browser-code", label: "ChatGPT", methodId: "plan" },
    ] as never,
  });

  it("signs a working account in again, first in its menu", async () => {
    const { menu, onAuthenticate, row } = await mountAccounts({ catalog: withSetup });
    expect(row.querySelector(".ai-strip--amber")).toBeNull();
    const opened = await menu();
    expect(opened.items[0]).toBe("Sign in again");
    await opened.press("Sign in again");
    expect(onAuthenticate).toHaveBeenCalledOnce();
  });

  it("asks before a sign-out that reaches the engine's own CLI", async () => {
    const { client, codex, menu, row } = await mountAccounts();
    const dispatch = vi.spyOn(client, "dispatch");
    await (await menu()).press("Sign out");
    const confirm = row.querySelector<HTMLElement>(".ai-strip--confirm")!;
    expect(confirm.textContent).toContain("This signs the Codex CLI on");
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () =>
      [...confirm.querySelectorAll("button")]
        .find(({ textContent }) => textContent === "Sign out")!
        .click(),
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        harnessInstanceId: codex.id,
        type: "harness.authentication.logout",
      }),
    );
  });

  it("renames an account in place", async () => {
    const { client, codex, menu, row } = await mountAccounts();
    const dispatch = vi.spyOn(client, "dispatch");
    await (await menu()).press("Rename");
    const input = row.querySelector<HTMLInputElement>('[aria-label="Account name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Work",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.form!.requestSubmit());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        harnessInstanceId: codex.id,
        name: "Work",
        type: "harness.rename",
      }),
    );
  });

  it("turns an account off, and an off one on, with the switch at its head", async () => {
    const enabled = (scope: HTMLElement) =>
      scope.querySelector<HTMLInputElement>('.ai-detail__head input[role="switch"]')!;
    const on = await mountAccounts();
    const turnedOff = vi.spyOn(on.client, "dispatch");
    expect(enabled(on.row).checked).toBe(true);
    await act(async () => enabled(on.row).click());
    expect(turnedOff).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false, type: "harness.enabled.set" }),
    );

    const off = await mountAccounts({
      harness: (entry) => ({ ...entry, enabled: false }),
      opened: false,
    });
    expect(off.row.querySelector(".ai-status")?.textContent).toBe("Off");
    await off.open();
    const page = off.container.querySelector<HTMLElement>(".ai-detail")!;
    expect(page.textContent).toContain("Turned off.");
    const dispatch = vi.spyOn(off.client, "dispatch");
    expect(enabled(page).checked).toBe(false);
    await act(async () => enabled(page).click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, type: "harness.enabled.set" }),
    );
  });

  it("colors an account in a press, and clears it with another", async () => {
    const violet = () =>
      document.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-label="Violet"]')!;
    const plain = await mountAccounts();
    const dispatch = vi.spyOn(plain.client, "dispatch");
    // The menu opens the same colors as the dot at the account's mark.
    await (await plain.menu()).press("Change color");
    expect(violet().getAttribute("aria-checked")).toBe("false");
    await act(async () => violet().click());
    expect(violet()).toBeNull();
    expect(dispatch).toHaveBeenCalledWith({
      accentColor: "violet",
      environmentId: plain.codex.environmentId,
      harnessInstanceId: plain.codex.id,
      idempotencyKey: expect.any(String),
      name: plain.codex.name,
      type: "harness.rename",
    });

    const colored = await mountAccounts({
      harness: (entry) => ({ ...entry, accentColor: "violet" }),
      opened: false,
    });
    // The list tells the account apart by the same color.
    expect(colored.row.querySelector('.accent-dot[data-accent="violet"]')).not.toBeNull();
    await colored.open();
    const cleared = vi.spyOn(colored.client, "dispatch");
    const dot = colored.container.querySelector<HTMLButtonElement>('[aria-label="Change color"]')!;
    expect(dot.dataset.accent).toBe("violet");
    await act(async () => dot.click());
    expect(violet().getAttribute("aria-checked")).toBe("true");
    await act(async () => violet().click());
    expect(cleared).toHaveBeenCalledWith(expect.objectContaining({ accentColor: null }));
  });

  it("marks a favorite and hides a model at once, and saves which model it was", async () => {
    const { client, labelled, render } = await mountAccounts();
    const saved = vi
      .spyOn(client, "rememberExecution")
      .mockResolvedValue(client.getSnapshot().executionPreferences);
    const star = () => labelled("Favorite GPT-5.6-Sol");
    const eye = () => labelled("Hide GPT-5.6-Terra");
    expect([star().ariaPressed ?? star().getAttribute("aria-pressed")]).toEqual(["false"]);

    await act(async () => star().click());
    expect(star().getAttribute("aria-pressed")).toBe("true");
    const favorite = saved.mock.calls[0]![0].favorite!;
    expect(favorite).toMatchObject({ pinned: true });

    await act(async () => eye().click());
    expect(eye().getAttribute("aria-pressed")).toBe("true");
    // The second press does not undo the first while both are on their way.
    expect(star().getAttribute("aria-pressed")).toBe("true");
    const hidden = saved.mock.calls[1]![0].hiddenModel!;
    expect(hidden).toMatchObject({ hidden: true });

    // What the Home kept reads back as the same two marks, and each can be undone.
    await render({ favorites: [favorite.entry], hiddenModels: [hidden.entry] } as never);
    expect(star().getAttribute("aria-pressed")).toBe("true");
    expect(eye().getAttribute("aria-pressed")).toBe("true");
    await act(async () => eye().click());
    expect(saved.mock.calls[2]![0].hiddenModel).toMatchObject({ hidden: false });
  });

  it("takes a mark back, and says so, when it could not be saved", async () => {
    const { client, labelled, onError } = await mountAccounts();
    vi.spyOn(client, "rememberExecution").mockRejectedValue(new Error("The Home is offline."));
    await act(async () => labelled("Favorite GPT-5.6-Sol").click());
    expect(labelled("Favorite GPT-5.6-Sol").getAttribute("aria-pressed")).toBe("false");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  const model = (name: string, extra: object = {}) =>
    HarnessModelDescriptorSchema.parse({
      displayName: name,
      isDefault: false,
      modelId: name.toLowerCase().replaceAll(" ", "-"),
      options: [],
      providerId: "openai",
      ...extra,
    });
  const names = (container: HTMLElement) =>
    [...container.querySelectorAll(".ai-model__name")].map((node) => node.textContent);

  it("searches a long list, and keeps superseded models to its end", async () => {
    const { container } = await mountAccounts({
      catalog: (value) => ({
        ...value,
        models: [
          model("Old One", { isLegacy: true }),
          ...Array.from({ length: 11 }, (_, index) => model(`Model ${index + 1}`)),
        ],
      }),
    });
    expect(names(container)).toHaveLength(10);
    expect(names(container)).not.toContain("Old One");
    const more = container.querySelector<HTMLButtonElement>(".ai-models__more")!;
    expect(more.textContent).toBe("Show all 12");
    await act(async () => more.click());
    expect(names(container).at(-1)).toBe("Old One");
    expect([...container.querySelectorAll(".ai-models .ai-pill")].at(-1)?.textContent).toBe(
      "Legacy",
    );

    const search = container.querySelector<HTMLInputElement>('[aria-label="Filter models"]')!;
    const type = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          search,
          value,
        );
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("old");
    expect(names(container)).toEqual(["Old One"]);
    await type("zzzz");
    expect(container.querySelector(".ai-models")?.textContent).toContain("No models match “zzzz”.");
  });

  it("marks a model released this week as new", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { container } = await mountAccounts({
      catalog: (value) => ({
        ...value,
        models: [
          model("Fresh", { releasedAt: today }),
          model("Settled", { releasedAt: "2025-01-01" }),
        ],
      }),
    });
    expect([...container.querySelectorAll(".ai-model")].map((row) => row.textContent)).toEqual([
      "FreshNew",
      "Settled",
    ]);
  });

  it("says which models wait on a newer engine, with the update beside it", async () => {
    const { client, container } = await mountAccounts({
      catalog: (value) => ({
        ...value,
        updateRequiredModels: [
          { displayName: "GPT-6", minVersion: "0.166.0", modelId: "gpt-6" } as never,
        ],
      }),
    });
    const version = container.querySelector('[aria-label="Version"]')!;
    expect(version.textContent).toContain("GPT-6 needs Codex 0.166.0 or later.");
    const dispatch = vi.spyOn(client, "dispatch");
    vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    await act(async () => version.querySelector("button")!.click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      driverKind: "codex",
      type: "harness.update",
    });
  });

  it("signs a refused account in again, from its line and above its models", async () => {
    const { container, onAuthenticate, open, row } = await mountAccounts({
      catalog: withSetup,
      harness: (entry) => ({ ...entry, reportedSignedOut: true }),
      opened: false,
    });
    expect(row.querySelector(".ai-row__sub--warn")?.textContent).toMatch(/^Sign-in expired/u);
    const again = (scope: ParentNode) =>
      [...scope.querySelectorAll("button")].find(
        ({ textContent }) => textContent === "Sign in again",
      )!;
    await act(async () => again(row).click());
    expect(onAuthenticate).toHaveBeenCalledOnce();
    // Pressing the button is not opening the account.
    expect(container.querySelector(".ai-detail")).toBeNull();

    await open();
    const strip = container.querySelector(".ai-strip--amber")!;
    expect(strip.textContent).toContain("Sign-in expired");
    expect(
      strip.compareDocumentPosition(container.querySelector(".ai-models")!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await act(async () => again(strip).click());
    expect(onAuthenticate).toHaveBeenCalledTimes(2);
  });

  it("asks before removing an account, and says what goes with it", async () => {
    const { client, codex, container, menu } = await mountAccounts();
    const dispatch = vi.spyOn(client, "dispatch");
    await (await menu()).press("Remove account");
    const confirm = container.querySelector<HTMLElement>(".ai-strip--confirm")!;
    expect(confirm.textContent).toContain("The Codex CLI there stays signed in.");
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () =>
      [...confirm.querySelectorAll("button")]
        .find(({ textContent }) => textContent === "Remove")!
        .click(),
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ harnessInstanceId: codex.id, type: "harness.delete" }),
    );
    // Nothing is left to show of it, so the list is back.
    expect(container.querySelector(".ai-detail")).toBeNull();
  });

  it("targets the unoccupied connection slot on Add connection and keeps per-slot Sign out on multi-slot accounts", async () => {
    const multiSlotCatalog = (entry: ReadyCatalog): ReadyCatalog => ({
      ...entry,
      connections: [
        {
          accountLabel: "first@example.test",
          connectionSlot: "primary",
          label: "Primary",
          logoutSupported: true,
          status: "connected",
        },
        {
          accountLabel: "second@example.test",
          connectionSlot: "secondary",
          label: "Secondary",
          logoutSupported: true,
          status: "connected",
        },
      ],
      setupMethods: [
        {
          connectionSlot: "primary",
          kind: "browser-code",
          label: "Primary",
          methodId: "method-primary",
        },
        {
          connectionSlot: "secondary",
          kind: "browser-code",
          label: "Secondary",
          methodId: "method-secondary",
        },
        {
          connectionSlot: "tertiary",
          inputLabel: "API key",
          kind: "secret-input",
          label: "Tertiary",
          methodId: "method-tertiary",
        },
      ],
    });
    const healthy = await mountAccounts({ catalog: multiSlotCatalog });
    await (await healthy.menu()).press("Add connection");
    expect(healthy.onAuthenticate).toHaveBeenCalledWith(expect.anything(), {
      methodId: "method-tertiary",
    });

    // Multi-slot accounts keep per-slot Sign out controls visible even when a status strip is shown.
    const expired = await mountAccounts({
      catalog: multiSlotCatalog,
      harness: (entry) => ({ ...entry, reportedSignedOut: true }),
    });
    const signOutButtons = [
      ...expired.container.querySelectorAll<HTMLButtonElement>("button"),
    ].filter(({ textContent }) => textContent === "Sign out");
    expect(signOutButtons).toHaveLength(2);
  });

  it("bounds broad model search results on large catalogs and lets the person show all matches", async () => {
    const manyModels = Array.from({ length: 120 }, (_, index) =>
      HarnessModelDescriptorSchema.parse({
        displayName: `Model Alpha ${index + 1}`,
        isDefault: index === 0,
        modelId: `alpha-${index + 1}`,
        options: [],
        providerId: "openai",
      }),
    );
    const { container } = await mountAccounts({
      catalog: (entry) => ({ ...entry, models: manyModels }),
    });
    const filter = container.querySelector<HTMLInputElement>('[aria-label="Filter models"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        filter,
        "alpha",
      );
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelectorAll(".ai-model")).toHaveLength(50);
    const more = container.querySelector<HTMLButtonElement>(".ai-models__more")!;
    expect(more.textContent).toBe("Show all 120");
    await act(async () => more.click());
    expect(container.querySelectorAll(".ai-model")).toHaveLength(120);
  });

  it("puts CLI-only unsigned accounts under Needs sign-in rather than Connected", async () => {
    const client = new MockHostClient();
    clients.push(client);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const snapshot = client.getSnapshot();
    const main = snapshot.environments[0]!;
    const codex = snapshot.harnesses.find(
      ({ driverKind, environmentId }) => driverKind === "codex" && environmentId === main.id,
    )!;
    const environments = [
      {
        ...main,
        harnessCatalogs: main.harnessCatalogs.map((entry) =>
          entry.harnessInstanceId === codex.id
            ? {
                connections: [],
                detail: "Sign in to continue.",
                driverKind: entry.driverKind,
                harnessInstanceId: entry.harnessInstanceId,
                models: [],
                setupMethods: [],
                status: "authentication-required" as const,
                subProviders: [],
              }
            : entry,
        ),
      },
    ];
    await act(async () =>
      root.render(
        <MemoryRouter>
          <AiEngineSettings
            client={client}
            environments={environments}
            harnesses={snapshot.harnesses}
            onAddAccount={onAddAccount}
            onAuthenticate={vi.fn()}
            onError={vi.fn()}
            placements={threadPlacementOptions(environments, snapshot.harnesses)}
            preferences={snapshot.executionPreferences}
          />
        </MemoryRouter>,
      ),
    );
    const connected = container.querySelector('section[aria-labelledby="ai-connected"]');
    const needsSignIn = container.querySelector('section[aria-labelledby="ai-needs-sign-in"]')!;
    expect(connected?.querySelector(`[id="ai-row-${codex.id}"]`)).toBeNull();
    expect(needsSignIn.querySelector(`[id="ai-row-${codex.id}"]`)).not.toBeNull();
  });
});

it("saves one provider or one model, and can restore unrestricted selection", async () => {
  const client = new MockHostClient();
  clients.push(client);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  const render = () => act(async () => root.render(<ModelAccessSettings client={client} />));
  const click = async (label: string) =>
    act(async () =>
      [...node.querySelectorAll("button")].find((b) => b.textContent === label)!.click(),
    );
  await render();
  await click("Choose");
  const select = node.querySelector("select")!;
  const entry = [...select.options].find((o) => o.textContent?.includes(" / "))!;
  await act(async () => {
    select.value = entry.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Save");
  expect(client.getSnapshot().executionPreferences.allowedModels).toEqual([
    expect.objectContaining({ modelId: expect.any(String), providerId: expect.any(String) }),
  ]);
  await render();
  await click("Edit");
  await click("Allow all");
  expect(client.getSnapshot().executionPreferences.allowedModels).toBeUndefined();
});

it("sets the model new tasks start on, and goes back to the last one used", async () => {
  const client = new MockHostClient();
  clients.push(client);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () => root.render(<DefaultModelSettings client={client} />));
  const select = () => node.querySelector("select")!;
  const choose = (value: string) =>
    act(async () => {
      select().value = value;
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
  expect(select().selectedOptions[0]?.textContent).toBe("Last used");
  const { value } = select().options[1]!;
  await choose(value);
  const { defaultModel } = client.getSnapshot().executionPreferences;
  expect(`${defaultModel?.driverKind}/${defaultModel?.modelSelection.providerId}`).toBe(
    value.split("/").slice(0, 2).join("/"),
  );
  expect(select().value).toBe(value);
  await choose("");
  expect(client.getSnapshot().executionPreferences.defaultModel).toBeUndefined();
});

it("adds models an account runs that its engine does not list, and takes them away", async () => {
  const client = new MockHostClient();
  clients.push(client);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  const account = () =>
    client.getSnapshot().harnesses.find(({ driverKind }) => driverKind === "codex")!;
  const listed = () =>
    client
      .getSnapshot()
      .environments.flatMap(({ harnessCatalogs }) => harnessCatalogs)
      .find(({ harnessInstanceId }) => harnessInstanceId === account().id)!
      .models.map(({ modelId }) => modelId as string);
  const before = listed();
  const save = async (text: string) => {
    await act(async () => root.render(<ExtraModels account={account()} client={client} />));
    const input = node.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => node.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
    await act(async () => root.render(<ExtraModels account={account()} client={client} />));
    expect(node.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(true);
  };
  await save(`gpt-9-sol, ${before[0]}`);
  // One the engine already lists is there once.
  expect(listed()).toEqual([...before, "gpt-9-sol"]);
  await save("");
  expect(listed()).toEqual(before);
});
