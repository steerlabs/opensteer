import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createId, ModelSelectionSchema, RequestIdSchema } from "../packages/core/src/index.js";
import { personalDeploymentOwner } from "../packages/database/src/index.js";
import { cloneTestDatabase } from "../packages/database/src/test-database.test-support.js";
import { HarnessRegistry } from "../packages/harness/src/index.js";
import { MuseHarnessDriver } from "../packages/harness-muse/src/index.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import { startPersonalRuntime } from "../apps/host/src/runtime/personal-startup.test-support.js";
import {
  HarnessInstanceCatalogSchema,
  RunnerHarnessDriverSchema,
  UiStateSchema,
  type HarnessAuthenticationState,
} from "../packages/protocol/src/index.js";
import { chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { askSearchParam } from "../apps/web/src/components/workspace/paths.js";
import { buildTestWeb } from "../apps/host/src/runtime/web-distribution.test-support.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import { RunFileRelay } from "../apps/host/src/agents/run-file-relay.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../apps/host/src/threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../apps/host/src/threads/rooted-file-reader.js";
import { writeStamp } from "../apps/host/src/ui/ui-builds.test-support.js";
import { pressAnswer } from "./press-answer.test-support.js";
import {
  commandHome,
  type CommandHomeOptions,
} from "../apps/host/src/commands/command-home.test-support.js";

type WebHome = { readonly origin: URL; readonly ownerHeaders: { readonly cookie?: string } };

let directory: string;
let distribution: Awaited<ReturnType<typeof buildTestWeb>>;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-personal-actions-"));
  distribution = await buildTestWeb(directory);
}, 300_000);

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function withRequestPage(
  host: WebHome,
  requestId: string,
  check: (page: Page) => Promise<void>,
) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const origin = host.origin.origin;
    const cookie = host.ownerHeaders.cookie;
    if (!cookie) throw new Error("The test Home did not establish its owner session");
    await context.addCookies(
      cookie.split("; ").map((pair) => {
        const i = pair.indexOf("=");
        return { name: pair.slice(0, i), value: pair.slice(i + 1), url: origin };
      }),
    );
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (value: string) => {
            Reflect.set(window, "copiedCode", value);
          },
        },
      });
    });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/?${askSearchParam}=${requestId}`);
    await check(page);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}

/** Exercise the person's real Request and sign-in dialog. Only the external
 * provider and clipboard are simulated. Close every page while still pending. */
async function openDeviceCode(
  host: WebHome,
  requestId: string,
  challenge: { userCode: string; verificationUrl: string },
  accountName: string,
) {
  await withRequestPage(host, requestId, async (page) => {
    const context = page.context();
    let opened = 0;
    await context.route(challenge.verificationUrl, async (route) => {
      opened++;
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<p>Verify Muse Code</p>",
      });
    });
    // A short notice names the account; its one action says what it does.
    const open = page.getByText("Copy code and open browser", { exact: true });
    await pressAnswer(page.getByRole("button", { name: "Sign in", exact: true }), () =>
      open.waitFor({ timeout: 1_000 }),
    );
    expect(await page.locator("body").innerText()).toContain(`Sign in to ${accountName}`);
    expect(await page.locator("body").innerText()).toContain(challenge.userCode);
    expect(opened).toBe(0);
    const [provider] = await Promise.all([context.waitForEvent("page"), open.click()]);
    await provider.getByText("Verify Muse Code").waitFor();
    expect(provider.url()).toBe(challenge.verificationUrl);
    expect(await page.evaluate(() => Reflect.get(window, "copiedCode"))).toBe(challenge.userCode);
    expect(opened).toBe(1);
  });
}

it("keeps Standard active until the person confirms the requested interface build", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const relay = new RunFileRelay();
    let homeFiles: HomeFilesTransport;
    const { host, runFor, call } = await commandHome(close, {
      webDistribution: distribution,
      homeFilesTransport: {
        relay,
        requestHomeFile: (...args) => homeFiles.requestHomeFile(...args),
      },
    });
    homeFiles = createInProcessHomeFilesTransport({
      relay,
      runnerId: host.agentHome.computerId,
      agentHomePath: host.agentHome.path,
      helperBinary: testNativeFsHelperBinary,
    }).transport;
    const path = "sample-interface";
    const folder = join(host.agentHome.path, path);
    await mkdir(folder, { recursive: true });
    await writeStamp(folder);
    await writeFile(
      join(folder, "index.html"),
      "<!doctype html><title>Test</title><p>Selected interface test only</p>",
    );
    const owner = { headers: host.ownerHeaders };
    const published = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "ui.publish",
        platform: "web",
        path,
        activate: true,
        idempotencyKey: randomUUID(),
      },
      owner,
    );
    if (published.type !== "ui.publish") throw new Error("Unexpected interface publish result");
    const buildId = published.build.buildId;
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "ui.activate",
        platform: "web",
        buildId: null,
        idempotencyKey: randomUUID(),
      },
      owner,
    );
    const client = await runFor("full-access", "exact-interface-review");
    const pending = await call(client, "opensteer_command", {
      command: { type: "ui.activate", platform: "web", buildId, expectedActiveBuildId: null },
      onPending: "return",
    });
    expect(pending.structuredContent).toMatchObject({
      status: "pending",
      waitingFor: "person-action",
    });
    const requestId = RequestIdSchema.parse(pending.structuredContent?.requestId);
    const active = async () =>
      UiStateSchema.parse(
        (await call(client, "opensteer_state", { area: "ui" })).structuredContent?.view,
      ).platforms.web.active;
    expect(await active()).toBeNull();
    await withRequestPage(host, requestId, async (page) => {
      await pressAnswer(page.getByRole("button", { name: "Use this interface", exact: true }), () =>
        page.getByText("Selected interface test only").waitFor({ timeout: 1_000 }),
      );
    });
    const outcome = await call(client, "opensteer_request_read", { requestId, waitMs: 10_000 });
    expect(outcome.structuredContent).toMatchObject({
      request: { id: requestId, status: "done-by-person" },
    });
    expect(await active()).toMatchObject({ buildId });
  } finally {
    for (const dispose of close) await dispose();
  }
});

function engineIn(result: Record<string, unknown> | undefined, id: string) {
  const view = result?.view as { harnesses: { id: string; status: string }[] } | undefined;
  return view?.harnesses.find((item) => item.id === id);
}

it.each([
  "the web app, closed before provider confirmation",
  "manual catalog refresh",
  "dismissed sign-out warning",
] as const)(
  "takes a Muse request from discovery to observed readiness via %s",
  async (route) => {
    const close: (() => Promise<unknown>)[] = [];
    const method = {
      kind: "device-code",
      connectionSlot: "primary",
      methodId: "muse-subscription",
      label: "Muse Code subscription",
    } as const;
    const challenge = {
      kind: "device-code",
      userCode: "TEST-ONLY",
      verificationUrl: "https://example.test/verify",
    } as const;
    let state: HarnessAuthenticationState = { status: "not-started" };
    const actions: string[] = [];
    try {
      const engine: NonNullable<CommandHomeOptions["engine"]> = {
        driver: RunnerHarnessDriverSchema.parse({
          driverKind: "muse",
          readiness: "configured",
          accessModes: ["full-access"],
          sources: [
            {
              sourceId: "meta",
              label: "Meta",
              kind: "first-party",
              stateKinds: ["ambient", "isolated"],
              quota: "windows",
            },
          ],
        }),
        catalog: (harnessInstanceId) =>
          HarnessInstanceCatalogSchema.parse({
            driverKind: "muse",
            harnessInstanceId,
            detail: "Muse Code",
            setupMethods: [method],
            ...(state.status === "ready"
              ? {
                  status: "ready",
                  // An old success must never clear a later refusal.
                  signInAgeMs: 60 * 60_000,
                  continuationIdentity: {
                    driverKind: "muse",
                    continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
                  },
                  models: [
                    {
                      displayName: "Test model",
                      isDefault: true,
                      modelId: "muse-test",
                      providerId: "meta",
                      options: [],
                    },
                  ],
                }
              : { status: "authentication-required", models: [] }),
          }),
        authentication: (request) => {
          actions.push(request.action);
          if (request.action === "start")
            state = {
              status: "pending",
              challenge,
              methodId: method.methodId,
              connectionSlot: method.connectionSlot,
            };
          return state;
        },
      };
      const dismissed = route === "dismissed sign-out warning";
      const manual = route === "manual catalog refresh" || dismissed;
      const { host, runFor, call, machine, task } = await commandHome(close, {
        engine,
        ...(manual ? {} : { webDistribution: distribution }),
      });
      const store = host.store;
      const client = await runFor("full-access", "ask-muse");
      const { environmentId } = machine;
      const owner = { headers: host.ownerHeaders };
      const created = await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "harness.create",
          environmentId,
          name: "Muse account",
          driverKind: "muse",
          sourceId: "meta",
          stateKind: "isolated",
          idempotencyKey: randomUUID(),
        },
        owner,
      );
      if (created.type !== "harness.create") throw new Error("Expected an account");
      const harnessInstanceId = created.harness.id;
      const engines = async () =>
        (await call(client, "opensteer_state", { area: "engines" })).structuredContent;
      const account = (result: Awaited<ReturnType<typeof engines>>) =>
        engineIn(result, harnessInstanceId);
      await vi.waitFor(
        async () =>
          expect(account(await engines())).toMatchObject({
            status: "authentication-required",
            setupMethods: [method],
            signIn: null,
          }),
        { timeout: 15_000 },
      );
      const type = "harness.authentication.begin";
      const command = { type, harnessInstanceId, environmentId } as const;
      const schema = await call(client, "opensteer_commands", { type });
      expect(schema.structuredContent).toMatchObject({
        answer: "person action",
        sources: { harnessInstanceId: expect.stringContaining("engines") },
      });
      expect(JSON.stringify(schema.structuredContent?.input)).not.toContain("methodId");
      const commands = await call(client, "opensteer_commands", { family: "engines" });
      expect(JSON.stringify(commands.structuredContent)).not.toMatch(
        /authentication\.(browse|submit)/u,
      );
      const refresh = () =>
        testRpcData(
          host.origin,
          "harness.catalog.refresh",
          { environmentId, harnessInstanceId },
          owner,
        );
      // A provider can refuse a Run while local inspection still says ready.
      // Repeated refreshes must leave the failure visible until a real transition.
      if (manual) {
        state = { status: "ready" };
        await refresh();
        expect(account(await engines())).toMatchObject({ status: "ready" });
      }
      const refusal = manual
        ? await store.requests.createHomeAuthRequest({
            originatingThreadId: await task("waiting for Muse", "full-access"),
            requestedBy: host.ownerId,
            harnessId: "muse",
            harnessLabel: "Muse account",
            harnessInstanceId,
            authReason: "signed-out",
            callId: randomUUID(),
          })
        : null;
      expect(account(await engines())).toMatchObject({ status: "authentication-required" });
      const proposed = await call(client, "opensteer_command", { command, onPending: "return" });
      expect(proposed.structuredContent, JSON.stringify(proposed.content)).toMatchObject({
        status: "pending",
        waitingFor: "person-action",
        link: expect.any(String),
        next: expect.stringContaining("opensteer_request_read"),
      });
      const requestId = RequestIdSchema.parse(proposed.structuredContent?.requestId);
      expect(actions).toEqual([]);
      if (refusal) {
        if (dismissed) {
          await store.requests.answerPersonQuestion({
            requestId: refusal.request.id,
            expectedRevision: (await store.requests.revision(refusal.request.id))!,
            resolvedBy: host.ownerId,
            response: { kind: "external", value: { decision: "declined" } },
          });
        }
        await refresh();
        expect(account(await engines())).toMatchObject({
          status: "authentication-required",
          reportedSignedOut: true,
          catalogStatus: "ready",
        });
        expect((await store.requests.get(refusal.request.id))?.status).toBe(
          dismissed ? "declined" : "pending",
        );
        expect(
          (await call(client, "opensteer_command", { command, onPending: "return" }))
            .structuredContent,
        ).toMatchObject({ status: "pending", requestId });
        expect((await store.requests.get(requestId))?.status).toBe("pending");
        state = { status: "not-started" };
        await refresh();
        expect((await store.requests.get(requestId))?.status).toBe("pending");
        state = { status: "ready" };
        await refresh();
        expect(await store.getHarnessCatalog(environmentId, harnessInstanceId)).not.toHaveProperty(
          "signInAgeMs",
        );
      } else {
        await openDeviceCode(host, requestId, challenge, "Muse account");
        const snapshot = await engines();
        expect(account(snapshot)).toMatchObject({
          signIn: { methodId: method.methodId, connectionSlot: "primary" },
        });
        const pending = await call(client, "opensteer_request_read", { requestId });
        expect(pending.structuredContent).toMatchObject({
          request: { type, status: "pending", waitingFor: "person-action" },
        });
        const stored = await store.database
          .selectFrom("requests")
          .selectAll()
          .where("id", "=", requestId)
          .executeTakeFirstOrThrow();
        expect(JSON.stringify([stored, proposed, snapshot, pending])).not.toMatch(
          /TEST-ONLY|example\.test\/verify|verificationUrl|userCode/iu,
        );
        state = { status: "ready" };
      }
      const answer = await call(client, "opensteer_request_read", { requestId, waitMs: 20_000 });
      expect(answer.structuredContent, JSON.stringify(answer.content)).toMatchObject({
        request: { id: requestId, status: "done-by-person" },
      });
      if (refusal) {
        expect((await store.requests.get(refusal.request.id))?.status).toBe(
          dismissed ? "declined" : "fulfilled",
        );
        expect(actions).toEqual([]);
      } else {
        expect(actions.filter((action) => action === "start")).toHaveLength(1);
        expect(actions).toContain("read");
      }
      expect(account(await engines())).toMatchObject({ status: "ready", signIn: null });
      expect(
        (await call(client, "opensteer_command", { command, onPending: "return" }))
          .structuredContent,
      ).toMatchObject({
        status: "done",
        result: { type, status: "ready", observedAt: expect.any(String) },
      });
    } finally {
      for (const dispose of close) await dispose();
    }
  },
  60_000,
); // 15 s on GitHub's machines when all is well

const museDeviceCode = {
  verificationUrl: "https://example.test/verify?code=ABCD-EFGH",
  userCode: "ABCD-EFGH",
};
it.each([
  "live",
  "approved during a network outage",
  "approved offline",
  "approved before attach",
  "approved after reconnect",
] as const)(
  "finishes a Muse sign-in through web, Home, Runner, driver and a local provider process (%s)",
  async (mode) => {
    const sandbox = await mkdtemp(join(tmpdir(), "opensteer-muse-provider-journey-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const database = await cloneTestDatabase("host");
    const cli = resolve("packages/harness-muse/src/test-fixtures/fake-muse.mjs");
    // The local CLI shares its connection state only with its other invocations.
    // In the restart cases it already reports ready even though the provider
    // refused a task. It must produce new evidence to clear that refusal.
    await writeFile(join(sandbox, "issue"), "");
    if (mode !== "live") await writeFile(join(sandbox, "connected"), "");
    const harnesses = new HarnessRegistry();
    harnesses.registerDriver(
      new MuseHarnessDriver({
        executable: process.execPath,
        arguments: [cli, `--test-device=${sandbox}`],
      }),
    );
    const runtime = await startPersonalRuntime({
      databaseUrl: database.url,
      agentHome: { computerId: createId("runner"), path: join(sandbox, "agent-home") },
      webDistribution: distribution,
      vertical: {
        databaseUrl: database.url,
        harnesses,
        catalogTimeoutMs: 45_000,
        runTimeoutMs: 60_000,
        harnessInstance: {
          config: {},
          driverKind: "muse",
          sourceId: "meta",
          stateKind: "isolated",
        },
      },
    });
    onTestFinished(() => runtime.close());
    const { harnessInstanceId, environmentId, hostOrigin: origin } = runtime;
    const store = runtime.host.store;
    const ownerId = await personalDeploymentOwner(store.database);
    if (!ownerId) throw new Error("Expected owner");
    const catalog = runtime.initialCatalog;
    expect(catalog.status, catalog.detail).toBe(
      mode === "live" ? "authentication-required" : "ready",
    );
    if (mode !== "live") {
      const created = await store.createThread({
        createdBy: ownerId,
        environmentId,
        harnessInstanceId,
        idempotencyKey: randomUUID(),
        title: "Waiting for Muse",
        modelSelection: ModelSelectionSchema.parse({
          modelId: "muse-test",
          options: {},
          providerId: "meta",
        }),
      });
      const warning = (await store.requests.createHomeAuthRequest({
        originatingThreadId: created.thread.id,
        requestedBy: ownerId,
        harnessId: "muse",
        harnessLabel: "Account 1",
        harnessInstanceId,
        authReason: "signed-out",
        callId: randomUUID(),
      }))!;
      await store.requests.answerPersonQuestion({
        requestId: warning.request.id,
        expectedRevision: (await store.requests.revision(warning.request.id))!,
        resolvedBy: ownerId,
        response: { kind: "external", value: { decision: "declined" } },
      });
    }
    const peer = await connectAgent({ origin, ownerId, store }, { scope: "everything" });
    onTestFinished(() => peer.close());
    const inspect = async () => {
      const data = await peer.call("opensteer_state", { area: "engines" });
      expect(data.isError, JSON.stringify(data.content)).not.toBe(true);
      expect(JSON.stringify(data)).not.toContain(museDeviceCode.userCode);
      return engineIn(data.structuredContent, harnessInstanceId);
    };
    expect(await inspect()).toMatchObject({
      status: "authentication-required",
      ...(mode !== "live" ? { reportedSignedOut: true, catalogStatus: "ready" } : {}),
    });
    const command = { type: "harness.authentication.begin", harnessInstanceId, environmentId };
    const proposed = await peer.call("opensteer_command", { command });
    expect(proposed.structuredContent, JSON.stringify(proposed.content)).toMatchObject({
      status: "pending",
      waitingFor: "person-action",
    });
    const requestId = RequestIdSchema.parse(proposed.structuredContent?.requestId);
    const web = { origin, ownerHeaders: { cookie: runtime.sessionCookie } };
    await openDeviceCode(web, requestId, museDeviceCode, "Account 1");
    expect(await inspect()).toMatchObject({
      signIn: { connectionSlot: "primary", methodId: "muse-subscription" },
    });
    const pending = await peer.call("opensteer_request_read", { requestId });
    expect(pending.structuredContent).toMatchObject({
      request: { status: "pending", waitingFor: "person-action" },
    });
    const record = await store.requests.get(requestId);
    expect(JSON.stringify([pending, record, proposed])).not.toContain(museDeviceCode.userCode);
    expect(await readFile(join(sandbox, "attempts"), "utf8")).toBe("login\n");
    const runner = runtime.runner!;
    const approve = async () => {
      await writeFile(join(sandbox, "approved"), "");
      await vi.waitFor(
        () => expect(runner.signInAgeMs(harnessInstanceId, catalog.driverKind)).toBeDefined(),
        { timeout: 15_000 },
      );
    };
    if (mode === "approved during a network outage") {
      // The same Home still remembers the original attempt. A reconnect
      // must read its result without starting the provider again.
      const lost = vi.spyOn(runner, "connectionLost");
      runtime.network.block();
      try {
        await vi.waitFor(() => expect(lost).toHaveBeenCalled(), { timeout: 10_000 });
        await approve();
        expect(
          (await peer.call("opensteer_request_read", { requestId })).structuredContent,
        ).toMatchObject({ request: { status: "pending" } });
      } finally {
        runtime.network.unblock();
        lost.mockRestore();
      }
    } else if (mode === "approved offline") {
      await runtime.restartHost({ whileDown: approve });
    } else if (mode === "approved before attach") {
      // The Home can inspect accounts while the Runner is still sending its
      // initial settings. Finish after that inspection, before execution attach.
      const release = Promise.withResolvers<void>();
      const observe = runner.observeAgentHomeSettings.bind(runner);
      const settings = vi
        .spyOn(runner, "observeAgentHomeSettings")
        .mockImplementation(async (observer, home) => {
          if (observer) await release.promise;
          await observe(observer, home);
        });
      const attach = vi.spyOn(runner, "attach");
      try {
        await runtime.restartHost();
        expect(await inspect()).toMatchObject({ status: "authentication-required" });
        await approve();
        expect(attach).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        settings.mockRestore();
        attach.mockRestore();
      }
    } else {
      if (mode === "approved after reconnect") {
        await runtime.restartHost();
        expect(
          (await peer.call("opensteer_request_read", { requestId })).structuredContent,
        ).toMatchObject({
          request: { status: "pending", waitingFor: "person-action" },
        });
        expect(await inspect()).toMatchObject({
          status: "authentication-required",
          reportedSignedOut: true,
        });
      }
      await approve();
    }
    const result = await peer.call("opensteer_request_read", { requestId, waitMs: 25_000 });
    expect(result.structuredContent, JSON.stringify(result.content)).toMatchObject({
      request: { status: "done-by-person", id: requestId },
    });
    expect(await inspect()).toMatchObject({ status: "ready", signIn: null });
    expect(await readFile(join(sandbox, "attempts"), "utf8")).toBe("login\n");
    expect((await peer.call("opensteer_command", { command })).structuredContent).toMatchObject({
      status: "done",
    });
    expect(
      await runtime.host.store.getHarnessCatalog(environmentId, harnessInstanceId),
    ).not.toHaveProperty("signInAgeMs");
  },
  160_000,
);
