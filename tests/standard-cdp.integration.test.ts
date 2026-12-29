import { SealedHome } from "../apps/host/src/main-computer/sealed-home.js";
import { putCompanyInForce } from "../packages/database/src/company.test-support.js";
import { publishTestPlugin } from "../packages/database/src/plugin-publication.test-support.js";
import { commandSubject } from "../packages/database/src/resource-access.js";
import { MediaHub } from "../apps/host/src/media/media-hub.js";
import { mediaRouter } from "../apps/host/src/media/media-service.js";
import {
  BrowserRuntime,
  BrowserRuntimeServer,
  Ed25519AttachTicketVerifier,
} from "../packages/browser-runtime-core/src/index.js";
import { BrowserRuntimeError } from "../packages/browser-runtime-core/src/errors.js";
import type { LaunchedBrowser } from "../packages/browser-runtime-core/src/browser/backend.js";
import { SurfaceLedger } from "../packages/browser-runtime-core/src/browser/surface-ledger.js";
import {
  createStoreFixture,
  personalBrowserRepository,
} from "../packages/database/src/store.integration.test-support.js";
import { ownTestDatabaseProducer } from "../packages/database/src/test-database.test-support.js";
import type { RunnerAuxiliaryStream } from "../packages/orchestration/src/runner-registry.js";
import { RunnerAuxiliaryFrameFenceSchema } from "../packages/protocol/src/runner-auxiliary.js";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import {
  createId,
  AgentConnectionIdSchema,
  TabIdSchema,
  workOwnerKey,
  type BrowserProfileId,
  type TabId,
  type UserId,
  type WorkOwner,
} from "../packages/core/src/index.js";
import { withTimeout } from "../packages/shared/src/withTimeout.js";
import { AgentConnectionStore } from "../packages/database/src/agent-connection-store.js";
import {
  agentWorkBinding,
  listAgentOperations,
  openAgentWork,
} from "../packages/database/src/agent-work-store.js";
import { AgentWorkService } from "../apps/host/src/agent-work/agent-work-service.js";
import { TabStore } from "../packages/database/src/tab-store.js";
import { allBrowsersAccessWarning } from "../packages/protocol/src/agent-connections.js";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { PlaywrightChromiumLauncher } from "../apps/browser-runtime/src/browser/playwright-launcher.js";
import { LocalBrowserRuntimeBridge } from "../packages/runner-client/src/browser-bridge.js";
import { BrowserModuleRelay } from "../packages/runner-client/src/browser-relay.js";
import { BrowserLocalProfiles } from "../apps/host/src/browser/browser-local-profiles.js";
import { BrowserService } from "../apps/host/src/browser/browser-service.js";
import { BrowserAttachTicketSigner } from "../apps/host/src/browser/browser-ticket.js";
import { RunnerBrowserHub } from "../apps/host/src/browser/runner-browser-hub.js";
import {
  BrowserRuntimeRelayToHostMessageSchema,
  RunnerBrowserRuntimeRouter,
} from "../apps/host/src/browser/runner-browser-runtime.js";
import { HarnessAuthenticationCoordinator } from "../apps/host/src/identity/harness-authentication-coordinator.js";
import { signHostDiscovery } from "../apps/host/src/identity/host-keys.js";
import { createHostServer } from "../apps/host/src/server.js";
import { hostServerTestDependencies } from "../apps/host/src/server/host-server-test-harness.js";
import { authorizeTabActor, authorizeTabTarget } from "../apps/host/src/tabs/tab-authority.js";
import { TabService } from "../apps/host/src/tabs/tab-service.js";

import { directBrowser } from "./browser-direct.test-support.js";
import { connection as connectAgent } from "../apps/host/src/mcp/connection-caller.test-support.js";

