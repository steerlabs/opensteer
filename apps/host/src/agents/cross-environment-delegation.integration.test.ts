import { personTaskReader } from "@opensteer/database";
import { DeviceIdSchema } from "@opensteer/core";
import { readToolRecords } from "../mcp/product-tools.test-support.js";
import { AiAccountListOutputSchema } from "@opensteer/agent-tools/outputs";
import { ProductToolResultSchema } from "../mcp/product-tools.test-support.js";
import { ProductToolsTestClient } from "../mcp/product-tools.test-support.js";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { personalTestExecution } from "../mcp/personal-execution.test-support.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { assignmentPresentation } from "@opensteer/client/host";
import {
  assignmentResultMaxBytes,
  createId,
  HarnessIdSchema,
  MessageContentSchema,
  ModelSelectionSchema,
  PendingRequestSchema,
  type AssignmentId,
  type EnvironmentId,
  type RequestId,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  createDatabase,
  migrateToLatest,
  OpensteerStore,
  readThreadWaitSnapshot,
} from "@opensteer/database";
import { resolvedInputParts } from "@opensteer/harness";
import { CommandService, KeyedAdmissionQueue } from "@opensteer/orchestration";
import {
  HarnessInstanceCatalogSchema,
  type HarnessInstanceCatalog,
  type RunnerCommand,
  runExecuteRequiredCapabilities,
} from "@opensteer/protocol";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunToolScope, type RunToolTokenService } from "./run-tool-tokens.js";
import { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";
import { AgentCallerResolver } from "../mcp/agent-caller.js";
import { ContinuationService } from "./continuation-service.js";
import { HostCommandDispatcher } from "./dispatcher.js";
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const nativeDriver = HarnessIdSchema.parse("native");

/** Every engine in this fixture declares exactly one source, and this is it. */
function sourceForDriver(driverKind: string): string {
  return driverKind === "codex" ? "openai" : driverKind;
}
const testModelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});

