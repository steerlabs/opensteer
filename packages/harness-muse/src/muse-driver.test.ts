import { withTimeout } from "@opensteer/shared/withTimeout";
import { collisionSkills } from "@opensteer/shared/test-support/agentSkills";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ModelSelectionSchema,
  OpensteerError,
  createId,
  type HarnessInstanceId,
  backgroundWakeCause,
} from "@opensteer/core";
import {
  HarnessSteerDeliveryUnknownError,
  spawnSupervised,
  type HarnessEvent,
  type HarnessInput,
  type HarnessRunInput,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { MspError } from "@muse-code/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { museModelDescriptors } from "./model-catalog.js";
import {
  MuseHarnessDriver,
  formatMuseUserInputAnswers,
  museToolIdentity,
  museUsageLimitResetAt,
  readMuseAccount,
} from "./muse-driver.js";
import {
  MuseRequestTimeoutError,
  defaultMuseInterruptTimeoutMs,
  defaultMuseRequestTimeoutMs,
  type MuseHost,
} from "./protocol.js";

vi.mock("@opensteer/harness", async (original) => {
  const harness = await original<typeof import("@opensteer/harness")>();
  return { ...harness, spawnSupervised: vi.fn(harness.spawnSupervised) };
});

const fakeMuse = fileURLToPath(new URL("./test-fixtures/fake-muse.mjs", import.meta.url));
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("Muse Code model catalog", () => {
  it("keeps Meta models only once and supplies the conservative unknown effort set", () => {
    const models = museModelDescriptors({
      models: [model("muse-large", "unknown"), model("muse-large", ["none", "ultra"])],
      profileId: "p",
      providerId: "meta",
      source: "bundledCatalog",
    });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ modelId: "muse-large", providerId: "meta" });
    expect(models[0]?.options[0]).toEqual({
      defaultValue: "high",
      id: "effort",
      label: "Reasoning",
      type: "select",
      values: [
        { label: "Low", value: "low" },
        { label: "Medium", value: "medium" },
        { label: "High", value: "high" },
        { label: "Extra high", value: "xhigh" },
        { label: "Max", value: "max" },
      ],
    });
  });

  it("gives a model Muse Code names by its ID alone a readable name", () => {
    const named = (displayLabel: string) =>
      museModelDescriptors({
        models: [{ ...model("muse-spark-1.3", "unknown"), displayLabel }],
        profileId: "p",
        providerId: "meta",
        source: "bundledCatalog",
      })[0]?.displayName;
    expect(["muse-spark-1.3", " ", "Spark"].map(named)).toEqual([
      "Muse Spark 1.3",
      "Muse Spark 1.3",
      "Spark",
    ]);
  });

  it("refuses a catalog routed through a non-Meta provider", () => {
    expect(() =>
      museModelDescriptors({
        models: [],
        profileId: null,
        providerId: "other",
        source: "bundledCatalog",
      }),
    ).toThrow(/other than Meta/u);
  });

  it("accepts the recorded signed-out model-list shape from Muse Code 1.4.14", async () => {
    const fixture = JSON.parse(
      await readFile(
        fileURLToPath(new URL("./test-fixtures/real-signed-out-model-list.json", import.meta.url)),
        "utf8",
      ),
    ) as Parameters<typeof museModelDescriptors>[0];
    expect(museModelDescriptors(fixture)).toEqual([]);
  });
});