async function startRelayFixture(
  workspaceTabs: boolean,
  signal: AbortSignal,
  /** Advertises sleeping tabs as the shipped browser service does (main.ts). */
  sleepingTabs = false,
  connected = false,
  holdMs = 0,
) {
  const fixture = await createStoreFixture();
  const first = await fixture.startRunFixture("standard-cdp-first");
  const { database, store } = fixture;
  await database
    .updateTable("runners")
    .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
    .where("id", "=", first.runnerId)
    .execute();
  const scratch = await mkdtemp(join(tmpdir(), "opensteer-home-standard-cdp-"));
  const key = generateKeyPairSync("ed25519");
  const bridgeToken = randomBytes(32).toString("base64url");
  const runtimeId = "home-standard-cdp";
  let attachKeys: readonly { keyId: string; publicKeyPem: string }[] = [];
  const launcher = new PlaywrightChromiumLauncher({
    headless: true,
    chromiumSandbox: false,
    executablePath: chromium.executablePath(),
  });
  const engines = new Map<BrowserProfileId, LaunchedBrowser>();
  const launch = launcher.launch.bind(launcher);
  vi.spyOn(launcher, "launch").mockImplementation(async (request, signal) => {
    const launched = await launch(request, signal);
    if (request.storage.kind === "local") engines.set(request.storage.binding.profileId, launched);
    return launched;
  });
  const runtime = new BrowserRuntime({
    launcher,
    localProfiles: { root: join(scratch, "profiles") },
    runtimeId,
    sessionFilesRoot: join(scratch, "files"),
    ticketVerifier: await Ed25519AttachTicketVerifier.create({
      replayLedgerPath: join(scratch, "private", "replay.json"),
      resolvePublicKey: (id) => attachKeys.find(({ keyId }) => keyId === id)?.publicKeyPem ?? null,
    }),
  });
  const runtimeServer = new BrowserRuntimeServer({
    runtime,
    port: 0,
    relayBridge: {
      token: bridgeToken,
      updateAttachKeys: (keys) => {
        attachKeys = keys;
      },
    },
  });
  const engine = await runtimeServer.start();
  const localProfiles = new BrowserLocalProfiles({
    baseUrl: new URL("http://127.0.0.1"),
    deploymentId: first.deploymentId,
    repository: store,
  });
  const hub = new RunnerBrowserHub();
  const targetResolver = new RunnerBrowserRuntimeRouter({ registry: hub, localProfiles });
  const bridge = new LocalBrowserRuntimeBridge({
    runtimeId,
    bridgeToken,
    url: new URL(`http://${engine.host}:${engine.port}`),
  });
  const capabilities = await bridge.capabilities();
  const runner = new BrowserModuleRelay(bridge);
  const fence = RunnerAuxiliaryFrameFenceSchema.parse({
    runnerId: first.runnerId,
    bootId: `rbt_${randomUUID()}`,
    connectionId: `rcn_${randomUUID()}`,
    connectionLeaseId: `rls_${randomUUID()}`,
    connectionGeneration: 1,
    auxiliaryStreamId: `rax_${randomUUID()}`,
    module: "browser",
  });
  const { auxiliaryStreamId, module: _module, ...primaryFence } = fence;
  const stream: RunnerAuxiliaryStream = {
    auxiliaryStreamId,
    fence,
    streamLeaseExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    identity: {
      ...primaryFence,
      fence: primaryFence,
      allowedModules: ["agents", "browser"],
      capabilities: [],
      environmentIds: [first.environmentId],
      personalRemoteAccessGeneration: null,
      runnerKind: "main",
      name: "Browser Device",
      runtimeVersion: "test",
      modules: {
        browser: {
          runtimeId,
          ...capabilities,
          cdpBoundary: 1,
          sharedControl: 1,
          ...(sleepingTabs ? { tabRestoreVersion: 1, surfaceState: 1 } : {}),
        },
      },
    },
  };
  const peer = {
    id: "browser-device",
    close: () => runner.detach(),
    send: (message: unknown) => runner.handleFrame(Buffer.from(JSON.stringify(message)), false),
  };
  hub.attach(peer, stream);
  const tabs = workspaceTabs ? new TabStore(database) : undefined;
  const mediaHub: MediaHub = new MediaHub(mediaRouter((): BrowserService => browser));
  let direct: ReturnType<typeof directBrowser> | undefined;
  const browser = new BrowserService({
    onHoldsDropped: (ownerId, ids) => {
      for (const id of ids) direct?.agentWork.liveWork.forgetTab(ownerId, id);
    },
    media: mediaHub,
    ...(tabs ? { tabs, tabPlaces: { write: async () => false, notice: () => {} } } : {}),
    repository: personalBrowserRepository(store),
    deploymentId: first.deploymentId,
    hostOrigin: new URL("http://127.0.0.1"),
    personal: true,
    localProfiles,
    targetResolver,
    signer: new BrowserAttachTicketSigner({ privateKey: key.privateKey, keyId: "test" }),
    onSessionsChanged: () => {},
  });
  if (connected && tabs) direct = directBrowser(fixture, browser, tabs, holdMs);
  const sealedHome = new SealedHome({ read: async () => undefined, stopMove: async () => {} });
  const home = await createHostServer(
    hostServerTestDependencies({
      sealedHome,
      browser,
      ...(direct ? { agentOperations: direct.agentWork } : {}),
      mediaHub,
      store,
      discovery: signHostDiscovery(key, {
        canonicalOrigin: "http://127.0.0.1",
        deploymentId: first.deploymentId,
        hostInstanceId: createId("hostInstance"),
        hostKey: { algorithm: "Ed25519" },
        deploymentShape: { kind: "personal" },
      }),
      harnessAuthenticationCoordinator: new HarnessAuthenticationCoordinator({
        harnesses: { getHarnessInstance: async () => null },
        runners: {
          identityForEnvironment: () => undefined,
          manageHarnessAuthentication: async () => ({ status: "not-started" }),
        },
      }),
    }),
  );
  const site = createServer((request, response) => {
    if (request.url === "/sets") response.setHeader("Set-Cookie", "set-name=set-value; HttpOnly");
    response.end("<title>Home CDP fixture</title><button>Home</button>");
  });
  const clients: Awaited<ReturnType<typeof chromium.connectOverCDP>>[] = [];
  // The step the close is in, named by the containment error if the close overruns.
  let closing: string | undefined;
  await ownTestDatabaseProducer(fixture.databaseUrl, async () => ({
    closing: () => closing,
    close: async () => {
      for (const [index, client] of clients.entries()) {
        closing = `the Playwright client ${index + 1} of ${clients.length} (client.close)`;
        await client.close();
      }
      await direct?.close();
      closing = "the Home (home.close)";
      await home.close();
      closing = "the browser service (browser.close)";
      await browser.close();
      targetResolver.close();
      runner.detach();
      closing = "the browser runtime server (runtimeServer.close)";
      await runtimeServer.close();
      closing = "the fixture site (site.close)";
      if (site.listening) await new Promise<void>((resolve) => site.close(() => resolve()));
      closing = "the scratch directory (rm)";
      await rm(scratch, { recursive: true, force: true });
      closing = undefined;
    },
  }));
  await runner.attach({
    fence,
    browserWireVersion: 2,
    browserAttachPublicKeys: [
      {
        keyId: "test",
        publicKeyPem: key.publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
    ],
    send: async (frame, binary) => {
      if (binary) throw new Error("The browser relay carries no binary frames.");
      const message = BrowserRuntimeRelayToHostMessageSchema.parse(JSON.parse(String(frame)));
      if (message.type !== "runner.auxiliary.heartbeat") await hub.handleMessage(peer, message);
    },
  });
  const homeUrl = (await home.listen({ port: 0, host: "127.0.0.1" })).replace(/^http/u, "ws");
  const listening = once(site, "listening", { signal });
  site.listen(0, "127.0.0.1");
  await listening;
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  return {
    homeServer: home.server,
    sealedHome,
    direct,
    fixture,
    first,
    database,
    store,
    tabs,
    browser,
    clients,
    homeUrl,
    origin,
    engines,
  };
}

async function waitForDisconnect(client: Browser, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const disconnected = () => resolve();
  client.once("disconnected", disconnected);
  try {
    await withTimeout(promise, 5_000, {
      signal,
      timeoutError: () => new Error("Playwright did not receive the browser disconnect."),
    });
  } finally {
    client.off("disconnected", disconnected);
  }
}

async function checkPageCdp(
  owned: Page,
  signal: AbortSignal,
  /** Work under a connection's authority, which hears the one method sentence. */
  connection = false,
): Promise<void> {
  await withTimeout(
    (async () => {
      const cdp = await owned.context().newCDPSession(owned);
      const targets = cdp.send("Target.getTargets").then((result) => {
        expect(result).toMatchObject({
          targetInfos: [expect.objectContaining({ url: owned.url(), type: "page" })],
        });
      });
      const fills = [
        ["Opensteer.fillLogin", { loginRef: `lgn_${"1".repeat(32)}`, field: "password" }],
        ["Opensteer.fillCard", { cardRef: `crd_${"1".repeat(32)}`, field: "number" }],
      ] as const;
      await Promise.all([
        targets,
        cdp.send("Network.enable"),
        ...fills.map(([method, parameters]) => {
          const fill: Promise<unknown> = Reflect.apply(cdp.send, cdp, [method, parameters]);
          // A connection's refused command answers the one method sentence, naming no Home.
          return expect(fill).rejects.toThrow(
            connection
              ? `${method} is not available in this browser.`
              : "Saved login and card fills use browser_use",
          );
        }),
      ]);
      await cdp.detach();
      expect(await owned.evaluate(() => 42)).toBe(42);
    })(),
    8_000,
    { signal, timeoutError: () => new Error("The page CDP check timed out.") },
  );
}

async function startConnectedWork(database: TabStore["database"], userId: UserId) {
  const connections = new AgentConnectionStore(database);
  const connection = await connections.create({
    userId,
    label: "Managed CDP fixture",
    clientName: "Managed CDP fixture",
    accessMode: "full-access",
    grant: { scope: "everything" },
    resource: "https://home.example.test/mcp",
    expiresAt: new Date(Date.now() + 60_000),
  });
  expect(
    await connections.connect(connection.id, { accessHash: randomBytes(32).toString("hex") }),
  ).toBe(true);
  const work = await openAgentWork(database, { userId, connectionId: connection.id });
  // The agent's own work: its tabs are the connection's, in no task.
  const owner = { kind: "agent", connectionId: connection.id } as const;
  return { connection, work, owner };
}

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "relays stock Playwright through Home and a Device to two independently held Chromium sessions",
  async ({ signal, onTestFailed }) => {
    const started = performance.now();
    let phase = "starting fixture";
    onTestFailed(() => {
      console.error(
        `Standard CDP relay was ${phase} at ${Math.round(performance.now() - started)}ms.`,
      );
    });
    const { fixture, first, store, browser, clients, homeUrl, origin } = await startRelayFixture(
      false,
      signal,
    );
    const second = await fixture.startRunFixture("standard-cdp-second");
    phase = "opening the two Run browser sessions";
    const a = { agentBindingId: `run:${first.runId}`, ownerId: first.userId };
    const b = { agentBindingId: `run:${second.runId}`, ownerId: second.userId };
    const profile = await browser.createProfile({
      homeRunnerId: first.runnerId,
      ownerId: first.userId,
      name: "Standard CDP",
      idempotencyKey: "standard-cdp-profile",
    });
    const [{ session: leftSession }, { session: rightSession }] = await Promise.all([
      browser.openAgentSession({ ...a, profileId: profile.id }),
      browser.openAgentSession({ ...b, fresh: true }),
    ]);
    const one = leftSession.id;
    const two = rightSession.id;
    phase = "checking ticket ownership";
    await expect(
      browser.issueStandardCdpTicket({ authority: b, browserSessionId: one, mode: "session" }),
    ).rejects.toThrow("This task does not have access to that browser tab.");

    const intended = await browser.issueStandardCdpTicket({
      authority: a,
      browserSessionId: one,
      mode: "session",
    });
    const issuedClaims = browser.standardCdpTickets.consume(intended.ticket)!;
    const wrongBinding = browser.standardCdpTickets.issue({ ...issuedClaims, authority: b });
    await expect(
      chromium.connectOverCDP(`${homeUrl}/v1/browser/connect/${wrongBinding}`, {
        noDefaults: true,
      }),
    ).rejects.toThrow("This task does not have access to that browser tab.");

    phase = "issuing the clients’ tickets";
    const aTicket = await browser.issueStandardCdpTicket({
      authority: a,
      browserSessionId: one,
      mode: "whole-context",
    });
    const bTicket = await browser.issueStandardCdpTicket({
      authority: b,
      browserSessionId: two,
      mode: "whole-context",
    });
    expect(aTicket.connectionExpiresAt).toBeGreaterThan(Date.now() + 590_000);
    expect(aTicket.connectionExpiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(aTicket.mode).toBe("whole-context");
    expect(bTicket.mode).toBe("session");
    expect(bTicket.standardCdpDefaults).toBe(true);
    phase = "connecting both clients";
    const connect = async (path: string) => {
      const client = await chromium.connectOverCDP(homeUrl + path);
      clients.push(client);
      return client;
    };
    const [left, right] = await Promise.all([connect(aTicket.path), connect(bTicket.path)]);
    phase = "checking ticket replay";
    await expect(chromium.connectOverCDP(homeUrl + aTicket.path)).rejects.toThrow("401");
    const leftContext = left.contexts()[0]!;
    const rightContext = right.contexts()[0]!;
    expect(leftContext.pages()).toHaveLength(1);
    expect(rightContext.pages()).toHaveLength(1);
    const page = leftContext.pages()[0]!;
    phase = "navigating the left page";
    await page.goto(origin);
    expect(await page.evaluate(() => document.title)).toBe("Home CDP fixture");
    phase = "waiting for the popup";
    const [popup] = await Promise.all([
      page.waitForEvent("popup", { timeout: 5_000 }),
      page.evaluate(() => {
        window.open("/popup");
      }),
    ]);
    expect(await popup.title()).toBe("Home CDP fixture");
    phase = "checking context cookies";
    await leftContext.addCookies([{ name: "profile", value: "granted", url: origin }]);
    expect(await leftContext.cookies(origin)).toMatchObject([
      { name: "profile", value: "granted" },
    ]);
    await expect(rightContext.cookies()).rejects.toThrow("requires a whole browser context grant");
    expect(browser.listStandardCdpAttachmentsForBinding(a.agentBindingId)).toEqual([
      {
        browserSessionId: one,
        profileId: profile.id,
        mode: "whole-context",
        since: expect.any(String),
      },
    ]);
    expect(left.isConnected(), "The left client should still be connected before Stop").toBe(true);
    phase = "waiting for the left client to disconnect";
    const stopped = waitForDisconnect(left, signal);
    browser.closeStandardCdpForBinding(a.agentBindingId, "Stopped by owner.");
    await stopped;
    expect(browser.listStandardCdpAttachmentsForBinding(a.agentBindingId)).toEqual([]);
    phase = "driving the remaining client";
    const sibling = rightContext.pages()[0]!;
    await sibling.goto(origin + "/sibling");
    expect(await sibling.evaluate(() => document.title)).toBe("Home CDP fixture");
    expect((await store.getBrowserSessionForOwner(one, a.ownerId))?.state).toBe("ready");
    expect((await store.getBrowserSessionForOwner(two, b.ownerId))?.state).toBe("ready");
    phase = "waiting for the right client to disconnect";
    expect(right.isConnected(), "The right client should still be connected before Stop").toBe(
      true,
    );
    await Promise.all([waitForDisconnect(right, signal), browser.stop(b.ownerId, two)]);
  },
);

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "keeps a working Playwright connection while the Home's store answers its authority checks too slowly, and the agent sees only delay",
  async ({ signal }) => {
    const { first, browser, store, clients, homeUrl, origin } = await startRelayFixture(
      false,
      signal,
    );
    const authority = { agentBindingId: `run:${first.runId}`, ownerId: first.userId };
    const profile = await browser.createProfile({
      homeRunnerId: first.runnerId,
      ownerId: first.userId,
      name: "Standard CDP slow store",
      idempotencyKey: "standard-cdp-slow-store",
    });
    const { session } = await browser.openAgentSession({ ...authority, profileId: profile.id });
    const ticket = await browser.issueStandardCdpTicket({
      authority,
      browserSessionId: session.id,
      mode: "whole-context",
    });
    const client = await chromium.connectOverCDP(homeUrl + ticket.path);
    clients.push(client);
    const page = client.contexts()[0]!.pages()[0]!;
    await page.goto(origin);
    expect(await page.evaluate(() => document.title)).toBe("Home CDP fixture");
    // Until the test lets it answer, every read the authority check makes outlasts the check's own
    // deadline, as on a Home under load: no check answers, none refuses.
    const read = store.listActiveBrowserSessionsForAgentBinding.bind(store);
    const answering = Promise.withResolvers<void>();
    let slow = true;
    const slowReads = vi
      .spyOn(store, "listActiveBrowserSessionsForAgentBinding")
      .mockImplementation(async (...args) => {
        if (slow) await answering.promise;
        return read(...args);
      });
    try {
      // Held until a check answers, then answered once; the connection never ends.
      const answered = page.evaluate((value) => value * 2, 21);
      // Three checks went unanswered (each past its one-second deadline) while it waited.
      await vi.waitFor(() => expect(slowReads.mock.calls.length).toBeGreaterThanOrEqual(3), {
        timeout: 20_000,
        interval: 100,
      });
      expect(client.isConnected()).toBe(true);
      slow = false;
      answering.resolve();
      expect(await answered).toBe(42);
      expect(client.isConnected()).toBe(true);
    } finally {
      slow = false;
      answering.resolve();
      slowReads.mockRestore();
    }
    for (let index = 0; index < 3; index++)
      expect(await page.evaluate((value) => value + 1, index)).toBe(index + 1);
    expect(client.isConnected()).toBe(true);
  },
);

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "asks the store once per command, the browser service's own check, and no more for the relay",
  async ({ signal }) => {
    const { first, browser, store, clients, homeUrl, origin } = await startRelayFixture(
      false,
      signal,
    );
    const authority = { agentBindingId: `run:${first.runId}`, ownerId: first.userId };
    const profile = await browser.createProfile({
      homeRunnerId: first.runnerId,
      ownerId: first.userId,
      name: "Standard CDP check rate",
      idempotencyKey: "standard-cdp-check-rate",
    });
    const { session } = await browser.openAgentSession({ ...authority, profileId: profile.id });
    const ticket = await browser.issueStandardCdpTicket({
      authority,
      browserSessionId: session.id,
      mode: "whole-context",
    });
    const client = await chromium.connectOverCDP(homeUrl + ticket.path);
    clients.push(client);
    const page = client.contexts()[0]!.pages()[0]!;
    await page.goto(origin);
    // One read of the binding's sessions per authority check.
    const checks = vi.spyOn(store, "listActiveBrowserSessionsForAgentBinding");
    const window = 5_000;
    const count = async (work: (until: number) => Promise<number>) => {
      checks.mockClear();
      const until = Date.now() + window;
      const commands = await work(until);
      await vi.waitUntil(() => Date.now() >= until, { timeout: window + 1_000, interval: 50 });
      return { checks: checks.mock.calls.length, commands };
    };
    try {
      const idle = await count(async () => 0);
      const busy = await count(async (until) => {
        let commands = 0;
        while (Date.now() < until) {
          await page.evaluate((value) => value + 1, commands);
          commands++;
        }
        return commands;
      });
      console.log(
        `standard CDP checks in ${window} ms: idle ${idle.checks}; busy ${busy.checks} for ${busy.commands} commands`,
      );
      expect(busy.commands).toBeGreaterThan(20);
      // The periodic recheck keeps the relay's authority fresh: a command adds only the browser
      // service's own check as it writes it, which also readies the session it reaches.
      expect(busy.checks).toBeLessThanOrEqual(idle.checks + busy.commands + 3);
    } finally {
      checks.mockRestore();
    }
  },
);

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "relays a command and a full-page screenshot larger than 1 MiB through Home and a Device",
  async ({ signal }) => {
    const { first, browser, clients, homeUrl, origin } = await startRelayFixture(false, signal);
    const authority = { agentBindingId: `run:${first.runId}`, ownerId: first.userId };
    const profile = await browser.createProfile({
      homeRunnerId: first.runnerId,
      ownerId: first.userId,
      name: "Standard CDP large frames",
      idempotencyKey: "standard-cdp-large-frames",
    });
    const { session } = await browser.openAgentSession({ ...authority, profileId: profile.id });
    const ticket = await browser.issueStandardCdpTicket({
      authority,
      browserSessionId: session.id,
      mode: "whole-context",
    });
    expect(ticket.mode).toBe("whole-context");
    const client = await chromium.connectOverCDP(homeUrl + ticket.path);
    clients.push(client);
    const page = client.contexts()[0]!.pages()[0]!;
    await page.goto(origin);
    await checkPageCdp(page, signal);
    const largeArgument = "x".repeat(1_100_000);
    expect(await page.evaluate((value) => value.length, largeArgument)).toBe(largeArgument.length);
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 680;
      canvas.height = 640;
      const ctx = canvas.getContext("2d")!;
      const pixels = ctx.createImageData(canvas.width, canvas.height);
      const bytes = new Uint8Array(pixels.data.length);
      for (let offset = 0; offset < bytes.length; offset += 65_536)
        crypto.getRandomValues(bytes.subarray(offset, offset + 65_536));
      for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255;
      pixels.data.set(bytes);
      ctx.putImageData(pixels, 0, 0);
      document.body.append(canvas);
    });
    const png = await page.screenshot({ fullPage: true, timeout: 8_000 });
    expect(png.length).toBeGreaterThan(1_048_576);
  },
);

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "wakes a sleeping tab for browser_connect and hands it over once its page has loaded, never as a closed page (TS11)",
  async ({ signal }) => {
    const { first, database, browser, tabs, clients, homeUrl, origin } = await startRelayFixture(
      true,
      signal,
      true,
    );
    if (!tabs) throw new Error("The fixture has no tab catalog.");
    const { connection, work, owner } = await startConnectedWork(database, first.userId);
    const authority = { agentBindingId: work.bindingId, ownerId: first.userId };
    const profile = await browser.createProfile({
      homeRunnerId: first.runnerId,
      ownerId: first.userId,
      name: "Sleeping seed",
      idempotencyKey: "standard-cdp-sleeping-profile",
    });
    // The runtime's ledgers (in this process): the tab's own puts it to sleep, as its sleeper would.
    const ledgers = new Set<SurfaceLedger>();
    const start = SurfaceLedger.prototype.start;
    const spy = vi.spyOn(SurfaceLedger.prototype, "start").mockImplementation(function (
      this: SurfaceLedger,
      ...args: Parameters<SurfaceLedger["start"]>
    ) {
      ledgers.add(this);
      return start.apply(this, args);
    });
    const actor = { kind: "browser-binding", authority, owner } as const;
    const target = { kind: "page", profileId: profile.id, url: origin } as const;
    const write = await browser.pageTabs.open(actor, target, "standard-cdp-sleeping-tab");
    await tabs.open(write, "standard-cdp-sleeping-tab", target);
    await browser.pageTabs.admitted!(write);
    spy.mockRestore();
    const row = await tabs.get(first.userId, write.id);
    if (!row) throw new Error("The fixture has no task tab.");
    const surfaceId = row.id as unknown as Parameters<SurfaceLedger["stateOf"]>[0];
    const ledger = [...ledgers].find((candidate) => candidate.stateOf(surfaceId) === "live");
    if (!ledger) throw new Error("The tab's ledger was not found.");
    await vi.waitFor(async () =>
      expect(await ledger.documentLoaded(surfaceId, 1_000)).toBe("loaded"),
    );
    // Accepted once the browser's look for the tab helper has ended.
    await vi.waitFor(async () => expect(await ledger.sleep(surfaceId, () => null)).toBe(true), {
      timeout: 15_000,
      interval: 250,
    });
    await vi.waitFor(() =>
      expect(browser.tabStateOf(row.pageBinding!.sessionId, surfaceId)).toBe("suspended"),
    );
    // browser_connect's bind, then its ticket and connection.
    const seed = await browser.pageTabs.bindBrowserScript!(actor, row);
    if (connection.grantRevision === undefined) throw new Error("No grant revision.");
    const ticket = await browser.issueStandardCdpTicket({
      authority,
      browserSessionId: seed.sessionId,
      seedTabId: seed.tabId,
      mode: "session",
      operationWitness: {
        grantRevision: connection.grantRevision,
        mode: "full-access",
        targetGeneration: row.generation,
      },
    });
    const client = await chromium.connectOverCDP(homeUrl + ticket.path, { noDefaults: true });
    clients.push(client);
    const page = client.contexts()[0]!.pages()[0]!;
    expect(await page.evaluate(() => [document.readyState, document.title])).toEqual([
      "complete",
      "Home CDP fixture",
    ]);
  },
);

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "ends an existing CDP attachment when the person lowers its agent's access mode and admits a fresh one",
  async ({ signal }) => {
    const { first, database, tabs, browser, clients, homeUrl, origin } = await startRelayFixture(
      true,
      signal,
    );
    if (!tabs) throw new Error("The CDP mode fixture has no tab catalog.");
    const { connection, work, owner } = await startConnectedWork(database, first.userId);
    const authority = { agentBindingId: work.bindingId, ownerId: first.userId };
    const modeProfile = await browser.createProfile({
      homeRunnerId: first.runnerId,
      ownerId: first.userId,
      name: "CDP mode change",
      idempotencyKey: "standard-cdp-mode-profile",
    });
    const actor = { kind: "browser-binding", authority, owner } as const;
    const target = { kind: "page", profileId: modeProfile.id, url: "about:blank" } as const;
    const write = await browser.pageTabs.open(actor, target, "standard-cdp-mode-tab");
    await tabs.open(write, "standard-cdp-mode-tab", target);
    await browser.pageTabs.admitted!(write);
    const row = await tabs.get(first.userId, write.id);
    if (!row) throw new Error("The CDP mode fixture has no task tab.");
    const seed = await browser.pageTabs.bindBrowserScript!(actor, row);
    const request = {
      authority,
      browserSessionId: seed.sessionId,
      seedTabId: seed.tabId,
      mode: "session",
    } as const;
    if (connection.grantRevision === undefined)
      throw new Error("The CDP mode fixture has no grant revision.");
    const witness = {
      grantRevision: connection.grantRevision,
      mode: "full-access",
      targetGeneration: row.generation,
    } as const;
    const cap = Date.now() + 120_000;
    const capped = await browser.issueStandardCdpTicket({
      ...request,
      authority: { ...authority, expiresAt: cap },
      operationWitness: witness,
    });
    expect(capped.connectionExpiresAt).toBe(cap);
    expect(browser.standardCdpTickets.consume(capped.ticket)?.authority.expiresAt).toBe(cap);
    for (const operationWitness of [
      { ...witness, grantRevision: witness.grantRevision + 1 },
      { ...witness, targetGeneration: witness.targetGeneration + 1 },
    ]) {
      await expect(
        browser.issueStandardCdpTicket({ ...request, operationWitness }),
      ).rejects.toThrow("This browser authority changed. Request a new attachment.");
    }
    const connect = async (
      mode: "full-access" | "approval-required",
      grantRevision = witness.grantRevision,
    ) => {
      const ticket = await browser.issueStandardCdpTicket({
        ...request,
        operationWitness: { ...witness, mode, grantRevision },
      });
      expect(ticket.mode).toBe("session");
      if (mode === "approval-required")
        expect(ticket.connectionExpiresAt).toBeGreaterThan(Date.now() + 590_000);
      else expect(ticket.connectionExpiresAt).toBeUndefined();
      const client = await chromium.connectOverCDP(homeUrl + ticket.path, { noDefaults: true });
      clients.push(client);
      return { client, page: client.contexts()[0]!.pages()[0]! };
    };
    const { client, page: before } = await connect("full-access");
    await before.goto(origin);
    expect(await before.title()).toBe("Home CDP fixture");
    await checkPageCdp(before, signal, true);
    // An agent's work is in no task: its mode is its connection's, and lowering it is a narrowing.
    await Promise.all([
      waitForDisconnect(client, signal),
      new AgentConnectionStore(database).update(first.userId, {
        connectionId: connection.id,
        expectedRevision: witness.grantRevision,
        accessMode: "approval-required",
      }),
    ]);
    await expect(before.evaluate(() => document.title)).rejects.toThrow();
    await expect(
      browser.issueStandardCdpTicket({ ...request, operationWitness: witness }),
    ).rejects.toThrow("This browser authority changed. Request a new attachment.");
    const fresh = await connect("approval-required", witness.grantRevision + 1);
    expect(await fresh.page.title()).toBe("Home CDP fixture");

    const refuseWrite = Promise.withResolvers<void>();
    const retrying = Promise.withResolvers<void>();
    const permitClose = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let unrecordedId: typeof seed.tabId | undefined;
    const catalog = vi.spyOn(tabs, "recordPage").mockImplementation(async (write) => {
      unrecordedId = write.id;
      await refuseWrite.promise;
      throw new Error("Fixture refuses the connected page catalog write.");
    });
    const close = SurfaceLedger.prototype.closeDurableSurface;
    let attempts = 0;
    const physical = vi
      .spyOn(SurfaceLedger.prototype, "closeDurableSurface")
      .mockImplementation(async function (this: SurfaceLedger, id) {
        if (id !== unrecordedId) return close.call(this, id);
        if (++attempts === 1)
          throw new BrowserRuntimeError("conflict", "Fixture refuses the first physical close.");
        retrying.resolve();
        await permitClose.promise;
        await close.call(this, id);
        closed.resolve();
      });
    try {
      const unrecorded = await fresh.page.context().newPage();
      const disconnected = waitForDisconnect(fresh.client, signal);
      refuseWrite.resolve();
      await disconnected;
      await expect(unrecorded.evaluate(() => 42)).rejects.toThrow();
      const withinClose = {
        signal,
        timeoutError: () => new Error("Physical close did not settle."),
      };
      await withTimeout(retrying.promise, 5_000, withinClose);
      permitClose.resolve();
      await withTimeout(closed.promise, 5_000, withinClose);
      expect(unrecordedId).toBeDefined();
      expect(await tabs.get(first.userId, unrecordedId!, true)).toBeNull();
    } finally {
      catalog.mockRestore();
      physical.mockRestore();
      refuseWrite.resolve();
      permitClose.resolve();
    }
  },
);

