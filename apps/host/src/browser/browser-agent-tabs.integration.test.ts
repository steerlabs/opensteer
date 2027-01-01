import { putCompanyInForce } from "@opensteer/database/test-support/company";
import {
  createId,
  workOwnerKey,
  type CommandId,
  type RunId,
  type Tab,
  type ThreadId,
} from "@opensteer/core";
import { BrowserRuntime, type BrowserAttachment } from "@opensteer/browser-runtime-core";
import {
  FakeIsolatingLauncher,
  FakeContext,
  FakePage,
} from "@opensteer/browser-runtime-core/test-support";
import {
  AgentConnectionStore,
  openAgentWork,
  TabStore,
  withoutDatabaseOperationSignal,
  type DatabaseSchema,
} from "@opensteer/database";
import { TabService } from "../tabs/tab-service.js";
import {
  createStoreFixture,
  personalBrowserRepository,
  testContinuationIdentity,
  testModelSelection,
} from "@opensteer/database/test-support/store";
import { ownTestDatabaseProducer } from "@opensteer/database/test-support/database";
import { BrowserAttachTicketClaimsSchema, type InitialPageReady } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { EventEmitter } from "node:events";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import { describe, expect, it, vi } from "vitest";
import { BrowserLocalProfiles } from "./browser-local-profiles.js";
import { BrowserService, type BrowserRuntimeConnection } from "./browser-service.js";
import { BrowserAttachTicketSigner } from "./browser-ticket.js";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import { AgentWorkService } from "../agent-work/agent-work-service.js";

