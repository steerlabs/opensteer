import { readTestResource } from "../apps/host/src/server/test-host-api-request.js";
import { BrowserSurfaceIdSchema } from "../packages/core/src/index.js";
/**
 * Written against CONTRACTS.md before implementation. Failure journeys:
 * Guest copies lose later login; request replays duplicate approvals; restricted
 * threads gain authority; continuations guess labels; sleeping tabs lose identity;
 * clients rely on polling; saved-site lookup guesses login from profile names.
 * Every journey records its inputs, observed IDs, assertions and failure outside
 * the checkout, including when a missing tool prevents later steps from running.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { RequestHold } from "../apps/host/src/mcp/request-hold.js";
import type { VerticalStack } from "../apps/host/src/agents/vertical-stack.test-support.js";
import { WebSocket } from "../apps/host/src/browser/browser-watch-e2e.test-support.js";
import {
  HttpHostClient,
  type WebSocketClient,
} from "../packages/client/src/host/host-session-client.js";
import {
  BrowserProfileIdSchema,
  ModelSelectionSchema,
  RequestIdSchema,
  ThreadIdSchema,
  type ThreadId,
  type RequestId,
} from "../packages/core/src/index.js";
import {
  browserFixtureOwner,
  addCleanup,
  browserAvailable,
  deployment,
  createProfile,
  killChromium,
  run,
  startBrowser,
  waitFor,
} from "./browser-deployment.test-support.js";

const evidenceDirectory = process.env.OPENSTEER_BROWSER_PROFILES_EVIDENCE_DIR
  ? Promise.resolve(process.env.OPENSTEER_BROWSER_PROFILES_EVIDENCE_DIR)
  : mkdtemp(path.join(tmpdir(), "opensteer-browser-profiles-"));
const profileSchema = z.object({ id: BrowserProfileIdSchema, name: z.string() });
const reportSchema = z
  .object({
    inputText: z.string(),
    tools: z.array(z.string()).optional(),
    error: z.string().optional(),
    replayed: z.object({ requestId: RequestIdSchema, replayed: z.boolean() }).optional(),
    opened: z
      .object({
        tabId: z.string(),
      })
      .optional(),
    page: z.object({ signedIn: z.boolean(), url: z.string() }).optional(),
    request: z.object({ requestId: RequestIdSchema }).passthrough().optional(),
    delegated: z.object({ taskId: ThreadIdSchema }).passthrough().optional(),
    profiles: z
      .object({
        profiles: z.array(profileSchema),
      })
      .optional(),
    // Missing identity is preserved as undefined so the assertion, rather than
    // the observer's parser, exposes the old Host's omission.
    tabs: z
      .array(
        z
          .object({
            tabId: z.string(),
            state: z.string(),
            profile: z.object({ profileId: BrowserProfileIdSchema, name: z.string() }).nullable(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
type Report = z.infer<typeof reportSchema>;
interface Evidence {
  observations: unknown[];
  assertions: { label: string; actual: unknown; expected: unknown }[];
}

function journey(id: string, body: (evidence: Evidence) => Promise<void>): void {
  it(
    id,
    async () => {
      const evidence: Evidence = { observations: [], assertions: [] };
      let outcome = "failed";
      let failure: string | undefined;
      try {
        await body(evidence);
        outcome = "passed";
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        const directory = await evidenceDirectory;
        await mkdir(directory, { recursive: true });
        const artifact = path.join(directory, `${id.split(" ")[0]}-${randomUUID()}.json`);
        await writeFile(
          artifact,
          JSON.stringify(
            {
              journey: id,
              outcome,
              failure,
              command: "pnpm test:integration tests/browser-profiles.integration.test.ts",
              gitSha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
              ...evidence,
            },
            null,
            2,
          ) + "\n",
        );
        process.stdout.write(`browser profiles evidence: ${artifact}\n`);
      }
    },
    180_000,
  );
}

function equal(evidence: Evidence, label: string, actual: unknown, expected: unknown): void {
  evidence.assertions.push({
    label,
    actual: actual === undefined ? { missing: true } : actual,
    expected,
  });
  expect(actual, label).toEqual(expected);
}

async function profileDeployment() {
  const browser = await startBrowser();
  addCleanup("profile journey Browser Runtime", () => browser.close());
  const stack = await deployment(browser, {
    scenario: "browser-profiles",
    maxConcurrentRuns: 2,
  });
  await browserAvailable(stack);
  return { stack, browser };
}

async function fixtureAccount(): Promise<string> {
  const site = createServer((request, response) => {
    const login = request.url === "/login";
    const signedIn =
      login || request.headers.cookie?.split("; ").includes("fixture_session=signed-in") === true;
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      ...(login
        ? {
            "set-cookie":
              "fixture_session=signed-in; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax",
          }
        : {}),
    });
    response.end(
      `<!doctype html><title>Fixture account</title><body data-signed-in="${signedIn}">${signedIn ? "Fixture account signed in" : "Fixture account signed out"}</body>`,
    );
  });
  site.listen(0, "127.0.0.1");
  addCleanup("profile fixture website", async () => {
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
  });
  await once(site, "listening");
  const address = site.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind loopback");
  return `http://127.0.0.1:${address.port}`;
}

async function profileTurn(
  stack: VerticalStack,
  evidence: Evidence,
  plan: Record<string, unknown>,
  threadId?: ThreadId,
  onQueued?: Parameters<VerticalStack["sendMessage"]>[0]["onQueued"],
): Promise<{ report: Report; threadId: ThreadId }> {
  threadId ??= await stack.createThread({
    idempotencyKey: randomUUID(),
    title: "Browser profile journey",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "gpt-5.6-sol",
      providerId: "openai",
      options: {},
    }),
  });
  const result = await stack.sendMessage({
    ...(onQueued ? { onQueued } : {}),
    threadId,

    text: `BROWSER_PROFILE_JOURNEY:${JSON.stringify(plan)}`,
  });
  const raw: unknown = JSON.parse(result.assistantText);
  evidence.observations.push({ threadId, runId: result.runId, report: raw });
  const report = reportSchema.parse(raw);
  if (report.error) throw new Error(report.error);
  return { report, threadId };
}

async function connectedPeople(stack: VerticalStack): Promise<HttpHostClient[]> {
  const clients: HttpHostClient[] = [];
  for (let index = 0; index < 2; index++) {
    const client = new HttpHostClient({
      baseUrl: stack.hostOrigin,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("cookie", stack.sessionCookie);
        headers.set("origin", stack.hostOrigin.origin);
        return fetch(input, { ...init, headers });
      },
      webSocketFactory: (url) =>
        new WebSocket(url, {
          headers: { cookie: stack.sessionCookie, origin: stack.hostOrigin.origin },
        }) as unknown as WebSocketClient,
    });
    const releaseProfiles = client.watchPersonalResource("browser-profile", () => {});
    const releaseTabs = client.watchPersonalResource("tab", () => {});
    addCleanup(`profile person client ${index}`, async () => {
      releaseProfiles();
      releaseTabs();
      client.dispose();
    });
    await client.load();
    clients.push(client);
  }
  await waitFor(
    async () => clients.every((client) => client.getSnapshot().connection === "connected"),
    15_000,
  );
  return clients;
}

async function fulfillNewProfile(
  stack: VerticalStack,
  evidence: Evidence,
  people?: HttpHostClient[],
  laterWake = false,
) {
  let requestId!: RequestId;
  const originalWait = RequestHold.prototype.wait;
  const limit = laterWake
    ? vi.spyOn(RequestHold.prototype, "wait").mockImplementation(function (
        this: RequestHold,
        input,
      ) {
        return originalWait.call(this, { ...input, limitMs: 1 });
      })
    : undefined;
  let first: Awaited<ReturnType<typeof profileTurn>>;
  try {
    first = await profileTurn(stack, evidence, { request: true }, undefined, async (runId) => {
      const request = await vi.waitFor(
        async () => {
          const rows = await stack.host.store.database
            .selectFrom("requests")
            .selectAll()
            .where("originatingRunId", "=", runId)
            .execute();
          expect(rows, "profile tool did not open its Request").toHaveLength(1);
          return rows[0]!;
        },
        { timeout: 10_000 },
      );
      requestId = request.id;
      if (laterWake)
        await vi.waitFor(
          async () => {
            const run = await stack.host.store.database
              .selectFrom("runs")
              .select("status")
              .where("id", "=", runId)
              .executeTakeFirstOrThrow();
            expect(run.status, "hold limit did not stop the originating Run").toBe("interrupted");
          },
          { timeout: 10_000 },
        );
      const resolved = await stack.api["commands.dispatch"]({
        type: "request.respond",
        expectedRevision: request.revision,
        requestId,
        idempotencyKey: randomUUID(),
        response: {
          kind: "external",
          value: { decision: "fulfilled", createProfile: { name: "Brex Ops" } },
        },
      });
      evidence.observations.push({ resolved });
      if (!resolved.ok) throw new Error(resolved.error.message);
      if (laterWake)
        return vi.waitFor(
          async () => {
            const next = await stack.host.store.database
              .selectFrom("runs")
              .select("id")
              .where("threadId", "=", request.originatingThreadId!)
              .where("id", "!=", runId)
              .executeTakeFirst();
            expect(next, "Request answer did not wake the Thread").toBeDefined();
            return next!.id;
          },
          { timeout: 10_000 },
        );
      return undefined;
    });
    if (!laterWake) expect(first.report.request).toMatchObject({ requestId, status: "fulfilled" });
  } finally {
    limit?.mockRestore();
  }
  const owner = await browserFixtureOwner(stack);
  const { profiles } = await readTestResource(stack.api, "browser-profile");
  const profile = profiles.find((profile) => profile.name === "Brex Ops");
  if (!profile) throw new Error("Request did not create Brex Ops");
  evidence.observations.push({
    requestId,
    profile,
    sessionIds: (await stack.host.store.listBrowserSessions(owner.id)).map((session) => session.id),
  });
  if (people) {
    try {
      await waitFor(
        async () =>
          people.every((client) =>
            client.getSnapshot().browserProfiles.some((row) => row.id === profile.id),
          ),
        10_000,
      );
    } finally {
      evidence.observations.push({
        people: people.map((client) => client.getSnapshot().browserProfiles),
      });
    }
  }
  return { ...first, profile, requestId };
}

run("Browser profiles through a whole deployment", () => {
  journey("J2 Main request replay creates an owner profile without a grant", async (evidence) => {
    const { stack } = await profileDeployment();
    const people = await connectedPeople(stack);
    const { report } = await profileTurn(
      stack,
      evidence,
      {
        request: { replay: true },
      },
      undefined,
      async (runId) => {
        const request = await vi.waitFor(
          async () => {
            const rows = await stack.host.store.database
              .selectFrom("requests")
              .select(["id", "revision"])
              .where("originatingRunId", "=", runId)
              .execute();
            expect(rows, "replayed profile call did not open one Request").toHaveLength(1);
            return rows[0]!;
          },
          { timeout: 10_000 },
        );
        const resolved = await stack.api["commands.dispatch"]({
          type: "request.respond",
          expectedRevision: request.revision,
          requestId: request.id,
          idempotencyKey: randomUUID(),
          response: {
            kind: "external",
            value: { decision: "fulfilled", createProfile: { name: "Brex" } },
          },
        });
        if (!resolved.ok) throw new Error(resolved.error.message);
      },
    );
    equal(
      evidence,
      "same call replays the same Request",
      report.replayed!.requestId,
      report.request!.requestId,
    );
    equal(evidence, "replay is identified", report.replayed!.replayed, true);
    expect(report.request).toMatchObject({ status: "fulfilled" });
    const owner = await browserFixtureOwner(stack);
    equal(
      evidence,
      "approval created exactly the person's chosen profile",
      (await readTestResource(stack.api, "browser-profile")).profiles.map(({ name }) => name),
      ["Brex"],
    );
    equal(
      evidence,
      "approval opened no session",
      (await stack.host.store.listBrowserSessions(owner.id)).length,
      0,
    );
    const profile = (await readTestResource(stack.api, "browser-profile")).profiles[0]!;
    await waitFor(
      async () =>
        people.every((client) =>
          client.getSnapshot().browserProfiles.some((row) => row.id === profile.id),
        ),
      10_000,
    );
    for (const client of people)
      equal(
        evidence,
        "person sees approved profile",
        client.getSnapshot().browserProfiles.find((row) => row.id === profile.id)?.name,
        "Brex",
      );
    const opened = await profileTurn(stack, evidence, { open: { profile: profile.id } });
    const sessionId = (
      await stack.host.store.database
        .selectFrom("personalTabs")
        .select("pageBinding")
        .where("id", "=", BrowserSurfaceIdSchema.parse(opened.report.opened!.tabId))
        .executeTakeFirstOrThrow()
    ).pageBinding!.sessionId;
    await waitFor(
      async () =>
        people[0]!
          .getSnapshot()
          .tabs.get(BrowserSurfaceIdSchema.parse(opened.report.opened!.tabId)) !== undefined,
      10_000,
    );
    const client = people[0]!;
    const pageId = BrowserSurfaceIdSchema.parse(opened.report.opened!.tabId);
    await client.activateTab(pageId);
    const release = client.retainBrowserWatch(sessionId, pageId);
    try {
      await waitFor(
        async () => client.browserWatchState(sessionId, pageId).status === "live",
        10_000,
      );
      expect(
        client.browserWatchState(sessionId, pageId),
        "owner is admitted to watch the page without any grant",
      ).toMatchObject({ status: "live", error: null });
    } finally {
      release();
    }
  });

  journey("J2-authority task and delegated tool inventories", async (evidence) => {
    const { stack } = await profileDeployment();
    const main = await profileTurn(stack, evidence, {});
    const delegated = await profileTurn(stack, evidence, { delegate: true }, main.threadId);
    const childId = delegated.report.delegated!.taskId;
    let child: Report | undefined;
    await waitFor(async () => {
      const result = await stack.api["thread.messages.list"]({ threadId: childId });
      if (!result.ok) throw new Error(result.error.message);
      const text = [...result.data.messages]
        .reverse()
        .filter((message) => message.kind === "assistant")
        .flatMap((message) => message.content)
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .at(-1);
      if (!text) return false;
      child = reportSchema.parse(JSON.parse(text));
      return true;
    }, 30_000);
    evidence.observations.push({ kind: "delegated", threadId: childId, report: child });
    evidence.observations.push({
      inventories: {
        main: main.report.tools,
        delegated: child!.tools,
      },
    });
    for (const [kind, report] of [
      ["main", main.report],
      ["delegated", child!],
    ] as const) {
      equal(
        evidence,
        `${kind} cannot create profiles`,
        report.tools!.includes("browser_profile_create"),
        false,
      );
      equal(
        evidence,
        `${kind} can request a profile`,
        report.tools!.includes("browser_profile_request"),
        true,
      );
      equal(
        evidence,
        `${kind} does not offer retired save`,
        report.tools!.includes("browser_profile_save"),
        false,
      );
      equal(
        evidence,
        `${kind} does not offer retired sign-in`,
        report.tools!.some((name) => name === "browser_sign_in" || name === "sign_in"),
        false,
      );
    }
  });

  journey(
    "J3 renamed Request outcome survives restart and names its exact profile",
    async (evidence) => {
      const { stack } = await profileDeployment();
      const result = await fulfillNewProfile(stack, evidence, undefined, true);
      await stack.restartHost();
      await browserAvailable(stack);
      let continuation: Report | undefined;
      await waitFor(async () => {
        const history = await stack.api["thread.messages.list"]({ threadId: result.threadId });
        if (!history.ok) throw new Error(history.error.message);
        for (const message of history.data.messages.filter(
          (message) => message.kind === "assistant",
        )) {
          for (const part of message.content) {
            if (part.type !== "text") continue;
            const parsed = reportSchema.safeParse(JSON.parse(part.text));
            if (
              parsed.success &&
              parsed.data.inputText.includes(`Request ${result.requestId} was fulfilled.`)
            )
              continuation = parsed.data;
          }
        }
        return continuation !== undefined;
      }, 30_000);
      evidence.observations.push({ continuation, profile: result.profile });
      const expected = `Request ${result.requestId} was fulfilled. The person chose browser profile "Brex Ops" (${result.profile.id}); use it for this task even if you suggested another. Open a tab with Browser Harness newTab(url, { profile: "${result.profile.id}" }), then continue the task.`;
      equal(
        evidence,
        "continuation identifies Host-created renamed profile",
        continuation!.inputText.includes(expected),
        true,
      );
      equal(
        evidence,
        "continuation lists the exact available identity",
        continuation!.profiles!.profiles.map((profile) => ({ id: profile.id, name: profile.name })),
        [{ id: result.profile.id, name: "Brex Ops" }],
      );
      const retained = await readTestResource(stack.api, "browser-profile");
      equal(
        evidence,
        "Personal approval retains the profile across restart",
        retained.profiles.some((profile) => profile.id === result.profile.id),
        true,
      );
      const request = await stack.host.store.database
        .selectFrom("requests")
        .select("response")
        .where("id", "=", result.requestId)
        .executeTakeFirstOrThrow();
      evidence.observations.push({ storedResponse: request.response });
      expect(request.response).toMatchObject({
        kind: "external",
        value: { profile: { id: result.profile.id, name: "Brex Ops" } },
      });
    },
  );

  journey("J4 tab identity remains visible asleep and reads never wake tabs", async (evidence) => {
    let launches = 0;
    const browser = await startBrowser({
      onLaunch: () => {
        launches++;
      },
    });
    addCleanup("tab identity Browser Runtime", () => browser.close());
    const stack = await deployment(browser, { scenario: "browser-profiles" });
    await browserAvailable(stack);
    const profileId = await createProfile(stack);
    const origin = await fixtureAccount();
    const profiled = await profileTurn(stack, evidence, {
      open: { profile: profileId },
      visit: `${origin}/account`,
    });
    const guest = await profileTurn(
      stack,
      evidence,
      { open: { guest: true }, visit: `${origin}/account` },
      profiled.threadId,
    );
    const live = await profileTurn(stack, evidence, { tabs: true }, profiled.threadId);
    const expected = [
      { tabId: profiled.report.opened!.tabId, profileId },
      { tabId: guest.report.opened!.tabId, profileId: null },
    ];
    // Leave the runtime reachable so the read could wake a browser if it tried.
    killChromium(process.pid);
    await waitFor(async () => (await browser.health()).sessionCount === 0, 20_000);
    const beforeRead = launches;
    const asleep = await profileTurn(stack, evidence, { tabs: true }, profiled.threadId);
    equal(evidence, "read did not launch Chromium", launches, beforeRead);
    equal(
      evidence,
      "read left all bindings asleep",
      asleep.report.tabs!.map((tab) => tab.state),
      live.report.tabs!.map(() => "asleep"),
    );
    for (const identity of expected) {
      const tab = live.report.tabs!.find((tab) => tab.tabId === identity.tabId);
      expect(tab, `live tab for ${identity.tabId}`).toBeDefined();
      equal(
        evidence,
        `open ${identity.tabId} identity`,
        tab!.profile?.profileId ?? null,
        identity.profileId,
      );
      const sleeping = asleep.report.tabs!.find((row) => row.tabId === tab!.tabId);
      equal(
        evidence,
        `asleep ${tab!.tabId} identity`,
        sleeping?.profile?.profileId ?? null,
        identity.profileId,
      );
    }
  });

  journey("J5-person two live clients see creation without session opening", async (evidence) => {
    const { stack } = await profileDeployment();
    const people = await connectedPeople(stack);
    const created = await people[0]!.dispatch({
      type: "browser.profile.create",
      input: { name: "work" },
      idempotencyKey: randomUUID(),
    });
    if (created.type !== "browser.profile.create") throw new Error(JSON.stringify(created));
    const id = created.profile.id;
    try {
      await waitFor(
        async () =>
          people.every((client) =>
            client.getSnapshot().browserProfiles.some((profile) => profile.id === id),
          ),
        10_000,
      );
    } finally {
      evidence.observations.push({
        people: people.map((client) => client.getSnapshot().browserProfiles),
      });
    }
    for (const client of people)
      equal(
        evidence,
        "person profile arrived without reload",
        client.getSnapshot().browserProfiles.some((profile) => profile.id === id),
        true,
      );
    const owner = await browserFixtureOwner(stack);
    equal(
      evidence,
      "no session opened to trigger invalidation",
      (await stack.host.store.listBrowserSessions(owner.id)).length,
      0,
    );
  });

  journey(
    "J5-request two live clients see Request creation without session opening",
    async (evidence) => {
      const { stack } = await profileDeployment();
      const people = await connectedPeople(stack);
      const result = await fulfillNewProfile(stack, evidence, people);
      for (const client of people)
        equal(
          evidence,
          "Request profile arrived without reload",
          client.getSnapshot().browserProfiles.some((profile) => profile.id === result.profile.id),
          true,
        );
      const owner = await browserFixtureOwner(stack);
      equal(
        evidence,
        "Request opened no session",
        (await stack.host.store.listBrowserSessions(owner.id)).length,
        0,
      );
    },
  );

  journey(
    "J5 two live clients see profile creation and deletion without reload",
    async (evidence) => {
      const { stack } = await profileDeployment();
      const people = await connectedPeople(stack);
      const created = await stack.api["commands.dispatch"]({
        type: "browser.profile.create",
        idempotencyKey: randomUUID(),
        input: { name: "Work" },
      });
      if (!created.ok || created.data.type !== "browser.profile.create")
        throw new Error("Profile was not created");
      const profileId = created.data.profile.id;
      await waitFor(
        async () =>
          people.every((client) =>
            client.getSnapshot().browserProfiles.some((profile) => profile.id === profileId),
          ),
        10000,
      );
      for (const client of people)
        equal(
          evidence,
          "created profile arrives without reload",
          client.getSnapshot().browserProfiles.some((profile) => profile.id === profileId),
          true,
        );
      const removed = await stack.api["commands.dispatch"]({
        type: "browser.profile.delete",
        idempotencyKey: randomUUID(),
        profileId,
      });
      if (!removed.ok) throw new Error(removed.error.message);
      await waitFor(
        async () =>
          people.every(
            (client) =>
              !client.getSnapshot().browserProfiles.some((profile) => profile.id === profileId),
          ),
        10000,
      );
      for (const client of people)
        equal(
          evidence,
          "deleted profile disappears without reload",
          client.getSnapshot().browserProfiles.some((profile) => profile.id === profileId),
          false,
        );
    },
  );
});