describe("Muse Code inspection", () => {
  it("says that a private API key is one", async () => {
    const fixture = await setup("happy");
    const context = {
      ...fixture.inspection,
      providerState: {
        ...fixture.inspection.providerState,
        kind: "isolated" as const,
        providerHomeDirectory: join(fixture.inspection.workingDirectory, "isolated"),
      },
    };
    const flow = await fixture.driver.authenticate(context, { methodId: "muse-api-key" });
    if (flow.status !== "pending") throw new Error("Expected key setup");
    await flow.submit?.("fake-muse-key");
    await expect(fixture.driver.inspect(context)).resolves.toMatchObject({
      status: "ready",
      connections: [{ authKind: "api-key" }],
    });
  });
  it("reports the real wire model and display-safe usage", async () => {
    const fixture = await setup("happy");
    const result = await fixture.driver.inspect?.(fixture.inspection);
    expect(result).toMatchObject({
      status: "ready",
      connections: [{ authKind: "subscription" }],
    });
    if (result?.status !== "ready") throw new Error("Expected ready inspection");
    expect(result.models[0]).toMatchObject({ modelId: "muse-test", providerId: "meta" });
    expect(result.connections?.[0]).toMatchObject({
      authKind: "subscription",
      // The tier's display name, never its id.
      billingLabel: "Pro",
      logoutSupported: true,
    });
    expect(result.connections?.[0]?.usage?.windows.map((window) => window.label)).toEqual([
      "5h",
      "weekly",
    ]);
    // One Muse process answers models, sign-in and usage; no `muse usage` CLI runs.
    const messages = await fixture.messages();
    expect(messages.some((entry) => entry.argv?.includes("usage"))).toBe(false);
    expect(
      messages.find((entry) => entry.message?.method === "initialize")?.message?.params,
    ).toMatchObject({ capabilities: { experimentalApi: true, requestedCapabilities: [] } });
  });

  it("reopens a native fork on the new task's permission profile", async () => {
    const f = await setup("happy");
    const adapter = await f.driver.create({
      config: {},
      instanceId: f.context.harnessInstanceId,
      sourceId: "meta",
    });
    const reference = "019a1111-1111-7111-8111-111111111111";
    try {
      const session = await adapter.startSession({
        ...f.context,
        nativeFork: { reference, turnId: "kept" },
      });
      const messages = await f.messages();
      expect(session.providerSessionReference).not.toBe(reference);
      expect(
        messages.find((e) => e.message?.method === "session/fork")?.message?.params,
      ).toMatchObject({ sessionId: reference, cutPoint: { lastTurnId: "kept" } });
      expect(
        messages.find((e) => e.message?.method === "session/resume")?.message?.params,
      ).toMatchObject({
        sessionId: session.providerSessionReference,
        permissionProfile: expect.any(String),
      });
    } finally {
      await adapter.close();
    }
  });

  it("discovers session skills and only expands selectors offered in the active workspace", async () => {
    const f = await setup("stale-effort");
    const inventory = await f.driver.inspect(f.inspection);
    expect(inventory).toMatchObject({ status: "ready" });
    if (inventory.status !== "ready") throw new Error("Expected a signed-in Muse session");
    expect(inventory.commands).toMatchObject([
      { name: "compact" },
      { name: "project:review", kind: "skill", argumentHint: "path" },
    ]);
    const adapter = await f.driver.create({
      config: {},
      instanceId: f.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(f.context);
    const observer = observe(session.events);
    try {
      await session.execute(f.turn("/project:review src"));
      await session.execute(f.turn("/unknown raw"));
      const calls = (await f.messages()).filter((entry) => entry.message?.method === "turn/start");
      expect(calls[0]?.message?.params).not.toHaveProperty("reasoningEffort");
      expect(calls[0]?.message?.params).toMatchObject({
        displayText: "/project:review src",
        input: expect.arrayContaining([
          { type: "skill", selector: "project:review", arguments: "src" },
        ]),
      });
      expect(calls[1]?.message?.params).toMatchObject({
        input: expect.arrayContaining([{ type: "text", text: "/unknown raw" }]),
      });
    } finally {
      await adapter.close();
      await observer.done;
    }
  });

  it("attaches to a native follow-up once, then compacts without submitting another prompt", async () => {
    const f = await setup("native-wake");
    const adapter = await f.driver.create({
      config: {},
      instanceId: f.context.harnessInstanceId,
      sourceId: "meta",
    });
    let resolve!: (id: string) => void;
    const wake = new Promise<string>((done) => (resolve = done));
    const session = await adapter.startSession({
      ...f.context,
      onBackgroundWork: (event) => {
        if (event.type === "ended" && event.wakeId) resolve(event.wakeId);
      },
    });
    const observer = observe(session.events);
    try {
      await session.execute(f.turn("hello"));
      const wakeId = await withTimeout(wake, 2_000, {
        timeoutError: () => new Error("Muse did not announce its follow-up"),
      });
      const turn = f.turn("wake");
      await session.execute({
        ...turn,
        inputs: [
          {
            ...turn.inputs[0]!,
            author: { kind: "platform", cause: backgroundWakeCause, referenceId: wakeId },
            kind: "continuation",
          },
        ],
      });
      await session.execute(f.turn("/compact"));
      expect((await f.messages()).filter((e) => e.message?.method === "turn/start")).toHaveLength(
        1,
      );
      expect(JSON.stringify(observer.events)).toContain("Follow-up");
      expect(JSON.stringify(observer.events)).toContain("update_plan");
      expect(observer.events.find((e) => e.type === "run.context-measured")?.data).toMatchObject({
        usedTokens: 321,
      });
    } finally {
      await adapter.close();
      await observer.done;
    }
  });

  it("keeps a Meta login with no subscription ready: pay-as-you-go accounts can run", async () => {
    const fixture = await setup("no-subscription");
    const result = await fixture.driver.inspect(fixture.inspection);
    expect(result).toMatchObject({ status: "ready" });
    if (result.status !== "ready") throw new Error("Expected ready inspection");
    expect(result.connections?.[0]).toMatchObject({ status: "connected" });
    expect(result.connections?.[0]).not.toHaveProperty("usage");
    expect(result.connections?.[0]).not.toHaveProperty("billingLabel");
  });

  it("returns authentication-required when Muse has no Meta login", async () => {
    const fixture = await setup("logged-out");
    expect(await fixture.driver.inspect(fixture.inspection)).toMatchObject({
      detail: "Sign in to Muse Code or add a Meta API key",
      setupMethods: [{ methodId: "muse-subscription" }],
      status: "authentication-required",
    });
  });

  it("never blocks on optional account data that Muse could not report", async () => {
    for (const scenario of ["refresh-rate-limited", "refresh-malformed-usage"]) {
      const fixture = await setup(scenario);
      const result = await fixture.driver.inspect(fixture.inspection);
      expect(result, scenario).toMatchObject({ status: "ready" });
      if (result.status !== "ready") throw new Error("Expected ready inspection");
      expect(result.connections?.[0], scenario).not.toHaveProperty("usage");
    }
  });

  it("checks again, never claiming sign-out, when Muse lists no models and its sign-in is unknown", async () => {
    const fixture = await setup("refresh-rate-limited-no-models");
    // Unavailable is inspected again; a sign-in-required account would wait for its person.
    expect(await fixture.driver.inspect(fixture.inspection)).toMatchObject({
      detail:
        "Muse Code reported no models and its sign-in could not be checked; Opensteer will check again",
      status: "unavailable",
    });
  });

  it("reads sign-in from the CLI on a Muse Code without usage/refresh", async () => {
    const signedIn = await setup("legacy");
    const result = await signedIn.driver.inspect(signedIn.inspection);
    expect(result).toMatchObject({ status: "ready" });
    if (result.status !== "ready") throw new Error("Expected ready inspection");
    expect(result.connections?.[0]?.usage?.windows).toHaveLength(2);
    expect(result.connections?.[0]).not.toHaveProperty("billingLabel");
    const signedOut = await setup("legacy-logged-out");
    expect(await signedOut.driver.inspect(signedOut.inspection)).toMatchObject({
      status: "authentication-required",
    });
  });

  it("reads an account the older CLI could not check as unknown, unless cancelled", async () => {
    const broken = async () => {
      throw new Error("Muse Code command failed");
    };
    const legacyHost = { initializeResult: { experimentalApi: false }, request: vi.fn() };
    expect(await readMuseAccount(legacyHost as never, broken)).toBeUndefined();
    const unsupported = {
      initializeResult: { experimentalApi: true },
      request: vi.fn(async () => {
        throw new MspError({
          code: -32601,
          message: "usage/refresh is unknown",
          data: { kind: "methodNotFound" },
        });
      }),
    };
    expect(await readMuseAccount(unsupported as never, broken)).toBeUndefined();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(readMuseAccount(legacyHost as never, broken, cancelled.signal)).rejects.toThrow(
      "Muse Code command failed",
    );
  });

  it("accepts the recorded Muse Code 1.5.0 `muse usage --json` envelope", async () => {
    // The response that made every Muse 1.5.0 account unavailable.
    const fixture = await setup("legacy-envelope");
    const result = await fixture.driver.inspect(fixture.inspection);
    expect(result).toMatchObject({ status: "ready" });
    if (result.status !== "ready") throw new Error("Expected ready inspection");
    expect(result.connections?.[0]).not.toHaveProperty("usage");
  });

  it("skips the Meta login check for a Meta API key", async () => {
    const fixture = await setup("logged-out");
    const context = {
      ...fixture.inspection,
      providerState: {
        ...fixture.inspection.providerState,
        kind: "isolated" as const,
        providerHomeDirectory: join(fixture.inspection.workingDirectory, "isolated"),
      },
    };
    const flow = await fixture.driver.authenticate(context, { methodId: "muse-api-key" });
    if (flow.status !== "pending") throw new Error("Expected key setup");
    await flow.submit?.("fake-muse-key");
    // The fake lists no models while signed out; the key itself is what is checked here.
    expect(await fixture.driver.inspect(context)).toMatchObject({ status: "unavailable" });
    const messages = await fixture.messages();
    expect(messages.some((entry) => entry.message?.method === "usage/refresh")).toBe(false);
    expect(messages.some((entry) => entry.argv?.includes("usage"))).toBe(false);
  });
});

describe("Muse Code usage-limit reset", () => {
  const now = Date.parse("2026-12-16T12:00:00.000Z");
  const usage = (windowPercent: number, weeklyPercent: number) => ({
    observedAtMs: now,
    tier: "tier_pro_v2",
    weekly: { resetsAtMs: Date.parse("2026-12-20T00:00:00.000Z"), usedPercent: weeklyPercent },
    window: {
      resetsAtMs: Date.parse("2026-12-16T15:00:00.000Z"),
      usedPercent: windowPercent,
      windowDurationMins: 300,
    },
  });

  it("waits only for exhausted windows, never a healthy window's later reset", () => {
    expect(museUsageLimitResetAt(usage(100, 40), now)).toBe("2026-12-16T15:00:00.000Z");
    expect(museUsageLimitResetAt(usage(100, 100), now)).toBe("2026-12-20T00:00:00.000Z");
    expect(museUsageLimitResetAt(usage(20, 40), now)).toBeUndefined();
  });

  it("uses the refusal's own quota and named reset, ignoring resets already past", () => {
    expect(
      museUsageLimitResetAt(undefined, now, {
        quotaResetsAtMs: Date.parse("2026-12-16T13:00:00.000Z"),
      }),
    ).toBe("2026-12-16T13:00:00.000Z");
    expect(
      museUsageLimitResetAt(undefined, now, {
        message: "429 quota exceeded; resets at 2026-12-17T08:30:00Z",
      }),
    ).toBe("2026-12-17T08:30:00.000Z");
    expect(
      museUsageLimitResetAt(undefined, now, {
        quotaResetsAtMs: Date.parse("2026-12-16T11:00:00.000Z"),
      }),
    ).toBeUndefined();
  });
});

describe("Muse Code authentication", () => {
  it("parses and cancels the device-code flow without persisting its output", async () => {
    const fixture = await setup("happy");
    const flow = await fixture.driver.authenticate?.(fixture.inspection, {
      methodId: "muse-subscription",
    });
    expect(flow).toMatchObject({
      challenge: {
        kind: "device-code",
        userCode: "ABCD-EFGH",
        verificationUrl: "https://auth.meta.com/oauth/device/?code=ABCD-EFGH",
      },
      status: "pending",
    });
    if (flow?.status !== "pending") throw new Error("Expected pending sign-in");
    await flow.cancel();
    await expect(flow.result).resolves.toMatchObject({ status: "failed" });
  });

  it("offers the account-owned API key only for an isolated profile", async () => {
    const fixture = await setup("logged-out");
    await expect(
      fixture.driver.authenticate?.(fixture.inspection, { methodId: "muse-api-key" }),
    ).rejects.toThrow(/private Muse Code profile/u);
  });
});

describe("Muse Code sessions", () => {
  it.each(["guidance-compaction", "guidance-compaction-item"])(
    "reuses guidance until changed or compacted and preserves cache writes: %s",
    async (scenario) => {
      const fixture = await setup(scenario);
      const adapter = await fixture.driver.create({
        config: {},
        instanceId: fixture.context.harnessInstanceId,
        sourceId: "meta",
      });
      const previous = new AbortController();
      const session = await adapter.startSession({ ...fixture.context, signal: previous.signal });
      const observer = observe(session.events);
      try {
        await session.execute(fixture.turn("one"));
        expect(await session.releaseForReuse?.()).toBe(true);
        session.rebind?.({ ...fixture.context, machineAccessNotice: "Computer offline 4m" });
        previous.abort();
        await session.execute(fixture.turn("two"));
        await session.execute(fixture.turn("three"));
        session.rebind?.({ ...fixture.context, instructions: "Changed instructions." });
        await session.execute(fixture.turn("four"));
        const turns = (await fixture.messages())
          .filter((entry) => entry.message?.method === "turn/start")
          .map((entry) => JSON.stringify(entry.message?.params?.input));
        expect(turns[0]).toContain(fixture.context.instructions);
        expect(turns[1]).not.toContain(fixture.context.instructions);
        expect(turns[1]).toContain("Computer offline 4m");
        expect(turns[2]).toContain(fixture.context.instructions);
        expect(turns[3]).toContain("Changed instructions.");
        expect(observer.events.find((event) => event.type === "run.usage")?.data).toMatchObject({
          inputTokens: 5,
          cachedInputTokens: 2,
          cacheWriteTokens: 3,
        });
      } finally {
        await session.stop();
        await observer.done;
        await adapter.close();
      }
    },
  );

  it("resends guidance when the previous turn did not complete successfully", async () => {
    const fixture = await setup("guidance-cancelled");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await session.execute(fixture.turn("one"));
      await session.execute(fixture.turn("two"));
      const turns = (await fixture.messages()).filter(
        (entry) => entry.message?.method === "turn/start",
      );
      expect(turns).toHaveLength(2);
      for (const turn of turns)
        expect(JSON.stringify(turn.message?.params?.input)).toContain(fixture.context.instructions);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
    expect(await session.releaseForReuse?.()).toBe(false);
  });

  it("pins the canonical workspace, keeps MCP secrets off argv, and emits usage before completion", async () => {
    const fixture = await setup("happy");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("hello"));
    await session.stop();
    await observer.done;
    const messages = await fixture.messages();
    const launch = messages.find(
      (entry) => Array.isArray(entry.argv) && entry.argv.includes("serve"),
    );
    expect(launch?.argv).toEqual(["serve", "--trust-workspace", "--disable-sandbox"]);
    expect(JSON.stringify(launch)).not.toContain("agent-tools-token");
    expect(launch?.environment).not.toHaveProperty("META_API_KEY");
    const start = messages.find((entry) => entry.message?.method === "session/start")?.message;
    expect(start?.params?.config?.mcpServers?.opensteer).toMatchObject({
      headers: { Authorization: "Bearer agent-tools-token" },
      transport: "streamableHttp",
    });
    expect(Object.keys(start?.params?.config?.mcpServers ?? {})).toEqual(["opensteer"]);
    expect(start?.params?.config?.mcpServers?.opensteer).toMatchObject({ mode: "required" });
    const turn = messages.find((entry) => entry.message?.method === "turn/start")?.message;
    expect(turn?.params?.ifBusy).toBe("queue");
    expect(turn?.params?.workspaceRoots).toEqual([await realpath(fixture.context.workspacePath)]);
    expect(observer.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["run.started", "assistant.message", "run.usage", "run.completed"]),
    );
    expect(observer.events.findIndex((event) => event.type === "run.usage")).toBeLessThan(
      observer.events.findIndex((event) => event.type === "run.completed"),
    );
    await adapter.close();
  });

  it.each(["queued", "queued-launched", "steered"] as const)(
    "fails without joining another turn and handles queued/launched cleanup (%s)",
    async (scenario) => {
      const fixture = await setup(scenario);
      const adapter = await fixture.driver.create({
        config: {},
        instanceId: fixture.context.harnessInstanceId,
        sourceId: "meta",
      });
      const session = await adapter.startSession(fixture.context);
      const observer = observe(session.events);
      let reusable = false;
      try {
        await withTimeout(session.execute(fixture.turn("hello")), 2_000, {
          timeoutError: () => new Error("Muse waited for a turn it did not start"),
        });
        reusable = (await session.releaseForReuse?.()) ?? false;
      } finally {
        await adapter.close();
        await observer.done;
      }
      expect(observer.events).toMatchObject([
        { type: "run.failed", data: { code: "conflict", retryable: scenario === "queued" } },
      ]);
      expect(reusable).toBe(scenario === "queued");
      const messages = await fixture.messages();
      const start = messages.find((entry) => entry.message?.method === "turn/start")?.message;
      expect(start?.params?.ifBusy).toBe("queue");
      const cleanup = messages
        .filter((entry) => ["turn/unqueue", "turn/interrupt"].includes(entry.message?.method ?? ""))
        .map((entry) => entry.message);
      const expected =
        scenario === "steered"
          ? []
          : scenario === "queued"
            ? [
                {
                  method: "turn/unqueue",
                  params: {
                    sessionId: session.providerSessionReference,
                    turnId: start?.params?.commandId,
                  },
                },
              ]
            : [
                {
                  method: "turn/unqueue",
                  params: {
                    sessionId: session.providerSessionReference,
                    turnId: start?.params?.commandId,
                  },
                },
                {
                  method: "turn/interrupt",
                  params: {
                    sessionId: session.providerSessionReference,
                    turnId: start?.params?.commandId,
                  },
                },
              ];
      expect(cleanup).toMatchObject(expected);
    },
  );

  it("handles aborts arriving while turn/start is in flight for both started and queued turns", async () => {
    for (const scenario of ["slow-start-started", "slow-start-queued"] as const) {
      const fixture = await setup(scenario);
      const adapter = await fixture.driver.create({
        config: {},
        instanceId: fixture.context.harnessInstanceId,
        sourceId: "meta",
      });
      const session = await adapter.startSession(fixture.context);
      const observer = observe(session.events);
      const controller = new AbortController();
      const abortInFlight = async () => {
        await vi.waitFor(
          async () =>
            expect(
              (await fixture.messages()).some((entry) => entry.message?.method === "turn/start"),
            ).toBe(true),
          { interval: 5, timeout: 2_000 },
        );
        controller.abort();
        await writeFile(join(fixture.directory, "answer-turn-start"), "");
      };
      try {
        await withTimeout(
          Promise.all([
            session.execute({ ...fixture.turn("hello"), signal: controller.signal }),
            abortInFlight(),
          ]),
          2_000,
          { timeoutError: () => new Error(`Muse hung on abort during ${scenario}`) },
        );
      } finally {
        await adapter.close();
        await observer.done;
      }
      expect(observer.events).toContainEqual(
        expect.objectContaining({ type: "run.interrupted", data: { status: "interrupted" } }),
      );
      const messages = await fixture.messages();
      const expectedMethod = scenario === "slow-start-started" ? "turn/interrupt" : "turn/unqueue";
      expect(messages.some((entry) => entry.message?.method === expectedMethod)).toBe(true);
    }
  });

  it("replays an approval request arriving before the turn/start ack", async () => {
    const fixture = await setup("early-approval");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    const running = session.execute(fixture.turn("hello"));
    try {
      const opened = await withTimeout(observer.waitFor("request.opened"), 2_000, {
        timeoutError: () => new Error("Muse did not replay the early approval request"),
      });
      await session.resolveRequest(opened.data.request.id, {
        kind: "choice",
        optionId: "approve-once",
      });
      await withTimeout(running, 2_000, {
        timeoutError: () => new Error("Muse did not finish after early approval decision"),
      });
    } finally {
      await adapter.close();
      await observer.done;
    }
    expect(observer.events).toContainEqual(expect.objectContaining({ type: "run.completed" }));
  });

  it.each([
    ["early-child-approval-before-item", "early-child-approval-1", "early-child-1"],
    ["child-approval-before-item", "child-approval-before-item-1", "child-before-1"],
  ] as const)(
    "defers and dispatches a child approval arriving before its subagent item (%s)",
    async (scenario, approvalId, subagentId) => {
      const fixture = await setup(scenario);
      const adapter = await fixture.driver.create({
        config: {},
        instanceId: fixture.context.harnessInstanceId,
        sourceId: "meta",
      });
      const session = await adapter.startSession({
        ...fixture.context,
        accessMode: "approval-required",
      });
      const observer = observe(session.events);
      const running = session.execute(fixture.turn("hello"));
      try {
        const opened = await withTimeout(observer.waitFor("request.opened"), 2_000, {
          timeoutError: () => new Error(`Muse dropped child approval for ${scenario}`),
        });
        expect(opened.data.request.originatingNodeId).toBeTruthy();
        await session.resolveRequest(opened.data.request.id, {
          kind: "choice",
          optionId: "approve-once",
        });
        await withTimeout(running, 2_000, {
          timeoutError: () => new Error(`Muse did not finish after decision for ${scenario}`),
        });
      } finally {
        await adapter.close();
        await observer.done;
      }
      const messages = await fixture.messages();
      expect(messages).toContainEqual(
        expect.objectContaining({
          message: expect.objectContaining({
            method: "approval/decide",
            params: expect.objectContaining({ approvalId, choiceId: "approve-once" }),
          }),
        }),
      );
      expect(observer.events).toContainEqual(
        expect.objectContaining({
          type: "node.started",
          data: expect.objectContaining({ nativeRef: subagentId }),
        }),
      );
      expect(observer.events).toContainEqual(expect.objectContaining({ type: "run.completed" }));
    },
  );

  it("auto-approves workflow child approvals carrying the child's own turnId in full-access", async () => {
    const fixture = await setup("workflow-child-approval");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({ ...fixture.context, accessMode: "full-access" });
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("hello")), 2_000, {
        timeoutError: () => new Error("Muse dropped workflow child approval with child turnId"),
      });
    } finally {
      await adapter.close();
      await observer.done;
    }
    const messages = await fixture.messages();
    expect(messages).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          method: "approval/decide",
          params: expect.objectContaining({
            approvalId: "wf-approval-1",
            choiceId: "approve-once",
          }),
        }),
      }),
    );
    expect(observer.events).toContainEqual(expect.objectContaining({ type: "run.completed" }));
  });

  it("preserves only the started turn's output when events arrive before the ack", async () => {
    const fixture = await setup("early-output");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("hello")), 2_000, {
        timeoutError: () => new Error("Muse lost a completion delivered before the ack"),
      });
    } finally {
      await adapter.close();
      await observer.done;
    }
    expect(observer.events).toMatchObject([
      { type: "run.started" },
      { type: "assistant.message", data: { content: [{ text: "Hello from Muse" }] } },
      { type: "run.usage" },
      { type: "run.completed" },
    ]);
  });

  it("streams reply, reasoning summary and tool output each to its own stream", async () => {
    const fixture = await setup("streaming");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("hello"));
    await session.stop();
    await observer.done;
    const streamed = observer.events.filter((event) =>
      ["assistant.delta", "reasoning.delta", "tool.delta"].includes(event.type),
    );
    expect(streamed).toEqual([
      { data: { blockId: "reasoning-1", text: "Reading " }, type: "reasoning.delta" },
      { data: { blockId: "reasoning-1", text: "the file" }, type: "reasoning.delta" },
      { data: { blockId: "reasoning-1", text: "\n\nPlanning" }, type: "reasoning.delta" },
      { data: { callId: "call-1", text: "README.md\n" }, type: "tool.delta" },
      { data: { text: "Hello " }, type: "assistant.delta" },
      { data: { text: "from Muse" }, type: "assistant.delta" },
    ]);
    const durable = observer.events.filter((event) =>
      ["assistant.message", "reasoning.completed", "tool.started", "tool.completed"].includes(
        event.type,
      ),
    );
    expect(durable).toEqual([
      {
        data: { blockId: "reasoning-1", text: "Reading the file\n\nPlanning" },
        type: "reasoning.completed",
      },
      expect.objectContaining({ data: expect.objectContaining({ callId: "call-1" }) }),
      {
        data: {
          callId: "call-1",
          isError: false,
          output: expect.objectContaining({ text: "README.md\n" }),
        },
        type: "tool.completed",
      },
      {
        data: {
          content: [{ text: "Hello from Muse", type: "text" }],
          messageId: expect.any(String),
        },
        type: "assistant.message",
      },
    ]);
    await adapter.close();
  });

  it("uses exact-turn native steering", async () => {
    const fixture = await setup("steer");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    const executing = session.execute(fixture.turn("begin"));
    await observer.waitFor("run.started");
    expect(await session.releaseForReuse?.()).toBe(false);
    expect(() => session.rebind?.(fixture.context)).toThrow(/during a Run/u);
    await session.steer?.({ input: humanInput("new direction") });
    await executing;
    const steer = (await fixture.messages()).find(
      (entry) => entry.message?.method === "turn/steer",
    )?.message;
    expect(steer?.params?.expectedTurnId).toBe("019a2222-2222-7222-8222-222222222222");
    await session.stop();
    await adapter.close();
  });

  it("keeps unclear turn/steer outcomes unknown and preserves refusals", async () => {
    for (const scenario of [
      "steer-timeout",
      "steer-exit",
      "steer-other-turn",
      "steer-invalid-result",
      "steer-internal",
      "steer-refused",
    ] as const) {
      const fixture = await setup(
        scenario,
        {},
        scenario === "steer-timeout" ? { requestTimeoutMs: 250 } : {},
      );
      const adapter = await fixture.driver.create({
        config: {},
        instanceId: fixture.context.harnessInstanceId,
        sourceId: "meta",
      });
      const session = await adapter.startSession(fixture.context);
      const observer = observe(session.events);
      const executing = session.execute(fixture.turn("begin"));
      await observer.waitFor("run.started");
      const rejection = await session.steer!({ input: humanInput("new direction") }).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (scenario === "steer-refused") {
        expect(rejection).toBeInstanceOf(OpensteerError);
        expect(rejection).not.toBeInstanceOf(HarnessSteerDeliveryUnknownError);
        expect(rejection).toMatchObject({ code: "conflict" });
      } else {
        expect(rejection).toBeInstanceOf(HarnessSteerDeliveryUnknownError);
      }
      await executing;
      await session.stop();
      await observer.done;
      await adapter.close();
    }

    const fixture = await setup("steer");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    const executing = session.execute(fixture.turn("begin"));
    await observer.waitFor("run.started");
    const picture = {
      id: createId("attachment"),
      kind: "image" as const,
      mediaType: "image/png",
      name: "missing.png",
      sha256: "0".repeat(64),
      sizeBytes: 10,
    };
    const inputError = await session.steer!({
      attachments: new Map([
        [picture.id, { attachment: picture, path: join(fixture.directory, "missing.png") }],
      ]),
      input: {
        ...humanInput("look"),
        content: [
          {
            artifactId: picture.id,
            mediaType: picture.mediaType,
            name: picture.name,
            sizeBytes: picture.sizeBytes,
            type: "artifact",
          },
        ],
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(inputError).toBeInstanceOf(Error);
    expect(inputError).not.toBeInstanceOf(HarnessSteerDeliveryUnknownError);
    expect((await fixture.messages()).some((entry) => entry.message?.method === "turn/steer")).toBe(
      false,
    );
    await session.steer!({ input: humanInput("new direction") });
    await executing;
    const noTurn = await session.steer!({ input: humanInput("after completion") }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(noTurn).toBeInstanceOf(OpensteerError);
    expect(noTurn).not.toBeInstanceOf(HarnessSteerDeliveryUnknownError);
    expect(noTurn).toMatchObject({ code: "conflict" });
    await session.stop();
    await observer.done;
    await adapter.close();
  });

  it("closes the host to stop native compaction", async () => {
    const fixture = await setup("compaction");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    const executing = session.execute(fixture.turn("compact"));
    await observer.waitFor("reasoning.completed");
    await session.interrupt();
    await executing;
    expect(await observer.waitFor("run.interrupted")).toBeTruthy();
    expect(
      (await fixture.messages()).some((entry) => entry.message?.method === "turn/interrupt"),
    ).toBe(false);
    await session.stop();
    await adapter.close();
  });

  it("re-applies approval mode and model after a strict native resume", async () => {
    const fixture = await setup("happy");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const reference = "019a1111-1111-7111-8111-111111111111";
    const session = await adapter.resumeSession(reference, fixture.context);
    const methods = (await fixture.messages()).flatMap((entry) =>
      entry.message?.method ? [entry.message.method] : [],
    );
    expect(methods).toEqual(
      expect.arrayContaining(["session/resume", "session/setApprovalMode", "session/setModel"]),
    );
    const resumed = (await fixture.messages()).find(
      (entry) => entry.message?.method === "session/resume",
    )?.message;
    expect(resumed?.params?.config?.mcpServers).toEqual({
      opensteer: {
        headers: { Authorization: "Bearer agent-tools-token" },
        mode: "required",
        transport: "streamableHttp",
        url: fixture.context.agentTools.url,
      },
    });
    await session.stop();
    await adapter.close();
  });

  it("fails a missing native resume instead of creating a replacement", async () => {
    const fixture = await setup("missing-session");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    await expect(
      adapter.resumeSession("019a1111-1111-7111-8111-111111111111", fixture.context),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      (await fixture.messages()).some((entry) => entry.message?.method === "session/start"),
    ).toBe(false);
    await adapter.close();
  });

  it("turns host death during a turn into a terminal failure", async () => {
    const fixture = await setup("host-death");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("fail now"));
    expect((await observer.waitFor("run.failed")).data.message).toContain("exited during the turn");
    await session.stop();
    await adapter.close();
  });

  it.each<{
    name: string;
    scenario: string;
    environment: Readonly<Record<string, string>>;
    message: string;
  }>([
    {
      name: "proxy credentials",
      scenario: "proxy-failure",
      environment: { HTTPS_PROXY: "http://alice:p@ss-word@proxy.invalid:8080" },
      message: "Connection failed via http://[REDACTED]@proxy.invalid:8080; password [REDACTED]",
    },
    {
      name: "a refresh token",
      scenario: "refresh-failure",
      environment: { REFRESH_TOKEN: "fake-refresh-value" },
      message: "Connection failed with refresh token [REDACTED]",
    },
  ])("scrubs $name from a Muse Code failure", async ({ scenario, environment, message }) => {
    const fixture = await setup(scenario, environment);
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    try {
      const session = await adapter.startSession(fixture.context);
      const observer = observe(session.events);
      await session.execute(fixture.turn("Hello"));
      expect((await observer.waitFor("run.failed")).data.message).toBe(message);
    } finally {
      await adapter.close();
    }
  });

  it("maps quota failures to the usage-limit code with the latest valid reset", async () => {
    const fixture = await setup("quota");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("use quota"));
    expect(await observer.waitFor("run.failed")).toMatchObject({
      data: {
        code: "harness_usage_limit",
        message: expect.stringContaining("2100-01-01T00:00:00.000Z"),
        retryable: false,
      },
    });
    await session.stop();
    await adapter.close();
  });

  it.each([
    {
      scenario: "quota-typed",
      code: "harness_usage_limit",
      message: expect.stringContaining("2100-01-01T00:00:00.000Z"),
    },
    {
      scenario: "auth-required-turn",
      code: "authentication_required",
      message: "Your Meta session ended.",
    },
    {
      scenario: "auth-required-quota-words",
      code: "authentication_required",
      message: "Log in again to keep using your plan quota.",
    },
  ])("classifies Muse's typed $scenario refusal by its type, not its words", async (expected) => {
    const fixture = await setup(expected.scenario);
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try"));
    expect(await observer.waitFor("run.failed")).toMatchObject({
      data: { code: expected.code, message: expected.message, retryable: false },
    });
    await session.stop();
    await adapter.close();
  });

  it("reports a refusal's reset in the account's next inspection until it passes", async () => {
    const fixture = await setup("quota-typed");
    const before = await fixture.driver.inspect(fixture.inspection);
    if (before.status !== "ready") throw new Error("Expected ready inspection");
    expect(before.connections?.[0]?.usage?.limitReached).toBe(false);
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try"));
    await observer.waitFor("run.failed");
    await session.stop();
    await adapter.close();
    // Muse's own reading still looks healthy; the refusal's typed reset is the fact that dates it.
    const after = await fixture.driver.inspect(fixture.inspection);
    if (after.status !== "ready") throw new Error("Expected ready inspection");
    expect(after.connections?.[0]?.usage).toMatchObject({
      limitReached: true,
      windows: expect.arrayContaining([
        { label: "quota", resetsAt: "2100-01-01T00:00:00.000Z", usedPercent: 100 },
      ]),
    });
    // Another account on the same computer is not touched.
    const other = await setup("happy");
    const elsewhere = await other.driver.inspect(other.inspection);
    if (elsewhere.status !== "ready") throw new Error("Expected ready inspection");
    expect(elsewhere.connections?.[0]?.usage?.limitReached).toBe(false);
  });

  it("reports a refusal's reset that passed before the next inspection, once, as the refusal saw it", async () => {
    const fixture = await setup("quota-typed-soon");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try"));
    const failedAt = Date.now();
    await observer.waitFor("run.failed");
    await session.stop();
    await adapter.close();
    // The next inspection comes after the short limit has passed.
    const later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    let first: Awaited<ReturnType<typeof fixture.driver.inspect>>;
    try {
      first = await fixture.driver.inspect(fixture.inspection);
    } finally {
      clock.mockRestore();
    }
    if (first.status !== "ready") throw new Error("Expected ready inspection");
    const usage = first.connections?.[0]?.usage;
    expect(usage).toMatchObject({ limitReached: true, windows: [{ label: "quota" }] });
    // As of the refusal, so the reset still reads as ahead of it.
    expect(Date.parse(usage!.observedAt)).toBeLessThanOrEqual(failedAt + 1_000);
    expect(Date.parse(usage!.windows[0]!.resetsAt!)).toBeGreaterThan(Date.parse(usage!.observedAt));
    const second = await fixture.driver.inspect(fixture.inspection);
    if (second.status !== "ready") throw new Error("Expected ready inspection");
    expect(second.connections?.[0]?.usage?.limitReached).toBe(false);
  });

  it("reports a fresh reading that finds the account still limited after a refusal's reset passed", async () => {
    const fixture = await setup("quota-typed-soon-weekly-spent");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try"));
    await observer.waitFor("run.failed");
    await session.stop();
    await adapter.close();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    let inspection: Awaited<ReturnType<typeof fixture.driver.inspect>>;
    try {
      inspection = await fixture.driver.inspect(fixture.inspection);
    } finally {
      clock.mockRestore();
    }
    if (inspection.status !== "ready") throw new Error("Expected ready inspection");
    // The week's spent window dates the pause, never the short limit that has passed.
    const usage = inspection.connections?.[0]?.usage;
    expect(usage?.windows.map((window) => window.label)).not.toContain("quota");
    expect(usage?.windows).toContainEqual(
      expect.objectContaining({
        resetsAt: new Date(1_800_604_800_000).toISOString(),
        usedPercent: 100,
      }),
    );
  });

  it("still reports a passed refusal when a fresh reading shows a window spent only until before it was read", async () => {
    const fixture = await setup("quota-typed-soon-not-rolled-over");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try"));
    await observer.waitFor("run.failed");
    await session.stop();
    await adapter.close();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    let inspection: Awaited<ReturnType<typeof fixture.driver.inspect>>;
    try {
      inspection = await fixture.driver.inspect(fixture.inspection);
    } finally {
      clock.mockRestore();
    }
    if (inspection.status !== "ready") throw new Error("Expected ready inspection");
    // The spent window had reset when it was read, so the refusal still dates the pause.
    expect(inspection.connections?.[0]?.usage).toMatchObject({
      limitReached: true,
      windows: [{ label: "quota" }],
    });
  });

  it("forgets a refusal once the profile signs in with something else", async () => {
    const fixture = await setup("quota-typed");
    const isolated = {
      ...fixture.inspection,
      providerState: {
        ...fixture.inspection.providerState,
        kind: "isolated" as const,
        providerHomeDirectory: join(fixture.inspection.workingDirectory, "isolated"),
      },
    };
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try"));
    await observer.waitFor("run.failed");
    await session.stop();
    await adapter.close();
    const refused = await fixture.driver.inspect(isolated);
    if (refused.status !== "ready") throw new Error("Expected ready inspection");
    expect(refused.connections?.[0]?.usage?.limitReached).toBe(true);
    const flow = await fixture.driver.authenticate(isolated, { methodId: "muse-api-key" });
    if (flow.status !== "pending") throw new Error("Expected key setup");
    await flow.submit?.("fake-muse-key");
    await fixture.driver.logout(isolated);
    const after = await fixture.driver.inspect(isolated);
    if (after.status !== "ready") throw new Error("Expected ready inspection");
    expect(after.connections?.[0]?.usage?.limitReached).toBe(false);
  });

  it("keeps Muse's own account instruction when a login has no plan or payment method", async () => {
    const fixture = await setup("payment-required");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try"));
    expect(await observer.waitFor("run.failed")).toMatchObject({
      data: {
        code: "authentication_required",
        message:
          "Muse Code requires a payment method; subscribe at https://accountscenter.meta.com/muse_code/?ep=no_payg, then log in again.",
        retryable: false,
      },
    });
    await session.stop();
    await adapter.close();
  });

  it("names a listed model when the account is not entitled to it", async () => {
    const fixture = await setup("model-denied");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    await session.execute(fixture.turn("try model"));
    expect(await observer.waitFor("run.failed")).toMatchObject({
      data: {
        code: "muse_model_unavailable",
        message: expect.stringContaining("muse-test"),
        retryable: false,
      },
    });
    await session.stop();
    await adapter.close();
  });

  it("refuses a host that withholds sessionMcp", async () => {
    const fixture = await setup("no-mcp");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    await expect(adapter.startSession(fixture.context)).rejects.toThrow(/required session MCP/u);
    await adapter.close();
  });

  it.each([
    ["approve-once", true],
    ["approve-session", false],
  ] as const)(
    "keeps a child approval routable after its foreground turn completes (%s)",
    async (optionId, reusable) => {
      const fixture = await setup("child-approval");
      const context = { ...fixture.context, accessMode: "approval-required" as const };
      const adapter = await fixture.driver.create({
        config: {},
        instanceId: context.harnessInstanceId,
        sourceId: "meta",
      });
      const session = await adapter.startSession(context);
      const observer = observe(session.events);
      const executing = session.execute(fixture.turn("check"));
      const opened = await observer.waitFor("request.opened");
      expect((await observer.waitFor("run.phase")).data.phase).toBe("background");
      expect(opened.data.request.originatingNodeId).toBeTruthy();
      await session.resolveRequest(opened.data.request.id, { kind: "choice", optionId });
      await executing;
      await observer.waitFor("run.completed");
      expect(observer.events.map((event) => event.type)).toEqual(
        expect.arrayContaining(["node.started", "node.completed", "run.completed"]),
      );
      // An approval that outlives its call would carry this Run's authority into the next.
      expect(await session.releaseForReuse?.()).toBe(reusable);
      await session.stop();
      await adapter.close();
    },
  );

  it("never reuses a session whose workflow child was granted a session-wide approval", async () => {
    const fixture = await setup("child-approval-session");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({ ...fixture.context, accessMode: "full-access" });
    const observer = observe(session.events);
    try {
      const executing = session.execute(fixture.turn("check"));
      const opened = await observer.waitFor("request.opened");
      await session.resolveRequest(opened.data.request.id, {
        kind: "choice",
        optionId: "approve-session",
      });
      await executing;
      await observer.waitFor("run.completed");
      expect(await session.releaseForReuse?.()).toBe(false);
    } finally {
      await session.stop();
      await adapter.close();
    }
  });

  it("cancels a workflow using its real run identifier", async () => {
    const fixture = await setup("workflow-cancel");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      const executing = session.execute(fixture.turn("review"));
      await observer.waitFor("node.started");
      await session.interrupt();
      await executing;
      expect(
        (await fixture.messages())
          .filter((entry) => entry.message?.method === "workflow/cancel")
          .map((entry) => entry.message?.params),
      ).toEqual([expect.objectContaining({ workflowRunId: "real-workflow-run" })]);
      expect(
        (await fixture.messages()).some((entry) => entry.message?.method === "subagent/stop"),
      ).toBe(false);
      expect(
        observer.events
          .filter((event) => event.type === "node.completed")
          .map((event) => event.data.status),
      ).toEqual(["interrupted", "interrupted"]);
    } finally {
      await session.stop();
      await adapter.close();
    }
  });

  it("projects workflow retries and terminal-only members with their results", async () => {
    const fixture = await setup("workflow");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("review")), 2_000, {
        timeoutError: () => new Error("Muse workflow members never settled"),
      });
      await observer.waitFor("run.completed");
      const nodes = observer.events.filter((event) => event.type === "node.started");
      expect(
        nodes.map((event) => ({
          kind: event.data.kind,
          ref: event.data.nativeRef,
          title: event.data.title,
          parent: event.data.parentNodeId,
          phase: event.data.phaseIndex,
        })),
      ).toEqual([
        {
          kind: "workflow",
          ref: "real-workflow-run",
          title: "Review",
          parent: null,
          phase: undefined,
        },
        {
          kind: "subagent",
          ref: "reviewer",
          title: "Review code",
          parent: nodes[0]!.data.nodeId,
          phase: 0,
        },
        {
          kind: "subagent",
          ref: "reviewer",
          title: "Review code",
          parent: nodes[0]!.data.nodeId,
          phase: 0,
        },
        {
          kind: "subagent",
          ref: "reporter",
          title: "Write report",
          parent: nodes[0]!.data.nodeId,
          phase: 1,
        },
      ]);
      expect(
        observer.events
          .filter((event) => event.type === "node.updated")
          .map((event) => event.data.phases)
          .filter(Boolean),
      ).toEqual([["Review"], ["Review", "Report"]]);
      const results = observer.events.filter((event) => event.type === "node.completed");
      expect(
        nodes.map(
          (node) => results.find((result) => result.data.nodeId === node.data.nodeId)?.data,
        ),
      ).toEqual([
        expect.objectContaining({ status: "completed", result: "Reviewed" }),
        expect.objectContaining({ status: "failed", result: "Try again" }),
        expect.objectContaining({ status: "completed", result: "Review passed" }),
        expect.objectContaining({ status: "completed", result: "Report ready" }),
      ]);
    } finally {
      await session.stop();
      await adapter.close();
    }
  });

  it.each([
    ["child-approval", "full-access"],
    ["home-tool", "approval-required"],
  ] as const)("answers %s itself in %s", async (scenario, accessMode) => {
    const fixture = await setup(scenario);
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({ ...fixture.context, accessMode });
    const observer = observe(session.events);
    await session.execute(fixture.turn("check"));
    expect(observer.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(
      (await fixture.messages()).some((entry) => entry.message?.method === "approval/decide"),
    ).toBe(true);
    await session.stop();
    await adapter.close();
  });

  it("names a thread in a separate tool-free ephemeral host", async () => {
    const fixture = await setup("happy");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });

    expect(
      await adapter.generateText!({
        context: { ...fixture.context, scratchDirectory: fixture.context.threadStateDirectory },
        modelSelection: { ...fixture.context.modelSelection, options: { effort: "high" } },
        prompt: "Name this thread",
        signal: AbortSignal.timeout(5_000),
      }),
    ).toEqual({ ok: true, text: "Hello from Muse" });
    expect(
      (await fixture.messages()).find((entry) => entry.message?.method === "turn/start")?.message
        ?.params,
    ).toMatchObject({ ifBusy: "queue", reasoningEffort: "high" });
    const launches = (await fixture.messages()).filter((entry) => entry.argv?.includes("serve"));
    expect(launches).toHaveLength(1);
    const title = launches.find((entry) => entry.argv?.includes("--no-session-log"));
    expect(title?.argv).toEqual([
      "serve",
      "--disable-shell",
      "--disable-write",
      "--no-session-log",
    ]);
    expect(title?.argv).not.toContain("--trust-workspace");
    expect(title?.environment?.XDG_CONFIG_HOME).toContain("text-");

    await adapter.close();
  });
});

