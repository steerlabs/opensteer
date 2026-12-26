import {
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  utf8ByteLength,
  type EnvironmentId,
} from "@opensteer/core";
import {
  HarnessInstanceCatalogSchema,
  maxExtraHarnessModels,
  maxHarnessModelsPerCatalog,
} from "@opensteer/protocol";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import { createHttpHostApiClient } from "@opensteer/client/host-api";
import { beginCommandAttempt, settleCommandAttempt } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";

/** Every page of one complete read, as the client reads it. */
async function readWhole({ api }: Pick<PrivateMachineHost, "api">, kind: PersonalResourceKind) {
  let cursor: string | undefined;
  let bytes = 0;
  const pages = [];
  for (;;) {
    const page = await api["resources.detail.get"]({ kind, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error(page.error.message);
    bytes += utf8ByteLength(JSON.stringify(page.data.data));
    pages.push(page.data.data);
    if (!page.data.next) return { bytes, pages };
    cursor = page.data.next;
  }
}

async function withHost(run: (host: PrivateMachineHost) => Promise<void>) {
  const database = await cloneTestDatabase("host");
  let host: PrivateMachineHost | undefined;
  try {
    host = await startPrivateMachineHost(database.url, { logger: false });
    await run(host);
  } finally {
    await host?.close();
    await database.drop();
  }
}

async function environmentOf(host: PrivateMachineHost) {
  const [environment] = await host.store.listEnvironmentsForUser(host.ownerId, 1);
  if (!environment) throw new Error("The fixture Host has no environment");
  return environment.id;
}

const appOf = (host: PrivateMachineHost) =>
  new HttpHostClient({
    baseUrl: host.origin,
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), ...host.ownerHeaders },
      }),
    webSocketFactory: (url) =>
      new WebSocket(url, { headers: host.ownerHeaders }) as unknown as WebSocketClient,
  });

it("syncs a copy from its durable attempt to a newly opened app and dismisses it everywhere", async () => {
  await withHost(async (host) => {
    const { database } = host.store;
    const profile = async (name: string) =>
      (await host.store.createBrowserProfile({ name, idempotencyKey: name, ownerId: host.ownerId }))
        .id;
    const copy = { from: await profile("Personal"), to: await profile("Work") };
    const first = appOf(host);
    const second = appOf(host);
    try {
      await first.load();
      const watch = (app: HttpHostClient) =>
        app.watchPersonalResource("browser-profile", () => undefined);
      const stop = watch(first);
      const status = (app: HttpHostClient) => app.getSnapshot().browserSignInCopies;
      const wait = { timeout: 5_000 };
      await vi.waitFor(() => expect(status(first)).toEqual([]), wait);
      const type = "browser.sign-in.copy";
      const begun = await beginCommandAttempt(database, {
        requestedBy: host.ownerId,
        callerKey: "person",
        connectionId: null,
        type,
        copy,
        idempotencyKey: "opaque",
      });
      if (begun.kind !== "begun") throw new Error("expected a new attempt");
      await vi.waitFor(
        () => expect(status(first)).toMatchObject([{ ...copy, state: "running" }]),
        wait,
      );
      await second.load();
      const stopSecond = watch(second);
      await vi.waitFor(
        () => expect(status(second)).toMatchObject([{ ...copy, state: "running" }]),
        wait,
      );
      const result = {
        type,
        copied: 2,
        skipped: [{ site: "https://example.test", reason: "not-allowed" }],
      };
      await settleCommandAttempt(database, begun.id, "done", { status: "done", result, copy });
      for (const app of [first, second])
        await vi.waitFor(
          () => expect(status(app)).toMatchObject([{ id: begun.id, state: "done", result }]),
          wait,
        );
      await second.dispatch({
        type: "browser.sign-in.copy.dismiss",
        attemptId: begun.id,
        idempotencyKey: "dismiss",
      });
      for (const app of [first, second])
        await vi.waitFor(() => expect(status(app)).toEqual([]), wait);
      stop();
      stopSecond();
    } finally {
      first.dispose();
      second.dispose();
    }
  });
});

const continuationIdentity = {
  continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
  driverKind: HarnessIdSchema.parse("native"),
} as const;

