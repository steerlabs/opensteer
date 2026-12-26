import { randomUUID, generateKeyPairSync } from "node:crypto";
import { OpensteerError, workOwnerKey, type UserId } from "@opensteer/core";
import { TabStore, type DatabaseSchema } from "@opensteer/database";
import {
  createStoreFixture,
  personalBrowserRepository,
} from "@opensteer/database/test-support/store";
import { ownTestDatabaseProducer } from "@opensteer/database/test-support/database";
import { RunnerAuxiliaryFrameFenceSchema } from "@opensteer/protocol";
import {
  BrowserModuleRelay,
  BrowserRelayError,
  LocalBrowserRuntimeBridge,
  type RunnerModuleStream,
} from "@opensteer/runner-client";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql, type Kysely } from "kysely";
import { describe, expect, it, vi } from "vitest";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { TabToolHandlers } from "../mcp/handlers/tabs.js";
import { TabService } from "../tabs/tab-service.js";
import { BrowserService } from "./browser-service.js";
import { BrowserAttachTicketSigner } from "./browser-ticket.js";

import { RunnerBrowserHub, type RunnerBrowserPeer } from "./runner-browser-hub.js";
import {
  BrowserRuntimeRelayToHostMessageSchema,
  RunnerBrowserRuntimeRouter,
} from "./runner-browser-runtime.js";

const refusal = "The browser attach ticket claims is invalid.";

/**
 * The runtime refuses every attach ticket through an in-process Runner relay,
 * which sends the refusal back as `browser.command-error`.
 */
async function refusingHome(label: string) {
  const fixture = await createStoreFixture();
  const f = await fixture.startRunFixture(label);
  const { database, store } = fixture;
  await database
    .updateTable("runners")
    .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
    .where("id", "=", f.runnerId)
    .execute();
  const tabsStore = new TabStore(database as unknown as Kysely<DatabaseSchema>);
  const hub = new RunnerBrowserHub();
  const router = new RunnerBrowserRuntimeRouter({ registry: hub });
  const errors: unknown[] = [];
  const keys = generateKeyPairSync("ed25519");
  const browser = new BrowserService({
    deploymentId: f.deploymentId,
    hostOrigin: new URL("http://127.0.0.1"),
    personal: true,
    repository: personalBrowserRepository(store),
    tabs: tabsStore,
    tabPlaces: { write: async () => false, notice: () => {} },
    signer: new BrowserAttachTicketSigner({
      keyId: "test",
      privateKey: keys.privateKey,
    }),
    onSessionsChanged: () => {},
    onError: (error) => errors.push(error),
    targetResolver: router,
  });
  const tabService = new TabService({
    store: tabsStore,
    devices: store,
    pages: browser.pageTabs,
    nativeTargets: {
      onTargetAcquired: () => () => undefined,
      windowState: async () => ({ state: "asleep", usedBy: [] }),
      phoneState: async () => ({ state: "asleep", usedBy: [] }),
      openOwnerView: async () => {
        throw new Error("unexpected");
      },
      closeOwnerViews: async () => undefined,
      resolveWindow: async () => {
        throw new Error("unexpected");
      },
    },
    plugins: {
      page: async () => {
        throw new Error("unexpected");
      },
      pages: async () => {
        throw new Error("unexpected");
      },
    },
    computer: async () => ({
      name: "Computer",
      connected: true,
      removed: false,
      selfRunnerId: f.runnerId,
    }),
    canRead: async () => true,
    readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
    authorize: async () => undefined,
    authorizeMembership: async () => undefined,
    onError: (error) => errors.push(error),
  });

  // The runtime's side of the Runner relay.
  const bridge = new LocalBrowserRuntimeBridge({
    bridgeToken: "x".repeat(64),
    runtimeId: "runtime_test",
    url: new URL("http://127.0.0.1:9"),
  });
  const capabilities = { wireVersion: 2 as const };
  vi.spyOn(bridge, "capabilities").mockResolvedValue(capabilities);
  const attach = vi.spyOn(bridge, "attach").mockRejectedValue(new BrowserRelayError(refusal));
  const relay = new BrowserModuleRelay(bridge, false);
  const fence = RunnerAuxiliaryFrameFenceSchema.parse({
    runnerId: f.runnerId,
    bootId: `rbt_${randomUUID()}`,
    connectionId: `rcn_${randomUUID()}`,
    connectionLeaseId: `rls_${randomUUID()}`,
    connectionGeneration: 1,
    auxiliaryStreamId: `rax_${randomUUID()}`,
    module: "browser",
  });
  const { auxiliaryStreamId, module: _module, ...primaryFence } = fence;
  const peer: RunnerBrowserPeer = {
    id: `test-browser:${randomUUID()}`,
    close: () => relay.detach(),
    send: (message) => relay.handleFrame(Buffer.from(JSON.stringify(message), "utf8"), false),
  };
  const relayStream: RunnerModuleStream = {
    fence,
    browserWireVersion: 2,
    browserAttachPublicKeys: [
      {
        keyId: "test",
        publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
      },
    ],
    send: async (frame, binary) => {
      if (binary) throw new Error("unexpected binary frame");
      const parsed = BrowserRuntimeRelayToHostMessageSchema.parse(JSON.parse(String(frame)));
      if (parsed.type !== "runner.auxiliary.heartbeat") await hub.handleMessage(peer, parsed);
    },
  };
  hub.attach(peer, {
    auxiliaryStreamId,
    fence,
    streamLeaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    identity: {
      ...primaryFence,
      fence: primaryFence,
      allowedModules: ["agents", "browser"],
      capabilities: [],
      environmentIds: [f.environmentId],
      personalRemoteAccessGeneration: null,
      runnerKind: "main",
      name: "Cloud Computer",
      runtimeVersion: "test-runtime",
      modules: {
        browser: {
          runtimeId: "runtime_test",
          ...capabilities,
          stateImport: true,
          fileStaging: true,
          cdpBoundary: 1,
          sharedControl: 1,
          navigationVersion: 1,
          navigationAttributionVersion: 1,
          tabRestoreVersion: 1,
          surfaceState: 1,
          popupFollowVersion: 1,
          actorClaim: 1,
          editing: 2,
          clipboard: false,
        },
      },
    },
  });
  await relay.attach(relayStream);

  await ownTestDatabaseProducer(fixture.databaseUrl, async () => ({
    close: async () => {
      tabService.dispose();
      await browser.close();
      router.close();
      relay.detach();
      hub.close();
    },
  }));
  return { f, store, tabService, tabsStore, attach, errors };
}