it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)(
  "closes the page of every tab the person closes, the direct-work page and the Run page alike, when their tabs share a connection lineage",
  async ({ signal }) => {
    const { first, database, store, tabs, browser, clients, homeUrl, origin, engines } =
      await startRelayFixture(true, signal);
    if (!tabs) throw new Error("The CDP lineage fixture has no tab catalog.");
    const { connection, work, owner: agent } = await startConnectedWork(database, first.userId);
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id })
      .where("id", "=", first.threadId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("runs")
      .set({
        connectionId: connection.id,
        admittedGrantRevision: connection.grantRevision,
        admittedAccessMode: "full-access",
      })
      .where("id", "=", first.runId)
      .executeTakeFirstOrThrow();
    const profile = await browser.createProfile({
      homeRunnerId: first.runnerId,
      ownerId: first.userId,
      name: "CDP close lineage",
      idempotencyKey: "standard-cdp-close-lineage-profile",
    });
    const open = (binding: string, by: WorkOwner, key: string) =>
      openRelayPage(browser, tabs, first.userId, profile.id, binding, by, key);
    const run = await open(
      `run:${first.runId}`,
      { kind: "task", threadId: first.threadId },
      "close-lineage-run",
    );
    const direct = await open(work.bindingId, agent, "close-lineage-direct");
    const connect = async ({ authority, seed }: typeof direct) => {
      const ticket = await browser.issueStandardCdpTicket({
        authority,
        browserSessionId: seed.sessionId,
        seedTabId: seed.tabId,
        mode: "session",
      });
      const client = await chromium.connectOverCDP(homeUrl + ticket.path, { noDefaults: true });
      clients.push(client);
      return client.contexts()[0]!;
    };
    const directContext = await connect(direct);
    const directPage = directContext.pages()[0]!;
    await directPage.goto(origin + "/direct");
    const runContext = await connect(run);
    const runPage = runContext.pages().find((page) => page.url() === "about:blank")!;
    await runPage.goto(origin + "/run");
    const unexpected = async () => {
      throw new Error("The page-close test does not use native tabs.");
    };
    const service = new TabService({
      store: tabs,
      devices: store,
      pages: browser.pageTabs,
      nativeTargets: {
        resolveWindow: unexpected,
        windowState: unexpected,
        phoneState: unexpected,
        openOwnerView: unexpected,
        closeOwnerViews: unexpected,
        onTargetAcquired: () => () => {},
      },
      plugins: { page: unexpected, pages: unexpected },
      computer: unexpected,
      canRead: async () => true,
      readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      onError: (error) => {
        throw error;
      },
    });
    const owner = { kind: "person", ownerId: first.userId } as const;
    try {
      const tabPublished = Promise.withResolvers<TabId>();
      const recordPage = tabs.recordPage.bind(tabs);
      const captureTab = vi.spyOn(tabs, "recordPage").mockImplementation(async (write, ...rest) => {
        const row = await recordPage(write, ...rest);
        if (write.pageBinding.sessionId === direct.seed.sessionId) tabPublished.resolve(write.id);
        return row;
      });
      const retryUrl = origin + "/close-retry";
      const { retryPage, retryId } = await (async () => {
        try {
          const retryPage = await directContext.newPage();
          await retryPage.goto(retryUrl);
          const retryId = await withTimeout(tabPublished.promise, 5_000, {
            signal,
            timeoutError: () => new Error("The managed page was not recorded in Tabs."),
          });
          return { retryPage, retryId };
        } finally {
          captureTab.mockRestore();
        }
      })();
      expect(await tabs.get(first.userId, retryId)).toMatchObject({
        openedBy: { connectionId: connection.id },
        closedAt: null,
      });
      const engine = engines.get(profile.id);
      if (!engine) throw new Error("Chromium did not start for the close fixture.");
      const targets = async () =>
        (await engine.cdp.send("Target.getTargets")) as {
          targetInfos: { targetId: string; url: string }[];
        };
      const retryTarget = (await targets()).targetInfos.find(({ url }) => url === retryUrl);
      if (!retryTarget) throw new Error("Chromium did not report the page for this close test.");
      const { targetId } = retryTarget;
      const channel = await directContext.newCDPSession(retryPage);
      const root = await directContext.browser()!.newBrowserCDPSession();
      const retryArrived = Promise.withResolvers<void>();
      const allowClose = Promise.withResolvers<void>();
      const physicalClose = Promise.withResolvers<void>();
      const close = SurfaceLedger.prototype.closeDurableSurface;
      let attempts = 0;
      const failClose = vi
        .spyOn(SurfaceLedger.prototype, "closeDurableSurface")
        .mockImplementation(async function (this: SurfaceLedger, id) {
          if (id !== retryId) return close.call(this, id);
          if (++attempts === 1)
            throw new BrowserRuntimeError("conflict", "Fixture refuses the first physical close.");
          retryArrived.resolve();
          await allowClose.promise;
          await close.call(this, id);
          physicalClose.resolve();
        });
      try {
        expect(await service.close(owner, [retryId], "close-with-runtime-refusal")).toEqual({
          closed: [retryId],
          failed: [],
        });
        expect(attempts).toBeGreaterThanOrEqual(1);
        expect((await targets()).targetInfos.map((target) => target.targetId)).toContain(targetId);
        await expect(channel.send("Runtime.evaluate", { expression: "42" })).rejects.toThrow();
        const visible = await root.send("Target.getTargets");
        expect(visible.targetInfos.map((target) => target.targetId)).not.toContain(targetId);
        await expect(
          root.send("Target.attachToTarget", { targetId, flatten: true }),
        ).rejects.toThrow();
        expect(await directPage.evaluate(() => location.pathname)).toBe("/direct");
        await withTimeout(retryArrived.promise, 5_000, {
          signal,
          timeoutError: () => new Error("The Home did not retry the physical close."),
        });
        allowClose.resolve();
        await withTimeout(physicalClose.promise, 5_000, {
          signal,
          timeoutError: () => new Error("The Runtime did not confirm the retried close."),
        });
        expect((await targets()).targetInfos.map((target) => target.targetId)).not.toContain(
          targetId,
        );
      } finally {
        allowClose.resolve();
        failClose.mockRestore();
        await root.detach();
      }

      // Closing a tab ends its page, whoever opened it: the Run's page ends with its tab too.
      const ended = [directPage, runPage].map((page) => page.waitForEvent("close", { timeout: 0 }));
      const outcome = await service.close(owner, [direct.id, run.id], "close-same-lineage");
      expect(outcome.failed).toEqual([]);
      expect(outcome.closed).toHaveLength(2);
      expect(outcome.closed).toEqual(expect.arrayContaining([direct.id, run.id]));
      await Promise.all(ended);
    } finally {
      service.dispose();
    }
  },
);

