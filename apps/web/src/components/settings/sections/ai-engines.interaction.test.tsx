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
import { HarnessModelDescriptorSchema, type HostApiCommandOutput } from "@opensteer/protocol";
import { AiEngineSettings, ModelAccessSettings } from "./ai-engines.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const onAddAccount = vi.fn();
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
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
          <AiEngineSettings
            client={client}
            environments={environments}
            harnesses={snapshot.harnesses}
            onAddAccount={onAddAccount}
            onAuthenticate={onAuthenticate}
            onError={onError}
            placements={transform ? placements.map(transform) : placements}
          />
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

function addButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Add account for Codex"]',
  );
  if (!button) throw new Error("Codex Add account button missing");
  return button;
}

/** Opens an account from the list by its name. */
async function openAccount(container: HTMLElement, name: string) {
  const item = [
    ...container.querySelectorAll<HTMLButtonElement>(".ai-rail__item:not(.ai-rail__item--head)"),
  ].find((candidate) => candidate.querySelector(".ai-rail__name")?.textContent === name);
  if (!item) throw new Error(`${name} is not listed`);
  await act(async () => item.click());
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

describe("adding an account", () => {
  it("opens account setup on personal Linux when a laptop appears first", async () => {
    const { client, container } = await mount(true);
    const main = client.getSnapshot().environments.find(({ kind }) => kind === "main")!;
    await act(async () => addButton(container).click());
    expect(onAddAccount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ environmentId: main.id }),
      }),
    );
    onAddAccount.mockClear();
  });
  it("hands one press to the sign-in dialog, named with the next free name", async () => {
    const { container } = await mount();
    await act(async () => addButton(container).click());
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
    const { row } = await mountServer(onlyModels(needsContext("qwen3:8b")));
    expect(row.querySelector(".ai-status--ok")).toBeNull();
    expect(row.textContent).toContain("Needs setup");
    // An account that already needed setup is not interrupted on render.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => buttonIn(row, "Set up models").click());
    expect(dialog().querySelector("input")).not.toBeNull();

    const { row: mixed } = await mountServer(addModels(needsContext("llama3.2:3b")));
    expect(mixed.querySelector(".ai-status--ok")).not.toBeNull();
    expect(labels(mixed)).toContain("Set up models");
  });

  it("leaves a model only the server can fix to the models list, without a nudge", async () => {
    const { row } = await mountServer(addModels(notLoaded));
    expect(row.querySelector(".ai-status--ok")).not.toBeNull();
    expect(row.querySelector(".ai-models")?.textContent).toContain("Model is not loaded");
    expect(row.textContent).not.toContain("context size");
    expect(labels(row)).not.toContain("Set up models");
    await act(async () => buttonIn(row, "Context sizes").click());
    expect(dialog().textContent).toContain("Model is not loaded");
  });

  it("names the server by its address, not by the source or sign-in every account lists", async () => {
    const { row } = await mountServer((catalog) => catalog);
    expect(row.textContent).not.toContain("Its own sign-in");
    expect(row.textContent).not.toContain("Model server ·");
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
      const before = new Set(scope.client.getSnapshot().harnesses.map(({ id }) => id));
      const servers = [
        ...scope.container.querySelectorAll<HTMLButtonElement>(".ai-rail__item--head"),
      ].find((item) => item.textContent?.startsWith("Model servers"));
      if (!servers) throw new Error("Model servers missing");
      await act(async () => servers.click());
      // The computer found its oMLX by itself; connecting it is one click.
      await act(async () => buttonIn(scope.row, "Connect").click());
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
  }: {
    readonly catalog?: (catalog: ReadyCatalog) => ReadyCatalog;
    readonly harness?: (harness: HarnessSummary) => HarnessSummary;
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
              updatesAvailable
            />
          </MemoryRouter>,
        ),
      );
    await render();
    const labelled = (label: string) =>
      container.querySelector<HTMLButtonElement>(`.ai-detail [aria-label="${label}"]`)!;
    return { client, codex, container, labelled, onAuthenticate, onError, render };
  }

  it("colors an account in a press, and clears it with another", async () => {
    const plain = await mountAccounts();
    const dispatch = vi.spyOn(plain.client, "dispatch");
    expect(plain.labelled("Violet").getAttribute("aria-pressed")).toBe("false");
    await act(async () => plain.labelled("Violet").click());
    expect(dispatch).toHaveBeenCalledWith({
      accentColor: "violet",
      environmentId: plain.codex.environmentId,
      harnessInstanceId: plain.codex.id,
      idempotencyKey: expect.any(String),
      name: plain.codex.name,
      type: "harness.rename",
    });

    const violet = await mountAccounts({
      harness: (entry) => ({ ...entry, accentColor: "violet" }),
    });
    // The list tells the account apart by the same color.
    expect(
      violet.container.querySelector('.ai-rail .accent-dot[data-accent="violet"]'),
    ).not.toBeNull();
    const cleared = vi.spyOn(violet.client, "dispatch");
    expect(violet.labelled("Violet").getAttribute("aria-pressed")).toBe("true");
    await act(async () => violet.labelled("Violet").click());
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
    expect(container.querySelector(".ai-pill")?.textContent).toBe("Legacy");

    const search = container.querySelector<HTMLInputElement>('[aria-label="Search models"]')!;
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
    const notice = container.querySelector(".ai-detail__notice")!;
    expect(notice.textContent).toContain("GPT-6 needs Codex 0.166.0 or later.");
    const dispatch = vi.spyOn(client, "dispatch");
    vi.spyOn(client, "refresh").mockResolvedValue(undefined);
    await act(async () => notice.querySelector("button")!.click());
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      driverKind: "codex",
      type: "harness.update",
    });
  });

  it("signs a refused account in again, by the way the person picks", async () => {
    const { container, onAuthenticate } = await mountAccounts({
      catalog: (value) => ({
        ...value,
        setupMethods: [
          { connectionSlot: "primary", kind: "browser-code", label: "ChatGPT", methodId: "plan" },
          {
            connectionSlot: "primary",
            inputLabel: "API key",
            kind: "secret-input",
            label: "API key",
            methodId: "key",
          },
        ] as never,
      }),
      harness: (entry) => ({ ...entry, reportedSignedOut: true }),
    });
    const press = (label: string) =>
      act(async () =>
        [...container.querySelectorAll<HTMLButtonElement>(".ai-sign-in button")]
          .find(({ textContent }) => textContent === label)!
          .click(),
      );
    expect(container.querySelector(".ai-sign-in")?.textContent).toContain(
      "Codex refused the last sign-in.",
    );
    await press("Re-authenticate");
    expect(onAuthenticate.mock.calls[0]).toHaveLength(1);
    await press("API key");
    expect(onAuthenticate.mock.calls[1]![1]).toEqual({ methodId: "key" });
  });

  it("asks before removing an account, and says what goes with it", async () => {
    const { client, codex, container, labelled } = await mountAccounts();
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => labelled(`More actions for ${codexName(container)}`).click());
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      ({ textContent }) => textContent === "Remove",
    )!;
    await act(async () => item.click());
    const confirm = container.querySelector<HTMLElement>(".ai-detail__confirm")!;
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
  });

  const codexName = (container: HTMLElement) =>
    container.querySelector("#ai-detail-title")!.textContent;
});

it("hides model restrictions when the connected Home cannot apply them", async () => {
  const client = new MockHostClient({ modelAccessAvailable: false });
  clients.push(client);
  const node = document.createElement("div");
  const root = createRoot(node);
  roots.push(root);
  await act(async () => root.render(<ModelAccessSettings client={client} />));
  expect(node.childElementCount).toBe(0);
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