/** Nothing opened: the tab open's plain failure, the same for the person and a Run. */
function expectOrdinaryRefusal(failure: unknown) {
  expect(failure).toBeInstanceOf(OpensteerError);
  expect(failure).toMatchObject({
    code: "conflict",
    reason: "browser-tab-open-failed",
    message: "The browser could not open this page. Retry to open a new page.",
    retryable: false,
  });
}

/** The open is settled as failed: never left pending or marked interrupted. */
async function expectFailedOpen(
  store: { readonly database: Kysely<DatabaseSchema> },
  ownerId: UserId,
) {
  const opens = await store.database
    .selectFrom("browserTabOpens")
    .select("binding")
    .where("ownerId", "=", ownerId)
    .execute();
  expect(opens.map((open) => open.binding.outcome)).toEqual([{ kind: "failed", reason: "failed" }]);
}

/**
 * What would end the Host: a rejection nobody handles. Vitest reports it too; this pins it to the
 * test that caused it.
 */
function watchUnhandledRejections() {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  return async () => {
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", record);
    return unhandled;
  };
}

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
integration("a browser runtime that refuses the attach", () => {
  it("answers a Run's tab_open with an ordinary refusal and keeps the Home running", async () => {
    const { f, store, tabService, tabsStore, attach, errors } =
      await refusingHome("refused-run-open");
    const claims: RunToolScope = {
      aud: "opensteer-run-tools",
      iss: "opensteer-host",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: randomUUID(),
      requestedBy: f.userId,
      threadId: f.threadId,
      runId: f.runId,
      environmentId: f.environmentId,
      runnerId: f.runnerId,
      runnerBootId: f.runnerBootId,
      bindingGeneration: f.bindingGeneration,
    };
    const caller = {
      kind: "run",
      key: `run:${f.runId}`,
      userId: f.userId,
      claims,
    } as unknown as AgentCaller;
    const unhandled = watchUnhandledRejections();
    const tools = new TabToolHandlers(tabService);
    // The Run's `tab_open` is `tab.open` through the door; after admission it opens here.
    const opening = tools.command(
      caller,
      { kind: "binding", bindingId: `run:${f.runId}` },
      {
        type: "tab.open",
        target: { kind: "page", url: "https://example.com/", guest: true },
        idempotencyKey: "open-refused",
      },
    );
    const failure = await withTimeout(
      opening.then(
        () => undefined,
        (error: unknown) => error,
      ),
      10_000,
      { timeoutError: () => new Error("The Run's tab_open did not settle.") },
    );
    expect(await unhandled()).toEqual([]);
    expect(attach).toHaveBeenCalledTimes(1);
    expectOrdinaryRefusal(failure);
    expect((await tabsStore.snapshot(f.userId)).rows).toEqual([]);
    const sessions = await store.database
      .selectFrom("browserSessions")
      .select(["origin", "state"])
      .where("runnerId", "=", f.runnerId)
      .execute();
    expect(sessions).toEqual([{ origin: "agent", state: "failed" }]);
    await expectFailedOpen(store, f.userId);
    expect(errors).toEqual([]);
  });

  it("answers the person's tab open with the same refusal", async () => {
    const { f, store, tabService, tabsStore, attach, errors } =
      await refusingHome("refused-person-open");
    const unhandled = watchUnhandledRejections();
    const failure = await withTimeout(
      tabService
        .open(
          { kind: "person", ownerId: f.userId },
          { kind: "page", url: "https://example.com/", guest: true },
          "open-refused",
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        ),
      10_000,
      { timeoutError: () => new Error("The person's tab open did not settle.") },
    );
    expect(await unhandled()).toEqual([]);
    expect(attach).toHaveBeenCalledTimes(1);
    expectOrdinaryRefusal(failure);
    expect((await tabsStore.snapshot(f.userId)).rows).toEqual([]);
    const sessions = await store.database
      .selectFrom("browserSessions")
      .select(["origin", "state"])
      .where("runnerId", "=", f.runnerId)
      .execute();
    expect(sessions).toEqual([{ origin: "person", state: "failed" }]);
    await expectFailedOpen(store, f.userId);
    expect(errors).toEqual([]);
  });
});