class RuntimeConnection extends EventEmitter implements BrowserRuntimeConnection {
  readyState = 1;
  initialPage: InitialPageReady | undefined;
  readonly attachment: Promise<BrowserAttachment>;
  readonly commands: string[] = [];
  constructor(runtime: BrowserRuntime, ticket: string) {
    super();
    this.attachment = Promise.resolve()
      .then(() =>
        runtime.attach(ticket, {
          sendServer: async (message) => {
            if (this.readyState === 1)
              this.emit("message", Buffer.from(JSON.stringify(message)), false);
          },
        }),
      )
      .then((attachment) => {
        this.initialPage = attachment.initialPage;
        return attachment;
      });
    void this.attachment.catch((error) => this.emit("error", error));
  }
  send(data: string, _options: { binary: false }, callback: (error?: Error) => void): void {
    const message = JSON.parse(data) as { command?: { method: string } };
    if (message.command) this.commands.push(message.command.method);
    void this.attachment
      .then((attachment) => {
        callback();
        return attachment.handle(data);
      })
      .catch((error) => {
        this.emit("error", error);
      });
  }
  close(): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    void this.attachment
      .then(
        (attachment) => attachment.close(),
        () => undefined,
      )
      .finally(() => this.emit("close", 1000, Buffer.from("closed")));
  }
  terminate(): void {
    this.close();
  }
}
const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
integration("page tab adapter", () => {
  it("binds live pages as they are, ends a closed tab's page and loads it again on reopen, and restores an ended session once without changing membership", async () => {
    const fixture = await createStoreFixture(),
      f = await fixture.startRunFixture("page-tabs");
    const root = await mkdtemp(join(tmpdir(), "opensteer-tab-runtime-"));
    const { database, store } = fixture;
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", f.runnerId)
      .execute();
    const tabs = new TabStore(database as unknown as Kysely<DatabaseSchema>);
    const launcher = Object.assign(new FakeIsolatingLauncher(), {
      localProfiles: {
        engine: "chromium" as const,
        createFiles: async () => undefined,
        release: async () => "released" as const,
      },
    });
    const runtime = new BrowserRuntime({
      runtimeId: "tabs-test",
      launcher,
      localProfiles: { root: join(root, "profiles") },
      sessionFilesRoot: join(root, "session-files"),
      ticketVerifier: {
        verify: async (token) =>
          BrowserAttachTicketClaimsSchema.parse(
            JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()),
          ),
      },
    });
    await runtime.prepare();
    const connections: RuntimeConnection[] = [],
      errors: unknown[] = [];
    let computerAvailable = true;
    const browser = new BrowserService({
      deploymentId: f.deploymentId,
      hostOrigin: new URL("http://127.0.0.1"),
      personal: true,
      repository: personalBrowserRepository(store),
      localProfiles: new BrowserLocalProfiles({
        deploymentId: f.deploymentId,
        baseUrl: new URL("http://127.0.0.1"),
        repository: store,
      }),
      tabs,
      tabPlaces: { write: async () => false, notice: () => {} },
      signer: new BrowserAttachTicketSigner({
        keyId: "test",
        privateKey: generateKeyPairSync("ed25519").privateKey,
      }),
      onSessionsChanged: () => {},
      onError: (error) => errors.push(error),
      targetResolver: {
        placements: () => [
          {
            kind: "runner",
            runnerId: f.runnerId,
            runtimeId: "tabs-test",
            label: "Computer",
            available: computerAvailable,
            agents: true,
            environmentIds: [f.environmentId],
          },
        ],
        resolve: (placement) =>
          placement.runnerId === f.runnerId
            ? {
                runtimeId: "tabs-test",
                placementKey: "test",
                localProfileStorage: runtime.localProfileStorage!,
                cdpBoundary: true,
                sharedControl: true,
                surfaceState: 1,
                tabRestoreVersion: true,
                connect: (ticket) => {
                  const connection = new RuntimeConnection(runtime, ticket);
                  connections.push(connection);
                  return connection;
                },
              }
            : undefined,
      },
    });
    await ownTestDatabaseProducer(fixture.databaseUrl, async () => ({
      close: async () => {
        await browser.close();
        await runtime.shutdown();
        await rm(root, { recursive: true, force: true });
      },
    }));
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
    const actor = { kind: "run", claims } as const;
    const savedProfile = await store.createBrowserProfile({
      name: "Agent Saved Profile",
      ownerId: f.userId,
      homeRunnerId: f.runnerId,
      idempotencyKey: "agent-tabs-profile",
    });
    const saved = {
      kind: "page",
      url: "https://example.com/saved",
      profileId: savedProfile.id,
    } as const;
    const descriptor = await browser.pageTabs.open(actor, saved, "page");
    const initialContext = [...launcher.browsersByPartition.values()].at(-1)!
      .context as FakeContext;
    const initialOpener = initialContext.pages()[0]!;
    initialContext.addPage(
      new FakePage({
        opener: initialOpener,
        title: "Initial popup",
        url: "https://example.com/initial-popup",
      }),
    );
    await vi.waitFor(
      () =>
        expect(
          [...browser.pageInventory(descriptor.pageBinding!.sessionId)!.records.values()].some(
            (page) => page.url === "https://example.com/initial-popup",
          ),
        ).toBe(true),
      { timeout: 3000 },
    );
    await browser.flushPendingTabDescriptors();
    expect((await tabs.snapshot(f.userId)).rows).toEqual([]);
    await tabs.open(descriptor, "page", saved);
    await browser.pageTabs.admitted!(descriptor);
    expect(
      (await tabs.snapshot(f.userId)).rows.some(
        (page) => page.url === "https://example.com/initial-popup",
      ),
    ).toBe(true);
    let row = await tabs.get(f.userId, descriptor.id);
    if (!row) throw new Error("Admitted page missing");
    const first = await withTimeout(browser.bindPage(claims, row), 3000, {
      timeoutError: () => new Error("Live page bind did not complete"),
    });
    expect(first).toMatchObject({
      tabId: row.id,
      sessionId: row.pageBinding!.sessionId,
      reloaded: false,
    });
    // Z1: the runtime is asked, never this Home's copy of the tab's state; it woke nothing.
    expect(connections.flatMap((connection) => connection.commands)).toContain(
      "Opensteer.resumeTab",
    );
    expect(
      await browser.signInTarget({ ownerId: f.userId, tabId: row.id, sessionId: first.sessionId }),
    ).toMatchObject({ tabId: row.id });
    let viewerOpen = true;
    const viewer = await browser.attach(
      f.userId,
      first.sessionId,
      {
        id: "viewer",
        isOpen: () => viewerOpen,
        close: () => {
          viewerOpen = false;
        },
        send: async () => {},
      },
      { authSessionId: createId("authSession"), mode: "control", signedIn: async () => true },
    );
    await viewer.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: row.id })),
      false,
    );
    const beside = { ...saved, url: "https://example.com/sibling" };
    const siblingWrite = await browser.pageTabs.open(actor, beside, "sibling");
    await tabs.open(siblingWrite, "sibling", beside);
    await browser.pageTabs.admitted!(siblingWrite);
    const sibling = (await tabs.get(f.userId, siblingWrite.id))!;
    expect(sibling.pageBinding?.sessionId).toBe(first.sessionId);
    const oldRow = row;
    // The person closes the tab the Run holds, by the person's route: as in a regular browser, its
    // page ends, whoever opened it and whatever holds it.
    const personTabs = new TabService({
      store: tabs,
      pages: browser.pageTabs,
      nativeTargets: { onTargetAcquired: () => () => undefined },
      authorizeMembership: async () => undefined,
      onError: (error: unknown) => {
        throw error;
      },
    } as never);
    expect(
      (await personTabs.close({ kind: "person", ownerId: f.userId }, [row.id], "close-held"))
        .closed,
    ).toEqual([row.id]);
    await expect(
      viewer.handle(
        Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: row.id })),
        false,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      await browser.signInTarget({ ownerId: f.userId, tabId: row.id, sessionId: first.sessionId }),
    ).toBeNull();
    expect(connections.flatMap((connection) => connection.commands)).toContain(
      "Opensteer.closeTab",
    );
    expect(
      [...browser.pageInventory(first.sessionId)!.records.values()].some(
        (page) => page.url === "https://example.com/saved",
      ),
    ).toBe(false);
    // Reopening loads the address again: a new page, the same tab.
    await tabs.reopen(f.userId, row.id, "reopen");
    row = (await tabs.get(f.userId, row.id))!;
    const reopened = await withTimeout(browser.bindPage(claims, row), 3000, {
      timeoutError: () => new Error("The reopened tab did not load again"),
    });
    expect(reopened).toMatchObject({ tabId: row.id, reloaded: true });
    // Its old page is gone, so it loads in a session of its own; the sibling stays in the first.
    expect(reopened.sessionId).not.toBe(first.sessionId);
    row = (await tabs.get(f.userId, row.id))!;
    let nextViewerOpen = true;
    const nextViewer = await browser.attach(
      f.userId,
      reopened.sessionId,
      {
        id: "next-viewer",
        isOpen: () => nextViewerOpen,
        close: () => {
          nextViewerOpen = false;
        },
        send: async () => {},
      },
      { authSessionId: createId("authSession"), mode: "control", signedIn: async () => true },
    );
    await nextViewer.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: row.id })),
      false,
    );
    await browser.pageTabs.closeViewers(f.userId, oldRow);
    expect(viewerOpen).toBe(false);
    expect(nextViewerOpen).toBe(true);
    viewer.close();
    nextViewer.close();
    await browser.stop(f.userId, reopened.sessionId);
    await browser.stop(f.userId, first.sessionId);
    expect(await tabs.get(f.userId, row.id)).toMatchObject({ id: row.id, generation: 3 });
    const restored = await withTimeout(browser.bindPage(claims, row), 3000, {
      timeoutError: () => new Error("Page restoration did not complete"),
    });
    expect(restored.tabId).toBe(row.id);
    expect([first.sessionId, reopened.sessionId]).not.toContain(restored.sessionId);
    expect(restored.reloaded).toBe(true);
    expect((await browser.bindPage(claims, (await tabs.get(f.userId, row.id))!)).reloaded).toBe(
      false,
    );
    const restoredContext = [...launcher.browsersByPartition.values()].at(-1)!
      .context as FakeContext;
    const siblingRestored = await browser.bindPage(claims, sibling);
    expect(siblingRestored.sessionId).not.toBe(restored.sessionId);
    // The first session, the reopened tab's, and one restore for each tab.
    expect(connections).toHaveLength(4);
    const context = restoredContext;
    // The profile shares its context across sessions, including retained and closed pages.
    const presentation = runtime.presentSurface(restored.sessionId, row.id);
    const opener = presentation?.page;
    presentation?.release();
    if (!(opener instanceof FakePage)) throw new Error("Restored page missing");
    opener.navigate("https://example.com/after-sibling", "A after sibling restoration");
    context.addPage(
      new FakePage({ opener, title: "Popup after sibling", url: "https://example.com/popup" }),
    );
    await vi.waitFor(
      async () => {
        await browser.flushPendingTabDescriptors();
        expect((await tabs.get(f.userId, row.id))?.url).toBe("https://example.com/after-sibling");
        expect(
          (await tabs.snapshot(f.userId)).rows.some(
            (row) => row.url === "https://example.com/popup",
          ),
        ).toBe(true);
      },
      { timeout: 3000 },
    );
    expect((await tabs.snapshot(f.userId)).rows).toHaveLength(4);

    // A Guest page opens on the computer the Home picks for the task. Its retry is the same
    // request once no computer is there to pick, and still has its first answer.
    const guest = { kind: "page", guest: true, url: "https://example.com/guest" } as const;
    const guestPage = await browser.pageTabs.open(actor, guest, "guest");
    computerAvailable = false;
    expect(await browser.pageTabs.open(actor, guest, "guest")).toMatchObject({
      id: guestPage.id,
      pageBinding: guestPage.pageBinding,
    });
    await expect(
      browser.pageTabs.open(actor, { ...guest, url: "https://example.com/other" }, "guest"),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(browser.pageTabs.open(actor, guest, "another")).rejects.toThrow();
    expect(errors).toEqual([]);
  });

  async function createConnectedTabFixture(label: string, supervised = false) {
    const fixture = await createStoreFixture(),
      f = await fixture.startRunFixture(label);
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-tab-holder-")));
    const { database, store } = fixture;
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", f.runnerId)
      .execute();
    const profile = await store.createBrowserProfile({
      name: "Connected profile",
      ownerId: f.userId,
      homeRunnerId: f.runnerId,
      idempotencyKey: `${label}-profile`,
    });
    const personProfile = await store.createBrowserProfile({
      name: "Person profile",
      ownerId: f.userId,
      homeRunnerId: f.runnerId,
      idempotencyKey: `${label}-person-profile`,
    });
    const connections = new AgentConnectionStore(database as unknown as Kysely<DatabaseSchema>);
    const connection = await connections.create({
      userId: f.userId,
      label: "Connected agent",
      clientName: "Connected agent",
      accessMode: supervised ? "approval-required" : "full-access",
      grant: { scope: "everything" },
      resource: "https://connected.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await connections.connect(connection.id, { accessHash: randomUUID() })).toBe(true);
    // The agent's own work, open as its first call opens it: what it holds is the agent's.
    const work = await openAgentWork(database as unknown as Kysely<DatabaseSchema>, {
      userId: f.userId,
      connectionId: connection.id,
    });
    const agent = { kind: "agent", connectionId: connection.id } as const;
    const tabsStore = new TabStore(database as unknown as Kysely<DatabaseSchema>);
    const launcher = Object.assign(new FakeIsolatingLauncher(), {
      localProfiles: {
        engine: "chromium" as const,
        createFiles: async () => undefined,
        release: async () => "released" as const,
      },
    });
    const runtime = new BrowserRuntime({
      runtimeId: "tabs-holder-test",
      launcher,
      localProfiles: { root: join(root, "profiles") },
      sessionFilesRoot: join(root, "session-files"),
      ticketVerifier: {
        verify: async (token) =>
          BrowserAttachTicketClaimsSchema.parse(
            JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()),
          ),
      },
    });
    await runtime.prepare();
    const errors: unknown[] = [];
    const computerId = await store.requireSelfDeviceId(f.runnerId);
    let tabService: TabService | undefined;
    let closing = false;
    const seenFirstUsedBy = new Map<string, Tab["usedBy"]>();
    const observePublish = async () => {
      if (!tabService || closing) return;
      const state = await tabService.bootstrap(f.userId, 240 * 1024);
      for (const tab of state.tabs) {
        if (!seenFirstUsedBy.has(tab.tabId)) seenFirstUsedBy.set(tab.tabId, tab.usedBy);
      }
    };
    const observations: Promise<void>[] = [];
    const bootId = randomUUID();
    const baseRepository = personalBrowserRepository(store);
    const faults = { failOpenerVisibility: false, rejectAuthorize: false };
    const browser = new BrowserService({
      deploymentId: f.deploymentId,
      hostOrigin: new URL("http://127.0.0.1"),
      personal: true,
      repository: new Proxy(baseRepository, {
        get: (target, property) => {
          if (property === "authorizedPlaceThreadIds") {
            return async (ownerId: typeof f.userId, threadIds: readonly string[]) => {
              if (faults.failOpenerVisibility) throw new Error("opener visibility failed");
              return (await target.authorizedPlaceThreadIds?.(ownerId, threadIds as never)) ?? [];
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
      localProfiles: new BrowserLocalProfiles({
        deploymentId: f.deploymentId,
        baseUrl: new URL("http://127.0.0.1"),
        repository: store,
      }),
      tabs: tabsStore,
      tabPlaces: { write: async () => false, notice: () => {} },
      signer: new BrowserAttachTicketSigner({
        keyId: "test",
        privateKey: generateKeyPairSync("ed25519").privateKey,
      }),
      onTabsChanged: (ownerId, ids) => {
        tabService?.changed(ownerId, ids);
        observations.push(withoutDatabaseOperationSignal(() => observePublish()));
      },
      onSessionsChanged: () => {},
      onError: (error) => errors.push(error),
      targetResolver: {
        placements: () => [
          {
            kind: "runner",
            runnerId: f.runnerId,
            runtimeId: "tabs-holder-test",
            label: "Computer",
            available: true,
            agents: true,
            environmentIds: [f.environmentId],
          },
        ],
        resolve: (placement) =>
          placement.runnerId === f.runnerId
            ? {
                standardCdpLineage: true,
                standardCdpRecovery: {
                  relayId: "test",
                  boot: async () => bootId,
                  end: async () => bootId,
                  assertCurrent: () => {},
                },
                reconcileStandardCdpAttempt: async () => bootId,
                standardRuntime: {
                  attachStandardCdp: async () => {
                    const lifetime = new AbortController();
                    const settled = Promise.withResolvers<void>();
                    return {
                      signal: lifetime.signal,
                      settled: settled.promise,
                      send: async () => ({}),
                      onEvent: () => () => {},
                      attachedTargetId: () => null,
                      close: () => {
                        lifetime.abort();
                        settled.resolve();
                      },
                    };
                  },
                },
                runtimeId: "tabs-holder-test",
                placementKey: "test",
                localProfileStorage: runtime.localProfileStorage!,
                cdpBoundary: true,
                sharedControl: true,
                surfaceState: 1,
                tabRestoreVersion: true,
                connect: (ticket) => new RuntimeConnection(runtime, ticket),
              }
            : undefined,
      },
    });
    tabService = new TabService({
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
      authorize: async () => {
        if (faults.rejectAuthorize) throw new Error("tab admission refused");
      },
      authorizeMembership: async () => undefined,
      onError: (error) => errors.push(error),
    });
    await ownTestDatabaseProducer(fixture.databaseUrl, async () => ({
      close: async () => {
        closing = true;
        await Promise.allSettled(observations);
        tabService?.dispose();
        await browser.close();
        await runtime.shutdown();
        await rm(root, { recursive: true, force: true });
      },
    }));
    const agentActor = {
      kind: "browser-binding" as const,
      authority: { ownerId: f.userId, agentBindingId: work.bindingId },
      owner: agent,
    };
    return {
      f,
      store,
      connections,
      connection,
      profile,
      personProfile,
      work,
      tabsStore,
      launcher,
      browser,
      tabService,
      agentActor,
      computerId,
      seenFirstUsedBy,
      observations,
      faults,
      errors,
    };
  }

  it("ends local own-browser access for a live client and an unused ticket when the company tightens access", async () => {
    const { store, connection, profile, browser, tabService, agentActor } =
      await createConnectedTabFixture("own-browser-limit", true);
    const db = store.database;
    await db
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: connection.id })
      .where("id", "=", profile.id)
      .execute();
    const { tab } = await tabService.open(
      agentActor,
      { kind: "page", profileId: profile.id, url: "about:blank" },
      "own",
    );
    const bound = await tabService.bindBrowserScript(agentActor, tab.tabId);
    const issue = () =>
      browser.issueStandardCdpTicket({
        authority: { ...agentActor.authority, requiresOwnBrowser: true },
        browserSessionId: bound.sessionId,
        seedTabId: tab.tabId,
        mode: "session",
      });
    const attach = (ticket: string) =>
      browser.attachStandardCdpForAgent(
        browser.standardCdpTickets.consume(ticket)!,
        new AbortController().signal,
      );
    const client = await attach((await issue()).ticket);
    try {
      const waiting = await issue();
      await client.reauthorize();
      putCompanyInForce(db, { limits: { access: "approval-required" } });
      await expect(client.reauthorize()).rejects.toThrow("authority changed");
      await expect(attach(waiting.ticket)).rejects.toThrow("authority changed");
    } finally {
      putCompanyInForce(db, null);
      client.close();
    }
  });

  it("aborts a standalone bind without retaking the tab that narrowing removed", async () => {
    const {
      f,
      store,
      connections,
      connection,
      profile,
      browser,
      tabService,
      agentActor,
      tabsStore,
    } = await createConnectedTabFixture("standalone-narrowed-holder");
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sessions = new AgentWorkService({
      store,
      pruneBindingTabs: (...args) => browser.pruneBindingTabs(...args),
    });
    const opened = await tabService.open(
      { kind: "person", ownerId: f.userId },
      { kind: "page", profileId: profile.id, url: "https://example.com/retained" },
      "open-retained",
    );
    const tabId = opened.tab.tabId;
    const record = (await tabsStore.get(f.userId, tabId))!;
    const holder = async () =>
      (await browser.pageTabs.state(f.userId, record, store.database)).usedBy;
    await tabService.bindBrowserScript(agentActor, record.id);
    const running = sessions.run({
      ownerUserId: f.userId,
      agentConnectionId: connection.id,
      operationKey: "retained-standalone-bind",
      tool: "browser_use",
      input: {},
      calls: "openPage on the retained tab",
      target: {
        grant: { kind: "browser-profile", profileId: profile.id },
        device: null,
        name: profile.name,
      },
      effect: "read",
      execute: async ({ bindingId, signal }) => {
        sessions.liveWork.note(bindingId, tabId);
        reached.resolve();
        await release.promise;
        await browser.pageTabs.bindBrowserScript!({ ...agentActor, signal }, record);
        sessions.liveWork.note(bindingId, tabId);
        return "bound";
      },
    });
    const settled = running.catch(() => undefined);
    try {
      await Promise.race([
        reached.promise,
        running.then(() => {
          throw new Error("The standalone call returned before binding.");
        }),
      ]);
      expect(await holder()).toEqual([{ connectionId: connection.id, since: expect.any(String) }]);
      const current = (await connections.list(f.userId)).find(({ id }) => id === connection.id)!;
      if (current.grantRevision === undefined)
        throw new Error("The test agent has no grant revision.");
      await connections.update(f.userId, {
        connectionId: connection.id,
        expectedRevision: current.grantRevision,
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: profile.id }],
        },
      });
      await sessions.closeConnection(connection.id, false);
      release.resolve();
      await settled;
      await vi.waitFor(async () => {
        expect(await holder()).toEqual([]);
        expect(sessions.liveWork.places(f.userId)).toEqual([]);
      });
    } finally {
      release.resolve();
      await settled;
      sessions.shutdown();
    }
  });

  it("carries a connected agent's holder on the very first tabs.state publish of a new page", async () => {
    const {
      f,
      profile,
      personProfile,
      connection,
      work,
      browser,
      tabService,
      agentActor,
      computerId,
      seenFirstUsedBy,
      observations,
      errors,
    } = await createConnectedTabFixture("connected-holder-first-publish");
    const held = { connectionId: connection.id, since: expect.any(String) };

    // Warm the person's tabs.state catalog before the connected agent opens anything.
    expect((await tabService.bootstrap(f.userId, 240 * 1024)).tabs).toEqual([]);

    // 1) A new browser: the very first publish after tabs.open (before bindBrowserScript) carries usedBy.
    const openedNewSession = await tabService.open(
      agentActor,
      { kind: "page", profileId: profile.id, url: "https://example.com/new-session" },
      "connected-new-session",
    );
    await Promise.all(observations.splice(0));
    const afterNewSession = await tabService.bootstrap(f.userId, 240 * 1024);
    const firstTab = afterNewSession.tabs.find((tab) => tab.tabId === openedNewSession.tab.tabId);
    expect(openedNewSession.tab.usedBy).toEqual([held]);
    expect(firstTab?.usedBy).toEqual([held]);
    expect(seenFirstUsedBy.get(openedNewSession.tab.tabId)).toEqual([held]);

    // 2) Reused person session: #flushTabDescriptors writes the tab row inside openTab; first publish still carries usedBy.
    const personOpened = await tabService.open(
      { kind: "person", ownerId: f.userId },
      { kind: "page", profileId: personProfile.id, url: "https://example.com/person-first" },
      "person-first",
    );
    expect(personOpened.tab.computer.computerId).toBe(computerId);
    await Promise.all(observations.splice(0));
    seenFirstUsedBy.clear();

    const openedInPersonSession = await tabService.open(
      agentActor,
      { kind: "page", profileId: personProfile.id, url: "https://example.com/in-person-session" },
      "connected-in-person-session",
    );
    await Promise.all(observations.splice(0));
    const afterPersonSession = await tabService.bootstrap(f.userId, 240 * 1024);
    const secondTab = afterPersonSession.tabs.find(
      (tab) => tab.tabId === openedInPersonSession.tab.tabId,
    );
    expect(openedInPersonSession.tab.usedBy).toEqual([held]);
    expect(secondTab?.usedBy).toEqual([held]);
    expect(seenFirstUsedBy.get(openedInPersonSession.tab.tabId)).toEqual([held]);

    // 3) Releasing holds clears usedBy again.
    browser.releaseHolds(work.bindingId);
    const afterRelease = await tabService.bootstrap(f.userId, 240 * 1024);
    expect(
      afterRelease.tabs.find((tab) => tab.tabId === openedNewSession.tab.tabId)?.usedBy,
    ).toEqual([]);
    expect(
      afterRelease.tabs.find((tab) => tab.tabId === openedInPersonSession.tab.tabId)?.usedBy,
    ).toEqual([]);
    expect(errors).toEqual([]);
  });

  it.for(["an automation's own task", "a delegated worker"] as const)(
    "shows a tab of %s as its sidebar task's, and keeps it that work's own",
    async (kind) => {
      const { f, store, profile, browser, tabService, errors } =
        await createConnectedTabFixture("nested-task-tab");
      const placed = {
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        modelSelection: testModelSelection,
      };
      const start = async (threadId: ThreadId, runId: RunId, commandId: CommandId, key: string) => {
        await store.claimCommand(commandId, `${key}-dispatcher`);
        const { bindingGeneration } = await store.acquireExecutionBinding({
          bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
          continuationIdentity: testContinuationIdentity,
          harnessInstanceId: f.harnessInstance.id,
          leaseTokenHash: `${key}-lease`,
          runnerBootId: f.runnerBootId,
          runnerId: f.runnerId,
          runId,
          threadId,
        });
        const claims: RunToolScope = {
          aud: "opensteer-run-tools",
          iss: "opensteer-host",
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
          jti: randomUUID(),
          requestedBy: f.userId,
          threadId,
          runId,
          environmentId: f.environmentId,
          runnerId: f.runnerId,
          runnerBootId: f.runnerBootId,
          bindingGeneration,
        };
        return {
          threadId,
          run: { kind: "run", claims } as const,
          script: {
            kind: "browser-binding",
            authority: { ownerId: f.userId, agentBindingId: `run:${runId}` },
            owner: { kind: "task", threadId },
          } as const,
        };
      };
      /** A Run in a task inside the fixture's own, or beside it, which nobody delegated. */
      const wake = async (key: string, parentThreadId?: ThreadId) => {
        const { thread } = await store.createThread({
          ...placed,
          ...(parentThreadId ? { parentThreadId } : {}),
          idempotencyKey: key,
          title: key,
        });
        const sent = await store.enqueueThreadInput({
          content: [{ type: "text", text: key }],
          idempotencyKey: `${key}-wake`,
          policy: "queue",
          requestedBy: f.userId,
          source: { kind: "human" },
          threadId: thread.id,
        });
        return start(thread.id, sent.run!.id, sent.command!.id, key);
      };
      const delegate = async (key: string) => {
        const worker = await store.delegateThread({
          ...placed,
          accessMode: "full-access",
          idempotencyKey: key,
          origin: { kind: "run", parentRunId: f.runId, parentThreadId: f.threadId },
          task: [{ type: "text", text: key }],
          title: key,
        });
        return start(worker.thread.id, worker.run.id, worker.command.id, key);
      };
      const nested =
        kind === "a delegated worker"
          ? await delegate("nested-work")
          : await wake("nested-work", f.threadId);
      const shown = [{ taskId: f.threadId, since: expect.any(String) }];
      const { tab } = await tabService.open(
        nested.run,
        { kind: "page", profileId: profile.id, url: "https://example.com/inbox" },
        "nested-open",
      );
      expect(tab.usedBy).toEqual(shown);
      const usedBy = async () =>
        (await tabService.bootstrap(f.userId, 240 * 1024)).tabs.find(
          ({ tabId }) => tabId === tab.tabId,
        )?.usedBy;
      expect(await usedBy()).toEqual(shown);
      // Its own scripts take the tab up again, and the tab still names the one task, once.
      for (const _again of [1, 2])
        expect(await tabService.bindBrowserScript(nested.script, tab.tabId)).toMatchObject({
          tabId: tab.tabId,
        });
      expect(await usedBy()).toEqual(shown);
      // Anyone else's do not: neither a task inside the same one, nor one beside it.
      for (const other of [await wake("nested-sibling", f.threadId), await wake("unrelated")])
        await expect(tabService.bindBrowserScript(other.script, tab.tabId)).rejects.toMatchObject({
          code: "conflict",
          message: "This tab is in use by another task.",
        });
      // The mark leaves with the work.
      await browser.detachAgentSessionsForBinding(nested.script.authority.agentBindingId);
      expect(await usedBy()).toEqual([]);
      expect(errors).toEqual([]);
    },
  );

  it("rolls back a connected agent's open hold when openTab rejects after writing the tab row or before admission", async () => {
    const {
      f,
      profile,
      personProfile,
      connection,
      tabService,
      agentActor,
      observations,
      faults,
      errors,
    } = await createConnectedTabFixture("connected-holder-rollback");
    const held = { connectionId: connection.id, since: expect.any(String) };

    // Seed a live person browser and a held agent tab on another profile.
    const personBase = await tabService.open(
      { kind: "person", ownerId: f.userId },
      { kind: "page", profileId: personProfile.id, url: "https://example.com/person-base" },
      "person-base",
    );
    const heldTab = await tabService.open(
      agentActor,
      { kind: "page", profileId: profile.id, url: "https://example.com/existing-held" },
      "existing-held",
    );
    await Promise.all(observations.splice(0));

    // 1) Reused person browser: runtime reply + catalog write succeed, then opener-visibility read throws.
    faults.failOpenerVisibility = true;
    await expect(
      tabService.open(
        agentActor,
        { kind: "page", profileId: personProfile.id, url: "https://example.com/rejected-open" },
        "connected-rejected-open",
      ),
    ).rejects.toThrow("Opening did not confirm its outcome");
    faults.failOpenerVisibility = false;
    await Promise.all(observations.splice(0));
    const afterRejectedOpen = await tabService.bootstrap(f.userId, 240 * 1024);
    const rejectedTab = afterRejectedOpen.tabs.find(
      (tab) => tab.tabId !== personBase.tab.tabId && tab.tabId !== heldTab.tab.tabId,
    );
    expect(rejectedTab).toBeDefined();
    expect(rejectedTab?.usedBy).toEqual([]);

    // 2) TabStore.open authorization refusal also rolls back only the hold that open installed.
    faults.rejectAuthorize = true;
    await expect(
      tabService.open(
        agentActor,
        { kind: "page", profileId: personProfile.id, url: "https://example.com/unadmitted-open" },
        "connected-unadmitted-open",
      ),
    ).rejects.toThrow("tab admission refused");
    faults.rejectAuthorize = false;
    await Promise.all(observations.splice(0));
    const afterUnadmitted = await tabService.bootstrap(f.userId, 240 * 1024);
    const unadmittedTab = afterUnadmitted.tabs.find(
      (tab) =>
        tab.tabId !== personBase.tab.tabId &&
        tab.tabId !== heldTab.tab.tabId &&
        tab.tabId !== rejectedTab!.tabId,
    );
    expect(unadmittedTab?.usedBy ?? []).toEqual([]);
    expect(afterUnadmitted.tabs.find((tab) => tab.tabId === heldTab.tab.tabId)?.usedBy).toEqual([
      held,
    ]);
    expect(errors).toEqual([]);
  });

  it("carries a connected agent's holder on the first tabs.state publish of a script popup, and none on a person popup", async () => {
    const {
      f,
      profile,
      personProfile,
      connection,
      work,
      tabsStore,
      launcher,
      browser,
      tabService,
      agentActor,
      seenFirstUsedBy,
      observations,
      errors,
    } = await createConnectedTabFixture("connected-holder-popups");
    const held = { connectionId: connection.id, since: expect.any(String) };

    await tabService.open(
      agentActor,
      { kind: "page", profileId: profile.id, url: "https://example.com/agent-opener" },
      "agent-opener",
    );
    await tabService.open(
      { kind: "person", ownerId: f.userId },
      { kind: "page", profileId: personProfile.id, url: "https://example.com/person-opener" },
      "person-opener",
    );
    await Promise.all(observations.splice(0));
    seenFirstUsedBy.clear();

    const allContexts = [...launcher.browsersByPartition.values()].map(
      (entry) => entry.context as FakeContext,
    );
    const agentContext = allContexts[0]!;
    const agentOpener = agentContext.pages()[0] as FakePage;
    agentContext.addPage(
      new FakePage({
        opener: agentOpener,
        title: "Connected popup",
        url: "https://example.com/connected-popup",
      }),
    );
    await vi.waitFor(
      async () => {
        await browser.flushPendingTabDescriptors();
        expect(
          (await tabsStore.snapshot(f.userId)).rows.some(
            (row) => row.url === "https://example.com/connected-popup",
          ),
        ).toBe(true);
      },
      { timeout: 3000 },
    );
    await Promise.all(observations.splice(0));
    const afterAgentPopup = await tabService.bootstrap(f.userId, 240 * 1024);
    const agentPopupTab = afterAgentPopup.tabs.find(
      (tab) => tab.kind === "page" && tab.url === "https://example.com/connected-popup",
    );
    expect(agentPopupTab?.usedBy).toEqual([held]);
    expect(seenFirstUsedBy.get(agentPopupTab!.tabId)).toEqual([held]);

    const personContext = allContexts[1]!;
    const personOpener = personContext.pages()[0] as FakePage;
    personContext.addPage(
      new FakePage({
        opener: personOpener,
        title: "Person popup",
        url: "https://example.com/person-popup",
      }),
    );
    await vi.waitFor(
      async () => {
        await browser.flushPendingTabDescriptors();
        expect(
          (await tabsStore.snapshot(f.userId)).rows.some(
            (row) => row.url === "https://example.com/person-popup",
          ),
        ).toBe(true);
      },
      { timeout: 3000 },
    );
    await Promise.all(observations.splice(0));
    const afterPersonPopup = await tabService.bootstrap(f.userId, 240 * 1024);
    const personPopupTab = afterPersonPopup.tabs.find(
      (tab) => tab.kind === "page" && tab.url === "https://example.com/person-popup",
    );
    expect(personPopupTab?.usedBy).toEqual([]);
    expect(seenFirstUsedBy.get(personPopupTab!.tabId)).toEqual([]);

    browser.releaseHolds(work.bindingId);
    const afterRelease = await tabService.bootstrap(f.userId, 240 * 1024);
    expect(afterRelease.tabs.find((tab) => tab.tabId === agentPopupTab!.tabId)?.usedBy).toEqual([]);
    expect(errors).toEqual([]);
  });
});