integration("personal task delegation lifecycle", () => {
  const database = createDatabase({
    applicationName: "opensteer-cross-environment-delegation-integration-test",
    connectionString: databaseUrl ?? "postgres://unconfigured",
    maxConnections: 4,
  });
  const store = new OpensteerStore(database);
  const acceptanceEvidence: Record<string, unknown>[] = [];
  const claimsByToken = new Map<string, RunToolScope>();
  const commands = new CommandService({
    admission: new KeyedAdmissionQueue({
      maxInFlight: 4,
      maxQueuedBytes: 4_000_000,
      maxQueuedCommands: 64,
    }),
    onExecutionQueued: vi.fn(),

    store,
  });
  const assertDelegatedPlaces = vi.fn(async () => undefined);
  let execution: ReturnType<typeof personalTestExecution>;
  const directories: string[] = [];
  const service = new ProductToolsTestClient({
    placeContext: {
      assertDelegated: assertDelegatedPlaces,
    },
    browserSources: {
      agentCopyChromeCookies: async () => {
        throw new Error("Unexpected Chrome cookie copy");
      },
    },
    savedLogins: {
      useCard: async () => {
        throw new Error("Unexpected card use");
      },
      useSavedLogin: async () => {
        throw new Error("Unexpected saved login");
      },
    },
    needAsk: { open: unexpected, permission: unexpected },
    browser: {
      createProfile: unexpected,
      closeAgentSession: unexpected,
      readablePlaces: async (_owner, references) => [...references],
      drainRunPlaces: async () => undefined,
      listAgentSessions: unexpected,
      listAgentProfiles: unexpected,
      openAgentSession: unexpected,
      requestAccess: unexpected,
    },
    canRunHarness: () => true,
    commands,
    isEnvironmentConnected: () => true,
    takesWork: () => true,
    store,
    tokens: {
      authenticate: async (token: string) => {
        const claims = claimsByToken.get(token);
        if (!claims) throw new Error(`No test claims for ${token}`);
        return claims;
      },
    } as unknown as RunToolTokenService,
    execution: {
      homeEnvironmentFor: (ownerId) => execution.homeEnvironmentFor(ownerId),
    },
  });
  beforeAll(async () => {
    await migrateToLatest(database);
  });
  beforeEach(async (context) => {
    context.onTestFailed(async ({ task }) => {
      const evidencePath = process.env.OPENSTEER_HOME_ACCEPTANCE_EVIDENCE;
      if (evidencePath)
        await writeFile(
          `${evidencePath}.failure.json`,
          JSON.stringify(
            {
              test: task.name,
              errors: task.result?.errors,
              cases: acceptanceEvidence,
            },
            null,
            2,
          ),
        );
    });
    claimsByToken.clear();
    await sql`truncate table deployments, users restart identity cascade`.execute(database);
    await sql`
      insert into principals(id, kind, user_id, display_name)
      values ('pri_00000000-0000-4000-8000-000000000001', 'system', null, 'Opensteer')
      on conflict (id) do nothing
    `.execute(database);
  });
  afterEach(async () => {
    const evidencePath = process.env.OPENSTEER_HOME_ACCEPTANCE_EVIDENCE;
    if (evidencePath)
      await writeFile(
        evidencePath,
        JSON.stringify(
          {
            recordedAt: new Date().toISOString(),
            cases: acceptanceEvidence,
          },
          null,
          2,
        ),
      );
  });
  afterAll(async () => {
    const evidencePath = process.env.OPENSTEER_HOME_ACCEPTANCE_EVIDENCE;
    if (evidencePath) {
      await writeFile(
        evidencePath,
        `${JSON.stringify(
          {
            recordedAt: new Date().toISOString(),
            cases: acceptanceEvidence,
          },
          null,
          2,
        )}\n`,
      );
    }
    await database.destroy();
    await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
  });

  it("shares a delegation admission while the accepted attempt waits before PostgreSQL commit", async () => {
    const fixture = await createFixture();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeCommit = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const original = store.delegateAdmittedThread.bind(store);
    const probe = vi.spyOn(store, "delegateAdmittedThread").mockImplementation(async (input) => {
      entered();
      await gate;
      return original(input);
    });
    assertDelegatedPlaces.mockClear();
    assertDelegatedPlaces
      .mockImplementationOnce(async () => undefined)
      .mockImplementation(async () => {
        throw new Error("Target is now blocked");
      });
    const request = {
      type: "thread.delegate",
      requestId: randomUUID(),
      message: "Forward this place once",
      places: [
        {
          type: "phone",
          machineId: DeviceIdSchema.parse(fixture.lentRunnerId),
          display: "main",
          name: "Fixture phone",
        },
      ],
    };
    const first = service.handle(fixture.token, request);
    await beforeCommit;
    let settled = false;
    const second = service.handle(fixture.token, request).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    expect(assertDelegatedPlaces).toHaveBeenCalledTimes(1);
    release();
    const accepted = await Promise.all([first, second]);
    probe.mockRestore();
    assertDelegatedPlaces.mockImplementation(async () => undefined);
    if (
      accepted[0].type !== "thread.delegate.result" ||
      accepted[1].type !== "thread.delegate.result"
    )
      throw new Error("Wrong delegation response");
    expect((await readToolRecords(store, accepted[0].result)).message!.id).toBe(
      (await readToolRecords(store, accepted[1].result)).message!.id,
    );
    expect(accepted[0].result.delegationId).toBe(accepted[1].result.delegationId);
    expect(await service.handle(fixture.token, request)).toMatchObject({
      type: "thread.delegate.result",
      result: accepted[0].result,
    });
    acceptanceEvidence.push({
      caseId: "same-key-delegation-before-commit",
      accepted,
      retryWaited: true,
      blockedRetryPreflightPrevented: true,
    });
  });
  it("requires the native capability for a later text-only send whose history contains native places", async () => {
    const fixture = await createFixture();
    const native = {
      type: "computer-app",
      machineId: DeviceIdSchema.parse(fixture.lentRunnerId),
      app: {
        bundleId: "com.apple.Notes",
        displayName: "Notes",
        teamId: null,
      },
      name: "Lent Mac",
    } as const;
    const first = await commands.delegateThread({
      accessMode: "auto",
      createdBy: fixture.userId,
      environmentId: fixture.lentEnvironmentId,
      harnessInstanceId: fixture.lentHarnessInstanceId,
      idempotencyKey: "native-history-first",
      modelSelection: testModelSelection,
      origin: {
        kind: "run",
        parentRunId: fixture.parent.runId,
        parentThreadId: fixture.parentThreadId,
      },
      task: [native],
      title: "Native history",
    });
    const worker = await activateRun(fixture, first.run.id);
    await end(worker, "completed");
    const later = await commands.enqueueThreadInput({
      requestedBy: fixture.userId,
      threadId: first.thread.id,
      content: [
        {
          type: "text",
          text: "Continue with text only",
        },
      ],
      policy: "queue",
      source: {
        kind: "human",
      },
      idempotencyKey: "native-history-text-only",
    });
    if (!later.command) throw new Error("Missing text-only dispatch");
    const claimed = await store.claimCommand(later.command.id, "native-history-dispatcher");
    if (!claimed) throw new Error("Missing text-only command claim");
    const sent: RunnerCommand[] = [];
    await expect(
      makeDispatcher(fixture.lentRunnerId, sent, false).dispatch(
        claimed.command,
        new AbortController().signal,
      ),
    ).rejects.toThrow("Update this Runner");
    expect(sent).toEqual([]);
    await makeDispatcher(fixture.lentRunnerId, sent).dispatch(
      claimed.command,
      new AbortController().signal,
    );
    const execution = sent.find((command) => command.type === "run.execute");
    if (!execution || execution.type !== "run.execute")
      throw new Error("Missing current Runner dispatch");
    expect(
      execution.inputs.every((input) => input.content.every((part) => part.type === "text")),
    ).toBe(true);
    expect(execution.context.history.flatMap((message) => message.content)).toContainEqual(native);
    acceptanceEvidence.push({
      caseId: "native-history-text-only-negotiation",
      olderRunnerDispatched: 0,
      current: execution,
    });
  });
  it("keeps native references through the inbox and refuses an older Runner before dispatch", async () => {
    const fixture = await createFixture();
    const native = [
      {
        type: "computer-app",
        machineId: DeviceIdSchema.parse(fixture.lentRunnerId),
        app: {
          bundleId: "com.apple.Notes",
          displayName: "Notes",
          teamId: null,
        },
        name: "Lent Mac",
      },
      {
        type: "phone",
        machineId: DeviceIdSchema.parse(fixture.lentRunnerId),
        display: "main",
        name: "Fixture phone",
      },
    ] as const;
    const child = await commands.delegateThread({
      accessMode: "auto",
      createdBy: fixture.userId,
      environmentId: fixture.lentEnvironmentId,
      harnessInstanceId: fixture.lentHarnessInstanceId,
      idempotencyKey: "native-reference-dispatch",
      modelSelection: testModelSelection,
      origin: {
        kind: "run",
        parentRunId: fixture.parent.runId,
        parentThreadId: fixture.parentThreadId,
      },
      task: [
        {
          type: "text",
          text: "Inspect the included places",
        },
        ...native,
      ],
      title: "Inspect places",
    });
    const pending = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", child.run.id)
      .where("type", "=", "run.execute")
      .executeTakeFirstOrThrow();
    const claimed = await store.claimCommand(pending.id, "native-dispatcher");
    if (!claimed) throw new Error("Expected native Run dispatch");
    const sent: RunnerCommand[] = [];
    await expect(
      makeDispatcher(fixture.lentRunnerId, sent, false).dispatch(
        claimed.command,
        new AbortController().signal,
      ),
    ).rejects.toThrow("Update this Runner");
    expect(sent).toEqual([]);
    await makeDispatcher(fixture.lentRunnerId, sent).dispatch(
      claimed.command,
      new AbortController().signal,
    );
    const command = sent.find((entry) => entry.type === "run.execute");
    if (!command || command.type !== "run.execute") throw new Error("No native input dispatched");
    expect(command.inputs.flatMap((input) => input.content)).toEqual(
      expect.arrayContaining([...native]),
    );
    const projected = command.inputs.map((input) => resolvedInputParts(input, undefined).body);
    expect(projected.join("\n")).toContain("com.apple.Notes");
    expect(projected.join("\n")).toContain('display "main"');
    acceptanceEvidence.push({
      caseId: "native-place-negotiation",
      submitted: native,
      runnerInputs: command.inputs,
      projected,
      olderRunnerDispatched: 0,
    });
  });
  it("reports an unavailable catalog separately from a ready no-match result", async () => {
    const fixture = await createFixture();
    await store.recordHarnessCatalogs({
      environmentId: fixture.lentEnvironmentId,
      expectedRevisions: new Map([[fixture.lentHarnessInstanceId, 1]]),
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          driverKind: nativeDriver,
          harnessInstanceId: fixture.lentHarnessInstanceId,
          status: "authentication-required",
          models: [],
          detail: "Reconnect this account",
        }),
      ],
    });
    const mcp = await startDiscoveryMcp(fixture.token);
    try {
      const result = await mcp.client.callTool({
        name: "opensteer_ai_account_list",
        arguments: {
          aiAccountId: fixture.lentHarnessInstanceId,
          query: "sol",
        },
      });
      expect(result.isError).not.toBe(true);
      const page = AiAccountListOutputSchema.parse(result.structuredContent);
      expect(page.accounts[0]).toMatchObject({
        status: "authentication-required",
        detail: "Reconnect this account",
        models: [],
        modelsOmitted: 0,
      });
      acceptanceEvidence.push({
        caseId: "unready-catalog",
        page,
      });
    } finally {
      await mcp.client.close();
      await mcp.service.close();
      await new Promise<void>((resolve) => mcp.server.close(() => resolve()));
    }
  });
  it("bounds option payloads while retaining every allowed value across focused pages", async () => {
    const fixture = await createFixture();
    const base = readyCatalog(fixture.lentHarnessInstanceId, nativeDriver);
    if (base.status !== "ready") throw new Error("Expected ready catalog");
    const options = Array.from(
      {
        length: 16,
      },
      (_, index) => ({
        id: `option-${index}`,
        label: `Option ${index}`,
        type: "select",
        values: Array.from(
          {
            length: 32,
          },
          (_, value) => ({
            label: `Value ${value}`,
            value: `${value}`.padEnd(255, "x"),
          }),
        ),
      }),
    );
    await store.recordHarnessCatalogs({
      environmentId: fixture.lentEnvironmentId,
      expectedRevisions: new Map([[fixture.lentHarnessInstanceId, 1]]),
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          ...base,
          models: Array.from(
            {
              length: 4,
            },
            (_, index) => ({
              ...base.models[0]!,
              modelId: `large-${index}`,
              options,
            }),
          ),
        }),
      ],
    });
    const mcp = await startDiscoveryMcp(fixture.token);
    try {
      let cursor: string | undefined;
      const seen: string[] = [];
      const bytes: number[] = [];
      do {
        const result = await mcp.client.callTool({
          name: "opensteer_ai_account_list",
          arguments: {
            aiAccountId: fixture.lentHarnessInstanceId,
            ...(cursor
              ? {
                  cursor,
                }
              : {}),
          },
        });
        expect(result.isError).not.toBe(true);
        const page = AiAccountListOutputSchema.parse(result.structuredContent);
        const size = Buffer.byteLength(JSON.stringify(page));
        expect(size).toBeLessThan(432 * 1_024);
        bytes.push(size);
        const engine = page.accounts[0]!;
        expect(engine.models.length).toBeGreaterThan(0);
        for (const model of engine.models) {
          expect(model.options).toEqual(
            options.map((option) => ({
              id: option.id,
              values: option.values.map(({ value }) => value),
            })),
          );
          seen.push(model.modelId);
        }
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(["large-0", "large-1", "large-2", "large-3"]);
      acceptanceEvidence.push({
        caseId: "bounded-model-option-pages",
        seen,
        bytes,
      });
    } finally {
      await mcp.client.close();
      await mcp.service.close();
      await new Promise<void>((resolve) => mcp.server.close(() => resolve()));
    }
  });
  it("Personal and delegated agents discover Sol by name and delegate typed model options through MCP", async () => {
    const fixture = await createFixture({});
    const base = readyCatalog(fixture.lentHarnessInstanceId, nativeDriver);
    if (base.status !== "ready") throw new Error("Expected ready catalog");
    const selected = {
      ...base.models[0]!,
      options: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          defaultValue: "max",
          values: [
            {
              label: "Low",
              value: "low",
            },
            {
              label: "Max",
              value: "max",
            },
          ],
        },
        {
          id: "thinking",
          label: "Thinking",
          type: "toggle",
          defaultValue: false,
        },
      ],
    };
    await store.recordHarnessCatalogs({
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          ...base,
          models: [
            ...Array.from(
              {
                length: 12,
              },
              (_, index) => ({
                ...base.models[1]!,
                modelId: `other-${index}`,
                displayName: `Other ${index}`,
              }),
            ),
            selected,
          ],
        }),
      ],
      environmentId: fixture.lentEnvironmentId,
      expectedRevisions: new Map([[fixture.lentHarnessInstanceId, 1]]),
    });
    let caller = fixture.parent;
    // The Project root, then the task it delegates.
    for (const profile of ["root", "delegated"] as const) {
      const mcp = await startDiscoveryMcp(caller.token);
      try {
        const listed = await mcp.client.listTools();
        expect(listed.tools.map(({ name }) => name)).toContain("computer_list");
        expect(listed.tools.map(({ name }) => name)).not.toContain("workspace_list");
        const accounts = AiAccountListOutputSchema.parse(
          (
            await mcp.client.callTool({
              name: "opensteer_ai_account_list",
              arguments: {
                query: "sol OPENAI",
              },
            })
          ).structuredContent,
        );
        expect(
          accounts.accounts
            .filter(({ models }) =>
              models.some(({ modelId }) => modelId === testModelSelection.modelId),
            )
            .map(({ aiAccountId }) => aiAccountId)
            .sort(),
        ).toEqual([fixture.lentHarnessInstanceId]);
        const threadPages = vi.spyOn(store, "ownerThreadPageForOwner");
        let discovery: Awaited<ReturnType<typeof mcp.client.callTool>>;
        try {
          discovery = await mcp.client.callTool({
            name: "opensteer_ai_account_list",
            arguments: {
              query: "sol OPENAI",
              aiAccountId: fixture.lentHarnessInstanceId,
            },
          });
          expect(threadPages).not.toHaveBeenCalled();
        } finally {
          threadPages.mockRestore();
        }
        expect(discovery.isError).not.toBe(true);
        const page = AiAccountListOutputSchema.parse(discovery.structuredContent);
        const engine = page.accounts[0]!;
        const model = engine.models[0]!;
        expect(model.modelId).toBe(testModelSelection.modelId);
        expect(model.options).toEqual([
          {
            id: "effort",
            values: ["low", "max"],
            default: "max",
          },
          {
            id: "thinking",
            values: [false, true],
            default: false,
          },
        ]);
        const choice = {
          modelId: model.modelId,
          providerId: model.providerId,
          options: {
            effort: "max",
            thinking: false,
          },
        };
        const delegated = await mcp.client.callTool({
          name: "opensteer_task_delegate",
          arguments: {
            message: "Have Sol review this",
            aiAccountId: engine.aiAccountId,
            model: choice,
          },
        });
        expect(delegated.isError, JSON.stringify(delegated.structuredContent)).not.toBe(true);
        const result = ProductToolResultSchema.parse({
          requestId: randomUUID(),
          type: "thread.delegate.result",
          result: delegated.structuredContent,
        });
        if (
          result.type !== "thread.delegate.result" ||
          !(await readToolRecords(store, result.result)).run!
        )
          throw new Error("Expected delegated Run");
        expect((await readToolRecords(store, result.result)).thread.modelSelection).toMatchObject(
          choice,
        );
        expect(
          (
            await store.getThreadForOwner(
              (await readToolRecords(store, result.result)).thread.id,
              fixture.userId,
            )
          )?.modelSelection,
        ).toMatchObject(choice);
        acceptanceEvidence.push({
          caseId: `${profile}-named-model-options`,
          inventory: listed.tools,
          discovery: page,
          choice,
          resultingThread: (await readToolRecords(store, result.result)).thread,
        });
        caller = await activateRun(fixture, (await readToolRecords(store, result.result)).run!.id);
      } finally {
        await mcp.client.close();
        await mcp.service.close();
        await new Promise<void>((resolve) => mcp.server.close(() => resolve()));
      }
    }
  });
  it("discovers every authorized profile and model through MCP", async () => {
    const fixture = await createFixture();
    const extraHarnesses = Array.from({ length: 70 }, () => createId("harnessInstance")).sort();
    await database
      .insertInto("harnessInstances")
      .values(
        extraHarnesses.map((id, index) => ({
          config: {},
          driverKind: nativeDriver,
          enabled: true,
          environmentId: fixture.lentEnvironmentId,
          id,
          isDefault: false,
          name: `Extra engine ${index}`,
          runtimeRevision: 1,
          sourceId: "native",
          stateKind: "isolated" as const,
        })),
      )
      .execute();
    const targetId = extraHarnesses[69]!;
    const targetEnvironmentId = fixture.lentEnvironmentId;
    const base = readyCatalog(targetId, nativeDriver);
    if (base.status !== "ready") throw new Error("Expected a ready catalog");
    const catalog = {
      ...base,
      models: Array.from(
        {
          length: 111,
        },
        (_, index) => ({
          displayName: `Catalog model ${index}`,
          isDefault: index === 0,
          modelId: `catalog-model-${String(index).padStart(3, "0")}`,
          options: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              defaultValue: "max",
              values: [
                {
                  label: "Max",
                  value: "max",
                },
              ],
            },
            {
              id: "thinking",
              label: "Thinking",
              type: "toggle",
              defaultValue: false,
            },
          ],
          providerId: "openai",
        }),
      ),
    };
    await store.recordHarnessCatalogs({
      catalogs: [HarnessInstanceCatalogSchema.parse(catalog)],
      environmentId: targetEnvironmentId,
      expectedRevisions: new Map([[targetId, 1]]),
    });
    const otherCatalogIds = extraHarnesses.slice(0, 6);
    for (const [index, id] of otherCatalogIds.entries()) {
      const baseCatalog = readyCatalog(id, nativeDriver);
      if (baseCatalog.status !== "ready") throw new Error("Expected a ready catalog");
      await store.recordHarnessCatalogs({
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            ...baseCatalog,
            models: Array.from(
              {
                length: 30,
              },
              (_, model) => ({
                displayName: `Other ${index} model ${model}`,
                isDefault: model === 0,
                modelId: `other-${index}-${model}`,
                options: [],
                providerId: "openai",
              }),
            ),
          }),
        ],
        environmentId: fixture.lentEnvironmentId,
        expectedRevisions: new Map([[id, 1]]),
      });
    }
    const disabledId = extraHarnesses[68]!;
    await database
      .updateTable("harnessInstances")
      .set({
        enabled: false,
      })
      .where("id", "=", disabledId)
      .execute();
    const mcp = await startDiscoveryMcp(fixture.token);
    const discoveryClient = {
      callTool: (call: { arguments: Record<string, unknown>; name: string }) => {
        const { modelPage, ...rest } = call.arguments;
        return mcp.client.callTool({
          name: "opensteer_ai_account_list",
          arguments: {
            ...rest,
            ...(modelPage as Record<string, unknown> | undefined),
          },
        });
      },
    };
    try {
      const seen = new Map<
        string,
        {
          computerId: string;
          models: readonly {
            modelId: string;
          }[];
          modelsOmitted: number;
        }
      >();
      let accountCursor: string | undefined;
      for (;;) {
        const result = await discoveryClient.callTool({
          arguments: accountCursor
            ? {
                cursor: accountCursor,
              }
            : {},
          name: "opensteer_ai_account_list",
        });
        if (result.isError) throw new Error(JSON.stringify(result.content));
        const page = result.structuredContent as {
          delegationDefault: {
            aiAccountId: string;
            model: {
              modelId: string;
              providerId: string;
            };
          };
          accounts: {
            aiAccountId: string;
            computerId: string;
            models: {
              modelId: string;
            }[];
            modelsOmitted: number;
          }[];
          nextCursor?: string;
        };
        expect(page.delegationDefault).toMatchObject({
          aiAccountId: fixture.mainHarnessInstanceId,
          model: {
            modelId: testModelSelection.modelId,
            providerId: testModelSelection.providerId,
          },
        });
        if (!accountCursor)
          expect(page.accounts.map(({ aiAccountId }) => aiAccountId)).not.toContain(targetId);
        expect(page.accounts.every(({ models }) => models.length <= 8)).toBe(true);
        expect(
          page.accounts.reduce((count, { models }) => count + models.length, 0),
        ).toBeLessThanOrEqual(40);
        for (const account of page.accounts) seen.set(account.aiAccountId, account);
        accountCursor = page.nextCursor;
        if (!accountCursor) break;
      }
      expect(seen.size).toBe(71);
      expect(seen.get(targetId)?.computerId).toBe(fixture.mainRunnerId);
      expect(seen.has(disabledId)).toBe(true);
      {
        const found = await discoveryClient.callTool({
          name: "opensteer_ai_account_list",
          arguments: {
            aiAccountId: targetId,
            query: "OPENAI catalog 110",
          },
        });
        expect(found.isError).not.toBe(true);
        const foundPage = found.structuredContent as {
          accounts: {
            status: string;
            models: {
              modelId: string;
              options: unknown[];
            }[];
            modelsOmitted: number;
          }[];
        };
        expect(foundPage.accounts[0]).toMatchObject({
          status: "ready",
          modelsOmitted: 0,
          models: [
            {
              modelId: "catalog-model-110",
              options: [
                {
                  id: "effort",
                  values: ["max"],
                  default: "max",
                },
                {
                  id: "thinking",
                  values: [false, true],
                  default: false,
                },
              ],
            },
          ],
        });
        const none = await discoveryClient.callTool({
          name: "opensteer_ai_account_list",
          arguments: {
            aiAccountId: targetId,
            query: "nothing matches this",
          },
        });
        expect(none.structuredContent).toMatchObject({
          accounts: [
            {
              status: "ready",
              models: [],
              modelsOmitted: 0,
            },
          ],
        });
        const first = await discoveryClient.callTool({
          name: "opensteer_ai_account_list",
          arguments: {
            aiAccountId: targetId,
          },
        });
        const cursor = (first.structuredContent as { nextCursor: string }).nextCursor;
        for (const args of [
          {
            cursor,
          },
          {
            aiAccountId: targetId,
            cursor,
            query: "110",
          },
        ]) {
          expect(
            (
              await discoveryClient.callTool({
                name: "opensteer_ai_account_list",
                arguments: args,
              })
            ).isError,
          ).toBe(true);
        }
        acceptanceEvidence.push({
          caseId: "personal-engine-discovery-v3",
          found: found.structuredContent,
          none: none.structuredContent,
        });
      }
      const starvedId = otherCatalogIds.find((id) => {
        const summary = seen.get(id);
        return summary && summary.models.length === 0 && summary.modelsOmitted === 30;
      });
      expect(starvedId).toBeDefined();
      if (!starvedId) throw new Error("Expected one profile past the broad model budget");
      const recovered = new Set<string>();
      let recoveredCursor: string | undefined;
      for (;;) {
        const focused = await discoveryClient.callTool({
          arguments: {
            modelPage: {
              aiAccountId: starvedId,
              ...(recoveredCursor
                ? {
                    cursor: recoveredCursor,
                  }
                : {}),
            },
          },
          name: "opensteer_ai_account_list",
        });
        if (focused.isError) throw new Error(JSON.stringify(focused.content));
        const page = focused.structuredContent as {
          accounts: {
            models: {
              modelId: string;
            }[];
          }[];
          nextCursor?: string;
        };
        for (const model of page.accounts[0]!.models) recovered.add(model.modelId);
        recoveredCursor = page.nextCursor;
        if (!recoveredCursor) break;
      }
      expect(recovered.size).toBe(30);
      const discovered = new Set<string>();
      let modelCursor: string | undefined;
      let staleCursor: string | undefined;
      let repeatedCatalog = false;
      for (;;) {
        const result = await discoveryClient.callTool({
          arguments: {
            modelPage: {
              aiAccountId: targetId,
              ...(modelCursor
                ? {
                    cursor: modelCursor,
                  }
                : {}),
            },
          },
          name: "opensteer_ai_account_list",
        });
        if (result.isError) throw new Error(JSON.stringify(result.content));
        const page = result.structuredContent as {
          accounts: {
            models: {
              modelId: string;
            }[];
          }[];
          nextCursor?: string;
        };
        for (const model of page.accounts[0]!.models) discovered.add(model.modelId);
        modelCursor = page.nextCursor;
        staleCursor ??= modelCursor;
        if (modelCursor && !repeatedCatalog) {
          await store.recordHarnessCatalogs({
            catalogs: [HarnessInstanceCatalogSchema.parse(catalog)],
            environmentId: targetEnvironmentId,
            expectedRevisions: new Map([[targetId, 1]]),
          });
          repeatedCatalog = true;
        }
        if (!modelCursor) break;
      }
      expect(discovered.size).toBe(111);
      expect(discovered.has("catalog-model-110")).toBe(true);
      if (!staleCursor) throw new Error("Expected a second model page");
      expect(
        (
          await discoveryClient.callTool({
            arguments: {
              modelPage: {
                aiAccountId: disabledId,
              },
            },
            name: "opensteer_ai_account_list",
          })
        ).isError,
      ).toBe(undefined);
      expect(
        (
          await discoveryClient.callTool({
            arguments: {
              modelPage: {
                aiAccountId: fixture.mainHarnessInstanceId,
                cursor: staleCursor,
              },
            },
            name: "opensteer_ai_account_list",
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await discoveryClient.callTool({
            arguments: {
              modelPage: {
                aiAccountId: targetId,
                cursor: "garbage",
              },
            },
            name: "opensteer_ai_account_list",
          })
        ).isError,
      ).toBe(true);
      await store.recordHarnessCatalogs({
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            ...catalog,
            models: catalog.models.slice(0, 110),
          }),
        ],
        environmentId: targetEnvironmentId,
        expectedRevisions: new Map([[targetId, 1]]),
      });
      expect(
        (
          await discoveryClient.callTool({
            arguments: {
              modelPage: {
                aiAccountId: targetId,
                cursor: staleCursor,
              },
            },
            name: "opensteer_ai_account_list",
          })
        ).isError,
      ).toBe(true);
      acceptanceEvidence.push({
        caseId: "model-discovery-current",
        profiles: seen.size,
        models: discovered.size,
        targetEnvironmentId,
      });
    } finally {
      await mcp.client.close();
      await mcp.service.close();
      await new Promise<void>((resolve) => mcp.server.close(() => resolve()));
    }
  }, 60_000);

  it("creates one durable assignment when a delegate request is retried", async () => {
    const fixture = await createFixture();
    const request = {
      requestId: randomUUID(),
      message: "Research the mattress choices and report with sources",
      title: "Mattress research",
      type: "thread.delegate" as const,
    };
    const first = await service.handle(fixture.token, request);
    const replay = await service.handle(fixture.token, request);
    if (first.type !== "thread.delegate.result" || replay.type !== "thread.delegate.result") {
      throw new Error("Expected a delegate result");
    }
    expect(replay.result.delegationId).toBe(first.result.delegationId);
    expect((await readToolRecords(store, replay.result)).thread.id).toBe(
      (await readToolRecords(store, first.result)).thread.id,
    );
    expect((await readToolRecords(store, replay.result)).run?.id).toBe(
      (await readToolRecords(store, first.result)).run?.id,
    );
    await expect(
      database.selectFrom("delegations").select("id").where("origin", "=", "run").execute(),
    ).resolves.toHaveLength(1);
    acceptanceEvidence.push({
      caseId: "H02",
      assignmentId: first.result.delegationId,
      workerThreadId: (await readToolRecords(store, first.result)).thread.id,
      initialRunId: (await readToolRecords(store, first.result)).run?.id,
      replayAssignmentId: replay.result.delegationId,
    });
  });
  it("completes with the finishing Run's own final reply and returns it exactly once", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, {
      message: "Compare mattresses using cited sources",
      title: "Mattress comparison",
    });
    const worker = await activateRun(fixture, (await readToolRecords(store, task)).run!.id);
    await reply(worker, "Preliminary note that must not become the result");
    const finalReply =
      "Final result: Helix for side sleepers; Saatva for a traditional spring feel.";
    await reply(worker, finalReply);
    const terminal = await end(worker, "completed");
    const replayed = await store.commitRunnerEvent(terminal.commit);
    expect(replayed).toMatchObject({
      replayed: true,
    });
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      resultRunId: worker.runId,
      resultStatus: "pending",
      resultText: finalReply,
      status: "completed",
    });
    // The immediate delivery and the periodic reconcile race; one return lands.
    const deliveries = await Promise.all([
      store.drainAssignmentReturn(task.delegationId),
      store.drainPendingAssignmentReturns(),
      store.drainAssignmentReturn(task.delegationId),
    ]);
    expect(deliveries[1].failures).toEqual([]);
    await expect(store.drainPendingAssignmentReturns()).resolves.toMatchObject({
      failures: [],
      waiting: 0,
      held: 0,
      more: false,
    });
    const returned = await returnMessages(fixture.parentThreadId);
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({
      author: {
        cause: "assignment-result",
        kind: "platform",
        referenceId: task.delegationId,
      },
      kind: "continuation",
    });
    expect(messageText(returned[0]!.content)).toBe(
      `Task completed: Mattress comparison\nTask: ${(await readToolRecords(store, task)).thread.id} · Delegation: ${task.delegationId}\n\n${finalReply}`,
    );
    // The parent's engine can take the result in the current Run.
    const returnInput = await database
      .selectFrom("threadInputs")
      .select(["assignmentId", "policy", "runId", "state"])
      .where("messageId", "=", returned[0]!.id)
      .executeTakeFirstOrThrow();
    expect(returnInput).toEqual({
      assignmentId: null,
      policy: "queue",
      runId: fixture.parent.runId,
      state: "claimed",
    });

    // Later work in the task Thread is unbound and never rewrites the result.
    const later = await commands.enqueueThreadInput({
      content: [
        {
          text: "One more question about firmness",
          type: "text",
        },
      ],
      idempotencyKey: `later-${randomUUID()}`,
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: (await readToolRecords(store, task)).thread.id,
    });
    expect(later.input.assignmentId).toBeNull();
    expect(later.run?.assignmentId).toBeNull();
    const laterWorker = await activateRun(fixture, later.run!.id);
    await reply(laterWorker, "A later reply that belongs to no task");
    await end(laterWorker, "completed");
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      resultRunId: worker.runId,
      resultText: finalReply,
    });
    acceptanceEvidence.push({
      caseId: "L01+L11+L23",
      assignmentId: task.delegationId,
      resultRunId: worker.runId,
      resultText: finalReply,
      returnMessageCount: returned.length,
      replayedTerminalEventWasDuplicate: replayed.replayed,
      laterUnboundRunId: laterWorker.runId,
    });
  });
  it("silently completes an empty top-level task and bounds long replies", async () => {
    const fixture = await createFixture();
    const silent = await delegate(fixture.token, {
      message: "Tidy the notes quietly",
    });
    const before = await Promise.all(
      ["messages", "threadInputs", "runs"].map(async (table) => {
        if (table === "messages")
          return database
            .selectFrom("messages")
            .select("id")
            .where("threadId", "=", fixture.parentThreadId)
            .execute();
        if (table === "threadInputs")
          return database
            .selectFrom("threadInputs")
            .select("messageId")
            .where("threadId", "=", fixture.parentThreadId)
            .execute();
        return database
          .selectFrom("runs")
          .select("id")
          .where("threadId", "=", fixture.parentThreadId)
          .execute();
      }),
    );
    const silentWorker = await activateRun(fixture, (await readToolRecords(store, silent)).run!.id);
    await end(silentWorker, "completed");
    await drainReturns();
    expect(await assignmentRow(silent.delegationId)).toMatchObject({
      status: "completed",
      resultText: "",
      resultStatus: "delivered",
    });
    expect(
      await database
        .selectFrom("delegations")
        .select("resultMessageId")
        .where("id", "=", silent.delegationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      resultMessageId: null,
    });
    // The assigning Thread still sees its task finish.
    expect(
      await store.listThreadAssignmentsForOwner({
        ownerId: fixture.userId,
        threadId: fixture.parentThreadId,
      }),
    ).toMatchObject({
      assignments: expect.arrayContaining([
        expect.objectContaining({
          id: silent.delegationId,
          status: "completed",
          parentThreadId: fixture.parentThreadId,
        }),
      ]),
    });
    const after = await Promise.all([
      database
        .selectFrom("messages")
        .select("id")
        .where("threadId", "=", fixture.parentThreadId)
        .execute(),
      database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", fixture.parentThreadId)
        .execute(),
      database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", fixture.parentThreadId)
        .execute(),
    ]);
    expect(after).toEqual(before);
    const verbose = await delegate(fixture.token, {
      message: "Write everything down",
    });
    const verboseWorker = await activateRun(
      fixture,
      (await readToolRecords(store, verbose)).run!.id,
    );
    const note = "\n\n[Reply truncated. The full reply is in the task.]";
    const budget = assignmentResultMaxBytes - Buffer.byteLength(note, "utf8");
    // The cut falls inside a four-byte character, which must not be split.
    await reply(verboseWorker, `${"x".repeat(budget - 1)}🙂${"y".repeat(4_096)}`);
    await end(verboseWorker, "completed");
    const truncated = (await assignmentRow(verbose.delegationId)).resultText ?? "";
    expect(truncated).toBe(`${"x".repeat(budget - 1)}${note}`);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(assignmentResultMaxBytes);
    acceptanceEvidence.push({
      caseId: "L02+L03",
      silentAssignmentId: silent.delegationId,
      truncatedAssignmentId: verbose.delegationId,
      truncatedResultBytes: Buffer.byteLength(truncated, "utf8"),
    });
  });
  it("returns the existing nonempty fallback for a substantive reply without text", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, {
      message: "Return the report file",
    });
    const worker = await activateRun(fixture, (await readToolRecords(store, task)).run!.id);
    await commit(worker, (scope) => ({
      ...scope,
      data: {
        content: [
          {
            type: "artifact",
            artifactId: "report",
            mediaType: "text/markdown",
            name: "report.md",
          },
        ],
        messageId: createId("message"),
      },
      type: "assistant.message",
    }));
    await end(worker, "completed");
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      status: "completed",
      resultText: "The task ended without a written reply.",
      resultStatus: "pending",
    });
    await drainReturns();
    const returned = await returnMessages(fixture.parentThreadId);
    expect(returned).toHaveLength(1);
    expect(messageText(returned[0]!.content)).toContain("The task ended without a written reply.");
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      resultStatus: "delivered",
    });
    expect(
      await database
        .selectFrom("threadInputs")
        .select(["policy", "runId", "state"])
        .where("messageId", "=", returned[0]!.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      policy: "queue",
      runId: fixture.parent.runId,
      state: "claimed",
    });
  });
  it("stays open across durable Requests and completes with the continuation Run's reply", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, {
      message: "Verify the retailer's return policy",
    });
    const first = await activateRun(fixture, (await readToolRecords(store, task)).run!.id);
    const firstRequest = await openDurableRequest(fixture, first);
    expect(
      await store.getAssignmentForOwner({
        ownerId: fixture.userId,
        assignmentId: task.delegationId,
        reader: personTaskReader,
      }),
    ).toMatchObject({ workerThreadId: first.threadId });
    expect(await store.getThreadForOwner(first.threadId, fixture.userId)).toMatchObject({
      pendingRequests: 1,
    });
    await reply(first, "I asked for file access and will continue once it is answered.");
    await end(first, "completed");
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      resultStatus: "pending",
      resultText: null,
      status: "open",
    });
    await expect(store.drainPendingAssignmentReturns()).resolves.toMatchObject({
      failures: [],
      waiting: 0,
      held: 0,
      more: false,
    });
    const waiting = await store.listThreadAssignmentsForOwner({
      ownerId: fixture.userId,
      threadId: (await readToolRecords(store, task)).thread.id,
    });
    expect(waiting?.assignments[0]).toMatchObject({
      status: "open",
      workerThread: {
        pendingRequests: 1,
      },
    });
    await declineRequest(fixture, firstRequest.request.id);
    await drainContinuations();
    const second = await activateRun(
      fixture,
      (await queuedRun((await readToolRecords(store, task)).thread.id)).id,
    );
    expect(await runAssignment(second.runId)).toBe(task.delegationId);
    // Answered while this Run still works; its continuation is not queued yet
    // when the Run ends, so the task must not finish with this interim reply.
    const secondRequest = await openDurableRequest(fixture, second);
    await declineRequest(fixture, secondRequest.request.id);
    await reply(second, "Interim: still waiting for the second answer.");
    await end(second, "completed");
    expect((await assignmentRow(task.delegationId)).status).toBe("open");
    await expect(
      database
        .selectFrom("requestContinuations")
        .select("status")
        .where("requestId", "=", secondRequest.request.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      status: "waiting",
    });
    await drainContinuations();
    const third = await activateRun(
      fixture,
      (await queuedRun((await readToolRecords(store, task)).thread.id)).id,
    );
    const finalReply = "Final: returns are free within 100 days; no file access was needed.";
    await reply(third, finalReply);
    await end(third, "completed");
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      resultRunId: third.runId,
      resultText: finalReply,
      status: "completed",
    });
    acceptanceEvidence.push({
      caseId: "L04+L05",
      assignmentId: task.delegationId,
      runs: [first.runId, second.runId, third.runId],
      requests: [firstRequest.request.id, secondRequest.request.id],
      resultRunId: third.runId,
    });
  });
  it("delivers a durable Host Request response to the woken result Run", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, { message: "Check file access", title: "Files" });
    const worker = await activateRun(fixture, (await readToolRecords(store, task)).run!.id);
    const phase = (phase: "background" | "turn") =>
      commit(worker, (scope) => ({
        ...scope,
        type: "run.phase",
        data: { phase, ...(phase === "background" ? { holdsCompletion: false } : {}) },
      }));
    await reply(worker, "The first turn is done.");
    await phase("background");
    await drainReturns();
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      status: "completed",
      resultStatus: "delivered",
      resultRunId: worker.runId,
    });

    await phase("turn");
    const { request } = await openDurableRequest(fixture, worker);
    await declineRequest(fixture, request.id);
    await phase("background");
    await drainContinuations();
    await expect(
      database
        .selectFrom("requestContinuations")
        .select("status")
        .where("requestId", "=", request.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "queued" });
    const input = await database
      .selectFrom("threadInputs")
      .select(["runId", "messageId", "steerCommandId"])
      .where("threadId", "=", worker.threadId)
      .where(sql<string>`authority_source->>'referenceId'`, "=", request.id)
      .executeTakeFirstOrThrow();
    expect(input.runId).toBe(worker.runId);
    const claim = await store.claimCommand(
      input.steerCommandId!,
      "request-continuation-dispatcher",
    );
    expect(claim?.command.status).toBe("dispatched");
    expect(claim?.terminalFailure).toBeUndefined();
    const dispatched = await store.loadSteerDispatchInput(input.steerCommandId!);
    expect(messageText(dispatched.message.content)).toContain(request.id);
    expect(messageText(dispatched.message.content)).toContain("declined");
    await commit(worker, (scope) => ({
      ...scope,
      type: "message.injected",
      data: { messageId: input.messageId },
    }));
    await expect(
      database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", input.messageId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "delivered" });
  });
  it("waits for its own children's results and never takes a child's reply as its own", async () => {
    const fixture = await createFixture();
    const parent = await delegate(fixture.token, {
      message: "Coordinate a mattress comparison with helpers",
      title: "Coordinated comparison",
    });
    const parentFirst = await activateRun(fixture, (await readToolRecords(store, parent)).run!.id);
    const trial = await delegate(parentFirst.token, {
      message: "Check the manufacturer trial terms",
    });
    await reply(parentFirst, "Asked a helper to check the trial terms.");
    await end(parentFirst, "completed");
    expect((await assignmentRow(parent.delegationId)).status).toBe("open");
    const trialWorker = await activateRun(fixture, (await readToolRecords(store, trial)).run!.id);
    await end(trialWorker, "completed");
    expect(await assignmentRow(trial.delegationId)).toMatchObject({
      resultText: "",
      resultStatus: "pending",
    });
    await drainReturns();
    expect(await assignmentRow(trial.delegationId)).toMatchObject({
      resultStatus: "delivered",
      resultMessageId: expect.any(String),
    });
    const parentSecond = await activateRun(
      fixture,
      (await queuedRun((await readToolRecords(store, parent)).thread.id)).id,
    );
    expect(await runAssignment(parentSecond.runId)).toBe(parent.delegationId);
    const warranty = await delegate(parentSecond.token, {
      message: "Check the warranty",
    });
    const warrantyWorker = await activateRun(
      fixture,
      (await readToolRecords(store, warranty)).run!.id,
    );
    await reply(warrantyWorker, "Warranty: 10 years.");
    await end(warrantyWorker, "completed");
    // The warranty result has not reached the parent Thread yet.
    await reply(parentSecond, "Interim: 100-night trial; the warranty check is still out.");
    await end(parentSecond, "completed");
    expect((await assignmentRow(parent.delegationId)).status).toBe("open");
    await drainReturns();
    const parentThird = await activateRun(
      fixture,
      (await queuedRun((await readToolRecords(store, parent)).thread.id)).id,
    );
    const finalReply = "Final: 100-night trial and a 10-year warranty.";
    await reply(parentThird, finalReply);
    await end(parentThird, "completed");
    expect(await assignmentRow(parent.delegationId)).toMatchObject({
      resultRunId: parentThird.runId,
      resultText: finalReply,
      status: "completed",
    });
    await drainReturns();
    const returned = await returnMessages(fixture.parentThreadId);
    expect(returned.map(({ content }) => messageText(content))).toEqual([
      `Task completed: Coordinated comparison\nTask: ${(await readToolRecords(store, parent)).thread.id} · Delegation: ${parent.delegationId}\n\n${finalReply}`,
    ]);
    acceptanceEvidence.push({
      caseId: "L06+L07",
      parentAssignmentId: parent.delegationId,
      childAssignmentIds: [trial.delegationId, warranty.delegationId],
      parentRuns: [parentFirst.runId, parentSecond.runId, parentThird.runId],
      resultRunId: parentThird.runId,
    });
  });
  it("lets reports ride along without blocking completion or reuse, and reuse starts fresh", async () => {
    const fixture = await createFixture();
    const first = await delegate(fixture.token, {
      message: "First comparison",
    });
    const firstWorker = await activateRun(fixture, (await readToolRecords(store, first)).run!.id);
    const correction = await service.handle(fixture.token, {
      content: [
        {
          text: "Also compare return shipping.",
          type: "text",
        },
      ],
      delivery: "report",
      requestId: randomUUID(),
      threadId: (await readToolRecords(store, first)).thread.id,
      type: "thread.message",
    });
    if (correction.type !== "thread.message.result") throw new Error("Expected a message result");
    expect(correction.result.delegationId).toBe(first.delegationId);
    const toParent = await service.handle(firstWorker.token, {
      content: [
        {
          text: "Progress: two retailers checked.",
          type: "text",
        },
      ],
      delivery: "report",
      requestId: randomUUID(),
      threadId: fixture.parentThreadId,
      type: "thread.message",
    });
    if (toParent.type !== "thread.message.result") throw new Error("Expected a message result");
    expect(toParent.result.delegationId).toBeNull();
    await reply(firstWorker, "First result");
    await end(firstWorker, "completed");
    // The correction is still a pending report; it neither blocks nor occupies.
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["policy", "state"])
        .where("messageId", "=", (await readToolRecords(store, correction.result)).message!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      policy: "report",
      state: "pending",
    });
    expect((await assignmentRow(first.delegationId)).status).toBe("completed");
    await drainReturns();
    const second = await delegate(fixture.token, {
      message: "Update the comparison with new sources",
      taskId: (await readToolRecords(store, first)).thread.id,
    });
    expect((await readToolRecords(store, second)).thread.id).toBe(
      (await readToolRecords(store, first)).thread.id,
    );
    expect(second.delegationId).not.toBe(first.delegationId);
    expect(await assignmentRow(second.delegationId)).toMatchObject({
      resultText: null,
      status: "open",
    });
    // The first Assignment's ended Run cannot continue into the new one.
    await expect(
      store.enqueueThreadInput({
        content: [
          {
            text: "Stale continuation",
            type: "text",
          },
        ],
        idempotencyKey: `stale-${randomUUID()}`,
        policy: "queue",
        requestedBy: fixture.userId,
        source: {
          cause: "request-resolved",
          kind: "platform",
          sourceRunId: firstWorker.runId,
        },
        threadId: (await readToolRecords(store, first)).thread.id,
      }),
    ).rejects.toThrow(/Source delegation is finished/u);
    const secondWorker = await activateRun(fixture, (await readToolRecords(store, second)).run!.id);
    await reply(secondWorker, "Second result");
    await end(secondWorker, "completed");
    const rows = await database
      .selectFrom("delegations")
      .select(["id", "resultRunId", "resultText", "status"])
      .where("childThreadId", "=", (await readToolRecords(store, first)).thread.id)
      .orderBy("createdAt", "asc")
      .execute();
    expect(rows).toEqual([
      {
        id: first.delegationId,
        resultRunId: firstWorker.runId,
        resultText: "First result",
        status: "completed",
      },
      {
        id: second.delegationId,
        resultRunId: secondWorker.runId,
        resultText: "Second result",
        status: "completed",
      },
    ]);
    acceptanceEvidence.push({
      caseId: "L08+L17+L18",
      firstAssignmentId: first.delegationId,
      secondAssignmentId: second.delegationId,
      workerThreadId: (await readToolRecords(store, first)).thread.id,
      correctionAssignmentId: correction.result.delegationId,
      unboundMessageAssignmentId: toParent.result.delegationId,
    });
  });
  it("reports provider failures once and recovers a lost delegated execution before returning its result", async () => {
    const fixture = await createFixture();
    const runnerFailure = await delegate(fixture.token, {
      message: "Investigate mattress trial terms",
      title: "Trial terms",
    });
    const runnerWorker = await activateRun(
      fixture,
      (await readToolRecords(store, runnerFailure)).run!.id,
    );
    await reply(runnerWorker, "Checked two of the three sources.");
    await end(runnerWorker, "failed", "The provider rejected the request");
    expect(await assignmentRow(runnerFailure.delegationId)).toMatchObject({
      resultRunId: runnerWorker.runId,
      resultText:
        "The task stopped because of an error: The provider rejected the request.\n\nLast reply before the error:\nChecked two of the three sources.",
      status: "failed",
    });
    const hostRecovery = await delegate(fixture.token, {
      message: "Compare delivery windows",
      title: "Delivery windows",
    });
    const hostWorker = await activateRun(
      fixture,
      (await readToolRecords(store, hostRecovery)).run!.id,
    );
    await database
      .updateTable("providerSessions")
      .set({
        leaseExpiresAt: new Date(Date.now() - 60_000),
      })
      .where("threadId", "=", (await readToolRecords(store, hostRecovery)).thread.id)
      .where("active", "=", true)
      .execute();
    await store.recoverRunsWithExpiredExecutionBindings();
    expect(
      await database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", hostWorker.runId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "queued" });
    expect(await assignmentRow(hostRecovery.delegationId)).toMatchObject({
      status: "open",
      resultRunId: null,
    });
    const resumedWorker = await activateRun(fixture, hostWorker.runId);
    expect(resumedWorker.runId).toBe(hostWorker.runId);
    expect(resumedWorker.bindingGeneration).toBeGreaterThan(hostWorker.bindingGeneration);
    await reply(resumedWorker, "Delivery windows compared after recovery.");
    await end(resumedWorker, "completed");
    const hostRow = await assignmentRow(hostRecovery.delegationId);
    expect(hostRow).toMatchObject({
      resultRunId: hostWorker.runId,
      status: "completed",
      resultText: "Delivery windows compared after recovery.",
    });
    await drainReturns();
    await drainReturns();
    // Each result reaches the live parent once, even across repeated drains.
    const returned = await returnMessages(fixture.parentThreadId);
    expect(
      returned.flatMap(({ content }) =>
        messageText(content)
          .split("\n")
          .filter((line) => line.startsWith("Task ") && !line.startsWith("Task Thread:")),
      ),
    ).toEqual(["Task failed: Trial terms", "Task completed: Delivery windows"]);
    const policies = await database
      .selectFrom("threadInputs")
      .select(["policy", "state", "runId"])
      .where(
        "messageId",
        "in",
        returned.map(({ id }) => id),
      )
      .execute();
    expect(policies).toEqual(
      returned.map(() => ({ policy: "queue", state: "claimed", runId: fixture.parent.runId })),
    );
    acceptanceEvidence.push({
      caseId: "L09",
      runnerFailureAssignmentId: runnerFailure.delegationId,
      hostRecoveryAssignmentId: hostRecovery.delegationId,
      returnMessageCount: returned.length,
    });
  });
  it("reports a stopped child once and leaves the person's next message unassigned", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, {
      message: "Summarize the reviews",
    });
    const interrupted = await activateRun(fixture, (await readToolRecords(store, task)).run!.id);
    await reply(interrupted, "Halfway through the reviews.");
    await end(interrupted, "interrupted");
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      resultText: "The task was stopped.",
      status: "cancelled",
    });
    await expect(store.drainPendingAssignmentReturns()).resolves.toMatchObject({
      failures: [],
      waiting: 0,
      held: 0,
      more: false,
    });
    const returns = await returnMessages(fixture.parentThreadId);
    expect(returns).toHaveLength(1);
    expect(messageText(returns[0]!.content)).toBe(
      `Task cancelled: Summarize the reviews\nTask: ${interrupted.threadId} · Delegation: ${task.delegationId}`,
    );
    const nudge = await commands.enqueueThreadInput({
      content: [
        {
          text: "Please finish the summary",
          type: "text",
        },
      ],
      idempotencyKey: `nudge-${randomUUID()}`,
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: (await readToolRecords(store, task)).thread.id,
    });
    expect(nudge.input.assignmentId).toBeNull();
    const resumed = await activateRun(fixture, nudge.run!.id);
    expect(await runAssignment(resumed.runId)).toBeNull();
    await reply(resumed, "Summary: reviewers favour the medium-firm model.");
    await end(resumed, "completed");
    expect(await assignmentRow(task.delegationId)).toMatchObject({
      resultRunId: interrupted.runId,
      status: "cancelled",
      resultText: "The task was stopped.",
    });
    await drainReturns();
    expect(await returnMessages(fixture.parentThreadId)).toEqual(returns);
    acceptanceEvidence.push({
      caseId: "L10+L23",
      assignmentId: task.delegationId,
      interruptedRunId: interrupted.runId,
      resultRunId: interrupted.runId,
    });
  });
  it("stops a queued task so nothing starts, and tells the parent without starting its turn", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, {
      message: "Do research when the lent computer becomes available",
      title: "Deferred research",
    });
    await end(fixture.parent, "completed");
    const idempotencyKey = `stop-${randomUUID()}`;
    const stopped = await commands.cancelAssignment({
      assignmentId: task.delegationId,
      idempotencyKey,
      requestedBy: fixture.userId,
    });
    const again = await commands.cancelAssignment({
      assignmentId: task.delegationId,
      idempotencyKey,
      requestedBy: fixture.userId,
    });
    expect(stopped.assignment.status).toBe("cancelled");
    expect(again.wasDuplicate).toBe(true);
    expect(stopped.interruptCommands).toEqual([]);
    await expect(
      database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", (await readToolRecords(store, task)).run!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      status: "interrupted",
    });
    await expect(nonterminalRuns((await readToolRecords(store, task)).thread.id)).resolves.toEqual(
      [],
    );
    await drainReturns();
    const returned = await returnMessages(fixture.parentThreadId);
    expect(returned.map(({ content }) => messageText(content))).toEqual([
      `Task cancelled: Deferred research\nTask: ${(await readToolRecords(store, task)).thread.id} · Delegation: ${task.delegationId}`,
    ]);
    await expect(
      database
        .selectFrom("threadInputs")
        .select(["policy", "state"])
        .where("messageId", "=", returned[0]!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      policy: "report",
      state: "pending",
    });
    await expect(nonterminalRuns(fixture.parentThreadId)).resolves.toEqual([]);
    const parent = await database
      .selectFrom("threads")
      .select("inputQueuePaused")
      .where("id", "=", fixture.parentThreadId)
      .executeTakeFirstOrThrow();
    expect(parent.inputQueuePaused).toBe(false);
    acceptanceEvidence.push({
      caseId: "L13-queued",
      assignmentId: task.delegationId,
      interruptedRunId: (await readToolRecords(store, task)).run!.id,
      parentRunsStarted: 0,
    });
  });
  it("stops a running task tree with its Requests, fences late work and never restarts it", async () => {
    const fixture = await createFixture();
    const parent = await delegate(fixture.token, {
      message: "Coordinate a mattress shortlist",
      title: "Shortlist",
    });
    const parentWorker = await activateRun(fixture, (await readToolRecords(store, parent)).run!.id);
    const child = await delegate(parentWorker.token, {
      message: "Verify return terms",
    });
    const childWorker = await activateRun(fixture, (await readToolRecords(store, child)).run!.id);
    const durable = await openDurableRequest(fixture, childWorker);
    const stopped = await service.handle(fixture.token, {
      delegationId: parent.delegationId,
      requestId: randomUUID(),
      type: "task.cancel",
    });
    expect(stopped).toMatchObject({
      delegationId: parent.delegationId,
      status: "cancelled",
      type: "task.cancel.result",
    });
    expect((await assignmentRow(child.delegationId)).status).toBe("cancelled");
    await expect(store.requests.get(durable.request.id)).resolves.toMatchObject({
      cancellationReason: "source-closed",
      status: "cancelled",
    });
    const interrupts = await database
      .selectFrom("commands")
      .select("runId")
      .where("type", "=", "run.interrupt")
      .where("runId", "in", [parentWorker.runId, childWorker.runId])
      .orderBy("runId", "asc")
      .execute();
    expect(interrupts.map(({ runId }) => runId)).toEqual(
      [parentWorker.runId, childWorker.runId].sort(),
    );

    // The stopped Runs cannot ask for anything new, from the Host or the Runner:
    // cancelling the tree revoked their tool authority.
    await expect(openDurableRequest(fixture, childWorker)).rejects.toThrow(
      /Run tool authority has ended/u,
    );
    const liveRequestId = createId("request");
    await openLiveRequest(childWorker, liveRequestId, fixture.userId);
    await expect(store.requests.get(liveRequestId)).resolves.toMatchObject({
      status: "cancelled",
    });
    // A late completion neither revives nor reports the stopped work.
    await reply(childWorker, "A stale result after the stop");
    await end(childWorker, "completed");
    await end(parentWorker, "interrupted");
    expect(await assignmentRow(child.delegationId)).toMatchObject({
      resultRunId: null,
      resultText: null,
      status: "cancelled",
    });
    await expect(
      nonterminalRuns((await readToolRecords(store, parent)).thread.id),
    ).resolves.toEqual([]);
    await expect(nonterminalRuns((await readToolRecords(store, child)).thread.id)).resolves.toEqual(
      [],
    );
    await drainReturns();
    const returned = await returnMessages(fixture.parentThreadId);
    expect(returned.map(({ content }) => messageText(content).split("\n")[0])).toEqual([
      "Task cancelled: Shortlist",
    ]);
    expect(await assignmentRow(child.delegationId)).toMatchObject({
      resultReason: "parent-assignment-terminal",
      resultStatus: "undeliverable",
    });
    await expect(returnMessages((await readToolRecords(store, parent)).thread.id)).resolves.toEqual(
      [],
    );
    acceptanceEvidence.push({
      caseId: "L13-running+L14+L15",
      parentAssignmentId: parent.delegationId,
      childAssignmentId: child.delegationId,
      cancelledRequestIds: [durable.request.id, liveRequestId],
      interruptedRunIds: interrupts.map(({ runId }) => runId),
    });
  });
  it("stops a task that is waiting on a durable Request", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, {
      message: "Check the account settings",
    });
    const worker = await activateRun(fixture, (await readToolRecords(store, task)).run!.id);
    const durable = await openDurableRequest(fixture, worker);
    await reply(worker, "Waiting for file access.");
    await end(worker, "completed");
    const stopped = await commands.cancelAssignment({
      assignmentId: task.delegationId,
      idempotencyKey: `stop-waiting-${randomUUID()}`,
      requestedBy: fixture.userId,
    });
    expect(stopped.assignment.status).toBe("cancelled");
    expect(stopped.interruptCommands).toEqual([]);
    await expect(store.requests.get(durable.request.id)).resolves.toMatchObject({
      status: "cancelled",
    });
    await expect(declineRequest(fixture, durable.request.id)).rejects.toThrow(/no longer pending/u);
    await drainContinuations();
    await expect(nonterminalRuns((await readToolRecords(store, task)).thread.id)).resolves.toEqual(
      [],
    );
    acceptanceEvidence.push({
      caseId: "L13-waiting",
      assignmentId: task.delegationId,
      cancelledRequestId: durable.request.id,
    });
  });
  it("refuses new work for a Thread whose task is still open and names that task", async () => {
    const fixture = await createFixture();
    const task = await delegate(fixture.token, {
      message: "Long mattress research",
    });
    await expect(
      delegate(fixture.token, {
        message: "A different objective",
        taskId: (await readToolRecords(store, task)).thread.id,
      }),
    ).rejects.toThrow(
      new RegExp(
        `delegation ${task.delegationId}.*opensteer_task_send.*opensteer_delegation_cancel`,
        "u",
      ),
    );
    await expect(
      database
        .selectFrom("delegations")
        .select("id")
        .where("childThreadId", "=", (await readToolRecords(store, task)).thread.id)
        .execute(),
    ).resolves.toEqual([
      {
        id: task.delegationId,
      },
    ]);
    acceptanceEvidence.push({
      caseId: "L16",
      assignmentId: task.delegationId,
    });
  });

  // Eight races, each from its own state and with its own budget. Run back to
  // back on one parent, they took 25 of their shared 30 seconds on an idle
  // machine, each slower than the last.
  it.each(
    Array.from(
      {
        length: 8,
      },
      (_, round) => round,
    ),
  )(
    "never deadlocks when a task is stopped while its Request is answered (race %i)",
    async (round) => {
      const fixture = await createFixture();
      const started = performance.now();
      const stages: Record<string, number> = {};
      const reached = (name: string) => {
        stages[name] = Math.round(performance.now() - started);
      };
      const progress: Record<string, unknown> = {
        caseId: "L19",
        round,
        stages,
      };
      // Recorded before the race, so a race that stalls shows where.
      acceptanceEvidence.push(progress);
      // One task waits on its Request with no Run left to serialize on; a
      // sibling keeps its Runner busy in the same worker Workspace.
      // Past the per-Run agent quota, so the parent Run delegates directly.
      const task = await delegateFromParent(fixture, `Research round ${round}`);
      reached("task delegated");
      const worker = await activateRun(fixture, task.run.id);
      reached("task Run active");
      const durable = await openDurableRequest(fixture, worker);
      reached("Request open");
      await end(worker, "completed");
      reached("task Run ended");
      const sibling = await delegateFromParent(fixture, `Sibling round ${round}`);
      reached("sibling delegated");
      const siblingWorker = await activateRun(fixture, sibling.run.id);
      reached("sibling Run active");
      const race = (name: string, operation: Promise<unknown>) =>
        operation.finally(() => reached(name));
      const [stopped, declined, progressed, drained] = await Promise.allSettled([
        race(
          "stop settled",
          commands.cancelAssignment({
            assignmentId: task.assignment.id,
            idempotencyKey: `race-stop-${round}-${randomUUID()}`,
            requestedBy: fixture.userId,
          }),
        ),
        race("decline settled", declineRequest(fixture, durable.request.id)),
        race(
          "sibling progress settled",
          commit(siblingWorker, (scope) => ({
            ...scope,
            data: {
              status: "running",
            },
            type: "run.status",
          })),
        ),
        race("returns drained", store.drainPendingAssignmentReturns()),
      ]);
      for (const outcome of [stopped, declined, progressed, drained]) {
        if (outcome.status === "rejected") {
          expect(String(outcome.reason)).not.toMatch(/deadlock/iu);
        }
      }
      expect(stopped.status).toBe("fulfilled");
      expect(progressed.status).toBe("fulfilled");
      expect(drained.status).toBe("fulfilled");
      if (declined.status === "rejected") {
        expect(declined.reason).toMatchObject({
          code: "conflict",
        });
      }
      const request = await store.requests.get(durable.request.id);
      expect(["cancelled", "declined"]).toContain(request?.status);
      expect((await assignmentRow(task.assignment.id)).status).toBe("cancelled");
      await end(siblingWorker, "completed");
      reached("sibling Run ended");
      Object.assign(progress, {
        assignmentId: task.assignment.id,
        declineOutcome: declined.status,
        requestStatus: request?.status,
        siblingAssignmentId: sibling.assignment.id,
      });
    },
  );
  it("applies one stop rule to people and agents", async () => {
    const fixture = await createFixture();
    const parent = await delegate(fixture.token, {
      message: "Coordinate research",
    });
    const sibling = await delegate(fixture.token, {
      message: "Unrelated research",
    });
    const parentWorker = await activateRun(fixture, (await readToolRecords(store, parent)).run!.id);
    const child = await delegate(parentWorker.token, {
      message: "A helper step",
    });
    const cancel = (token: string, assignmentId: typeof parent.delegationId) =>
      service.handle(token, {
        delegationId: assignmentId,
        requestId: randomUUID(),
        type: "task.cancel",
      });
    // A task's own Run cannot stop itself, but stops work within its reach,
    // including work it did not start.
    await expect(cancel(parentWorker.token, parent.delegationId)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(cancel(parentWorker.token, child.delegationId)).resolves.toMatchObject({
      status: "cancelled",
    });
    const unrelated = await delegate(fixture.token, {
      message: "Unrelated follow-up",
    });
    await expect(cancel(parentWorker.token, unrelated.delegationId)).resolves.toMatchObject({
      status: "cancelled",
    });
    // A different person cannot stop the owner’s work.
    const collaboratorId = await store.createUser("Collaborator");
    await expect(
      commands.cancelAssignment({
        assignmentId: sibling.delegationId,
        idempotencyKey: `collaborator-stop-${randomUUID()}`,
        requestedBy: collaboratorId,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      commands.cancelAssignment({
        assignmentId: sibling.delegationId,
        idempotencyKey: `owner-stop-${randomUUID()}`,
        requestedBy: fixture.userId,
      }),
    ).resolves.toMatchObject({
      assignment: {
        status: "cancelled",
      },
    });
    // The owner can stop the assigning task.
    await expect(cancel(fixture.token, parent.delegationId)).resolves.toMatchObject({
      status: "cancelled",
    });
    acceptanceEvidence.push({
      caseId: "L20",
      parentAssignmentId: parent.delegationId,
      siblingAssignmentId: sibling.delegationId,
      childAssignmentId: child.delegationId,
    });
  });

  it("keeps a completed task's model after reload and Thread reuse", async () => {
    const fixture = await createFixture();
    const alternateModel = ModelSelectionSchema.parse({
      modelId: "gpt-5.6-terra",
      options: {
        effort: "low",
      },
      providerId: "openai",
    });
    const task = await delegate(fixture.token, {
      model: alternateModel,
      message: "Research the project",
    });
    const list = async (open?: boolean) => {
      const page = await store.listThreadAssignmentsForOwner({
        ownerId: fixture.userId,
        threadId: fixture.parentThreadId,
        ...(open
          ? {
              open,
            }
          : {}),
      });
      if (!page) throw new Error("Expected task summaries");
      return page.assignments;
    };
    const selectModel = async (
      threadId: ThreadId,
      harnessInstanceId: Fixture["lentHarnessInstanceId"],
      modelSelection: typeof alternateModel,
    ) => {
      await store.updateThreadExecutionSelection({
        continuationIdentity: {
          continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
          driverKind: nativeDriver,
        },
        harnessInstanceId,
        idempotencyKey: `change-task-model-${randomUUID()}`,
        modelSelection,
        requestedBy: fixture.userId,
        threadId,
      });
    };
    expect((await list()).find(({ id }) => id === task.delegationId)?.modelLabel).toBe(
      alternateModel.modelId,
    );
    expect((await list(true)).map(({ id }) => id)).toEqual([task.delegationId]);
    const worker = await activateRun(fixture, (await readToolRecords(store, task)).run!.id);
    await reply(worker, "Research complete.");
    await end(worker, "completed");
    await drainReturns();
    // Finished work leaves the open set and stays in the history.
    expect(await list(true)).toEqual([]);
    expect((await list()).map(({ id }) => id)).toContain(task.delegationId);
    await selectModel(
      (await readToolRecords(store, task)).thread.id,
      fixture.lentHarnessInstanceId,
      testModelSelection,
    );
    const followUp = await delegate(fixture.token, {
      message: "Check return shipping",
      taskId: (await readToolRecords(store, task)).thread.id,
    });
    const original = await readThreadWaitSnapshot(database, {
      threadId: task.taskId,
      assignmentId: task.delegationId,
      userId: fixture.userId,
    });
    expect(original.run).toEqual({
      id: task.runId,
      status: "completed",
    });
    const parentRun = await database
      .selectFrom("runs")
      .select("providerSessionId")
      .where("id", "=", fixture.parent.runId)
      .executeTakeFirstOrThrow();
    if (!parentRun?.providerSessionId) throw new Error("Expected parent provider session");
    await store.bindProviderSession({
      bindingGeneration: fixture.parent.bindingGeneration,
      harnessInstanceId: fixture.mainHarnessInstanceId,
      providerSessionId: parentRun.providerSessionId,
      providerSessionReference: `native-session-${fixture.parentThreadId}`,
      runId: fixture.parent.runId,
      runnerBootId: "boot-1",
      runnerId: fixture.mainRunnerId,
      threadId: fixture.parentThreadId,
    });
    await end(fixture.parent, "completed");
    const parentContinuation = await activateRun(
      fixture,
      (await queuedRun(fixture.parentThreadId)).id,
    );
    await end(parentContinuation, "completed");
    await selectModel(fixture.parentThreadId, fixture.mainHarnessInstanceId, alternateModel);
    const summaries = await list();
    expect(summaries.find(({ id }) => id === task.delegationId)?.modelLabel).toBe(
      alternateModel.modelId,
    );
    expect(summaries.find(({ id }) => id === followUp.delegationId)?.modelLabel).toBeNull();
    const originalSummary = summaries.find(({ id }) => id === task.delegationId);
    if (!originalSummary) throw new Error("Expected original task summary");
    expect(
      assignmentPresentation(originalSummary, {
        connection: "connected",
        environments: [],

        network: "online",
        requests: {},
        threads: [],
        transcripts: {},
        waitingRequests: [],
      }).model,
    ).toBe(alternateModel.modelId);
    const firstFollowUpRun = await activateRun(
      fixture,
      (await readToolRecords(store, followUp)).run!.id,
    );
    const request = await openDurableRequest(fixture, firstFollowUpRun);
    await reply(firstFollowUpRun, "Checking return shipping now.");
    await end(firstFollowUpRun, "completed");
    await selectModel(
      (await readToolRecords(store, task)).thread.id,
      fixture.lentHarnessInstanceId,
      alternateModel,
    );
    await declineRequest(fixture, request.request.id);
    await drainContinuations();
    const finalFollowUpRun = await activateRun(fixture, (await queuedRun(followUp.taskId)).id);
    expect(await runAssignment(finalFollowUpRun.runId)).toBe(followUp.delegationId);
    expect((await list()).find(({ id }) => id === followUp.delegationId)?.modelLabel).toBe(
      alternateModel.modelId,
    );
    await reply(finalFollowUpRun, "Return shipping is free.");
    await end(finalFollowUpRun, "completed");
    expect((await list()).find(({ id }) => id === followUp.delegationId)?.modelLabel).toBe(
      alternateModel.modelId,
    );
    expect(
      await store.getAssignmentForOwner({
        ownerId: fixture.userId,
        assignmentId: task.delegationId,
        reader: personTaskReader,
      }),
    ).toMatchObject({ resultRunId: worker.runId });
    acceptanceEvidence.push({
      caseId: "assignment-model-reload",
      firstAssignmentId: task.delegationId,
      followUpAssignmentId: followUp.delegationId,
      firstModelLabel: alternateModel.modelId,
      followUpInitialModelLabel: null,
      followUpFinalModelLabel: alternateModel.modelId,
      followUpRunIds: [firstFollowUpRun.runId, finalFollowUpRun.runId],
    });
  });
  it("never turns a person's message into a work Thread into a returned task", async () => {
    const fixture = await createFixture();
    const { thread } = await store.createThread({
      createdBy: fixture.userId,
      environmentId: fixture.mainEnvironmentId,
      harnessInstanceId: fixture.mainHarnessInstanceId,
      idempotencyKey: `human-task-${randomUUID()}`,
      modelSelection: testModelSelection,
      title: "Personal mattress shortlist",
    });
    expect(thread.purpose).toBe("task");
    const turn = await commands.enqueueThreadInput({
      content: [
        {
          text: "Research mattress choices",
          type: "text",
        },
      ],
      idempotencyKey: `human-task-input-${randomUUID()}`,
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: thread.id,
    });
    // A person's own work is not handed out, so nothing returns anywhere.
    expect(turn.input.assignmentId).toBeNull();
    expect(turn.run?.assignmentId).toBeNull();
    const worker = await activateRun(fixture, turn.run!.id);
    await reply(worker, "Shortlist saved in this task");
    await end(worker, "completed");
    await expect(
      database
        .selectFrom("delegations")
        .select("id")
        .where("childThreadId", "=", thread.id)
        .execute(),
    ).resolves.toEqual([]);
    await expect(store.drainPendingAssignmentReturns()).resolves.toMatchObject({
      failures: [],
      waiting: 0,
      held: 0,
      more: false,
    });
    acceptanceEvidence.push({
      caseId: "L23-unbound",
      workerThreadId: thread.id,
      runId: worker.runId,
    });
  });

  async function createFixture(
    options: { readonly lentDriverKind?: ReturnType<typeof HarnessIdSchema.parse> } = {},
  ) {
    const path = await realpath(await mkdtemp(join(tmpdir(), "personal-delegation-")));
    directories.push(path);
    const personal = await seedPersonalFixture(database, path);
    const { userId, environmentId: mainEnvironmentId, runnerId: mainRunnerId } = personal;
    const lentEnvironmentId = mainEnvironmentId;
    const lentRunnerId = mainRunnerId;
    execution = personalTestExecution(store, personal);
    const mainHarness = await store.createHarnessInstance({
      config: {},
      driverKind: options.lentDriverKind ?? nativeDriver,
      environmentId: mainEnvironmentId,
      name: "Personal engine",
      sourceId: sourceForDriver(options.lentDriverKind ?? nativeDriver),
      stateKind: "ambient",
    });
    const lentHarness = mainHarness;
    await store.recordHarnessCatalogs({
      catalogs: [readyCatalog(mainHarness.id, mainHarness.driverKind)],
      environmentId: mainEnvironmentId,
      expectedRevisions: new Map([[mainHarness.id, mainHarness.runtimeRevision]]),
    });
    const { thread: parent } = await store.createThread({
      createdBy: userId,
      environmentId: mainEnvironmentId,
      harnessInstanceId: mainHarness.id,
      idempotencyKey: `delegation-parent-${randomUUID()}`,
      modelSelection: testModelSelection,
      title: "Release coordination",
    });
    const turn = await commands.enqueueThreadInput({
      content: [
        {
          text: "Coordinate the release",
          type: "text",
        },
      ],
      idempotencyKey: `delegation-human-${randomUUID()}`,
      policy: "queue",
      requestedBy: userId,
      source: {
        kind: "human",
      },
      threadId: parent.id,
    });
    if (!turn.command || !turn.run) throw new Error("Expected the human input to queue a Run");
    await store.claimCommand(turn.command.id, "delegation-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: nativeDriver,
      },
      harnessInstanceId: mainHarness.id,
      leaseTokenHash: `lease-${randomUUID()}`,
      runnerBootId: "boot-1",
      runnerId: mainRunnerId,
      runId: turn.run.id,
      threadId: parent.id,
    });
    await store.commitRunnerEvent({
      environmentId: mainEnvironmentId,
      event: {
        bindingGeneration: binding.bindingGeneration,
        data: {
          status: "running",
        },
        emittedAt: new Date().toISOString(),
        environmentId: mainEnvironmentId,
        ordinal: 0,
        runId: turn.run.id,
        threadId: parent.id,
        type: "run.started",
      },
      runnerBootId: "boot-1",
      runnerId: mainRunnerId,
    });
    const token = `token-${randomUUID()}`;
    claimsByToken.set(token, {
      aud: "opensteer-run-tools",
      bindingGeneration: binding.bindingGeneration,
      environmentId: mainEnvironmentId,
      exp: Math.floor(Date.now() / 1_000) + 60,
      iat: Math.floor(Date.now() / 1_000),
      iss: "opensteer-host",
      jti: randomUUID(),
      requestedBy: userId,
      runId: turn.run.id,
      runnerBootId: "boot-1",
      runnerId: mainRunnerId,
      threadId: parent.id,
    });
    const parentRun: WorkerRun = {
      bindingGeneration: binding.bindingGeneration,
      environmentId: mainEnvironmentId,
      ordinal: 1,
      runId: turn.run.id,
      runnerId: mainRunnerId,
      threadId: parent.id,
      token,
    };
    return {
      ...personal,
      mainEnvironmentId,
      lentEnvironmentId,
      lentHarnessInstanceId: lentHarness.id,
      lentRunnerId,
      mainHarnessInstanceId: mainHarness.id,
      mainRunnerId,
      parent: parentRun,
      parentThreadId: parent.id,
      token,
      userId,
    };
  }
  const controlService = service;
  async function startDiscoveryMcp(token: string) {
    let service: OpensteerMcpService;
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body =
          chunks.length > 0
            ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown)
            : undefined;
        const bearer = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
        await service.handle(request, response, body, bearer);
      })().catch((error: unknown) =>
        response.destroy(error instanceof Error ? error : new Error("MCP request failed")),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("MCP server did not bind");
    const url = new URL(`http://127.0.0.1:${address.port}/internal/v1/mcp`);
    service = new OpensteerMcpService({
      store: store,
      handlers: controlService.service.options.handlers,
      callers: new AgentCallerResolver({
        store: store,
        runs: {
          authenticate: async (presented: string) => {
            const claims = claimsByToken.get(presented);
            if (!claims || presented !== token) throw new Error("Invalid MCP token");
            return claims;
          },
        } as RunToolTokenService,
      }),
    });
    const client = new Client({
      name: "model-discovery-e2e",
      version: "1.0.0",
    });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      }) as unknown as Transport,
    );
    return {
      client,
      server,
      service,
    };
  }

  /** A Run the test plays the Runner for: its binding, its agent token, its next ordinal. */
  interface WorkerRun {
    readonly bindingGeneration: number;
    readonly environmentId: EnvironmentId;
    ordinal: number;
    readonly runId: RunId;
    readonly runnerId: RunnerId;
    readonly threadId: ThreadId;
    readonly token: string;
  }
  type Fixture = Awaited<ReturnType<typeof createFixture>>;
  type RunnerEventInput = Parameters<typeof store.commitRunnerEvent>[0];

  /** Claims a queued Run's execute command and starts it as its Runner would. */
  async function activateRun(fixture: Fixture, runId: RunId): Promise<WorkerRun> {
    const target = await database
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select([
        "runs.environmentId",
        "runs.harnessInstanceId",
        "runs.nextRunnerOrdinal",
        "runs.providerSessionId",
        "threads.id as threadId",
      ])
      .where("runs.id", "=", runId)
      .executeTakeFirstOrThrow();
    if (!target.providerSessionId) throw new Error(`Run ${runId} has no provider session`);
    const runnerId = fixture.runnerId;
    const pending = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    if (!(await store.claimCommand(pending.id, "assignment-dispatcher"))) {
      throw new Error(`Run ${runId} could not be claimed`);
    }
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: {
        continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
        driverKind: nativeDriver,
      },
      harnessInstanceId: target.harnessInstanceId,
      leaseTokenHash: `lease-${randomUUID()}`,
      runnerBootId: "boot-1",
      runnerId,
      runId,
      threadId: target.threadId,
    });
    // The native session each Run resumes, so a Thread's next Run may start.
    await store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId: target.harnessInstanceId,
      providerSessionId: target.providerSessionId,
      providerSessionReference: `native-session-${target.threadId}`,
      runId,
      runnerBootId: "boot-1",
      runnerId,
      threadId: target.threadId,
    });
    const token = `assignment-run-${randomUUID()}`;
    claimsByToken.set(token, {
      aud: "opensteer-run-tools",
      bindingGeneration: binding.bindingGeneration,
      environmentId: target.environmentId,
      exp: Math.floor(Date.now() / 1_000) + 60,
      iat: Math.floor(Date.now() / 1_000),
      iss: "opensteer-host",
      jti: randomUUID(),
      requestedBy: fixture.userId,
      runId,
      runnerBootId: "boot-1",
      runnerId,
      threadId: target.threadId,
    });
    const worker: WorkerRun = {
      bindingGeneration: binding.bindingGeneration,
      environmentId: target.environmentId,
      ordinal: target.nextRunnerOrdinal,
      runId,
      runnerId,
      threadId: target.threadId,
      token,
    };
    await commit(worker, (scope) => ({
      ...scope,
      data: {
        status: "running",
      },
      type: "run.started",
    }));
    return worker;
  }

  /** Commits the worker's next Runner event, numbered as its Runner would number it. */
  async function commit(
    worker: WorkerRun,
    build: (scope: {
      readonly bindingGeneration: number;
      readonly emittedAt: string;
      readonly environmentId: EnvironmentId;
      readonly ordinal: number;
      readonly runId: RunId;
      readonly threadId: ThreadId;
    }) => RunnerEventInput["event"],
  ) {
    const input: RunnerEventInput = {
      environmentId: worker.environmentId,
      event: build({
        bindingGeneration: worker.bindingGeneration,
        emittedAt: new Date().toISOString(),
        environmentId: worker.environmentId,
        ordinal: worker.ordinal,
        runId: worker.runId,
        threadId: worker.threadId,
      }),
      runnerBootId: "boot-1",
      runnerId: worker.runnerId,
    };
    worker.ordinal += 1;
    return {
      commit: input,
      committed: await store.commitRunnerEvent(input),
    };
  }
  function reply(worker: WorkerRun, text: string) {
    return commit(worker, (scope) => ({
      ...scope,
      data: {
        content: [
          {
            text,
            type: "text",
          },
        ],
        messageId: createId("message"),
      },
      type: "assistant.message",
    }));
  }
  function end(
    worker: WorkerRun,
    outcome: "completed" | "failed" | "interrupted",
    failure = "The provider failed",
  ) {
    return commit(worker, (scope) =>
      outcome === "failed"
        ? {
            ...scope,
            data: {
              code: "harness_error",
              message: failure,
              retryable: false,
              status: "failed",
            },
            type: "run.failed",
          }
        : outcome === "completed"
          ? {
              ...scope,
              data: {
                status: "completed",
              },
              type: "run.completed",
            }
          : {
              ...scope,
              data: {
                status: "interrupted",
              },
              type: "run.interrupted",
            },
    );
  }

  /** A live Request a harness opens through the Runner's event stream. */
  function openLiveRequest(worker: WorkerRun, requestId: RequestId, requestedBy: UserId) {
    return commit(worker, (scope) => ({
      ...scope,
      data: {
        request: PendingRequestSchema.parse({
          callId: requestId,
          cancellationReason: null,
          createdAt: new Date().toISOString(),
          id: requestId,
          kind: "harness.input",
          mode: "live",
          originatingOccurrenceId: null,
          originatingRunId: worker.runId,
          originatingThreadId: worker.threadId,
          payload: {
            kind: "harness.input",
          },
          presentation: {
            detail: "Approve this operation",
            kind: "choice",
            options: [
              {
                hint: "allow-once",
                id: "allow",
                label: "Allow",
              },
            ],
            title: "Approval required",
          },
          requestedBy,
          requiredActor: "requester",
          resolvedAt: null,
          resolvedBy: null,
          response: null,
          status: "pending",
        }),
      },
      type: "request.opened",
    }));
  }
  async function delegate(
    token: string,
    input: {
      readonly model?: ReturnType<typeof ModelSelectionSchema.parse>;
      readonly message: string;
      readonly taskId?: ThreadId;
      readonly title?: string;
    },
  ) {
    const response = await service.handle(token, {
      requestId: randomUUID(),
      type: "thread.delegate",
      ...input,
    });
    if (response.type !== "thread.delegate.result") throw new Error("Expected a delegate result");
    return response.result;
  }

  /** The parent Run hands out work through the Host path an automation also uses. */
  function delegateFromParent(fixture: Fixture, title: string) {
    return commands.delegateThread({
      accessMode: "auto",
      createdBy: fixture.userId,
      environmentId: fixture.lentEnvironmentId,
      harnessInstanceId: fixture.lentHarnessInstanceId,
      idempotencyKey: `direct-delegation-${randomUUID()}`,
      modelSelection: testModelSelection,
      origin: {
        kind: "run",
        parentRunId: fixture.parent.runId,
        parentThreadId: fixture.parentThreadId,
      },
      task: [
        {
          text: title,
          type: "text",
        },
      ],
      title,
    });
  }
  function assignmentRow(id: AssignmentId) {
    return database
      .selectFrom("delegations")
      .select([
        "resultMessageId",
        "resultReason",
        "resultRunId",
        "resultStatus",
        "resultText",
        "status",
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  }

  /** What returned into a Thread from its tasks, in transcript order. */
  function returnMessages(threadId: ThreadId) {
    return database
      .selectFrom("messages")
      .select(["author", "content", "id", "kind"])
      .where("threadId", "=", threadId)
      .where(sql<string>`author ->> 'cause'`, "=", "assignment-result")
      .orderBy("sequence", "asc")
      .execute();
  }
  async function runAssignment(runId: RunId) {
    return (
      await database
        .selectFrom("runs")
        .select("assignmentId")
        .where("id", "=", runId)
        .executeTakeFirstOrThrow()
    ).assignmentId;
  }
  function queuedRun(threadId: ThreadId) {
    return database
      .selectFrom("runs")
      .select("id")
      .where("threadId", "=", threadId)
      .where("status", "=", "queued")
      .executeTakeFirstOrThrow();
  }
  function nonterminalRuns(threadId: ThreadId) {
    return database
      .selectFrom("runs")
      .select(["id", "status"])
      .where("threadId", "=", threadId)
      .where("status", "in", ["queued", "starting", "running", "waiting"])
      .execute();
  }
  function openDurableRequest(fixture: Fixture, worker: WorkerRun) {
    const deviceId = DeviceIdSchema.parse(fixture.lentRunnerId);
    return store.requests.createDeviceNeedsRequest({
      callId: `full-disk-access-${randomUUID()}`,
      deviceId,
      deviceName: "Lent Mac",
      title: "Full Disk Access is off on Lent Mac",
      detail: "Check the retailer policy",
      needs: [
        {
          kind: "os-permission",
          deviceId,
          deviceName: "Lent Mac",
          permission: "full-disk-access",
          state: "denied",
          settledOn: "device",
        },
      ],
      originatingRunId: worker.runId,
      originatingThreadId: worker.threadId,
      requestedBy: fixture.userId,
    });
  }
  async function declineRequest(fixture: Fixture, requestId: RequestId) {
    return store.requests.answerPersonQuestion({
      requestId,
      expectedRevision: (await store.requests.revision(requestId))!,
      resolvedBy: fixture.userId,
      response: {
        kind: "external",
        value: {
          decision: "declined",
        },
      },
    });
  }
  async function drainReturns() {
    const drained = await store.drainPendingAssignmentReturns();
    expect(drained.failures).toEqual([]);
  }

  /** The Host's continuation outbox, drained once as its timer would. */
  async function drainContinuations(): Promise<void> {
    const errors: unknown[] = [];
    const continuations = new ContinuationService({
      commands,
      integrations: {
        computerAccess: async () => {
          throw new Error("No computer access fixture");
        },
        computerUseMachines: unexpected,
        computerUsePhones: unexpected,
        listCallableTools: unexpected,
        listDiscoveryInventory: unexpected,
      },
      onError: (error) => errors.push(error),
      requests: store.requests,
    });
    continuations.notify();
    await continuations.close();
    expect(errors).toEqual([]);
  }

  /**
   * The dispatcher with every collaborator outside the durable path stubbed:
   * what is under test is the placement the Host recorded, which the real store
   * answers, so only the Runner send is captured.
   */
  function makeDispatcher(
    runnerId: RunnerId,
    dispatched: RunnerCommand[],
    nativePlaces = true,
  ): HostCommandDispatcher {
    const issue = () => "test-token";
    return new HostCommandDispatcher({
      readAgentInstructions: async () => null,
      executionLeaseMs: 90_000,
      attachments: {
        listForRun: async () => [],
      },
      runToolTokens: {
        issue,
      } as never,
      browser: {} as never,
      pluginVersions: async () => [],

      requestResponseVault: {} as never,
      runners: {
        supportsMessageAttachments: () => false,
        canRunHarness: () => true,
        dispatch: async (command: RunnerCommand) => {
          dispatched.push(command);
        },
        identityForEnvironment: () => ({
          bootId: "rbt-lent",
          capabilities: [
            ...runExecuteRequiredCapabilities,
            "browser-page-input-v1",
            ...(nativePlaces ? ["native-place-input-v1"] : []),
          ],
          name: "Lent Mac",
          modules: { agents: { computerTool: 1 } },
          runnerId,
        }),
        isRunnerConnected: () => true,
        connectionGenerationFor: () => 1,
        inspectHarnesses: async (
          _environmentId: EnvironmentId,
          harnesses: readonly {
            readonly driverKind: string;
            readonly id: string;
          }[],
        ) =>
          harnesses.map((harness) =>
            readyCatalog(
              harness.id as ReturnType<typeof createId<"harnessInstance">>,
              HarnessIdSchema.parse(harness.driverKind),
            ),
          ),
      } as never,
      store,
      triggerControlTokens: {
        issue,
      } as never,
      triggers: {} as never,
    });
  }
});
function readyCatalog(
  harnessInstanceId: ReturnType<typeof createId<"harnessInstance">>,
  driverKind: ReturnType<typeof HarnessIdSchema.parse>,
): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    continuationIdentity: {
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
      driverKind,
    },
    driverKind,
    harnessInstanceId,
    models: [
      {
        displayName: "GPT-5.6 Sol",
        isDefault: true,
        modelId: testModelSelection.modelId,
        options: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            values: [
              {
                label: "Low",
                value: "low",
              },
            ],
          },
        ],
        providerId: testModelSelection.providerId,
      },
      {
        displayName: "GPT-5.6 Terra",
        isDefault: false,
        modelId: "gpt-5.6-terra",
        options: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            values: [
              {
                label: "Low",
                value: "low",
              },
            ],
          },
        ],
        providerId: "openai",
      },
    ],
    status: "ready",
  });
}
async function unexpected(): Promise<never> {
  throw new Error("Unexpected agent control dependency call");
}
function messageText(content: unknown): string {
  return MessageContentSchema.parse(content)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}
