import { createId, HarnessIdSchema, RunnerIdSchema } from "@opensteer/core";
import { TabStore } from "@opensteer/database";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import {
  browserViewerCloseCodes,
  HarnessInstanceCatalogSchema,
  type HostApiCommandInput,
} from "@opensteer/protocol";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startBrowserRuntime } from "../browser/browser-runtime.test-support.js";
import { connectPluginMac } from "../runtime/plugin-mac.test-support.js";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcRequest } from "../server/test-host-api-request.js";

async function opened({ origin }: { readonly origin: URL }, path: string, headers: object) {
  const url = new URL(path, origin);
  url.protocol = "ws:";
  const socket = new WebSocket(url, { headers: { ...apiVersionHeaders(), ...headers } });
  await once(socket, "open");
  return socket;
}

/** A login on the person's phone, over the Home's own private address. */
async function remoteLogin(host: Awaited<ReturnType<typeof startPrivateMachineHost>>) {
  const { database } = host.store;
  const access = await database
    .selectFrom("personalRemoteAccess")
    .select(["generation", "routeOrigin"])
    .executeTakeFirstOrThrow();
  const now = new Date();
  const later = new Date(now.getTime() + 86_400_000);
  const id = createId("authSession");
  const token = randomBytes(32).toString("base64url");
  await database
    .insertInto("authSessions")
    .values({
      id,
      token,
      userId: host.ownerId,
      deviceLabel: "Phone",
      ipAddress: null,
      userAgent: null,
      createdAt: now,
      lastSeenAt: now,
      updatedAt: now,
      expiresAt: later,
      absoluteExpiresAt: later,
    })
    .execute();
  await database
    .insertInto("personalRemoteSessions")
    .values({
      authSessionId: id,
      createdAt: now,
      delivery: "header",
      routeKind: "private",
      routeGeneration: access.generation,
      routeOrigin: access.routeOrigin!,
    })
    .execute();
  const signature = createHmac("sha256", host.config.authSecret).update(token).digest("base64");
  const headers = {
    ...apiVersionHeaders(),
    authorization: `PersonalRemote ${token}.${signature}`,
  };
  return {
    asks: async () => (await testRpcRequest(host.origin, "machines.list", {}, { headers })).status,
    live: () => opened(host, "/v1/realtime", headers),
    headers,
  };
}