async function setup(
  scenario: string,
  supplied: Readonly<Record<string, string>> = {},
  options: {
    readonly interruptTimeoutMs?: number;
    readonly protocolLog?: boolean;
    readonly requestTimeoutMs?: number;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "osmuse-"));
  temporaryDirectories.push(directory);
  const capture = join(directory, "capture.jsonl");
  const protocolLogDirectory = options.protocolLog ? join(directory, "protocol-logs") : undefined;
  const workspacePath = join(directory, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const harnessInstanceId = createId("harnessInstance") as HarnessInstanceId;
  const environment = {
    FAKE_MUSE_CAPTURE: capture,
    FAKE_MUSE_SCENARIO: scenario,
    META_API_KEY: "inherited-must-not-pass",
    PATH: process.env.PATH ?? "",
    ...supplied,
  };
  const providerState = {
    continuationKey: `muse:${directory}`,
    kind: "ambient" as const,
    privateStateRoot: join(directory, "private"),
    providerHomeDirectory: undefined,
    store: { directory: join(directory, "store"), id: "muse-test-store" },
  };
  const context: HarnessSessionContext = {
    accessMode: "full-access",
    agentTools: {
      tools: ["opensteer_task_read", "plugin_call", "computer_use"],
      toolsRevision: "test-tools-v1",
      instructions: "Host Opensteer instructions",
      skills: ["opensteer:plugins"],
      token: "agent-tools-token",
      url: "https://host.test/mcp",
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: "Workspace instructions.",
    // The person's own task: the only kind this engine runs.
    personalContext: true,
    personLineage: true,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "muse-test",
      options: { effort: "high" },
      providerId: "meta",
    }),
    platformGuide: "Opensteer platform guide.",
    ...(protocolLogDirectory ? { protocolLogDirectory } : {}),
    providerState,
    signal: new AbortController().signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(directory, "thread-state"),
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspacePath],
  };
  await mkdir(context.threadStateDirectory, { recursive: true });
  const driver = new MuseHarnessDriver({
    arguments: [fakeMuse],
    executable: process.execPath,
    ...(options.interruptTimeoutMs === undefined
      ? {}
      : { interruptTimeoutMs: options.interruptTimeoutMs }),
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  });
  return {
    context,
    directory,
    driver,
    protocolLogDirectory,
    inspection: {
      config: {},
      environment,
      providerState,
      signal: new AbortController().signal,
      sourceId: "meta",
      workingDirectory: directory,
    },
    async messages(): Promise<Capture[]> {
      return (await readFile(capture, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Capture);
    },
    turn(text: string): HarnessRunInput {
      return {
        context: {
          assignment: null,
          threadState: { previousAssignment: null, previousRun: null },
          startedAt: "2026-08-22T00:00:00.000Z",
        },
        environment,
        inputs: [humanInput(text)],
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal: new AbortController().signal,
      };
    },
  };
}