async function openRelayPage(
  browser: BrowserService,
  tabs: TabStore,
  ownerId: UserId,
  profileId: BrowserProfileId,
  binding: string,
  by: WorkOwner,
  key: string,
) {
  const authority = { ownerId, agentBindingId: binding };
  const actor = { kind: "browser-binding", authority, owner: by } as const;
  const target = { kind: "page", profileId, url: "about:blank" } as const;
  const write = await browser.pageTabs.open(actor, target, key);
  await tabs.open(write, key, target);
  await browser.pageTabs.admitted!(write);
  const row = await tabs.get(ownerId, write.id);
  if (!row) throw new Error("Expected an open task tab.");
  const seed = await browser.pageTabs.bindBrowserScript!(actor, row);
  return { authority, id: row.id, seed };
}

async function directFixture(signal: AbortSignal, holdMs = 0) {
  const relay = await startRelayFixture(true, signal, true, true, holdMs);
  const { first, browser, store, direct, tabs, homeUrl, clients } = relay;
  if (!direct || !tabs) throw new Error("Missing direct browser fixture");
  const ownerId = first.userId;
  const profile = await browser.createProfile({
    ownerId,
    homeRunnerId: first.runnerId,
    name: "Direct",
    idempotencyKey: "direct",
  });
  const remote = await direct.serve(homeUrl, relay.homeServer);
  const agent = await connectAgent(store, remote, {
    userId: ownerId,
    accessMode: "full-access",
    grant: { scope: "everything" },
  });
  const use = (code: string) =>
    agent.client.callTool({
      name: "browser_use",
      arguments: { profileId: profile.id, code, reason: "Read the page" },
    });
  const run = async (code: string) => {
    const result = await use(code);
    expect(result.isError, text(result)).not.toBe(true);
    return (result.content as { text: string }[])[0]?.text ?? "";
  };
  const tab = async (code: string) => TabIdSchema.parse(JSON.parse(await run(code)));
  const connect = async (tabId: TabId, mode: "session" | "whole-context") => {
    const result = await agent.client.callTool({
      name: "browser_connect",
      arguments: { tabId, reason: "Read the page" },
    });
    expect(result.isError, text(result)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ mode });
    const { endpoint, expiresAt, connectionExpiresAt, duration } = result.structuredContent as {
      endpoint: string;
      expiresAt: string;
      connectionExpiresAt?: string;
      duration: string;
    };
    expect(new URL(endpoint).origin).toBe(remote.origin.replace(/^http/u, "ws"));
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + 60_000);
    if (mode === "session") {
      expect(connectionExpiresAt).toBeUndefined();
      expect(duration).toContain("as long as your browser access");
    } else {
      expect(Date.parse(connectionExpiresAt!) - Date.now()).toBeGreaterThan(590_000);
      expect(duration).toContain("exclusive connection lasts up to 10 minutes");
    }
    const client = await chromium.connectOverCDP(endpoint);
    clients.push(client);
    return client.contexts()[0]!;
  };
  return { ...relay, ...direct, tabs, ownerId, profile, agent, use, run, tab, connect };
}
const text = (result: Record<string, unknown>) => JSON.stringify(result.content);
const directTest = it.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);

