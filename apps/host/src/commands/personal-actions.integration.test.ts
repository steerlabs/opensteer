import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestIdSchema } from "@opensteer/core";
import {
  HarnessInstanceCatalogSchema,
  RunnerHarnessDriverSchema,
  UiStateSchema,
  type HarnessAuthenticationState,
} from "@opensteer/protocol";
import { chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import {
  connectCallerMachine,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime } from "../runtime/runtime.js";
import { buildTestWeb } from "../runtime/web-distribution.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { RunFileRelay } from "../agents/run-file-relay.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";
import { writeStamp, writePreview } from "../ui/ui-builds.test-support.js";
import { commandHome, type CommandHomeOptions } from "./command-home.test-support.js";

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
  host: PrivateMachineHost,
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
    await page.goto(origin + "/?needs-you=" + requestId);
    await check(page);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}

/** Exercise the person's real Request and sign-in dialog. Only the external
 * provider and clipboard are simulated. Close every page while still pending. */
async function openDeviceCode(
  host: PrivateMachineHost,
  requestId: string,
  challenge: { userCode: string; verificationUrl: string },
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
    await page.getByRole("button", { name: /Sign in to Muse/u }).click();
    const open = page.getByText("Copy code and open browser", { exact: true });
    await open.waitFor();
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
    await writePreview(folder);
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
      await page.getByRole("button", { name: "Review interface", exact: true }).click();
      const restore = page.getByRole("button", { name: "Restore interface", exact: true });
      await restore.waitFor();
      expect(await active()).toBeNull();
      expect(
        (await call(client, "opensteer_request_read", { requestId })).structuredContent,
      ).toMatchObject({ request: { status: "pending", waitingFor: "person-action" } });
      await restore.click();
      await page.getByText("Selected interface test only").waitFor();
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

it.each([
  "the web app, closed before provider confirmation",
  "manual catalog refresh",
  "dismissed sign-out warning",
  "reconnect with evidence of a sign-in completed offline",
] as const)("takes a Muse request from discovery to observed readiness via %s", async (route) => {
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
  let signInAgeMs: number | undefined;
  const actions: string[] = [];
  try {
    const offline = route === "reconnect with evidence of a sign-in completed offline";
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
          ...(state.status === "ready" || (offline && state.status === "pending")
            ? {
                status: "ready",
                ...(signInAgeMs !== undefined ? { signInAgeMs } : {}),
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
    const manual = route === "manual catalog refresh" || dismissed || offline;
    const { host, runFor, call, machine, task, connect, mcp } = await commandHome(close, {
      engine,
      ...(manual ? {} : { webDistribution: distribution }),
    });
    let store = host.store;
    const external = offline ? await connect({ scope: "everything" }) : null;
    let client = external?.client ?? (await runFor("full-access", "ask-muse"));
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
      (result?.view as { harnesses: { id: string; status: string }[] })?.harnesses.find(
        (item) => item.id === harnessInstanceId,
      );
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
    const start = async () => {
      const started = await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          ...command,
          methodId: method.methodId,
          connectionSlot: method.connectionSlot,
          idempotencyKey: randomUUID(),
        },
        owner,
      );
      expect(started).toMatchObject({ authentication: { status: "pending", challenge } });
    };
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
      if (offline) signInAgeMs = 60 * 60_000;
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
      if (external) {
        // Only the Runner sees success. Shut down the actual Home while the
        // challenge is pending and reconnect the same machine and caller.
        await start();
        await client.close();
        await machine.close();
        await host.runtime.close();
        state = { status: "ready" };
        signInAgeMs = 0;
        const runtime = await createHostRuntime(host.config, { logger: false });
        close.unshift(() => runtime.close());
        if (runtime.kind !== "personal") throw new Error("Expected a personal Home");
        await runtime.listen();
        store = runtime.store;
        expect((await store.requests.get(requestId))?.status).toBe("pending");
        const again = await connectCallerMachine(
          { ...host, runtime, store },
          {
            name: "Commands computer",
            previous: machine,
            engine,
          },
        );
        close.unshift(() => again.close());
        client = await mcp(new URL(mcpResourcePath, host.origin), external.token);
      } else {
        state = { status: "not-started" };
        await refresh();
        expect((await store.requests.get(requestId))?.status).toBe("pending");
        state = { status: "ready" };
        await refresh();
      }
      expect(await store.getHarnessCatalog(environmentId, harnessInstanceId)).not.toHaveProperty(
        "signInAgeMs",
      );
    } else {
      await openDeviceCode(host, requestId, challenge);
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
      if (external) expect(actions.filter((action) => action === "start")).toHaveLength(1);
      else expect(actions).toEqual([]);
    } else {
      expect(actions.filter((action) => action === "start")).toHaveLength(1);
      expect(actions).toContain("read");
    }
    expect(account(await engines())).toMatchObject({ status: "ready", signIn: null });
    expect(
      (await call(client, "opensteer_command", { command, onPending: "return" })).structuredContent,
    ).toMatchObject({
      status: "done",
      result: { type, status: "ready", observedAt: expect.any(String) },
    });
  } finally {
    for (const dispose of close) await dispose();
  }
});