interface Capture {
  readonly argv?: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly message?: {
    readonly method?: string;
    readonly params?: Record<string, unknown> & {
      config?: { mcpServers?: Record<string, unknown> };
      workspaceRoots?: readonly string[];
      expectedTurnId?: string;
    };
  };
}

function model(
  modelId: string,
  variants:
    "unknown" | ("none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra")[],
) {
  return {
    contextLimit: 100_000,
    cost: null,
    defaultReasoningEffort: "high" as const,
    description: null,
    displayLabel: "Muse Large",
    isActive: false,
    isDefault: true,
    modelId,
    outputLimit: 8_000,
    profileId: "p",
    providerId: "meta",
    reasoningEffortVariants: [],
    releaseDate: null,
    variants,
  };
}

function humanInput(text: string): HarnessInput {
  return {
    author: { displayName: "Test user", kind: "human", principalId: "test-principal" },
    content: [{ text, type: "text" }],
    createdAt: "2026-01-01T00:00:00.000Z",
    kind: "input",
    messageId: createId("message"),
  };
}

function observe(stream: AsyncIterable<HarnessEvent>) {
  const events: HarnessEvent[] = [];
  let error: unknown;
  const done = (async () => {
    try {
      for await (const event of stream) events.push(event);
    } catch (caught) {
      error = caught;
    }
  })();
  return {
    done,
    events,
    async waitFor<T extends HarnessEvent["type"]>(
      type: T,
    ): Promise<Extract<HarnessEvent, { type: T }>> {
      return new Promise((resolve, reject) => {
        const deadline = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for ${type}; saw ${events.map((event) => event.type).join(", ")}`,
              ),
            ),
          10_000,
        );
        const check = () => {
          const event = events.find(
            (candidate): candidate is Extract<HarnessEvent, { type: T }> => candidate.type === type,
          );
          if (event) {
            clearTimeout(deadline);
            resolve(event);
            return;
          }
          if (error) {
            clearTimeout(deadline);
            reject(error);
            return;
          }
          setImmediate(check);
        };
        check();
      });
    },
    async waitForMatching<T extends HarnessEvent>(
      predicate: (event: HarnessEvent) => event is T,
    ): Promise<T> {
      return new Promise((resolve, reject) => {
        const deadline = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for matching event; saw ${events.map((event) => event.type).join(", ")}`,
              ),
            ),
          10_000,
        );
        const check = () => {
          const event = events.find(predicate);
          if (event) {
            clearTimeout(deadline);
            resolve(event);
            return;
          }
          if (error) {
            clearTimeout(deadline);
            reject(error);
            return;
          }
          setImmediate(check);
        };
        check();
      });
    },
  };
}

