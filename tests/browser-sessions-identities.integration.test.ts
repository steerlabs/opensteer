import { browserFixtureOwner } from "./browser-deployment.test-support.js";
import { runtimeBrowserCommand } from "./browser-sessions.test-support.js";
import { browserInventory } from "./browser-sessions.test-support.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { injectRpcRequest } from "../apps/host/src/server/test-host-api-request.js";
import { type LaunchedBrowser } from "../packages/browser-runtime-core/src/index.js";
import { createId } from "../packages/core/src/index.js";
import { createBrowserSessionId } from "../packages/protocol/src/browser.js";
import {
  addCleanup,
  browserAvailable,
  deployment,
  run,
  startBrowser,
} from "./browser-deployment.test-support.js";
import { loadingSite } from "./browser-sessions.test-support.js";

run("Browser Sessions through a whole deployment", () => {
  it("opens personal identities atomically and replays durable page outcomes without spare tabs", async () => {
    const launchedBrowsers: { browser: LaunchedBrowser; native: boolean }[] = [];
    const browser = await startBrowser({
      onLaunch: (browser, request) =>
        launchedBrowsers.push({ browser, native: request.storage.kind === "local" }),
    });
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const site = await loadingSite();
    addCleanup("test site", () => site.close());
    const created = await runtimeBrowserCommand(stack, {
      type: "browser.profile.create",
      input: { name: "Work" },
      idempotencyKey: randomUUID(),
    });
    if (!created.ok || created.data.type !== "browser.profile.create")
      throw new Error(JSON.stringify(created));
    const profileId = created.data.profile.id;
    const owner = (await browserFixtureOwner(stack)).id;
    // A legacy browser has unknown creation provenance and cannot become the person's reuse candidate.
    const legacy = await stack.host.browser.start({
      ownerId: owner,

      profileId,
      origin: "agent",
    });
    const identity = { kind: "profile" as const, profileId };
    const commands = ["/one?full=first", "/two?full=second"].map((suffix) => ({
      type: "browser.tab.open" as const,
      identity,
      url: site.origin + suffix,
      idempotencyKey: randomUUID(),
      viewport: { width: 1000, height: 700 },
    }));
    const startedAt = performance.now();
    const replies = await Promise.all(
      commands.map((command) => runtimeBrowserCommand(stack, command)),
    );
    const results = replies.map((reply) => {
      if (!reply.ok || reply.data.type !== "browser.tab.open")
        throw new Error(JSON.stringify(reply));
      return reply.data;
    });
    expect(results[0]!.sessionId).toBe(results[1]!.sessionId);
    expect(results[0]!.sessionId).not.toBe(legacy.session.id);
    expect(results.map((result) => result.browserStarted).sort()).toEqual([false, true]);
    expect(results[0]!.session.opener).toEqual({ kind: "you" });
    const sessionId = results[0]!.sessionId;
    const catalog = await browserInventory(stack, sessionId);
    expect(catalog.tabs).toHaveLength(2);
    expect(catalog.tabs.map((tab) => tab.id).sort()).toEqual(
      results.map((result) => result.tabId).sort(),
    );
    expect(site.requests).toContain("/one");
    expect(site.requests).toContain("/two");
    const openedPages = await Promise.all(
      results.map((result) =>
        stack.api["browser.contextCandidate.get"]({ sessionId, tabId: result.tabId }),
      ),
    );
    expect(openedPages).toEqual(
      commands.map((command) =>
        expect.objectContaining({ ok: true, data: expect.objectContaining({ url: command.url }) }),
      ),
    );
    const replay = await runtimeBrowserCommand(stack, commands[0]!);
    expect(replay).toMatchObject({
      ok: true,
      data: { sessionId, tabId: results[0]!.tabId, browserStarted: results[0]!.browserStarted },
    });
    // A title can arrive between the first admission and a retry. Keep this
    // deterministic even when Chromium has already delivered the first title.
    const inventory = stack.host.browser.pageInventory(sessionId)!;
    const firstTab = results[0]!.tabId;
    const changed = new Map(inventory.records);
    changed.set(firstTab, { ...changed.get(firstTab)!, title: "Title after commit" });
    const metadata = vi
      .spyOn(stack.host.browser, "pageInventory")
      .mockReturnValueOnce({ ...inventory, records: changed });
    try {
      expect(await runtimeBrowserCommand(stack, commands[0]!)).toEqual(replay);
    } finally {
      metadata.mockRestore();
    }
    const binding = await stack.host.store.getBrowserTabOpen(owner, commands[0]!.idempotencyKey);
    expect(binding).toMatchObject({
      chosenSessionId: sessionId,
      browserStarted: results[0]!.browserStarted,
      outcome: { kind: "opened", tabId: results[0]!.tabId },
    });
    expect(
      await runtimeBrowserCommand(stack, { ...commands[0]!, url: site.origin + "/changed" }),
    ).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(
      await runtimeBrowserCommand(stack, {
        ...commands[0]!,
        idempotencyKey: randomUUID(),
        placement: { kind: "runner", runnerId: createId("runner") },
      }),
    ).toMatchObject({ ok: false, error: { reason: "browser-placement-unavailable" } });
    expect(
      await runtimeBrowserCommand(stack, {
        ...commands[0]!,
        idempotencyKey: randomUUID(),
        identity: { kind: "profile", profileId: createId("browserProfile") },
      }),
    ).toMatchObject({ ok: false, error: { reason: "browser-profile-unavailable" } });
    const guest = await runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      identity: { kind: "guest" },
      url: site.origin + "/guest",
      idempotencyKey: randomUUID(),
    });
    expect(guest).toMatchObject({
      ok: true,
      data: { browserStarted: true },
    });
    if (!guest.ok || guest.data.type !== "browser.tab.open") throw new Error(JSON.stringify(guest));
    expect((await browserInventory(stack, guest.data.sessionId)).tabs).toEqual([
      expect.objectContaining({ id: guest.data.tabId, availability: "ready" }),
    ]);
    // Native profiles use Chromium's default context; Guest has its own disposable context.
    expect(launchedBrowsers.filter(({ native }) => native)).toHaveLength(1);
    for (const { browser: launched, native } of launchedBrowsers) {
      const contexts = (await launched.cdp.send("Target.getBrowserContexts")) as {
        browserContextIds: string[];
      };
      expect(contexts.browserContextIds).toHaveLength(native ? 0 : 1);
      if (!native) expect(contexts.browserContextIds[0]).toEqual(expect.any(String));
    }
    const after = await stack.host.store.listBrowserSessions(owner);
    expect(after.find((session) => session.id === legacy.session.id)?.opener).toBeNull();
    // Initialization is the real Host restart recovery path: open sessions fail; bindings survive.
    await stack.host.browser.stop(owner, sessionId);
    await stack.restartHost();
    const endedReplay = await runtimeBrowserCommand(stack, commands[0]!);
    expect(endedReplay).toMatchObject({
      ok: true,
      data: { sessionId, tabId: results[0]!.tabId, browserStarted: results[0]!.browserStarted },
    });
    const evidence = {
      replies,
      replay,
      binding,
      endedReplay,
      elapsedMs: performance.now() - startedAt,
      requests: site.requests,
      onePersonalSession: true,
      noSpareBlank: true,
      openedPages,
      legacyNotReused: true,
      exactUrls: commands.map((command) => command.url),
    };
    const directory =
      process.env.OPENSTEER_TAB_OPEN_E2E_ARTIFACT_DIR ??
      path.join(tmpdir(), "opensteer-tab-open-e2e");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "identity-open.json"), JSON.stringify(evidence, null, 2));
  }, 90_000);

  it("starts again on a browser that is open, whatever its pages show by then, and keeps none of it in a receipt", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const renamed = Promise.withResolvers<void>();
    const server = createServer((request, response) => {
      if (request.url === "/renamed") return void renamed.promise.then(() => response.end());
      response.setHeader("content-type", "text/html");
      response.end(
        `<title>First</title><script>fetch("/renamed").then(() => { document.title = "Second"; })</script>`,
      );
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    addCleanup("site", async () => {
      renamed.resolve();
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The site has no address.");
    const initialUrl = `http://127.0.0.1:${address.port}/private?token=abc`;
    const start = async () => {
      const started = await runtimeBrowserCommand(stack, {
        type: "browser.session.start",
        idempotencyKey: randomUUID(),
        input: { fresh: true, reuseExisting: true, initialUrl },
      });
      if (!started.ok || started.data.type !== "browser.session.start")
        throw new Error(JSON.stringify(started));
      return started.data.session.id;
    };
    const sessionId = await start();
    const titles = async () =>
      (await browserInventory(stack, sessionId)).tabs.map(({ title }) => title);
    await vi.waitFor(async () => expect(await titles()).toEqual(["First"]), { timeout: 20_000 });
    const [tab] = (await browserInventory(stack, sessionId)).tabs;
    renamed.resolve();
    await vi.waitFor(async () => expect(await titles()).toEqual(["Second"]), { timeout: 20_000 });
    expect(await start()).toBe(sessionId);
    expect((await browserInventory(stack, sessionId)).tabs.map(({ id }) => id)).toEqual([tab!.id]);
    const receipts = await stack.host.store.database
      .selectFrom("commands")
      .select(["type", "payload"])
      .where("type", "like", "tab.%")
      .execute();
    expect(receipts).toEqual([]);
  }, 90_000);

  it("opens pages independently of unrelated start work and reports pre-submission unavailability honestly", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const owner = await stack.host.store.firstUser();
    if (!owner) throw new Error("Missing owner");
    const first = await runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      identity: { kind: "guest" },
      idempotencyKey: randomUUID(),
    });
    if (!first.ok || first.data.type !== "browser.tab.open") throw new Error(JSON.stringify(first));
    const initial = first.data;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const createSession = stack.host.store.createBrowserSession.bind(stack.host.store);
    let held = false;
    const gate = vi
      .spyOn(stack.host.store, "createBrowserSession")
      .mockImplementation(async (...args) => {
        if (!held) {
          held = true;
          entered.resolve();
          await release.promise;
        }
        return createSession(...args);
      });
    const unrelated = stack.host.browser.start({
      ownerId: owner.id,

      fresh: true,
    });
    await entered.promise;
    let sessionOpenMs: number;
    let identityOpenMs: number;
    try {
      const at = performance.now();
      const session = await Promise.race([
        runtimeBrowserCommand(stack, {
          type: "browser.tab.open",
          sessionId: initial.sessionId,
          idempotencyKey: randomUUID(),
        }),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Session open waited on unrelated start")),
            2_000,
          );
          timer.unref();
        }),
      ]);
      sessionOpenMs = performance.now() - at;
      expect(session).toMatchObject({
        ok: true,
        data: { browserStarted: false, sessionId: initial.sessionId },
      });
      const identityAt = performance.now();
      const identity = await Promise.race([
        runtimeBrowserCommand(stack, {
          type: "browser.tab.open",
          identity: { kind: "guest" },
          idempotencyKey: randomUUID(),
        }),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Identity reuse waited on unrelated start")),
            2_000,
          );
          timer.unref();
        }),
      ]);
      identityOpenMs = performance.now() - identityAt;
      expect(identity).toMatchObject({
        ok: true,
        data: { browserStarted: false, sessionId: initial.sessionId },
      });
    } finally {
      release.resolve();
      gate.mockRestore();
    }
    await unrelated;
    await stack.host.store.transitionBrowserSession({
      sessionId: initial.sessionId,
      state: "starting",
    });
    const retryKey = randomUUID();
    const starting = await runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      sessionId: initial.sessionId,
      idempotencyKey: retryKey,
    });
    expect(starting).toMatchObject({ ok: false, error: { reason: "browser-session-unavailable" } });
    expect(await stack.host.store.getBrowserTabOpen(owner.id, retryKey)).toBeNull();
    await stack.host.store.transitionBrowserSession({
      sessionId: initial.sessionId,
      state: "ready",
    });
    const retry = await runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      sessionId: initial.sessionId,
      idempotencyKey: retryKey,
    });
    expect(retry).toMatchObject({ ok: true, data: { sessionId: initial.sessionId } });
    const detached = await stack.host.store.createBrowserSession({
      id: createBrowserSessionId(),
      runnerId: initial.session.placement.runnerId,

      ownerId: owner.id,
      origin: "agent",
      profileId: null,
      placementKey: "detached-test",
      runtimeId: "browser-e2e",
    });
    await stack.host.store.transitionBrowserSession({ sessionId: detached.id, state: "ready" });
    const detachedReply = await runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      sessionId: detached.id,
      idempotencyKey: randomUUID(),
    });
    expect(detachedReply).toMatchObject({
      ok: false,
      error: { reason: "browser-tab-open-failed", retryable: false },
    });
    const navigationEntered = Promise.withResolvers<void>();
    const navigationRelease = Promise.withResolvers<void>();
    const slowSite = createServer((_request, response) => {
      navigationEntered.resolve();
      void navigationRelease.promise.then(() =>
        response.end("<!doctype html><title>Opened</title>"),
      );
    });
    slowSite.listen(0, "127.0.0.1");
    await once(slowSite, "listening");
    addCleanup("held navigation site", async () => {
      navigationRelease.resolve();
      slowSite.closeAllConnections();
      await new Promise<void>((resolve) => slowSite.close(() => resolve()));
    });
    const slowProfile = await stack.host.browser.createProfile({
      name: "Slow navigation",
      ownerId: owner.id,
      idempotencyKey: randomUUID(),
    });
    const fastProfile = await stack.host.browser.createProfile({
      name: "Independent identity",
      ownerId: owner.id,
      idempotencyKey: randomUUID(),
    });
    const slow = runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      identity: { kind: "profile", profileId: slowProfile.id },
      url: `http://127.0.0.1:${(slowSite.address() as { port: number }).port}/blocked`,
      idempotencyKey: randomUUID(),
    });
    await navigationEntered.promise;
    let independentStartMs: number;
    try {
      const at = performance.now();
      const fast = await Promise.race([
        runtimeBrowserCommand(stack, {
          type: "browser.tab.open",
          identity: { kind: "profile", profileId: fastProfile.id },
          idempotencyKey: randomUUID(),
        }),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Unrelated identity start waited on first navigation")),
            4_000,
          );
          timer.unref();
        }),
      ]);
      independentStartMs = performance.now() - at;
      expect(fast).toMatchObject({ ok: true, data: { browserStarted: true } });
    } finally {
      navigationRelease.resolve();
    }
    expect(await slow).toMatchObject({ ok: true, data: { browserStarted: true } });
    const directory =
      process.env.OPENSTEER_TAB_OPEN_E2E_ARTIFACT_DIR ??
      path.join(tmpdir(), "opensteer-tab-open-e2e");
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "open-isolation.json"),
      JSON.stringify(
        { sessionOpenMs, identityOpenMs, independentStartMs, starting, detachedReply, retry },
        null,
        2,
      ),
    );
  }, 90_000);

  it("binds uncertain page operations durably and rejects malformed identity dispatches", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const site = await loadingSite();
    addCleanup("test site", () => site.close());
    const owner = await stack.host.store.firstUser();
    if (!owner) throw new Error("Missing owner");
    const initial = await runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      identity: { kind: "guest" },
      url: site.origin + "/original",
      idempotencyKey: randomUUID(),
    });
    if (!initial.ok || initial.data.type !== "browser.tab.open")
      throw new Error(JSON.stringify(initial));
    const first = initial.data;
    const next = {
      type: "browser.tab.open" as const,
      identity: { kind: "guest" as const },
      url: site.origin + "/uncertain?full=kept",
      idempotencyKey: randomUUID(),
    };
    const settle = stack.host.store.settleBrowserTabOpen.bind(stack.host.store);
    const failure = vi
      .spyOn(stack.host.store, "settleBrowserTabOpen")
      .mockImplementation(async (binding) => {
        if (binding.idempotencyKey === next.idempotencyKey)
          throw new Error("Injected lost persistence acknowledgement after native page open");
        return settle(binding);
      });
    const lost = await runtimeBrowserCommand(stack, next);
    failure.mockRestore();
    expect(lost.ok).toBe(false);
    const bound = await stack.host.store.getBrowserTabOpen(owner.id, next.idempotencyKey);
    expect(bound).toMatchObject({ chosenSessionId: first.sessionId, outcome: { kind: "pending" } });
    const retry = await runtimeBrowserCommand(stack, next);
    if (!retry.ok || retry.data.type !== "browser.tab.open") throw new Error(JSON.stringify(retry));
    expect(retry.data.sessionId).toBe(first.sessionId);
    expect((await browserInventory(stack, retry.data.sessionId)).tabs).toHaveLength(2);
    const page = await stack.api["browser.contextCandidate.get"]({
      sessionId: first.sessionId,
      tabId: retry.data.tabId,
    });
    expect(page).toMatchObject({ ok: true, data: { url: next.url } });
    const profile = await stack.host.browser.createProfile({
      name: "Uncertain start",
      ownerId: owner.id,
      idempotencyKey: randomUUID(),
    });
    const starting = {
      type: "browser.tab.open" as const,
      identity: { kind: "profile" as const, profileId: profile.id },
      url: site.origin + "/initial",
      idempotencyKey: randomUUID(),
    };
    const initialFailure = vi
      .spyOn(stack.host.store, "settleBrowserTabOpen")
      .mockImplementation(async (binding) => {
        if (binding.idempotencyKey === starting.idempotencyKey)
          throw new Error("Injected initial-page outcome loss");
        return settle(binding);
      });
    const startLost = await runtimeBrowserCommand(stack, starting);
    initialFailure.mockRestore();
    expect(startLost.ok).toBe(false);
    const initialBinding = await stack.host.store.getBrowserTabOpen(
      owner.id,
      starting.idempotencyKey,
    );
    if (!initialBinding) throw new Error("Start binding was not persisted");
    expect(initialBinding.outcome.kind).toBe("pending");
    const unknown = await runtimeBrowserCommand(stack, starting);
    expect(unknown).toMatchObject({
      ok: false,
      error: { reason: "browser-tab-open-failed" },
    });
    expect(
      await stack.host.store.getBrowserTabOpen(owner.id, starting.idempotencyKey),
    ).toMatchObject({ outcome: { kind: "failed" } });
    const initialCatalog = await browserInventory(stack, initialBinding.chosenSessionId);
    expect(initialCatalog.tabs.filter((tab) => tab.availability === "ready")).toEqual([]);
    expect(
      await stack.host.store.getBrowserSessionForOwner(initialBinding.chosenSessionId, owner.id),
    ).toMatchObject({ state: "failed" });
    const malformed = [];
    for (const input of [
      { ...next, sessionId: first.sessionId },
      { ...next, identity: { kind: "guest", profileId: profile.id } },
    ]) {
      const response = await injectRpcRequest(stack.host.app, "commands.dispatch", input, {
        cookie: stack.sessionCookie,
        origin: stack.hostOrigin.origin,
      });
      // Only the Home opens a tab this way: apps have no such command to send, however it is formed.
      expect(response.statusCode, response.body).toBe(404);
      expect(response.json<unknown>()).toMatchObject({
        ok: false,
        error: { reason: "unsupported" },
      });
      malformed.push({ status: response.statusCode, body: response.json<unknown>() });
    }
    expect(
      await stack.host.store.listBrowserSessions((await stack.host.store.firstUser())!.id),
    ).toHaveLength(2);
    await stack.restartHost();
    expect(await runtimeBrowserCommand(stack, starting)).toMatchObject({
      ok: false,
      error: { reason: "browser-tab-open-failed" },
    });
    expect(
      await stack.host.store.listBrowserSessions((await stack.host.store.firstUser())!.id),
    ).toHaveLength(2);
    const directory =
      process.env.OPENSTEER_TAB_OPEN_E2E_ARTIFACT_DIR ??
      path.join(tmpdir(), "opensteer-tab-open-e2e");
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "uncertain-open.json"),
      JSON.stringify(
        {
          first,
          lost,
          bound,
          retry,
          page,
          startLost,
          initialBinding,
          unknown,
          initialCatalog,
          malformed,
        },
        null,
        2,
      ),
    );
  }, 90_000);
});