it("serves a catalog whose models are each larger than a page, every option value intact", async () => {
  await withHost(async (host) => {
    const environmentId = await environmentOf(host);
    const harness = await host.store.createHarnessInstance({
      config: { model: "test" },
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Large options",
      sourceId: "native",
      stateKind: "isolated",
    });
    // Every option and value at its declared limit: each model is over 100 KB.
    const options = Array.from({ length: 16 }, (_, index) => ({
      id: `option-${index}`,
      label: `Option ${index}`,
      type: "select" as const,
      values: Array.from({ length: 32 }, (_, value) => ({
        label: `Value ${value}`,
        value: `${value}`.padEnd(255, "x"),
      })),
    }));
    const catalog = HarnessInstanceCatalogSchema.parse({
      continuationIdentity,
      driverKind: "native",
      harnessInstanceId: harness.id,
      models: Array.from({ length: 4 }, (_, index) => ({
        displayName: `Large ${index}`,
        isDefault: index === 0,
        modelId: `large-${index}`,
        options,
        providerId: "test",
      })),
      status: "ready",
    });
    const [recorded] = await host.store.recordHarnessCatalogs({
      catalogs: [catalog],
      environmentId,
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    expect(recorded?.status).toBe("ready");
    const { pages } = await readWhole(host, "harness-catalog");
    const models = pages
      .flatMap((page) => (page.kind === "harness-catalog" ? page.environments : []))
      .flatMap(({ harnessCatalogs }) => harnessCatalogs)
      .filter(({ harnessInstanceId }) => harnessInstanceId === harness.id)
      .flatMap((served) => (served.status === "ready" ? served.models : []));
    expect(models.map(({ modelId }) => modelId)).toEqual([
      "large-0",
      "large-1",
      "large-2",
      "large-3",
    ]);
    for (const model of models) expect(model.options).toEqual(catalog.models[0]!.options);
  });
});

it("serves an AI account of several MB alone and the client installs it", async () => {
  await withHost(async (host) => {
    const environmentId = await environmentOf(host);
    // The most saved model settings an account can hold, each id near its longest: about 2.2 MB,
    // shown twice in the account's row.
    const models = Object.fromEntries(
      Array.from({ length: maxHarnessModelsPerCatalog }, (_, index) => [
        `model-${String(index).padStart(6, "0")}-${"k".repeat(227)}`,
        { contextWindow: 100_000 },
      ]),
    );
    const large = await host.store.createHarnessInstance({
      config: { model: "test", models },
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Many saved models",
      sourceId: "native",
      stateKind: "isolated",
    });
    const { pages } = await readWhole(host, "harness");
    const served = pages
      .flatMap((page) => (page.kind === "harness" ? page.harnesses : []))
      .find(({ id }) => id === large.id);
    expect(Object.keys(served?.modelSettings ?? {})).toHaveLength(maxHarnessModelsPerCatalog);
    expect(utf8ByteLength(JSON.stringify(served))).toBeGreaterThan(4 * 1024 * 1024);

    // The client a person runs reads it under its own limits and installs it.
    const client = appOf(host);
    try {
      await client.load();
      const stop = client.watchPersonalResource("harness", () => undefined);
      await vi.waitFor(
        () => {
          const installed = client.getSnapshot().harnesses.find(({ id }) => id === large.id);
          expect(Object.keys(installed?.modelSettings ?? {})).toHaveLength(
            maxHarnessModelsPerCatalog,
          );
        },
        { timeout: 15_000, interval: 50 },
      );
      expect(client.getSnapshot().unreadableResources ?? []).not.toContain("harness");
      stop();
    } finally {
      client.dispose();
    }
  });
});

/** An AI account and the list of models its engine answered with. */
async function createAccount(host: PrivateMachineHost, environmentId: EnvironmentId, name: string) {
  const { id, runtimeRevision } = await host.store.createHarnessInstance({
    config: { model: "test" },
    driverKind: HarnessIdSchema.parse("native"),
    environmentId,
    name,
    sourceId: "native",
    stateKind: "isolated",
  });
  const list = async (count: number, description?: string) => {
    const models = Array.from({ length: count }, (_, index) => ({
      ...(description ? { description } : {}),
      displayName: `Model ${index} of ${name}`,
      isDefault: index === 0,
      modelId: `model-${index}`,
      options: [],
      providerId: "test",
    }));
    await host.store.recordHarnessCatalogs({
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity,
          driverKind: "native",
          harnessInstanceId: id,
          models,
          status: "ready",
        }),
      ],
      environmentId,
      expectedRevisions: new Map([[id, runtimeRevision]]),
    });
    return models.map(({ displayName }) => displayName);
  };
  return { id, list };
}