/** The entrances of a real Host, over their own wires, while the company keeps each to its own. */
it("keeps other agents and computers out while the company says so, and lets them back in", async ({
  onTestFinished,
}) => {
  const database = await cloneTestDatabase("host");
  onTestFinished(() => database.drop());
  const host = await startPrivateMachineHost(database.url, { logger: false, remoteAccess: true });
  onTestFinished(() => host.close());
  const only = (...companyOnly: string[]) =>
    putCompanyInForce(host.store.database, { name: "Acme", limits: { companyOnly } });
  const send = async (command: HostApiCommandInput) => {
    const result = await host.api["commands.dispatch"](command);
    return result.ok ? result.data.type : result.error.message;
  };
  const enroll = () =>
    send({
      type: "runner.enrollment.createLocal",
      allowedModules: ["shell"],
      idempotencyKey: randomUUID(),
      name: "Another computer",
    });
  const token = () =>
    send({
      type: "connection.token.create",
      accessMode: "auto",
      grant: { scope: "everything" },
      idempotencyKey: randomUUID(),
      label: "Another agent",
    });
  const refused = "Not allowed by Acme.";

  const agent = await connectAgent(host, { scope: "everything" });
  onTestFinished(() => agent.close());
  const works = () =>
    agent.call("opensteer_state", { area: "settings" }).then(
      (answer) => answer.isError !== true,
      (error: unknown) => {
        expect(String(error)).toContain(refused);
        return false;
      },
    );
  const laptop = await connectPluginMac(host);
  onTestFinished(() => laptop.close());
  const devices = async () => {
    const machines = await host.api["machines.list"]({});
    if (!machines.ok) throw new Error(machines.error.message);
    return machines.data.machines;
  };
  const connected = async () => (await devices()).find(({ id }) => id === laptop.runnerId)?.status;
  /** Why each device may not come in, by its kind; one that waits to be added has none. */
  const kept = async () =>
    (await devices()).map(({ kind, refused }) => [kind ?? "pending", refused]);
  expect(await works()).toBe(true);
  await vi.waitFor(async () => expect(await connected()).toBe("online"), { timeout: 30_000 });

  only("agents");
  expect(await works()).toBe(false);
  expect(await token()).toBe(refused);
  expect(await enroll()).toBe("runner.enrollment.createLocal");
  expect(await connected()).toBe("online");
  expect(JSON.stringify(await devices())).not.toContain('"refused"');

  const phone = await remoteLogin(host);
  const live = await phone.live();
  expect(await phone.asks()).toBe(200);
  const cut = once(live, "close");

  only("computers");
  // The person's phone too: what it had open ends, and it is told why as it comes back.
  expect((await cut)[0]).toBe(4003);
  expect(await phone.asks()).toBe(403);
  await expect(phone.live()).rejects.toThrow("403");
  expect(await works()).toBe(true);
  expect(await enroll()).toBe(refused);
  // The one already here is let go at once, keeps its place in the list and can be removed.
  await vi.waitFor(async () => expect(await connected()).not.toBe("online"), { timeout: 30_000 });
  // Each that may not come says why, one that was only going to be added too.
  expect((await kept()).sort()).toEqual([
    ["home", undefined],
    ["pending", refused],
    ["unknown", refused],
  ]);
  expect(
    await send({
      type: "machine.revoke",
      idempotencyKey: randomUUID(),
      machineId: RunnerIdSchema.parse(laptop.runnerId),
    }),
  ).toBe("machine.revoke");

  putCompanyInForce(host.store.database, null);
  expect(JSON.stringify(await devices())).not.toContain(refused);
  expect(await phone.asks()).toBe(200);
  (await phone.live()).terminate();
  expect(await enroll()).toBe("runner.enrollment.createLocal");
  expect(await token()).toBe("connection.token.create");
});

it("ends the browser the person's phone shows, and not the one shown here", async ({
  onTestFinished,
}) => {
  const database = await cloneTestDatabase("host");
  onTestFinished(() => database.drop());
  const host = await startPrivateMachineHost(database.url, { logger: false, remoteAccess: true });
  onTestFinished(() => host.close());
  // It runs on the Home's own computer: one on another ends with that computer.
  const main = await connectCallerMachine(host, {
    name: "Home computer",
    token: host.hostingRunnerEnrollmentToken,
    browser: {
      runtimeId: "browser-runtime-integration",
      wireVersion: 2,
      cdpBoundary: 1,
      sharedControl: 1,
      tabRestoreVersion: 1,
      surfaceState: 1,
    },
  });
  onTestFinished(() => main.close());
  const browser = await startBrowserRuntime(host.hostPort, "unused-existing-main", {
    primary: main.primary,
    agentReady: true,
    targetedStreaming: true,
    personalTabs: true,
    surfaceState: true,
    uniqueTabs: true,
    tabCommands: true,
  });
  onTestFinished(() => browser.close());
  await vi.waitFor(() => expect(host.runtime.browser.available).toBe(true), { timeout: 30_000 });
  await host.runtime.browser.initialize();
  const page = await host.api["commands.dispatch"]({
    type: "tab.open",
    idempotencyKey: "tab",
    target: { kind: "page", guest: true, url: "https://example.com/" },
  });
  if (!page.ok || page.data.type !== "tab.open") throw new Error(JSON.stringify(page));
  const tab = await new TabStore(host.store.database).get(host.ownerId, page.data.tab.tabId);
  const path = `/v1/browser-sessions/${tab!.pageBinding!.sessionId}/connect?mode=watch`;
  const phone = await remoteLogin(host);
  const [there, here] = await Promise.all(
    [phone.headers, { ...host.ownerHeaders, origin: host.origin.origin }].map(async (headers) => {
      const socket = await opened(host, path, headers);
      const closed = once(socket, "close").then(([code]) => code as number);
      await once(socket, "message");
      return { socket, closed };
    }),
  );

  putCompanyInForce(host.store.database, { name: "Acme", limits: { companyOnly: ["computers"] } });
  expect(await there!.closed).toBe(browserViewerCloseCodes.accessEnded);
  await expect(opened(host, path, phone.headers)).rejects.toThrow("403");
  expect(here!.socket.readyState).toBe(WebSocket.OPEN);
  here!.socket.terminate();
});