it("delivers distinct full names for two plugins and a loose review skill", async () => {
  const fixture = await setup("happy");
  const adapter = await fixture.driver.create({
    config: {},
    instanceId: fixture.context.harnessInstanceId,
    sourceId: "meta",
  });
  const skills = await collisionSkills(fixture.context.workspacePath);
  const context = { ...fixture.context, skills };
  const session = await adapter.startSession(context);
  await session.execute(
    fixture.turn("Use alpha:review, beta:review and review by their SKILL.md paths."),
  );
  await session.stop();
  const payload = JSON.stringify(await fixture.messages());
  for (const skill of skills.skills) {
    expect(payload).toContain(`${skill.fullName} workflow`);
    expect(payload).toContain(skill.path);
  }
  await adapter.close();
});

describe("Muse tool identity", () => {
  it("normalizes Opensteer MCP tool names to the canonical opensteer namespace", () => {
    const tools = ["opensteer_command", "opensteer_task_read"];
    for (const raw of [
      "opensteer_command",
      "mcp__opensteer__opensteer_command",
      "opensteer__opensteer_command",
      "opensteer:opensteer_command",
      "opensteer/opensteer_command",
    ]) {
      expect(museToolIdentity(raw, tools), raw).toEqual({
        namespace: "opensteer",
        name: "opensteer_command",
      });
    }
    expect(museToolIdentity("shell", tools)).toEqual({ namespace: "muse", name: "shell" });
  });
});