type Pages = Awaited<ReturnType<typeof readWhole>>["pages"];
const catalogsIn = (page: Pages[number]) =>
  page.kind === "harness-catalog"
    ? page.environments.flatMap(({ harnessCatalogs }) => harnessCatalogs)
    : [];
const modelsIn = (page: Pages[number]) => catalogsIn(page).flatMap(({ models }) => models);
const namesOf = (pages: Pages, account: string) =>
  pages
    .flatMap(catalogsIn)
    .filter(({ harnessInstanceId }) => harnessInstanceId === account)
    .flatMap(({ models }) => models.map(({ displayName }) => displayName));

it("reads the models of ten AI accounts in one request, on the oldest API a Home answers too", async () => {
  await withHost(async (host) => {
    const environmentId = await environmentOf(host);
    const accounts = [];
    for (let index = 0; index < 10; index++) {
      const { id, list } = await createAccount(host, environmentId, `Account ${index}`);
      accounts.push({ id, models: await list(120) });
    }
    // This covers what API 80 negotiates. Both readers validate with today's schema, not that app's.
    const oldest = createHttpHostApiClient({
      baseUrl: host.origin,
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          headers: { ...host.ownerHeaders, ...Object.fromEntries(new Headers(init?.headers)) },
        }),
      onAuthenticationRequired: () => {
        throw new Error("Personal owner session expired");
      },
      personalVersion: 80,
    });
    for (const api of [host.api, oldest]) {
      const { pages } = await readWhole({ api }, "harness-catalog");
      expect(pages).toHaveLength(1);
      for (const { id, models } of accounts) expect(namesOf(pages, id)).toEqual(models);
    }
  });
});

it("ends a page of models at 1,500 models or 512 KB, and the app joins what it split", async () => {
  await withHost(async (host) => {
    const environmentId = await environmentOf(host);
    const first = await createAccount(host, environmentId, "First");
    const second = await createAccount(host, environmentId, "Second");
    await first.list(1_000);
    await second.list(500);
    const counts = async () =>
      (await readWhole(host, "harness-catalog")).pages.map((page) => modelsIn(page).length);
    // A full page is not taken for a sign of more.
    expect(await counts()).toEqual([1_500]);
    await second.list(501);
    expect(await counts()).toEqual([1_500, 1]);

    const described = await first.list(1_000, "What this model is good at. ".repeat(17));
    const { pages } = await readWhole(host, "harness-catalog");
    expect(pages).toHaveLength(2);
    const largest = utf8ByteLength(JSON.stringify(pages[0]));
    expect(largest).toBeLessThanOrEqual(512 * 1024);
    expect(largest).toBeGreaterThan(500 * 1024);
    expect(namesOf(pages, first.id)).toEqual(described);
    expect(namesOf(pages, second.id)).toHaveLength(501);

    const app = appOf(host);
    try {
      await app.load();
      const stop = app.watchPersonalResource("harness-catalog", () => undefined);
      await vi.waitFor(
        () => {
          const shown = app
            .getSnapshot()
            .environments.flatMap(({ harnessCatalogs }) => harnessCatalogs)
            .find(({ harnessInstanceId }) => harnessInstanceId === first.id);
          expect(shown?.models.map(({ displayName }) => displayName)).toEqual(described);
        },
        { timeout: 15_000, interval: 50 },
      );
      stop();
    } finally {
      app.dispose();
    }
  });
});