directTest("ends an open plugin browser connection when its parent stops", async ({ signal }) => {
  const { database, ownerId, agent, profile, browser, tabs, clients, homeUrl, agentWork } =
    await directFixture(signal);
  const { pluginId } = await publishTestPlugin(database, {
    ownerId,
    name: "Page reader",
    publishKey: randomUUID(),
    originConnectionId: agent.id,
    pages: { sha256: "a".repeat(64), sizeBytes: 10 },
    pageSource: "pages",
  });
  const connections = new AgentConnectionStore(database);
  await connections.bindPlugin({
    userId: ownerId,
    pluginId,
    subject: commandSubject(`connection:${agent.id}`),
    connection: { grant: { scope: "everything" }, accessMode: "full-access" },
    widening: "parent-delegation",
  });
  const child = await connections.pluginBinding(ownerId, pluginId, 1);
  const connectionId = AgentConnectionIdSchema.parse(child?.id);
  const work = await openAgentWork(database, { userId: ownerId, connectionId });
  const { authority, seed } = await openRelayPage(
    browser,
    tabs,
    ownerId,
    profile.id,
    work.bindingId,
    { kind: "agent", connectionId },
    "child",
  );
  const ticket = await browser.issueStandardCdpTicket({
    authority,
    browserSessionId: seed.sessionId,
    seedTabId: seed.tabId,
    mode: "session",
  });
  const client = await chromium.connectOverCDP(homeUrl + ticket.path);
  clients.push(client);
  await Promise.all([
    waitForDisconnect(client, signal),
    agentWork.stop({ ownerUserId: ownerId, connectionId: agent.id }),
  ]);
});