describe("Muse Code typed MSP RPC surface", () => {
  it("enforces generated MSP payload types at compile time and keeps read-only queries free of commandId", async () => {
    // Compile-time type assertions verified by `tsc --noEmit`:
    const checkTypes = (host: MuseHost) => {
      void host.startTurn({
        // @ts-expect-error invalid ifBusy variant must be rejected at compile time
        ifBusy: "reject",
        input: [{ text: "hi", type: "text" }],
        sessionId: "s1",
      });
      void host.command("session/setApprovalMode", {
        // @ts-expect-error invalid ApprovalMode enum variant must be rejected
        mode: "invalidMode",
        sessionId: "s1",
      });
      // @ts-expect-error model/list is a query, never a command
      void host.command("model/list", {});
      // @ts-expect-error item/readOutput is a read-only query, never a command
      void host.command("item/readOutput", { itemId: "i1", outputRef: "r1", sessionId: "s1" });
      // @ts-expect-error turn/start is a command, never a query
      void host.request("turn/start", { input: [], sessionId: "s1" });
    };
    expect(typeof checkTypes).toBe("function");

    // Runtime check: workflow item/readOutput is sent as a read-only query with no commandId.
    const fixture = await setup("workflow");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    try {
      await session.execute(fixture.turn("review"));
      const readOutputs = (await fixture.messages()).filter(
        (entry) => entry.message?.method === "item/readOutput",
      );
      expect(readOutputs.length).toBeGreaterThan(0);
      for (const entry of readOutputs) {
        expect(entry.message?.params).not.toHaveProperty("commandId");
      }
    } finally {
      await session.stop();
      await adapter.close();
    }
  });
});