it("gives the reason with every account of the person's own that it rules out, whatever its state", async ({
  onTestFinished,
}) => {
  const database = await cloneTestDatabase("host");
  onTestFinished(() => database.drop());
  const host = await startPrivateMachineHost(database.url, { logger: false });
  onTestFinished(() => host.close());
  const { store } = host;
  const [environment] = await store.listEnvironments();
  const environmentId = environment!.id;
  const account = async (name: string, more: { driverKind?: string; enabled?: boolean } = {}) => {
    const row = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse(more.driverKind ?? "codex"),
      environmentId,
      name,
      sourceId: "openai",
      stateKind: "isolated",
    });
    return more.enabled === false
      ? store.updateHarnessInstance({ id: row.id, enabled: false })
      : row;
  };
  const asked = { detail: "Add an API key", models: [], status: "authentication-required" };
  const answers = {
    "signed in": {
      continuationIdentity: { continuationKey: `runner:v1:${"a".repeat(43)}`, driverKind: "codex" },
      models: [
        {
          displayName: "GPT-6 Sol",
          isDefault: true,
          modelId: "gpt-6-sol",
          options: [],
          providerId: "openai",
        },
      ],
      status: "ready",
    },
    "signed out": {
      ...asked,
      setupMethods: [
        {
          inputLabel: "API key",
          kind: "secret-input",
          label: "API key",
          methodId: "codex-api-key",
        },
      ],
    },
    "out of reach": { ...asked, detail: "It did not answer", status: "unavailable" },
    broken: { ...asked, detail: "It could not start", status: "error" },
    "getting ready": { ...asked, detail: "Preparing", status: "preparing" },
  };
  for (const [name, answer] of Object.entries(answers)) {
    const row = await account(name);
    const [stored] = await store.recordHarnessCatalogs({
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          driverKind: "codex",
          harnessInstanceId: row.id,
          ...answer,
        }),
      ],
      environmentId,
      expectedRevisions: new Map([[row.id, row.runtimeRevision]]),
    });
    expect(stored?.status, name).toBe(answer.status);
  }
  await account("never asked");
  await account("turned off", { enabled: false });
  await account("without its engine", { driverKind: "engine-nobody-has" });
  const given = await store.createHarnessInstance({
    config: {},
    driverKind: HarnessIdSchema.parse("codex"),
    environmentId,
    name: "Acme AI",
    providedBy: "ai",
    sourceId: "openai",
    stateKind: "isolated",
  });
  const reasons = async () => {
    const answer = await host.api["resources.detail.get"]({ kind: "harness" });
    if (!answer.ok || answer.data.data.kind !== "harness") throw new Error("No accounts");
    return Object.fromEntries(
      answer.data.data.harnesses.map(({ name, refused }) => [name, refused ?? null]),
    );
  };
  const all = (reason: string | null) =>
    Object.fromEntries(
      [...Object.keys(answers), "never asked", "turned off", "without its engine"].map((name) => [
        name,
        reason,
      ]),
    );
  const company = {
    name: "Acme",
    accounts: { ai: { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" } },
  };
  const secrets = { "acme-ai": "sk-acme" };
  expect(await reasons()).toMatchObject(all(null));
  putCompanyInForce(store.database, company, { secrets });
  expect(await reasons()).toMatchObject({ ...all(null), [given.name]: null });
  const only = { ...company, limits: { companyOnly: ["accounts"] } };
  putCompanyInForce(store.database, only, { secrets });
  expect(await reasons()).toMatchObject({ ...all("Not allowed by Acme."), [given.name]: null });
  putCompanyInForce(store.database, only);
  expect(await reasons()).toMatchObject({
    ...all("Not allowed by Acme."),
    [given.name]: "There is no key from Acme for this AI account.",
  });
});