for (const ending of [
  "company limit",
  "move seal",
  "access expiry",
  "Stop",
  "Disconnect",
  "profile removal",
  "grant revision",
  "browser shutdown",
  "computer removal",
] as const)
  directTest(`keeps a session past ten minutes and ends it on ${ending}`, async ({ signal }) => {
    const {
      first,
      ownerId,
      browser,
      tabs,
      profile,
      tab,
      origin,
      connect,
      agent,
      database,
      agentWork,
      engines,
      sealedHome,
    } = await directFixture(signal);
    // A second holder makes this a session connection on a runtime supporting both modes.
    await openRelayPage(
      browser,
      tabs,
      ownerId,
      profile.id,
      `run:${first.runId}`,
      { kind: "task", threadId: first.threadId },
      "shared",
    );
    const id = await tab(`return (await newPage("${origin}")).tabId`);
    const context = await connect(id, "session");
    const page = context.pages().find((page) => page.url() === origin + "/")!;
    const now = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 11 * 60_000);
    try {
      expect(await page.evaluate(() => document.title)).toBe("Home CDP fixture");
    } finally {
      clock.mockRestore();
    }
    // These changes deliberately bypass the Home's socket hooks. Its idle check must
    // notice them even if the agent sends nothing else.
    const end = async () => {
      const connections = new AgentConnectionStore(database);
      switch (ending) {
        case "company limit":
          return putCompanyInForce(database, { limits: { access: "approval-required" } });
        case "move seal":
          return sealedHome.fence(true);
        case "access expiry":
          return database
            .updateTable("agentConnections")
            .set({ expiresAt: new Date(now() - 1000) })
            .where("id", "=", agent.id)
            .execute();
        case "Stop":
          return agentWork.stop({ ownerUserId: ownerId, connectionId: agent.id });
        case "Disconnect":
          return connections.revoke(ownerId, agent.id);
        case "browser shutdown":
          return engines.get(profile.id)!.close();
        case "computer removal":
          return database
            .updateTable("runners")
            .set({ revokedAt: new Date() })
            .where("id", "=", first.runnerId)
            .execute();
        case "profile removal":
        case "grant revision": {
          const { grantRevision } = await database
            .selectFrom("agentConnections")
            .select("grantRevision")
            .where("id", "=", agent.id)
            .executeTakeFirstOrThrow();
          return connections.update(ownerId, {
            connectionId: agent.id,
            expectedRevision: grantRevision,
            grant: {
              scope: "selected",
              tasks: false,
              resources:
                ending === "profile removal"
                  ? []
                  : [{ kind: "browser-profile", profileId: profile.id }],
            },
          });
        }
      }
    };
    await Promise.all([waitForDisconnect(context.browser()!, signal), end()]);
  });

directTest(
  "recovers at the page-handle limit after failed scripts",
  async ({ signal }) => {
    const work = await directFixture(signal);
    const left: string[] = [];
    // Each call leaves its real Chromium pages open when it throws. Blank pages and batches
    // exercise accumulation across failed calls without navigating or serially opening 16 pages.
    for (let batch = 0; batch < 4; batch++) {
      const result = await work.use(`
        const opened = await Promise.all(Array.from({ length: 4 }, () => newPage("about:blank")));
        for (const page of opened) print(page.tabId);
        throw new Error("before its close");
      `);
      expect(result.isError, text(result)).toBe(true);
      expect(text(result)).toContain("before its close");
      const tabIds = text(result).match(/(?:tab|surface)_[A-Za-z0-9-]+/gu) ?? [];
      expect(tabIds, text(result)).toHaveLength(4);
      left.push(...tabIds);
    }
    expect(new Set(left).size).toBe(16);

    const refused = await work.use('return (await newPage("about:blank")).tabId;');
    expect(refused.isError, text(refused)).toBe(true);
    expect(text(refused)).toContain(
      "At most 16 page handles may be open in a browser context, and pages your earlier scripts opened stay open until they are closed.",
    );
    expect(text(refused)).toContain(
      "List them with pages(), and close each one you no longer need with (await openPage(tabId)).close().",
    );

    const cleared = await work.use(`
      const left = new Set(${JSON.stringify(left)});
      const listed = (await pages()).filter(({ tabId }) => left.has(tabId));
      if (listed.length !== left.size) throw new Error("Some of the pages left open were missing from pages().");
      await Promise.all(listed.map(async ({ tabId }) => {
        const page = await openPage(tabId);
        await page.close();
      }));
      return (await pages()).map(({ tabId }) => tabId);
    `);
    expect(cleared.isError, text(cleared)).not.toBe(true);
    for (const tabId of left) expect(text(cleared)).not.toContain(tabId);

    // Closed pages count no more: the agent opens a new one.
    const next = await work.use(
      'const page = await newPage("about:blank"); const id = page.tabId; await page.close(); return id;',
    );
    expect(next.isError, text(next)).not.toBe(true);
  },
  60_000,
); // 22 s on GitHub's machines when all is well

directTest(
  "drops script globals and handles when the grant narrows, keeping the agent's page",
  async ({ signal }) => {
    const { browser, ownerId, profile, agent, tab, run, database, store, origin } =
      await directFixture(signal);
    const { session } = await browser.start({ ownerId, profileId: profile.id });
    const [person] = await browser.savedPages(ownerId, session.id);
    expect(person?.openedBy).toBe("person");
    const id = JSON.stringify(person!.id);
    const mine = await tab(
      `globalThis.theirs = await openPage(${id});
       globalThis.mine = await newPage("${origin}");
       return mine.tabId;`,
    );
    expect(JSON.parse(await run("return [typeof theirs, typeof mine]"))).toEqual([
      "object",
      "object",
    ]);
    const { grantRevision } = await database
      .selectFrom("agentConnections")
      .select("grantRevision")
      .where("id", "=", agent.id)
      .executeTakeFirstOrThrow();
    await new AgentConnectionStore(store.database).update(ownerId, {
      connectionId: agent.id,
      expectedRevision: grantRevision,
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: profile.id }],
      },
    });
    expect(
      JSON.parse(
        await run(`
          let refusal;
          try { await openPage(${id}); } catch (error) { refusal = error.code; }
          const page = await openPage(${JSON.stringify(mine)});
          return [typeof theirs, typeof mine, refusal, await page.evaluate(() => document.title)];
        `),
      ),
    ).toEqual(["undefined", "undefined", "not_found", "Home CDP fixture"]);
  },
);

directTest(
  "names no tab for whole-context browser_connect and clears Watch and the badge on script close",
  async ({ signal }) => {
    const {
      ownerId,
      agent,
      tab,
      run,
      connect,
      origin,
      browser,
      tabs,
      database,
      changes,
      agentWork,
    } = await directFixture(signal);
    const first = await tab(`return (await newPage("${origin}/first")).tabId`);
    const last = await tab(`globalThis.last=await newPage("${origin}/last");return last.tabId`);
    const row = (await tabs.get(ownerId, last))!;
    const held = async () => (await browser.pageTabs.state!(ownerId, row, database)).usedBy;
    const connectionId = agent.id;
    expect(await held()).toContainEqual({ connectionId, since: expect.any(String) });
    expect(changes.at(-1)).toEqual({ connectionId, place: { kind: "tab", tabId: last } });
    const before = changes.length;
    const context = await connect(first, "whole-context");
    const page = context.pages().find((page) => page.url() === origin + "/first")!;
    expect(await page.title()).toBe("Home CDP fixture");
    expect(changes).toHaveLength(before);
    await run("await last.close()");
    await browser.flushPendingTabDescriptors();
    expect(await held()).toEqual([]);
    expect(agentWork.liveWork.places(ownerId)).toEqual([]);
  },
);