describe("Muse Code bounded RPC and interrupt timeouts", () => {
  it("defaults to 30s RPC timeout and a bounded 2-5s interrupt timeout", () => {
    expect(defaultMuseRequestTimeoutMs).toBe(30_000);
    expect(defaultMuseInterruptTimeoutMs).toBeGreaterThanOrEqual(2_000);
    expect(defaultMuseInterruptTimeoutMs).toBeLessThanOrEqual(5_000);
  });

  it("times out inspect(model/list) instead of hanging when Muse does not answer", async () => {
    const fixture = await setup("hang-model-list", {}, { requestTimeoutMs: 120 });
    await expect(
      withTimeout(fixture.driver.inspect(fixture.inspection), 2_000, {
        timeoutError: () => new Error("inspect(model/list) hung past bounded timeout"),
      }),
    ).rejects.toThrow(MuseRequestTimeoutError);
  });

  it("times out a wedged session command, closes the host, and blocks reuse/rebind", async () => {
    const fixture = await setup("hang-set-model", {}, { requestTimeoutMs: 120 });
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("hello")), 2_000, {
        timeoutError: () => new Error("session command hung past bounded timeout"),
      });
      expect((await observer.waitFor("run.failed")).data.message).toMatch(/timed out/iu);
      expect(session.usable).toBe(false);
      expect(await session.releaseForReuse?.()).toBe(false);
      expect(() => session.rebind?.(fixture.context)).toThrow(/timed out/iu);
      await expect(session.execute(fixture.turn("again"))).rejects.toThrow(/timed out/iu);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it.each(["hang-interrupt", "hang-interrupt-unconfirmed"] as const)(
    "bounds interrupt() and settles the active turn when host does not complete (%s)",
    async (scenario) => {
      const fixture = await setup(scenario, {}, { interruptTimeoutMs: 120 });
      const adapter = await fixture.driver.create({
        config: {},
        instanceId: fixture.context.harnessInstanceId,
        sourceId: "meta",
      });
      const session = await adapter.startSession(fixture.context);
      const observer = observe(session.events);
      const running = session.execute(fixture.turn("begin"));
      try {
        await observer.waitFor("run.started");
        await withTimeout(session.interrupt(), 2_000, {
          timeoutError: () => new Error(`interrupt() hung in ${scenario}`),
        });
        await withTimeout(running, 2_000, {
          timeoutError: () => new Error(`execute() hung after interrupt() in ${scenario}`),
        });
        expect(await observer.waitFor("run.interrupted")).toMatchObject({
          data: { status: "interrupted" },
        });
        expect(session.usable).toBe(false);
        expect(await session.releaseForReuse?.()).toBe(false);
        expect(() => session.rebind?.(fixture.context)).toThrow();
      } finally {
        await session.stop();
        await observer.done;
        await adapter.close();
      }
    },
  );
});

describe("Muse Code connection close, malformed notifications, and diagnostics", () => {
  it("fails an active turn cleanly on connection.closed even if the child process stays alive", async () => {
    const fixture = await setup("stdout-eof-hang");
    const { context } = fixture;
    const spawn = vi.mocked(spawnSupervised).getMockImplementation()!;
    let terminated = false;
    vi.mocked(spawnSupervised).mockImplementation((launch) => {
      const real = spawn(launch);
      return {
        ...real,
        // Its output ends while the process goes on, until it is ended.
        stdout: (async function* () {
          for await (const chunk of real.stdout) {
            yield chunk;
            if (chunk.toString("utf8").includes('"method":"turn/started"')) return;
          }
        })(),
        terminate: async (graceMs) => {
          terminated = true;
          await real.terminate(graceMs);
        },
      };
    });
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("disconnect")), 2_000, {
        timeoutError: () => new Error("Muse hung after stdout EOF / connection.closed"),
      });
      const failed = await observer.waitFor("run.failed");
      expect(failed.data.message).toContain("connection closed unexpectedly");
      expect(failed.data.message).toContain("transport pipe severed");
      expect(session.usable).toBe(false);
      expect(await session.releaseForReuse?.()).toBe(false);
      expect(() => session.rebind?.(context)).toThrow(/connection closed unexpectedly/iu);
    } finally {
      vi.mocked(spawnSupervised).mockImplementation(spawn);
      await session.stop();
      await observer.done;
      await adapter.close();
    }
    expect(terminated).toBe(true);
  });

  it("guards malformed notifications without breaking the SDK read loop and logs redacted protocol frames", async () => {
    const fixture = await setup("malformed-notification", {}, { protocolLog: true });
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("resilient")), 2_000, {
        timeoutError: () => new Error("Malformed notification broke the read loop"),
      });
      expect(await observer.waitFor("assistant.message")).toMatchObject({
        data: { content: [{ text: "Recovered after malformed notifications", type: "text" }] },
      });
      expect(await observer.waitFor("run.completed")).toBeTruthy();
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
    const logPath = join(
      fixture.protocolLogDirectory!,
      `events.muse.${fixture.context.threadId}.log`,
    );
    const logText = await readFile(logPath, "utf8");
    expect(logText).toContain("notification.malformed");
    expect(logText).toContain('"event":"turn/start"');
    expect(logText).not.toContain("agent-tools-token");
  });

  it("retains redacted stderr tail in crash failures and protocol logs", async () => {
    const fixture = await setup(
      "host-death-stderr",
      { HTTPS_PROXY: "http://alice:top-secret@proxy.invalid:8080" },
      { protocolLog: true },
    );
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("crash")), 2_000, {
        timeoutError: () => new Error("Host death with stderr hung"),
      });
      const failed = await observer.waitFor("run.failed");
      expect(failed.data.message).toContain("exited during the turn (7)");
      expect(failed.data.message).toContain("fatal crash via http://[REDACTED]@proxy.invalid:8080");
      expect(failed.data.message).not.toContain("top-secret");
      expect(session.usable).toBe(false);
      expect(() => session.rebind?.(fixture.context)).toThrow(/exited during the turn/iu);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
    const logPath = join(
      fixture.protocolLogDirectory!,
      `events.muse.${fixture.context.threadId}.log`,
    );
    const logText = await readFile(logPath, "utf8");
    expect(logText).toContain('"dir":"stderr"');
    expect(logText).not.toContain("top-secret");
  });

  it("includes redacted stderr tail when Muse crashes during startup initialize", async () => {
    const fixture = await setup("startup-crash-stderr", {
      HTTPS_PROXY: "http://alice:startup-secret@proxy.invalid:8080",
    });
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    try {
      let caught: unknown;
      try {
        await adapter.startSession(fixture.context);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("startup fatal via http://[REDACTED]@proxy.invalid:8080");
      expect(message).not.toContain("startup-secret");
    } finally {
      await adapter.close();
    }
  });
});