it("goes on after a page that ends among the models a person added to a full list", async () => {
  await withHost(async (host) => {
    const environmentId = await environmentOf(host);
    const [first, second] = [
      await createAccount(host, environmentId, "One"),
      await createAccount(host, environmentId, "Other"),
    ].toSorted((left, right) => (left.id < right.id ? -1 : 1));
    // Six pages end 32 models into the second account's 64 added ones.
    await first!.list(9_000 - maxHarnessModelsPerCatalog - 32);
    const listed = await second!.list(maxHarnessModelsPerCatalog);
    const added = Array.from({ length: maxExtraHarnessModels }, (_, index) => `Added ${index}`);
    await host.store.updateHarnessInstance({
      id: second!.id,
      extraModels: added.map((displayName, index) => ({
        displayName,
        isDefault: false,
        modelId: ModelIdSchema.parse(`added-${index}`),
        options: [],
        providerId: ModelProviderIdSchema.parse("test"),
      })),
    });
    const { pages } = await readWhole(host, "harness-catalog");
    expect(pages.map((page) => modelsIn(page).length)).toEqual([...Array(6).fill(1_500), 32]);
    expect(namesOf(pages, second!.id)).toEqual([...listed, ...added]);
  });
});

it("refuses the second page of models once one changed, and a new read has the change", async () => {
  await withHost(async (host) => {
    const environmentId = await environmentOf(host);
    const first = await createAccount(host, environmentId, "First");
    const second = await createAccount(host, environmentId, "Second");
    await first.list(1_000);
    await second.list(1_000);
    const read = host.api["resources.detail.get"];
    const page = await read({ kind: "harness-catalog" });
    if (!page.ok || !page.data.next) throw new Error("Expected a second page");
    const cursor = page.data.next;
    expect(await read({ kind: "harness-catalog", cursor })).toMatchObject({ ok: true });
    const models = await second.list(3);
    expect(await read({ kind: "harness-catalog", cursor })).toMatchObject({
      error: { code: "conflict", retryable: true },
      ok: false,
    });
    const { pages } = await readWhole(host, "harness-catalog");
    expect(namesOf(pages, second.id)).toEqual(models);
  });
});

it("ends a page of models at 40 accounts, each complete, and other kinds at 100 rows", async () => {
  await withHost(async (host) => {
    const accounts: { id: string; models: string[] }[] = [];
    const add = async (count: number) => {
      for (let index = 0; index < count; index++) {
        const name = `Account ${accounts.length}`;
        const environmentId = await host.store.createEnvironment({
          kind: "local",
          name,
          runnerId: host.hostingComputerId,
        });
        const { id, list } = await createAccount(host, environmentId, name);
        accounts.push({ id, models: await list(3) });
      }
    };
    /** How many accounts each page has, once no account is split, lost or repeated. */
    const accountsByPage = async () => {
      const { pages } = await readWhole(host, "harness-catalog");
      for (const { id, models } of accounts) {
        expect(namesOf(pages, id)).toEqual(models);
        expect(pages.filter((page) => namesOf([page], id).length)).toHaveLength(1);
      }
      return pages.map((page) => catalogsIn(page).length);
    };
    await add(40);
    expect(await accountsByPage()).toEqual([40]);
    await add(1);
    expect(await accountsByPage()).toEqual([40, 1]);
    // The second page begins after an account without a model left, and is full itself.
    await add(39);
    expect(await accountsByPage()).toEqual([40, 40]);
    await add(21);
    expect(await accountsByPage()).toEqual([40, 40, 21]);

    for (const kind of ["environment", "harness"] as const) {
      const [page] = (await readWhole(host, kind)).pages;
      const rows =
        page?.kind === "environment"
          ? page.environments
          : page?.kind === "harness"
            ? page.harnesses
            : [];
      expect(rows.length).toBeLessThanOrEqual(100);
      expect(utf8ByteLength(JSON.stringify(page))).toBeLessThanOrEqual(64 * 1024);
    }
  });
});

it("counts the account a page of models goes on with among its 40", async () => {
  await withHost(async (host) => {
    const environmentId = await environmentOf(host);
    const accounts = [];
    for (let index = 0; index < 81; index++)
      accounts.push(await createAccount(host, environmentId, `Account ${index}`));
    accounts.sort((left, right) => (left.id < right.id ? -1 : 1));
    const models = [await accounts[0]!.list(1_600)];
    for (const { list } of accounts.slice(1)) models.push(await list(1));
    const { pages } = await readWhole(host, "harness-catalog");
    expect(pages.map((page) => [catalogsIn(page).length, modelsIn(page).length])).toEqual([
      [1, 1_500],
      [40, 139],
      [40, 40],
      [1, 1],
    ]);
    expect(accounts.map(({ id }) => namesOf(pages, id))).toEqual(models);
  });
});