directTest(
  "keeps the Run's clipboard apart from connected agents and denies page permissions through the relay",
  async ({ signal }) => {
    const { first, ownerId, browser, profile, clients, homeUrl, origin, tabs, tab, run, connect } =
      await directFixture(signal);
    const { authority, seed } = await openRelayPage(
      browser,
      tabs,
      ownerId,
      profile.id,
      `run:${first.runId}`,
      { kind: "task", threadId: first.threadId },
      "clipboard-run",
    );
    const ticket = await browser.issueStandardCdpTicket({
      authority,
      browserSessionId: seed.sessionId,
      seedTabId: seed.tabId,
      mode: "session",
    });
    const client = await chromium.connectOverCDP(homeUrl + ticket.path, { noDefaults: true });
    clients.push(client);
    const context = client.contexts()[0]!;
    const page = context.pages()[0]!;
    await page.goto(origin);
    const cdp = await context.newCDPSession(page);
    const sentinel = randomUUID();
    await page.evaluate((value) => {
      const input = document.createElement("input");
      document.body.append(input);
      input.value = value;
      input.select();
    }, sentinel);
    const chord = async (command: "copy" | "paste") => {
      const key = command === "copy" ? "c" : "v";
      for (const type of ["rawKeyDown", "keyUp"] as const)
        await cdp.send("Input.dispatchKeyEvent", {
          type,
          modifiers: 4,
          key,
          code: "Key" + key.toUpperCase(),
          ...(type === "rawKeyDown" ? { commands: [command] } : {}),
        });
    };
    await chord("copy");
    await page.locator("input").fill("");
    await expect(
      cdp.send("Browser.grantPermissions", { permissions: ["clipboardReadWrite"] }),
    ).rejects.toThrow("Clipboard permissions cannot be granted");
    const id = await tab(`globalThis.form=await newPage("${origin}/form");return form.tabId`);
    const blocked = JSON.parse(
      await run(`
        const messages = [];
        for (const key of ["Control+V", "Control+C", "Control+X"]) {
          try { await form.keyboard.press(key); } catch (error) { messages.push(error.message); }
        }
        return messages;
      `),
    );
    expect(blocked).toEqual(Array(3).fill(expect.stringContaining("clipboard is not available")));
    const agent = await connect(id, "session");
    const form = agent.pages().find((page) => page.url() === origin + "/form")!;
    await form.bringToFront();
    const raw = await agent.newCDPSession(form);
    await expect(
      raw.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "v",
        code: "KeyV",
        modifiers: 4,
        commands: ["paste"],
      }),
    ).rejects.toThrow("clipboard is not available");
    await expect(
      raw.send("Browser.grantPermissions", { permissions: ["geolocation"] }),
    ).rejects.toThrow("Browser permissions cannot be changed");
    // A real page request, on a secure origin with a user gesture, through the ticket.
    expect(
      await form.evaluate(
        () =>
          new Promise<number>((resolve) =>
            navigator.geolocation.getCurrentPosition(
              () => resolve(0),
              (error) => resolve(error.code),
              { timeout: 2000 },
            ),
          ),
      ),
    ).toBe(1);
    expect(
      await form.evaluate(() =>
        navigator.clipboard.readText().then(
          () => "read",
          (error) => error.name,
        ),
      ),
    ).toBe("NotAllowedError");
    await page.bringToFront();
    await page.locator("input").focus();
    await chord("paste");
    expect(await page.locator("input").inputValue()).toBe(sentinel);
  },
);

/** A connected agent of version 2 in a page of its browser, which holds a sign-in of the person's. */
async function copyingAgent(
  signal: AbortSignal,
  holdMs: number,
  mode: "session" | "whole-context",
) {
  const f = await directFixture(signal, holdMs);
  const { database, store, ownerId, agent, agentWork, browser, tabs, profile, first, origin } = f;
  if (mode === "session")
    await openRelayPage(
      browser,
      tabs,
      ownerId,
      profile.id,
      `run:${first.runId}`,
      { kind: "task", threadId: first.threadId },
      "shared",
    );
  const id = await f.tab(`return (await newPage("${origin}")).tabId`);
  const context = await f.connect(id, mode);
  const person = f.engines.get(profile.id)!.cdp;
  const signIn = { name: "basket-name", value: "basket-value" };
  await person.send("Storage.setCookies", { cookies: [{ ...signIn, url: origin }] });
  const questions = () =>
    database
      .selectFrom("requests")
      .select(["id", "status", "revision"])
      .where("originatingConnectionId", "=", agent.id)
      .orderBy("createdAt")
      .execute();
  const open = () =>
    vi.waitFor(async () => {
      const [question, ...more] = (await questions()).filter(({ status }) => status === "pending");
      expect(more).toEqual([]);
      if (!question) throw new Error("Nobody was asked.");
      const { presentation } = (await store.requests.get(question.id))!;
      return { ...question, presentation };
    });
  const answer = async (choice: "allow" | "deny") => {
    const question = await open();
    await agentWork.respond({
      requestId: question.id,
      expectedRevision: question.revision,
      resolvedBy: ownerId,
      response: { kind: "form", answers: { decision: [choice] } },
    });
  };
  const consent = async (connectionId: string = agent.id) =>
    (
      await database
        .selectFrom("agentConnections")
        .select("consentVersion")
        .where("id", "=", connectionId as never)
        .executeTakeFirstOrThrow()
    ).consentVersion;
  const notes = () =>
    database
      .selectFrom("agentOperations")
      .selectAll()
      .where("connectionId", "=", agent.id)
      .where("tool", "=", "browser_sign_ins_copy")
      .execute();
  const page = context.pages().find((page) => page.url() === origin + "/")!;
  const names = async () =>
    ((await person.send("Storage.getCookies")) as { cookies: { name: string }[] }).cookies.map(
      ({ name }) => name,
    );
  return { ...f, context, page, person, signIn, questions, open, answer, consent, notes, names };
}