describe("Muse Code MSP lifecycle, approvals, and userInput parity", () => {
  it("fails the turn, closes the host, and blocks reuse on view/gap for the active session", async () => {
    const fixture = await setup("view-gap");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("gap")), 2_000, {
        timeoutError: () => new Error("view/gap did not fail active turn"),
      });
      expect((await observer.waitFor("run.failed")).data.message).toMatch(/delivery gap/iu);
      expect(session.usable).toBe(false);
      expect(await session.releaseForReuse?.()).toBe(false);
      expect(() => session.rebind?.(fixture.context)).toThrow(/delivery gap/iu);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("rejects session/resume when history.noneReason is projectionUnavailable", async () => {
    const fixture = await setup("projection-unavailable-resume");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    try {
      await expect(
        adapter.resumeSession("019a1111-1111-7111-8111-111111111111", fixture.context),
      ).rejects.toMatchObject({
        code: "harness_error",
        message: expect.stringMatching(/live view is unavailable/iu),
      });
    } finally {
      await adapter.close();
    }
  });

  it("fails the active turn on session/viewHealthChanged projectionUnavailable", async () => {
    const fixture = await setup("projection-unavailable-push");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("health")), 2_000, {
        timeoutError: () => new Error("projectionUnavailable push did not settle turn"),
      });
      expect((await observer.waitFor("run.failed")).data.message).toMatch(
        /live view is unavailable/iu,
      );
      expect(session.usable).toBe(false);
      expect(() => session.rebind?.(fixture.context)).toThrow(/live view is unavailable/iu);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("asks again when same-stage approval/updated changes the choices, ignoring untracked updates", async () => {
    const fixture = await setup("approval-updated-same-stage");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({
      ...fixture.context,
      accessMode: "approval-required",
    });
    const observer = observe(session.events);
    const running = session.execute(fixture.turn("update approval"));
    try {
      await observer.waitFor("reasoning.completed");
      const [first, second, ...more] = observer.events.flatMap((event) =>
        event.type === "request.opened" ? [event.data.request] : [],
      );
      expect(more).toEqual([]);
      expect(observer.events).toContainEqual(
        expect.objectContaining({
          type: "request.cancelled",
          data: { reason: "source-closed", requestId: first!.id },
        }),
      );
      // The choice Muse takes now is one the person can see.
      expect(second!.presentation).toMatchObject({ options: [{ id: "refreshed-choice" }] });
      await session.resolveRequest(second!.id, {
        kind: "choice",
        optionId: "refreshed-choice",
      });
      await withTimeout(running, 2_000, {
        timeoutError: () => new Error("Turn did not complete after refreshed approval"),
      });
      expect(await observer.waitFor("run.completed")).toBeTruthy();
      expect(await session.releaseForReuse?.()).toBe(true);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("shows all of what an approval grants, and asks again when its rule or duration changes", async () => {
    const fixture = await setup("approval-rule-changed");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({
      ...fixture.context,
      accessMode: "approval-required",
    });
    const observer = observe(session.events);
    const running = session.execute(fixture.turn("change the rule"));
    try {
      const first = await observer.waitFor("request.opened");
      const second = await observer.waitForMatching(
        (event): event is typeof first =>
          event.type === "request.opened" && event.data.request.id !== first.data.request.id,
      );
      const third = await observer.waitForMatching(
        (event): event is typeof first =>
          event.type === "request.opened" &&
          ![first, second].some((one) => one.data.request.id === event.data.request.id),
      );
      for (const [event, rule] of [
        [first, "Allow: git status:*"],
        [second, "Allow: git:*"],
        [third, "Allow (from now on): git:*"],
      ] as const)
        expect(
          (event.data.request.presentation as { detail: string }).detail.split("\n").slice(1, 4),
        ).toEqual(["https://api.example.test:8443", "Access: write", rule]);
    } finally {
      await session.stop();
      await running.catch(() => undefined);
      await observer.done;
      await adapter.close();
    }
  });

  it.each([
    ["approval-changed-in-flight", "git:*"],
    // Changed twice, it offers what it did at first; the first Request is used up all the same.
    ["approval-changed-back", "git status:*"],
  ])("asks again when an approval changed under its answer (%s)", async (scenario, offered) => {
    const fixture = await setup(scenario);
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({
      ...fixture.context,
      accessMode: "approval-required",
    });
    const observer = observe(session.events);
    const running = session.execute(fixture.turn("change in flight"));
    try {
      const first = await observer.waitFor("request.opened");
      await expect(
        session.resolveRequest(first.data.request.id, {
          kind: "choice",
          optionId: "git status:*",
        }),
      ).rejects.toThrow();
      const second = await observer.waitForMatching(
        (event): event is typeof first =>
          event.type === "request.opened" && event.data.request.id !== first.data.request.id,
      );
      expect(observer.events).toContainEqual({
        data: { reason: "source-closed", requestId: first.data.request.id },
        type: "request.cancelled",
      });
      await session.resolveRequest(second.data.request.id, { kind: "choice", optionId: offered });
      await running;
      expect(await observer.waitFor("run.completed")).toBeTruthy();
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("approves its own tool anew when the approval changed under the decision", async () => {
    const fixture = await setup("approval-changed-in-flight", {
      FAKE_MUSE_TOOL: "mcp__opensteer__plugin_call",
    });
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await session.execute(fixture.turn("use a Home tool"));
      expect(await observer.waitFor("run.completed")).toBeTruthy();
      expect(observer.events.some(({ type }) => type === "request.opened")).toBe(false);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("clears pending approval by native ID on external approval/resolved so session stays reusable", async () => {
    const fixture = await setup("approval-resolved-external");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({
      ...fixture.context,
      accessMode: "approval-required",
    });
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("external resolve")), 2_000, {
        timeoutError: () => new Error("Turn did not complete after external approval/resolved"),
      });
      const opened = await observer.waitFor("request.opened");
      expect(observer.events).toContainEqual({
        data: { reason: "source-closed", requestId: opened.data.request.id },
        type: "request.cancelled",
      });
      await expect(
        session.resolveRequest(opened.data.request.id, {
          kind: "choice",
          optionId: "approve-once",
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(await session.releaseForReuse?.()).toBe(true);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("clears pending userInput by native ID on external userInput/settled", async () => {
    const fixture = await setup("user-input-settled-external");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    try {
      await withTimeout(session.execute(fixture.turn("external settle")), 2_000, {
        timeoutError: () => new Error("Turn did not complete after external userInput/settled"),
      });
      const opened = await observer.waitFor("request.opened");
      expect(observer.events).toContainEqual({
        data: { reason: "source-closed", requestId: opened.data.request.id },
        type: "request.cancelled",
      });
      await expect(
        session.resolveRequest(opened.data.request.id, {
          answers: { q1: ["Yes"] },
          kind: "form",
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(await session.releaseForReuse?.()).toBe(true);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("handles multi-stage approvals (terminal: false) without clearing pending state prematurely or duplicating stage 2", async () => {
    const fixture = await setup("multi-stage-approval");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({
      ...fixture.context,
      accessMode: "approval-required",
    });
    const observer = observe(session.events);
    const running = session.execute(fixture.turn("pipeline"));
    try {
      const stage0 = await observer.waitFor("request.opened");
      await session.resolveRequest(stage0.data.request.id, {
        kind: "choice",
        optionId: "approve-stage-0",
      });
      // Re-answering the already-decided stage 0 while awaiting stage 1 is rejected.
      await expect(
        session.resolveRequest(stage0.data.request.id, {
          kind: "choice",
          optionId: "approve-stage-0",
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      // Wait for stage 1 opened from approval/updated (deduplicated against re-sent approval/request).
      const stage1 = await observer.waitForMatching(
        (event): event is Extract<HarnessEvent, { type: "request.opened" }> =>
          event.type === "request.opened" && event.data.request.id !== stage0.data.request.id,
      );
      await observer.waitFor("reasoning.completed");
      expect(observer.events.filter((event) => event.type === "request.opened")).toHaveLength(2);
      await session.resolveRequest(stage1.data.request.id, {
        kind: "choice",
        optionId: "approve-stage-1",
      });
      await withTimeout(running, 2_000, {
        timeoutError: () => new Error("Multi-stage approval turn did not finish"),
      });
      expect(await observer.waitFor("run.completed")).toBeTruthy();
      expect(await session.releaseForReuse?.()).toBe(true);
      const decisions = (await fixture.messages())
        .filter((entry) => entry.message?.method === "approval/decide")
        .map((entry) => entry.message?.params);
      expect(decisions).toEqual([
        expect.objectContaining({
          approvalId: "multi-1",
          choiceId: "approve-stage-0",
          requirementId: { approvalId: "multi-1", sourceIndex: 0 },
        }),
        expect.objectContaining({
          approvalId: "multi-1",
          choiceId: "approve-stage-1",
          requirementId: { approvalId: "multi-1", sourceIndex: 1 },
        }),
      ]);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("clears a terminal:false multi-stage approval cleanly when approval/resolved arrives before stage 2", async () => {
    const fixture = await setup("multi-stage-approval-resolved-midway");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession({
      ...fixture.context,
      accessMode: "approval-required",
    });
    const observer = observe(session.events);
    const running = session.execute(fixture.turn("midway"));
    try {
      const stage0 = await observer.waitFor("request.opened");
      await session.resolveRequest(stage0.data.request.id, {
        kind: "choice",
        optionId: "approve-stage-0",
      });
      await withTimeout(running, 2_000, {
        timeoutError: () => new Error("Midway-resolved multi-stage approval did not finish"),
      });
      expect(await observer.waitFor("run.completed")).toBeTruthy();
      // Stage 0 was already answered by the user, so no spurious request.cancelled is emitted.
      expect(observer.events.filter((event) => event.type === "request.cancelled")).toHaveLength(0);
      expect(await session.releaseForReuse?.()).toBe(true);
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });

  it("partitions mixed option + custom userInput answers accurately and rejects empty/invalid answers", async () => {
    const questions = [
      {
        header: "Mode",
        id: "q1",
        options: [{ label: "Alpha" }, { label: "Beta" }],
        question: "Pick a mode",
        selection: { mode: "single" as const },
      },
      {
        header: "Flags",
        id: "q2",
        options: [{ label: "One" }, { label: "Two" }, { label: "Three" }],
        question: "Pick flags",
        selection: { maxSelections: 2, minSelections: 1, mode: "multiple" as const },
      },
    ];

    // Mixed option + custom note for single & multiple, plus deduplication.
    expect(
      formatMuseUserInputAnswers(questions, {
        q1: ["Alpha", "strict mode"],
        q2: ["One", "Two", "One", "line 1", "line 2"],
      }),
    ).toEqual([
      { note: "strict mode", questionId: "q1", selectedLabel: "Alpha" },
      { note: "line 1\nline 2", questionId: "q2", selectedLabels: ["One", "Two"] },
    ]);

    // Pure custom freeText (including multiple lines).
    expect(
      formatMuseUserInputAnswers(questions, {
        q1: ["custom only"],
        q2: ["custom a", "custom b"],
      }),
    ).toEqual([
      { freeText: "custom only", questionId: "q1" },
      { freeText: "custom a\ncustom b", questionId: "q2" },
    ]);

    // Empty [] / missing / whitespace-only answers are rejected with bad_request.
    for (const invalid of [
      { q1: [], q2: ["One"] },
      { q1: ["   "], q2: ["One"] },
      { q2: ["One"] },
    ]) {
      expect(() => formatMuseUserInputAnswers(questions, invalid)).toThrow(/nonempty answer/iu);
    }

    // Over-500-char custom text or note is rejected.
    expect(() =>
      formatMuseUserInputAnswers(questions, {
        q1: ["Alpha", "x".repeat(501)],
        q2: ["One"],
      }),
    ).toThrow(/at most 500 characters/iu);

    // Invalid selection counts are rejected (single > 1, multiple > maxSelections).
    expect(() =>
      formatMuseUserInputAnswers(questions, {
        q1: ["Alpha", "Beta"],
        q2: ["One"],
      }),
    ).toThrow(/selection count is invalid/iu);
    expect(() =>
      formatMuseUserInputAnswers(questions, {
        q1: ["Alpha"],
        q2: ["One", "Two", "Three"],
      }),
    ).toThrow(/selection count is invalid/iu);

    // End-to-end session check: bad_request keeps the prompt live, valid mixed submission succeeds.
    const fixture = await setup("user-input-mixed");
    const adapter = await fixture.driver.create({
      config: {},
      instanceId: fixture.context.harnessInstanceId,
      sourceId: "meta",
    });
    const session = await adapter.startSession(fixture.context);
    const observer = observe(session.events);
    const running = session.execute(fixture.turn("ask"));
    try {
      const opened = await observer.waitFor("request.opened");
      await expect(
        session.resolveRequest(opened.data.request.id, {
          answers: { q1: [], q2: ["One"] },
          kind: "form",
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      await session.resolveRequest(opened.data.request.id, {
        answers: {
          q1: ["Alpha", "strict mode"],
          q2: ["One", "Two", "extra note"],
        },
        kind: "form",
      });
      await withTimeout(running, 2_000, {
        timeoutError: () => new Error("userInput/answer turn did not finish"),
      });
      const wire = (await fixture.messages()).find(
        (entry) => entry.message?.method === "userInput/answer",
      )?.message?.params;
      expect(wire).toMatchObject({
        answers: [
          { note: "strict mode", questionId: "q1", selectedLabel: "Alpha" },
          { note: "extra note", questionId: "q2", selectedLabels: ["One", "Two"] },
        ],
        userInputId: "inp-mix-1",
      });
    } finally {
      await session.stop();
      await observer.done;
      await adapter.close();
    }
  });
});