for (const mode of ["session", "whole-context"] as const)
  directTest(
    `asks once before an agent of an earlier consent copies sign-ins in a ${mode}, keeps the yes and notes the copy`,
    async ({ signal }) => {
      const written: string[] = [];
      for (const stream of [process.stdout, process.stderr])
        vi.spyOn(stream, "write").mockImplementation((chunk) => !!written.push(String(chunk)));
      try {
        const f = await copyingAgent(signal, 20_000, mode);
        // Two commands at once wait on one question, and the agent's others go on.
        const reads = Promise.all([f.context.storageState(), f.context.cookies()]);
        const question = await f.open();
        expect(await f.page.evaluate("6 * 7")).toBe(42);
        expect(question.presentation).toMatchObject({
          kind: "form",
          title: "Let “Test agent” copy sign-ins from every browser you share?",
          detail: expect.stringContaining(
            `Browsers made for other agents are left out. ${allBrowsersAccessWarning}`,
          ),
          fields: [{ choices: [{ label: "Allow" }, { label: "Not now" }] }],
        });
        expect(await f.notes()).toEqual([]);
        await f.answer("allow");
        const [{ cookies }, listed] = await reads;
        expect(cookies).toEqual([expect.objectContaining(f.signIn)]);
        expect(listed).toEqual(cookies);
        expect(await f.questions()).toHaveLength(1);
        expect(await f.consent()).toBe(3);
        // Many reads are one entry: which agent, which browser, when.
        await f.context.storageState();
        // As are many changes, in one of their own.
        const changes = () =>
          f.database
            .selectFrom("agentOperations")
            .selectAll()
            .where("tool", "=", "browser_sign_ins_change")
            .execute();
        expect(await changes()).toEqual([]);
        await f.context.addCookies([{ ...f.signIn, url: f.origin }]);
        await f.context.clearCookies();
        expect(await changes()).toMatchObject([
          { connectionId: f.agent.id, state: "completed", target: { name: "Direct" } },
        ]);
        const [note, ...more] = await f.notes();
        expect(more).toEqual([]);
        const { operations } = await listAgentOperations(f.database, {
          userId: f.ownerId,
          connectionId: f.agent.id,
          limit: 2,
        });
        expect(operations).toMatchObject([
          { tool: "browser_sign_ins_change", decision: null, outcome: "completed" },
          { id: note!.id, decision: null, outcome: "completed" },
        ]);
        expect(note).toMatchObject({
          connectionId: f.agent.id,
          state: "completed",
          target: { grant: { kind: "browser-profile", profileId: f.profile.id }, name: "Direct" },
          completedAt: expect.any(Date),
        });
        const kept = await Promise.all(
          (["agentOperations", "requests"] as const).map((table) =>
            f.database.selectFrom(table).selectAll().execute(),
          ),
        );
        for (const secret of Object.values(f.signIn)) {
          expect(JSON.stringify(kept)).not.toContain(secret);
          expect(written.join("")).not.toContain(secret);
        }
        // Another process of this Home reads the same yes.
        const work = { connectionId: f.agent.id, generation: note!.generation };
        const later = new AgentWorkService({ store: f.store });
        later.liveWork.operationStarted(work, f.ownerId, {
          id: note!.id,
          tool: "browser_connect",
          target: note!.target,
        });
        const opened = later.connectionOpened(
          agentWorkBinding(work.connectionId, work.generation),
          `browser-profile:${f.profile.id}`,
          "another session",
        );
        expect(await opened!.signIns!.allowed()).toBe(true);
        opened!.release();
        later.shutdown();
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

for (const mode of ["session", "whole-context"] as const)
  directTest(
    `keeps cookie commands to the connection's agreement in a ${mode}, and asks no more after Not now`,
    async ({ signal }) => {
      const f = await copyingAgent(signal, 0, mode);
      const cdp = await f.context.newCDPSession(f.page);
      const send = (method: string, params = {}): Promise<unknown> =>
        Reflect.apply(cdp.send, cdp, [method, params]);
      const own = { ...f.signIn, value: "changed", url: f.origin };
      const commands = () => [
        () => f.context.storageState(),
        () => f.context.addCookies([own]),
        () => f.context.clearCookies(),
        () => send("Network.getCookies"),
        () => send("Network.setCookie", own),
        () => send("Network.setCookies", { cookies: [own] }),
        () => send("Network.deleteCookies", own),
      ];
      for (const command of commands())
        await expect(command()).rejects.toThrow("Opensteer asked the person whether you may copy");
      expect(await f.questions()).toHaveLength(1);
      await f.answer("deny");
      for (const command of commands())
        await expect(command()).rejects.toThrow("The person did not allow copying sign-ins");
      // A browser_use script has no cookie commands, whatever the agreement.
      for (const consentVersion of [3, 2]) {
        await f.database.updateTable("agentConnections").set({ consentVersion }).execute();
        for (const method of [
          "Storage.getCookies",
          "Network.getCookies",
          "Network.getAllCookies",
        ]) {
          const result = await f.use(`
            const page = await newPage("${f.origin}");
            return await page.cdp("${method}").finally(() => page.close());
          `);
          expect(result.isError, text(result)).toBe(true);
          expect(text(result)).toContain(`${method} is not available in this browser.`);
        }
      }
      expect(await f.questions()).toMatchObject([{ status: "declined" }]);
      expect(await f.consent()).toBe(2);
      expect(await f.notes()).toEqual([]);
      expect(await f.names()).toEqual([f.signIn.name]);
    },
  );

for (const mode of ["session", "whole-context"] as const)
  directTest(
    `gives cookie values in events by the connection's agreement in a ${mode}`,
    async ({ signal }) => {
      const f = await copyingAgent(signal, 0, mode);
      const cdp = await f.context.newCDPSession(f.page);
      const values = [f.signIn.value, "set-value"];
      const client: { method: string; params: object }[] = [];
      for (const method of [
        "Network.requestWillBeSent",
        "Network.requestWillBeSentExtraInfo",
        "Network.responseReceived",
        "Network.responseReceivedExtraInfo",
        "Fetch.requestPaused",
      ] as const)
        cdp.on(method, (params: object) => client.push({ method, params }));
      const byClient = async () => {
        client.length = 0;
        await f.page.goto(`${f.origin}/sets`);
        await vi.waitFor(() => expect(new Set(client.map(({ method }) => method)).size).toBe(5));
        return JSON.stringify(client);
      };
      const byScript = () =>
        f.run(`
          const page = await newPage("about:blank");
          await page.cdp("Network.enable");
          await page.gotoUrl("${f.origin}/sets");
          await page.waitForNetworkIdle();
          const events = page.drainEvents().filter(({ method }) => method.startsWith("Network."));
          await page.close();
          return events;
        `);
      const roads = async () => [await byClient(), await byScript()];
      const continuations: Promise<unknown>[] = [];
      const failures: unknown[] = [];
      const resume = ({ requestId }: { requestId: string }) => {
        continuations.push(
          cdp.send("Fetch.continueRequest", { requestId }).catch((error: unknown) => {
            failures.push(error);
          }),
        );
      };
      cdp.on("Fetch.requestPaused", resume);
      try {
        await cdp.send("Network.enable");
        await cdp.send("Fetch.enable", {
          patterns: [{ urlPattern: `${f.origin}/sets`, requestStage: "Response" }],
        });
        for (const heard of await roads()) {
          expect(heard).toContain("Network.responseReceivedExtraInfo");
          expect(heard).toContain(f.signIn.name);
          for (const value of values) expect(heard).not.toContain(value);
        }
        // Nobody is asked because of an event.
        expect(await f.questions()).toEqual([]);
        await f.database.updateTable("agentConnections").set({ consentVersion: 3 }).execute();
        await vi.waitFor(
          async () => {
            for (const heard of await roads())
              for (const value of values) expect(heard).toContain(value);
          },
          { timeout: 15_000 },
        );
      } finally {
        // Wait for every reply before the fixture closes the client.
        cdp.off("Fetch.requestPaused", resume);
        await Promise.all(continuations);
      }
      if (failures.length) throw new AggregateError(failures, "Could not continue a request");
    },
    60_000,
  );

for (const ending of ["Stop", "Disconnect", "a narrowed grant"] as const)
  directTest(`closes the open question about sign-ins on ${ending}`, async ({ signal }) => {
    const f = await copyingAgent(signal, 20_000, "whole-context");
    const read = expect(f.context.storageState()).rejects.toThrow();
    const question = await f.open();
    const connections = new AgentConnectionStore(f.database);
    if (ending === "Stop")
      await f.agentWork.stop({ ownerUserId: f.ownerId, connectionId: f.agent.id });
    else if (ending === "Disconnect") {
      await connections.revoke(f.ownerId, f.agent.id);
      await f.store.driveConnectionCleanups();
    } else
      await connections.update(f.ownerId, {
        connectionId: f.agent.id,
        expectedRevision: 1,
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: f.profile.id }],
        },
      });
    await read;
    expect((await f.questions()).map(({ status }) => status)).not.toContain("pending");
    // A late yes to it changes nothing.
    await expect(
      f.agentWork.respond({
        requestId: question.id,
        expectedRevision: question.revision,
        resolvedBy: f.ownerId,
        response: { kind: "form", answers: { decision: ["allow"] } },
      }),
    ).rejects.toThrow();
    expect(await f.consent()).toBe(2);
    expect(await f.notes()).toEqual([]);
  });

directTest("holds a plugin's agent to the agent it belongs to", async ({ signal }) => {
  const f = await copyingAgent(signal, 0, "whole-context");
  const { database, ownerId, agent, agentWork, profile } = f;
  const { pluginId } = await publishTestPlugin(database, {
    ownerId,
    name: "Page reader",
    publishKey: randomUUID(),
    originConnectionId: agent.id,
    pages: { sha256: "a".repeat(64), sizeBytes: 10 },
    pageSource: "pages",
  });
  const connections = new AgentConnectionStore(database);
  await connections.bindPlugin({
    userId: ownerId,
    pluginId,
    subject: commandSubject(`connection:${agent.id}`),
    connection: { grant: { scope: "everything" }, accessMode: "full-access" },
    widening: "parent-delegation",
  });
  const connectionId = AgentConnectionIdSchema.parse(
    (await connections.pluginBinding(ownerId, pluginId, 1))?.id,
  );
  const work = await openAgentWork(database, { userId: ownerId, connectionId });
  agentWork.liveWork.operationStarted(work, ownerId, {
    id: createId("agentOperation"),
    tool: "browser_connect",
    target: {
      grant: { kind: "browser-profile", profileId: profile.id },
      name: "Direct",
      device: null,
    },
  });
  const { signIns } = agentWork.connectionOpened(
    work.bindingId,
    `browser-profile:${profile.id}`,
    "session",
  )!;
  const raise = (id: string, consentVersion: number) =>
    database
      .updateTable("agentConnections")
      .set({ consentVersion })
      .where("id", "=", id as never)
      .execute();
  expect(await f.consent(connectionId)).toBe(2);
  await raise(connectionId, 3);
  expect(await signIns!.allowed()).toBe(false);
  await expect(signIns!.ask()).rejects.toThrow("may not use the cookies");
  await raise(agent.id, 3);
  expect(await signIns!.allowed()).toBe(true);
  await raise(connectionId, 2);
  expect(await signIns!.allowed()).toBe(false);
  await expect(signIns!.ask()).rejects.toThrow("Opensteer asked the person");
  // More for the agent it belongs to is more for it: both ask anew.
  const one = { kind: "browser-profile" as const, profileId: profile.id };
  await database
    .updateTable("agentConnections")
    .set({
      consentVersion: 3,
      grant: { scope: "selected", tasks: false, resources: [one] },
    })
    .where("id", "=", agent.id)
    .execute();
  await raise(connectionId, 3);
  await connections.update(ownerId, {
    connectionId: agent.id,
    expectedRevision: 1,
    grant: { scope: "everything" },
  });
  expect([await f.consent(), await f.consent(connectionId)]).toEqual([2, 2]);
});
