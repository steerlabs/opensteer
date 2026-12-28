import { standInModelAccess } from "@opensteer/database/test-support/model-access";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import {
  AllowedModelsSchema,
  ModelSelectionSchema,
  OpensteerError,
  createId,
  type Message,
} from "@opensteer/core";
import {
  createDatabase,
  type AttachmentRow,
  type CommandRow,
  type OpensteerStore,
} from "@opensteer/database";
import { EventEmitter } from "node:events";
import { CommandDispatchError } from "@opensteer/orchestration";
import {
  HarnessModelDescriptorSchema,
  RunExecutionContextSchema,
  RunnerCommandSchema,
  runExecuteRequiredCapabilities,
  type RunPluginsPlan,
  type RunnerCommand,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { sealRequestResponse } from "../identity/request-response-vault.js";
import { HostCommandDispatcher } from "./dispatcher.js";
import { agentInstructionsUnusable } from "../threads/agent-home-files.js";
import { unheldHome } from "../company/company.test-support.js";
/** What a dispatch reads itself: a Home that may start work, and no left-running work to stop. */
const quietHome = (agentsOff = false) => {
  const unheld = unheldHome();
  return {
    ...unheld,
    selectNoFrom: () => ({ executeTakeFirstOrThrow: async () => ({ off: agentsOff }) }),
    selectFrom: () => ({
      ...unheld.selectFrom(),
      select: () => ({ where: () => ({ $if: () => ({ execute: async () => [] }) }) }),
    }),
  };
};

/** What a checkout really throws while PostgreSQL shuts down. */
async function databaseRefusal(): Promise<Error> {
  const pool = Object.assign(new EventEmitter(), {
    connect: () =>
      Promise.reject(
        Object.assign(new Error("the database system is shutting down"), { code: "57P03" }),
      ),
    options: {},
  }) as unknown as Parameters<typeof createDatabase>[1];
  const database = createDatabase({ connectionString: "" }, pool);
  return database
    .selectFrom("runs")
    .select("id")
    .execute()
    .then(
      () => expect.unreachable(),
      (error: Error) => error,
    );
}

describe("HostCommandDispatcher Request responses", () => {
  it("decrypts the sealed response only at Runner dispatch", async () => {
    const vault = new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, Buffer.alloc(32, 9)]]), 1),
    );
    const requestId = createId("request");
    const runId = createId("run");
    const threadId = createId("thread");
    const response = {
      answers: {
        token: ["live-secret"],
      },
      kind: "form" as const,
    };
    const sealed = await sealRequestResponse(vault, response, {
      requestId,
      runId,
      threadId,
    });
    const runnersDispatch = vi.fn(
      async (
        _command,
        _signal,
        options?: {
          readonly beforeAck?: () => Promise<void>;
        },
      ) => {
        await options?.beforeAck?.();
      },
    );
    const dispatchRequestResponse = vi.fn(
      async (
        _commandId: string,
        send: Parameters<OpensteerStore["dispatchRequestResponse"]>[1],
      ) => {
        await send(
          async () => undefined,
          async () => undefined,
          3,
        );
      },
    );
    const dispatcher = new HostCommandDispatcher({
      readAgentInstructions: async () => null,
      executionLeaseMs: 90_000,
      attachments: {
        listForRun: async () => [],
      },
      requestResponseVault: vault,
      runToolTokens: {} as never,
      browser: {} as never,
      pluginVersions: async () => [],
      runners: {
        identityForEnvironment: () => ({ connectionGeneration: 7 }),
        dispatch: runnersDispatch,
      } as never,
      store: {
        dispatchRequestResponse,
      } as never,
      triggerControlTokens: {} as never,
      triggers: {} as never,
    });
    const command = requestCommand({
      encryptedRequestResponse: sealed.envelope,
      keyVersion: sealed.keyVersion,
      requestId,
      runId,
      threadId,
    });
    await dispatcher.dispatch(command, new AbortController().signal);
    expect(JSON.stringify(command.payload)).not.toContain("live-secret");
    expect(runnersDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        bindingGeneration: 3,
        requestId,
        response,
        runId,
        type: "request.resolve",
      }),
      expect.any(AbortSignal),
      {
        beforeAck: expect.any(Function),
        fenceRequestSend: expect.any(Function),
        connectionGeneration: 7,
      },
    );
    expect(dispatchRequestResponse).toHaveBeenCalledWith(command.id, expect.any(Function));
  });

  it("V1: keeps a Runner previous-stop-unconfirmed rejection on trigger.execute as retry with provenNotStarted: true", async () => {
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const triggerId = createId("trigger");
    const occurrenceId = createId("triggerOccurrence");
    const revisionId = createId("triggerRevision");
    const threadId = createId("thread");
    const userId = createId("user");
    const now = new Date();
    const command: CommandRow = {
      requestResponseKeyVersion: null,
      actorPrincipalId:
        "pri_00000000-0000-4000-8000-000000000099" as CommandRow["actorPrincipalId"],
      attempts: 1,
      authoritySource: { kind: "user-session" },
      createdAt: now,
      dispatcherId: "test",
      encryptedRequestResponse: null,
      environmentId,
      id: createId("command"),
      idempotencyKey: "v1-trigger-execute",
      lastError: null,
      payload: { occurrenceId, triggerId, type: "trigger.execute" },
      requestedBy: userId,
      runId: null,
      status: "dispatched",
      threadId,
      type: "trigger.execute",
      updatedAt: now,
    };
    const context = {
      agentHome: { computerId: runnerId, path: "/workspace" },
      anchorThread: { environmentId, id: threadId },
      encryptedSecrets: null,
      occurrence: {
        commandId: command.id,
        id: occurrenceId,
        payload: null,
        scheduledFor: null,
        sourceKind: "manual" as const,
        triggerId,
      },
      revision: { id: revisionId },
      script: { interpreter: null, text: "console.log('ok')" },
      trigger: { createdBy: userId, id: triggerId, name: "V1 trigger" },
    };
    const loadDispatchContext = vi.fn(async () => context);
    const runnerRefusal = new CommandDispatchError("Stopping could not be confirmed.", "retry", {
      cause: {
        code: "conflict",
        message: "Stopping could not be confirmed.",
        reason: "previous-stop-unconfirmed",
        retryable: true,
      },
      provenNotStarted: true,
    });
    const dispatcher = new HostCommandDispatcher({
      readAgentInstructions: async () => null,
      executionLeaseMs: 90_000,
      attachments: { listForRun: async () => [] },
      requestResponseVault: {} as never,
      runToolTokens: {} as never,
      browser: { hasBrowserProfiles: async () => false } as never,
      pluginVersions: async () => [],
      runners: {
        dispatch: vi.fn(async () => {
          throw runnerRefusal;
        }),
        identityForEnvironment: () => ({
          bootId: "rbt_v1",
          capabilities: ["agent-tools-plan-v1", "automation-script-v1", "execution-plane-v2"],
          connectionGeneration: 1,
          runnerId,
        }),
      } as never,
      store: {
        getEnvironment: async () => ({ id: environmentId, runnerId }),
        markCommandFrameSent: vi.fn(async () => undefined),
        runnerCapabilities: async () => [
          "agent-tools-plan-v1",
          "automation-script-v1",
          "execution-plane-v2",
        ],
      } as never,
      triggerControlTokens: { issue: () => "trigger-token" } as never,
      triggers: {
        loadDispatchContext,
        startExecution: async () => ({
          connectionId: null,
          context,
          executionGeneration: 1,
        }),
      } as never,
    });

    await expect(dispatcher.dispatch(command, new AbortController().signal)).rejects.toMatchObject({
      disposition: "retry",
      provenNotStarted: true,
    });

    // A firing whose first read found no database was not started either: it waits, not fails.
    const refusal = await databaseRefusal();
    loadDispatchContext.mockRejectedValueOnce(refusal);
    await expect(dispatcher.dispatch(command, new AbortController().signal)).rejects.toMatchObject({
      cause: refusal,
      disposition: "retry",
      provenNotStarted: true,
    });
  });
  it("never opens a response envelope after its Request reservation is cancelled", async () => {
    const open = vi.fn(async () => Buffer.from("unreachable"));
    const runnersDispatch = vi.fn(async () => undefined);
    const requestId = createId("request");
    const runId = createId("run");
    const threadId = createId("thread");
    const dispatcher = new HostCommandDispatcher({
      readAgentInstructions: async () => null,
      executionLeaseMs: 90_000,
      attachments: {
        listForRun: async () => [],
      },
      requestResponseVault: {
        fingerprint: vi.fn(),
        open,
        seal: vi.fn(),
      } as never,
      runToolTokens: {} as never,
      browser: {} as never,
      pluginVersions: async () => [],
      runners: {
        dispatch: runnersDispatch,
      } as never,
      store: {
        dispatchRequestResponse: vi.fn(async () => {
          throw new OpensteerError({
            code: "conflict",
            message: "The Request response reservation was cancelled before dispatch",
          });
        }),
      } as never,
      triggerControlTokens: {} as never,
      triggers: {} as never,
    });
    await expect(
      dispatcher.dispatch(
        requestCommand({
          encryptedRequestResponse: Buffer.from("sealed"),
          keyVersion: 1,
          requestId,
          runId,
          threadId,
        }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(open).not.toHaveBeenCalled();
    expect(runnersDispatch).not.toHaveBeenCalled();
  });
});
it("keeps a Run waiting while the company is suspended, and does not refuse it", async () => {
  const loadRunDispatchContext = vi.fn();
  const dispatcher = new HostCommandDispatcher({
    readAgentInstructions: async () => null,
    executionLeaseMs: 90_000,
    attachments: { listForRun: async () => [] },
    requestResponseVault: {} as never,
    runToolTokens: {} as never,
    browser: {} as never,
    pluginVersions: async () => [],
    runners: {} as never,
    store: { company: { current: { suspended: true } }, loadRunDispatchContext } as never,
    triggerControlTokens: {} as never,
    triggers: {} as never,
  });
  await expect(
    dispatcher.dispatch(
      { ...steerCommand(), type: "run.execute" } as CommandRow,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ disposition: "held" });
  expect(loadRunDispatchContext).not.toHaveBeenCalled();
});
describe("HostCommandDispatcher steering", () => {
  it.each([undefined, "request-pending"])(
    "compensates through the Thread Inbox when the Runner refuses steering (%s)",
    async (reason) => {
      const refuseSteer = vi.fn(async () => undefined);
      const succeedCommand = vi.fn(async () => undefined);
      const dispatcher = steerDispatcher({
        refuseSteer,
        runnersDispatch: vi.fn(async () => {
          throw new CommandDispatchError(
            "Harness does not support steering",
            "failed",
            reason
              ? {
                  cause: {
                    code: "conflict",
                    message: "Run is stopping",
                    reason,
                    retryable: false,
                  },
                }
              : undefined,
          );
        }),
        succeedCommand,
      });
      const command = steerCommand();
      await expect(
        dispatcher.dispatch(command, new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(refuseSteer).toHaveBeenCalledWith(
        command.id,
        "Harness does not support steering",
        reason,
      );
      expect(succeedCommand).not.toHaveBeenCalled();
    },
  );
  it("gives a Run nothing more to do on a model the company took out", async () => {
    const refuseSteer = vi.fn(async () => undefined);
    const runnersDispatch = vi.fn(async () => undefined);
    const dispatcher = steerDispatcher({
      companyModelRefusal: async () => "Not allowed by Acme.",
      refuseSteer,
      runnersDispatch,
      succeedCommand: vi.fn(async () => undefined),
    });
    const command = steerCommand();
    await dispatcher.dispatch(command, new AbortController().signal);
    expect(refuseSteer).toHaveBeenCalledWith(command.id, "Not allowed by Acme.", undefined);
    expect(runnersDispatch).not.toHaveBeenCalled();
  });
  it("leaves a retryable steer to the coordinator", async () => {
    const refuseSteer = vi.fn(async () => undefined);
    const dispatcher = steerDispatcher({
      refuseSteer,
      runnersDispatch: vi.fn(async () => {
        throw new CommandDispatchError("Runner acknowledgement timed out", "uncertain");
      }),
      succeedCommand: vi.fn(async () => undefined),
    });
    await expect(
      dispatcher.dispatch(steerCommand(), new AbortController().signal),
    ).rejects.toMatchObject({
      disposition: "uncertain",
    });
    expect(refuseSteer).not.toHaveBeenCalled();
  });
});
describe("HostCommandDispatcher model selection", () => {
  const gpt5 = {
    displayName: "GPT-5",
    isDefault: true,
    modelId: "gpt-5",
    options: [],
    providerId: "openai",
  };
  const effort = {
    id: "effort",
    label: "Reasoning",
    type: "select",
    values: [
      {
        label: "Low",
        value: "low",
      },
      {
        label: "High",
        value: "high",
      },
    ],
  } as const;
  it("runs the selection with the native id the live catalog reports", async () => {
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "Llama 4 Maverick",
          isDefault: true,
          modelId: "llama-4-maverick",
          nativeModelId: "meta-llama/llama-4-maverick-2026",
          options: [effort],
          providerId: "meta",
        },
      ],
      modelSelection: {
        modelId: "llama-4-maverick",
        nativeModelId: "meta-llama/llama-4-maverick",
        options: {
          effort: "high",
        },
        providerId: "meta",
      },
    });
    await run();
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          modelSelection: {
            modelId: "llama-4-maverick",
            nativeModelId: "meta-llama/llama-4-maverick-2026",
            options: {
              effort: "high",
            },
            providerId: "meta",
          },
        }),
      }),
      expect.any(AbortSignal),
      expect.objectContaining({
        connectionGeneration: 7,
      }),
    );
  });
  it("states every default the selection leaves out and carries options the model stopped listing", async () => {
    // A Codex thread keeps the last level and speed it was told, so an unnamed
    // option is stated at the live default; an option the catalog no longer
    // lists belongs to the driver (Cursor reads its older tuples, and a plan
    // can stop offering a toggle a Thread never turned on).
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "GPT-6 Astra",
          isDefault: true,
          modelId: "gpt-6-astra",
          options: [
            {
              ...effort,
              defaultValue: "high",
            },
            {
              defaultValue: false,
              id: "fast",
              label: "Fast mode",
              type: "toggle",
            },
          ],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-6-astra",
        options: {
          fast: true,
          thinking: true,
        },
        providerId: "openai",
      },
    });
    await run();
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          modelSelection: {
            modelId: "gpt-6-astra",
            options: {
              effort: "high",
              fast: true,
              thinking: true,
            },
            providerId: "openai",
          },
        }),
      }),
      expect.any(AbortSignal),
      expect.objectContaining({
        connectionGeneration: 7,
      }),
    );
  });
  it("runs a saved option value the engine no longer lists at its default", async () => {
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "GPT-5.5",
          isDefault: true,
          modelId: "gpt-5.5",
          options: [effort],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-5.5",
        options: {
          effort: "xhigh",
        },
        providerId: "openai",
      },
    });
    await run();
    expect(dispatchedSelection(dispatch).options).toEqual({});
  });
  it("rechecks the Home model restriction even when the Runner still offers the model", async () => {
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "GPT-6",
          isDefault: true,
          modelId: "gpt-6",
          options: [],
          providerId: "openai",
        },
      ],
      modelSelection: { modelId: "gpt-6", options: {}, providerId: "openai" },
      allowedModels: [{ providerId: "openai", modelId: "different" }],
    });
    await expect(run()).rejects.toMatchObject({
      disposition: "failed",
      message: "This model is disabled in AI settings.",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("passes a model the running engine no longer lists to it as saved", async () => {
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "GPT-6",
          isDefault: true,
          modelId: "gpt-6",
          options: [],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-5.5",
        nativeModelId: "stale-endpoint",
        options: { effort: "high" },
        providerId: "openai",
      },
    });
    await run();
    expect(dispatchedSelection(dispatch)).toMatchObject({ modelId: "gpt-5.5", options: {} });
  });
  it("fails before dispatch when defaults plus carried legacy options exceed the wire limit", async () => {
    const legacy = Object.fromEntries(
      Array.from(
        {
          length: 16,
        },
        (_, index) => [`legacy${index}`, true],
      ),
    );
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "GPT-6",
          isDefault: true,
          modelId: "gpt-6",
          options: [
            {
              defaultValue: false,
              id: "fast",
              label: "Fast mode",
              type: "toggle",
            },
          ],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-6",
        options: legacy,
        providerId: "openai",
      },
    });
    await expect(run()).rejects.toMatchObject({
      disposition: "failed",
      message: "The selected model has too many options to run with this saved configuration.",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("dispatches when carried options and a current default fit the wire limit exactly", async () => {
    const legacy = Object.fromEntries(
      Array.from(
        {
          length: 15,
        },
        (_, index) => [`legacy${index}`, true],
      ),
    );
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "GPT-6",
          isDefault: true,
          modelId: "gpt-6",
          options: [
            {
              defaultValue: false,
              id: "fast",
              label: "Fast mode",
              type: "toggle",
            },
          ],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-6",
        options: legacy,
        providerId: "openai",
      },
    });
    await run();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          modelSelection: {
            modelId: "gpt-6",
            options: {
              fast: false,
              ...legacy,
            },
            providerId: "openai",
          },
        }),
      }),
      expect.any(AbortSignal),
      expect.objectContaining({
        connectionGeneration: 7,
      }),
    );
  });
  it("sends an empty complete inventory for a capable Runner with no attachments", async () => {
    const { dispatch, run } = dispatchRun({
      supportsAttachments: true,
      models: [
        {
          displayName: "GPT-5",
          isDefault: true,
          modelId: "gpt-5",
          options: [],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-5",
        options: {},
        providerId: "openai",
      },
    });
    await run();
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          attachments: {
            complete: true,
            inventory: [],
          },
        }),
      }),
      expect.any(AbortSignal),
      expect.objectContaining({
        connectionGeneration: 7,
      }),
    );
  });
  it("keeps referenced input and report attachments ahead of older attachments", async () => {
    const rows = Array.from({ length: 103 }, (_, index) => readyAttachmentRow(index));
    const input = rows[102]!;
    const report = rows[101]!;
    const listForRun = vi.fn<import("@opensteer/database").AttachmentStore["listForRun"]>(
      async ({ after, limit }) =>
        rows.filter(({ id }) => after === null || id > after).slice(0, limit),
    );
    const { dispatch, run } = dispatchRun({
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
      supportsAttachments: true,
      inputs: [attachmentMessage([input])],
      reports: [attachmentMessage([report, input])],
      listForRun,
    });
    await run();
    const command = dispatch.mock.calls[0]?.[0];
    if (command?.type !== "run.execute") throw new Error("Expected run.execute");
    expect(command.context.attachments?.complete).toBe(false);
    expect(command.context.attachments?.inventory.map(({ id }) => id)).toEqual([
      input.id,
      report.id,
      ...rows.slice(0, 98).map(({ id }) => id),
    ]);
    expect(listForRun).toHaveBeenCalledTimes(2);
  });
  it("dispatches a Run with more referenced attachments than its inline inventory holds", async () => {
    const rows = Array.from({ length: 112 }, (_, index) => readyAttachmentRow(index));
    const references = rows.slice(2);
    const inputs = Array.from({ length: 11 }, (_, index) =>
      attachmentMessage(references.slice(index * 10, (index + 1) * 10)),
    );
    const listForRun = vi.fn<import("@opensteer/database").AttachmentStore["listForRun"]>(
      async ({ after, limit }) =>
        rows.filter(({ id }) => after === null || id > after).slice(0, limit),
    );
    const { run, dispatch } = dispatchRun({
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
      supportsAttachments: true,
      inputs,
      listForRun,
    });
    await run();
    const command = dispatch.mock.calls[0]?.[0];
    if (command?.type !== "run.execute") throw new Error("Expected run.execute");
    expect(command.context.attachments?.complete).toBe(false);
    expect(command.context.attachments?.inventory).toHaveLength(100);
    expect(command.context.attachments?.inventory.map(({ id }) => id)).toEqual(
      references.slice(0, 100).map(({ id }) => id),
    );
    expect(listForRun).toHaveBeenCalledTimes(2);
  });
  it("keeps text-only commands compatible with Runners without attachment support", async () => {
    const { dispatch, run } = dispatchRun({
      models: [
        {
          displayName: "GPT-5",
          isDefault: true,
          modelId: "gpt-5",
          options: [],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-5",
        options: {},
        providerId: "openai",
      },
    });
    await run();
    const sent = dispatch.mock.calls[0]?.[0];
    if (!sent || sent.type !== "run.execute") throw new Error("Expected a Run dispatch");
    expect(sent.context).not.toHaveProperty("attachments");
  });
  it("refuses an older Runner when prior admitted files fall outside the history window", async () => {
    const { dispatch, run } = dispatchRun({
      hasHistoricalAttachments: true,
      models: [
        {
          displayName: "GPT-5",
          isDefault: true,
          modelId: "gpt-5",
          options: [],
          providerId: "openai",
        },
      ],
      modelSelection: {
        modelId: "gpt-5",
        options: {},
        providerId: "openai",
      },
    });
    await expect(run()).rejects.toMatchObject({
      disposition: "failed",
      message: expect.stringContaining("attachments"),
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("hands the person's message origin to the Runner", async () => {
    const origin = { app: "ios", device: "phone", timeZone: "Europe/Paris" } as const;
    const message = {
      author: { kind: "human", displayName: "Alex", principalId: "principal-alex" },
      content: [{ type: "text", text: "Remind me at 9" }],
      createdAt: "2026-10-08T18:13:00.000Z",
      id: createId("message"),
      kind: "input",
    };
    const { dispatch, run } = dispatchRun({
      inputs: [message],
      inputOrigins: new Map([[message.id, origin]]),
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
    });
    await run();
    const sent = dispatch.mock.calls.at(-1)![0] as Extract<RunnerCommand, { type: "run.execute" }>;
    expect(sent.inputs[0]!.origin).toEqual(origin);
    expect(sent.context).not.toHaveProperty("requesterTimeZone");
  });
  it.each(runExecuteRequiredCapabilities)(
    "requires the baseline Run capability %s",
    async (capability) => {
      const { dispatch, run } = dispatchRun({
        capabilities: runExecuteRequiredCapabilities.filter((value) => value !== capability),
        models: [gpt5],
        modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
      });
      await expect(run()).rejects.toMatchObject({
        disposition: "failed",
        message: "Update this Runner.",
      });
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it("holds a Run when its device stops accepting tasks before send", async () => {
    const { run, dispatch } = dispatchRun({
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
      agentsOffAtSend: true,
    });
    await expect(run()).rejects.toMatchObject({ disposition: "held" });
    expect(dispatch).toHaveBeenCalledOnce();
  });
  it("sends skill policy to the Runner", async () => {
    const input = {
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
      skillPolicy: { revision: 3, disabledFullNames: ["release"] },
    };
    const current = dispatchRun(input);
    await current.run();
    expect(current.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          plugins: expect.objectContaining({
            skillPolicy: input.skillPolicy,
          }),
        }),
      }),
      expect.any(AbortSignal),
      expect.any(Object),
    );
  });
  it("requires a separate capability for a Claude compaction Run", async () => {
    const { dispatch, run } = dispatchRun({
      maintenance: true,
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
    });
    await expect(run()).rejects.toMatchObject({
      disposition: "failed",
      message: "Update this Runner to support Claude compaction.",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("requires a separate capability for a voice call", async () => {
    const { dispatch, run } = dispatchRun({
      voiceCall: true,
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
    });
    await expect(run()).rejects.toMatchObject({
      code: "conflict",
      reason: "voice-runner-unsupported",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("dispatches through the Runner wire schema", async () => {
    const { dispatch, run } = dispatchRun({
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
    });
    await run();
    const command = dispatch.mock.calls[0]![0];
    if (command.type !== "run.execute") throw new Error("Expected run.execute");
    expect(RunExecutionContextSchema.parse(command.context)).toEqual(command.context);
  });
  it.each([
    ["the person's own task", { fromChat: false, runConnectionId: null }, true],
    ["a connected agent's task", { fromChat: false, runConnectionId: "agentConnection_1" }, false],
    ["a chat's task the person alone speaks in", { fromChat: true, runConnectionId: null }, false],
  ] as const)(
    "passes on what the lineage walk decided for %s",
    async (_label, lineage, personLineage) => {
      const { dispatch, run } = dispatchRun({
        lineage: {
          ...lineage,
          personLineage,
          taskOriginConnectionId: lineage.runConnectionId,
        },
        models: [gpt5],
        modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
      });
      await run();
      const command = dispatch.mock.calls[0]![0];
      if (command.type !== "run.execute") throw new Error("Expected run.execute");
      // Every one of them carries personal context; only the first is the person's own.
      expect(command.context.personalContext).toBe(true);
      expect(command.context.personLineage).toBe(personLineage);
    },
  );
  it("never says a task's access ended when the database refused to say whether it did", async () => {
    const connected = {
      lineage: {
        fromChat: false,
        personLineage: false,
        runConnectionId: "agentConnection_1",
        taskOriginConnectionId: "agentConnection_1",
      },
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
    };
    const refusal = await databaseRefusal();
    const unanswered = dispatchRun({ ...connected, authorityFailure: refusal });
    // The coordinator keeps a Run waiting for exactly this error.
    await expect(unanswered.run()).rejects.toBe(refusal);
    expect(unanswered.dispatch).not.toHaveBeenCalled();

    const ended = dispatchRun({ ...connected, authorityFailure: new Error("no such binding") });
    await expect(ended.run()).rejects.toMatchObject({
      disposition: "failed",
      message: "This task's access ended.",
    });
  });
  describe("where the Run works", () => {
    const plan = {
      models: [gpt5],
      modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
    };
    const sent = (dispatch: ReturnType<typeof dispatchRun>["dispatch"]) => {
      const command = dispatch.mock.calls[0]![0];
      if (command.type !== "run.execute") throw new Error("Expected run.execute");
      return command;
    };

    it("works in Agent home on the Agent home computer, which reads AGENTS.md itself", async () => {
      const readAgentInstructions = vi.fn(async () => "never read");
      const { agentHome, dispatch, run } = dispatchRun({ ...plan, readAgentInstructions });
      await run();
      expect(sent(dispatch).workspace).toEqual({ kind: "agent-home", folder: agentHome });
      // No Runner round trip on the Home.
      expect(readAgentInstructions).not.toHaveBeenCalled();
    });

    it("sends the Home's AGENTS.md, read live, to a Run on another computer", async () => {
      let text = "First version";
      const readAgentInstructions = vi.fn(async () => text);
      const first = dispatchRun({ ...plan, away: true, readAgentInstructions });
      await first.run();
      expect(sent(first.dispatch).workspace).toEqual({
        kind: "away",
        instructions: "First version",
      });
      expect(readAgentInstructions).toHaveBeenCalledWith(first.agentHome, expect.any(AbortSignal));
      text = "Second version";
      const second = dispatchRun({ ...plan, away: true, readAgentInstructions });
      await second.run();
      expect(sent(second.dispatch).workspace).toEqual({
        kind: "away",
        instructions: "Second version",
      });
    });

    it("sends no instructions when the Home has no AGENTS.md", async () => {
      const { dispatch, run } = dispatchRun({
        ...plan,
        away: true,
        readAgentInstructions: async () => null,
      });
      await run();
      expect(sent(dispatch).workspace).toEqual({ kind: "away", instructions: null });
    });

    it("reads nothing for a Run without personal context", async () => {
      const readAgentInstructions = vi.fn(async () => "personal");
      const { dispatch, run } = dispatchRun({
        ...plan,
        away: true,
        personalContext: false,
        readAgentInstructions,
      });
      await run();
      expect(sent(dispatch).workspace).toEqual({ kind: "away", instructions: null });
      expect(readAgentInstructions).not.toHaveBeenCalled();
    });

    it.each([
      [{ status: "present", text: "Last reported rules" }, "Last reported rules"],
      [{ status: "missing" }, null],
      [null, null],
    ] as const)("uses the reported instructions offline (%j)", async (snapshot, instructions) => {
      const readAgentInstructions = vi.fn(async () => "live rules");
      const { dispatch, run, getAgentHomeInstructions, agentHome } = dispatchRun({
        ...plan,
        away: true,
        homeConnected: false,
        instructionsSnapshot: snapshot,
        readAgentInstructions,
      });
      await run();
      expect(sent(dispatch).workspace).toEqual({ kind: "away", instructions });
      expect(getAgentHomeInstructions).toHaveBeenCalledWith(
        expect.any(String),
        agentHome.computerId,
      );
      expect(readAgentInstructions).not.toHaveBeenCalled();
    });

    it("fails an offline away Run when the stored instructions were unusable", async () => {
      const message = "Agent home instructions file is too large";
      const { acquireExecutionBinding, dispatch, run } = dispatchRun({
        ...plan,
        away: true,
        homeConnected: false,
        instructionsSnapshot: { status: "unusable", message },
      });
      await expect(run()).rejects.toMatchObject({ disposition: "failed", message });
      expect(acquireExecutionBinding).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("holds the Run for retry when the Home cannot answer, never starting it without", async () => {
      const { acquireExecutionBinding, agentHome, dispatch, run } = dispatchRun({
        ...plan,
        away: true,
        readAgentInstructions: async () => {
          throw new OpensteerError({
            code: "runner_offline",
            message: "The Home computer is offline",
          });
        },
      });
      const failure = await run().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CommandDispatchError);
      // The Run is another computer's: only the name of this one ends its wait when it returns.
      expect(failure).toMatchObject({ disposition: "retry", waitsFor: agentHome.computerId });
      expect(dispatch).not.toHaveBeenCalled();
      // Nothing was bound for a Run that did not start.
      expect(acquireExecutionBinding).not.toHaveBeenCalled();
    });

    it("fails the Run, as the Runner's own read would, for an AGENTS.md that cannot be used", async () => {
      const { dispatch, run } = dispatchRun({
        ...plan,
        away: true,
        readAgentInstructions: async () => {
          throw new OpensteerError({
            code: "bad_request",
            reason: agentInstructionsUnusable,
            message: "Agent home instructions file is too large",
          });
        },
      });
      const failure = await run().catch((error: unknown) => error);
      expect(failure).toMatchObject({ disposition: "failed" });
      // The Home Run's own words.
      expect((failure as Error).message).toBe("Agent home instructions file is too large");
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("retries only a Home that cannot answer now, whatever its error's code", async () => {
      for (const code of ["conflict", "bad_request", "resource_exhausted", "timeout"] as const) {
        const { dispatch, run } = dispatchRun({
          ...plan,
          away: true,
          readAgentInstructions: async () => {
            throw new OpensteerError({ code, message: "The Home did not answer" });
          },
        });
        const failure = await run().catch((error: unknown) => error);
        expect(failure).toMatchObject({ disposition: "retry" });
        expect(dispatch).not.toHaveBeenCalled();
      }
    });
    it("dispatches a Run selecting more than 128 pinned plugins without failing validation", async () => {
      const largeInventory = Array.from({ length: 131 }, (_, index) => ({
        pluginId: `plugin-${index}`,
        name: `plugin-${index}`,
        digest: index.toString(16).padStart(64, "a"),
      }));
      const { dispatch, run } = dispatchRun({
        ...plan,
        inputs: [
          {
            author: { kind: "human", displayName: "Alex", principalId: "principal-alex" },
            content: [{ text: "Use the installed plugins", type: "text" }],
            createdAt: "2026-04-01T00:00:00.000Z",
            id: createId("message"),
            kind: "input",
          },
        ],
        pluginVersions: largeInventory,
      });
      await run();
      expect(dispatch).toHaveBeenCalledTimes(1);
      const command = RunnerCommandSchema.parse(dispatch.mock.calls[0]?.[0]);
      if (command.type !== "run.execute") throw new Error("Expected run.execute");
      expect(command.context.plugins.versions).toEqual(largeInventory);
    });
  });
  function dispatchedSelection(dispatch: ReturnType<typeof dispatchRun>["dispatch"]) {
    const sent = dispatch.mock.calls[0]?.[0];
    if (sent?.type !== "run.execute") throw new Error("Expected a Run dispatch");
    return sent.context.modelSelection;
  }
  function dispatchRun(input: {
    readonly agentsOffAtSend?: boolean;
    readonly allowedModels?: { providerId: string; modelId?: string }[];
    readonly capabilities?: readonly string[];
    readonly skillPolicy?: RunPluginsPlan["skillPolicy"];
    readonly pluginVersions?: RunPluginsPlan["versions"];
    readonly maintenance?: boolean;
    readonly voiceCall?: boolean;
    readonly supportsAttachments?: boolean;
    readonly hasHistoricalAttachments?: boolean;
    readonly models: readonly unknown[];
    readonly modelSelection: unknown;
    readonly inputs?: readonly unknown[];
    readonly reports?: readonly Message[];
    readonly listForRun?: import("@opensteer/database").AttachmentStore["listForRun"];
    readonly inputOrigins?: ReadonlyMap<string, unknown>;
    readonly lineage?: {
      readonly fromChat: boolean;
      readonly personLineage: boolean;
      readonly runConnectionId: string | null;
      readonly taskOriginConnectionId: string | null;
    };
    readonly authorityFailure?: Error;
    /** The Run's computer is not the Agent home computer. */
    readonly away?: boolean;
    readonly homeConnected?: boolean;
    readonly instructionsSnapshot?: Awaited<ReturnType<OpensteerStore["getAgentHomeInstructions"]>>;
    readonly personalContext?: boolean;
    readonly readAgentInstructions?: ConstructorParameters<
      typeof HostCommandDispatcher
    >[0]["readAgentInstructions"];
  }) {
    const models = input.models.map((model) => HarnessModelDescriptorSchema.parse(model));
    const modelSelection = ModelSelectionSchema.parse(input.modelSelection);
    const environmentId = createId("environment");
    const computerId = createId("runner");
    const agentHome = {
      computerId: input.away ? createId("runner") : computerId,
      path: "/tmp/dispatcher",
    };
    const acquireExecutionBinding = vi.fn(async () => ({
      bindingGeneration: 1,
      continuationEvent: null,
      providerSessionId: createId("providerSession"),
      providerSessionReference: null,
    }));
    const harnessInstanceId = createId("harnessInstance");
    const requestedBy = createId("user");
    const runId = createId("run");
    const threadId = createId("thread");
    const inspectHarnesses = vi.fn(async () => [
      {
        continuationIdentity: "continuation-test",
        models,
        status: "ready",
      },
    ]);
    const dispatch = vi.fn(
      async (
        _command: RunnerCommand,
        _signal: AbortSignal,
        options?: { readonly beforeSend?: () => Promise<void> },
      ) => {
        await options?.beforeSend?.();
      },
    );
    const getAgentHomeInstructions = vi.fn(async () => input.instructionsSnapshot ?? null);
    const dispatcher = new HostCommandDispatcher({
      readAgentInstructions: input.readAgentInstructions ?? (async () => null),
      executionLeaseMs: 90_000,
      attachments: {
        listForRun:
          input.listForRun ??
          (async () => (input.hasHistoricalAttachments ? [readyAttachmentRow(0)] : [])),
      } as never,
      requestResponseVault: {} as never,
      runToolTokens: {
        lifetimeSeconds: 120,
        issue: () => "agent-token",
      } as never,
      browser: {} as never,
      skillPolicy: async () => input.skillPolicy,
      pluginVersions: async () => input.pluginVersions ?? [],
      runners: {
        supportsMessageAttachments: () => input.supportsAttachments ?? false,
        attachmentInputFailure: () => null,
        canRunHarness: () => true,
        dispatch,
        connectionGenerationFor: () => 7,
        isRunnerConnected: (id: string) =>
          id === agentHome.computerId ? (input.homeConnected ?? true) : true,
        identityForEnvironment: () => ({
          bootId: "boot-run",
          connectionGeneration: 7,
          capabilities: input.capabilities ?? runExecuteRequiredCapabilities,
          name: "Run computer",
          runnerId: computerId,
          modules: { agents: {} },
        }),
        inspectHarnesses,
      } as never,
      store: {
        database: quietHome(input.agentsOffAtSend),
        admitExecution: async () => {
          if (input.authorityFailure) throw input.authorityFailure;
          if (input.lineage?.runConnectionId)
            return {
              agentConnection: {
                agentConnectionId: input.lineage.runConnectionId,
                grant: { scope: "everything" },
                grantRevision: 1,
              },
              mode: "full-access",
            };
          throw new Error("Native Runs skip the connection resolver");
        },
        recordConnectionRunHandoff: async () => {
          if (input.lineage?.runConnectionId) return;
          throw new Error("Native Runs skip the connection witness");
        },
        acquireExecutionBinding,
        assertActiveGrant: async () => undefined,
        renewActiveExecutionBindings: async () => [],
        listReachableMachines: async () => [],
        ...standInModelAccess(
          input.allowedModels ? AllowedModelsSchema.parse(input.allowedModels) : null,
        ),
        getHarnessInstance: async () => ({
          providedBy: null,
          config: {},
          driverKind: "codex",
          enabled: true,
          environmentId,
          id: harnessInstanceId,
          name: "Codex",
          sourceId: "openai",
          runtimeRevision: 1,
          stateKind: "ambient",
        }),
        loadRunThreadState: async () => ({
          previousAssignment: null,
          previousRun: null,
        }),
        getAgentHomeInstructions,
        getAgentHomeSettings: async () => ({ settings: {}, file: { status: "missing" } }),
        loadRunDispatchContext: async () => ({
          lineage: input.lineage ?? {
            fromChat: false,
            personLineage: true,
            runConnectionId: null,
            taskOriginConnectionId: null,
          },
          providerSessionStateLayout: "session",
          personalContext: input.personalContext ?? true,
          agentHome,
          history: [],
          historyWindow: {
            byteCount: 0,
            itemCount: 0,
            hasEarlier: false,
          },
          inputs: input.inputs ?? [],
          inputOrigins: input.inputOrigins ?? new Map(),
          reports: {
            messages: input.reports ?? [],
            omittedCount: 0,
            throughSequence: null,
          },
          voiceCall: input.voiceCall,
          run: {
            accessMode: "full-access",
            environmentId,
            harnessInstanceId,
            id: runId,
            maintenance: input.maintenance,
            modelSelection,
            requestedBy,
          },
          thread: {
            id: threadId,
            purpose: input.voiceCall ? "voice" : "task",
            accessMode: "full-access",
          },
        }),
        recordHarnessCatalogs: async ({
          catalogs,
        }: Parameters<OpensteerStore["recordHarnessCatalogs"]>[0]) => catalogs,
      } as never,
      triggerControlTokens: {} as never,
      triggers: {} as never,
    });
    const command = {
      ...steerCommand(),
      environmentId,
      payload: {
        type: "run.execute",
      },
      runId,
      threadId,
      type: "run.execute" as const,
    };
    return {
      acquireExecutionBinding,
      getAgentHomeInstructions,
      agentHome,
      dispatch,
      inspectHarnesses,
      requestedBy,
      run: () => dispatcher.dispatch(command as CommandRow, new AbortController().signal),
    };
  }
});
describe("HostCommandDispatcher run planning", () => {
  it.each([null, "native-conversation"])(
    "plans a Run using its proven provider session (%s)",
    async (providerSessionReference) => {
      const environmentId = createId("environment");
      const requestedBy = createId("user");
      const runId = createId("run");
      const threadId = createId("thread");
      const harnessInstanceId = createId("harnessInstance");
      const identity = {
        bootId: "boot-run",
        connectionGeneration: 7,
        capabilities: runExecuteRequiredCapabilities,
        name: "Run computer",
        modules: { agents: { computerTool: 1 } },
        runnerId: createId("runner"),
      };
      const agentHome = { computerId: identity.runnerId, path: "/tmp/dispatcher/home" };
      const dispatch = vi.fn(async () => undefined);
      const command = {
        ...steerCommand(),
        environmentId,
        payload: {
          type: "run.execute",
        },
        requestedBy,
        runId,
        threadId,
        type: "run.execute" as const,
      };
      const dispatcher = new HostCommandDispatcher({
        readAgentInstructions: async () => null,
        executionLeaseMs: 90_000,
        attachments: {
          listForRun: async () => [],
        },
        requestResponseVault: {} as never,
        runToolTokens: {
          lifetimeSeconds: 120,
          issue: () => "agent-token",
        } as never,
        browser: {} as never,
        pluginVersions: async () => [],
        runners: {
          supportsMessageAttachments: () => false,
          canRunHarness: () => true,
          dispatch,
          connectionGenerationFor: () => identity.connectionGeneration,
          identityForEnvironment: () => identity,
          inspectHarnesses: async () => [
            {
              continuationIdentity: "continuation-test",
              models: [
                {
                  displayName: "GPT-5",
                  isDefault: true,
                  modelId: "gpt-5",
                  options: [],
                  providerId: "openai",
                },
              ],
              status: "ready",
            },
          ],
        } as never,
        store: {
          database: quietHome(),
          admitExecution: async () => ({ agentConnection: null, mode: "full-access" }),
          acquireExecutionBinding: async () => ({
            bindingGeneration: 2,
            continuationEvent: null,
            providerSessionId: createId("providerSession"),
            providerSessionReference,
          }),
          assertActiveGrant: async () => undefined,
          renewActiveExecutionBindings: async () => [],
          // No computer this Run may reach, so the command carries only its own computer name.
          listReachableMachines: async () => [],
          ...standInModelAccess(),
          getHarnessInstance: async () => ({
            providedBy: null,
            config: {},
            driverKind: "codex",
            enabled: true,
            environmentId,
            id: harnessInstanceId,
            name: "Codex",
            runtimeRevision: 1,
            stateKind: "ambient",
          }),
          loadRunThreadState: async () => ({
            previousAssignment: null,
            previousRun: null,
          }),
          getAgentHomeSettings: async () => ({ settings: {}, file: { status: "missing" } }),
          loadRunDispatchContext: async () => ({
            lineage: {
              fromChat: false,
              personLineage: true,
              runConnectionId: null,
              taskOriginConnectionId: null,
            },
            providerSessionStateLayout: "session",
            personalContext: true,
            agentHome,
            history: [
              {
                id: "old-failed-input",
                content: [
                  {
                    type: "text",
                    text: "Earlier input",
                  },
                ],
              },
            ],
            historyWindow: {
              byteCount: 100,
              itemCount: 1,
              hasEarlier: false,
            },
            inputs: [],
            inputOrigins: new Map(),
            reports: {
              messages: [],
              omittedCount: 0,
              throughSequence: null,
            },
            run: {
              accessMode: "full",
              environmentId,
              harnessInstanceId,
              id: runId,
              modelSelection: {
                modelId: "gpt-5",
                options: {},
                providerId: "openai",
              },
              requestedBy,
            },
            thread: {
              id: threadId,
              purpose: "task",
            },
          }),
          recordHarnessCatalogs: async ({
            catalogs,
          }: Parameters<OpensteerStore["recordHarnessCatalogs"]>[0]) => catalogs,
        } as never,
        triggerControlTokens: {} as never,
        triggers: {} as never,
      });
      await dispatcher.dispatch(command, new AbortController().signal);
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({
            machineAccess: {
              callerMachineName: "Run computer",
              machines: [],
              omittedMachines: 0,
            },
            history: providerSessionReference
              ? [
                  {
                    id: "old-failed-input",
                    content: [
                      {
                        type: "text",
                        text: "Earlier input",
                      },
                    ],
                  },
                ]
              : [],
            historyWindow: {
              byteCount: providerSessionReference ? 100 : 0,
              itemCount: providerSessionReference ? 1 : 0,
              hasEarlier: false,
            },
            runToken: "agent-token",
          }),
          type: "run.execute",
          workspace: { kind: "agent-home", folder: agentHome },
        }),
        expect.any(AbortSignal),
        expect.objectContaining({
          connectionGeneration: 7,
        }),
      );
      const [sent] = dispatch.mock.lastCall as unknown as [
        {
          readonly context: object;
        },
      ];
      expect(sent.context).not.toHaveProperty("agentControl");
    },
  );
  it("reuses a cached ready catalog on dispatch without inspecting and refreshes once when it says no", async () => {
    for (const scenario of ["cache-hit", "stale-cache-refresh"] as const) {
      const dispatch = vi.fn(async () => undefined);
      const inspectHarnesses = vi.fn(async (..._args: unknown[]) => [
        {
          continuationIdentity: "continuation-test",
          driverKind: "codex",
          harnessInstanceId,
          models: [
            {
              displayName: "GPT-5",
              isDefault: true,
              modelId: "gpt-5",
              options: [],
              providerId: "openai",
            },
          ],
          status: "ready",
        },
      ]);
      const recordHarnessCatalogs = vi.fn(
        async ({ catalogs }: Parameters<OpensteerStore["recordHarnessCatalogs"]>[0]) => catalogs,
      );
      const environmentId = createId("environment");
      const harnessInstanceId = createId("harnessInstance");
      const requestedBy = createId("user");
      const runId = createId("run");
      const threadId = createId("thread");
      const computerId = createId("runner");
      const cachedCatalog = {
        continuationIdentity: "continuation-test",
        driverKind: "codex",
        harnessInstanceId,
        models: [
          {
            displayName: "GPT-5",
            isDefault: true,
            modelId: "gpt-5",
            ...(scenario === "cache-hit" ? {} : { unavailableReason: "Set its context length" }),
            options: [],
            providerId: "openai",
          },
        ],
        status: "ready" as const,
      };
      const identity = {
        bootId: "boot-run",
        connectionGeneration: 7,
        capabilities: runExecuteRequiredCapabilities,
        name: "Run computer",
        runnerId: computerId,
        modules: { agents: {} },
      };
      const dispatcher = new HostCommandDispatcher({
        readAgentInstructions: async () => null,
        executionLeaseMs: 90_000,
        attachments: { listForRun: async () => [] },
        requestResponseVault: {} as never,
        runToolTokens: { lifetimeSeconds: 120, issue: () => "agent-token" } as never,
        browser: {} as never,
        pluginVersions: async () => [],
        runners: {
          supportsMessageAttachments: () => false,
          canRunHarness: () => true,
          cachedHarnessCatalog: () => cachedCatalog,
          dispatch,
          connectionGenerationFor: () => identity.connectionGeneration,
          identityForEnvironment: () => identity,
          inspectHarnesses,
        } as never,
        store: {
          database: quietHome(),
          acquireExecutionBinding: async () => ({
            bindingGeneration: 1,
            continuationEvent: null,
            providerSessionId: createId("providerSession"),
            providerSessionReference: null,
          }),
          assertActiveGrant: async () => undefined,
          renewActiveExecutionBindings: async () => [],
          listReachableMachines: async () => [],
          ...standInModelAccess(),
          getHarnessInstance: async () => ({
            providedBy: null,
            config: {},
            driverKind: "codex",
            enabled: true,
            environmentId,
            id: harnessInstanceId,
            name: "Codex",
            sourceId: "openai",
            runtimeRevision: 1,
            stateKind: "ambient",
          }),
          loadRunThreadState: async () => ({ previousAssignment: null, previousRun: null }),
          getAgentHomeSettings: async () => ({ settings: {}, file: { status: "missing" } }),
          loadRunDispatchContext: async () => ({
            lineage: {
              fromChat: false,
              personLineage: true,
              runConnectionId: null,
              taskOriginConnectionId: null,
            },
            providerSessionStateLayout: "session",
            personalContext: true,
            agentHome: { computerId, path: "/tmp/dispatcher" },
            history: [],
            historyWindow: { byteCount: 0, itemCount: 0, hasEarlier: false },
            inputs: [],
            inputOrigins: new Map(),
            reports: { messages: [], omittedCount: 0, throughSequence: null },
            run: {
              accessMode: "full",
              environmentId,
              harnessInstanceId,
              id: runId,
              modelSelection: { modelId: "gpt-5", options: {}, providerId: "openai" },
              requestedBy,
            },
            thread: { id: threadId, purpose: "task" },
          }),
          recordHarnessCatalogs,
        } as never,
        triggerControlTokens: {} as never,
        triggers: {} as never,
      });
      await dispatcher.dispatch(
        {
          attempts: 1,
          createdAt: new Date(),
          dispatcherId: "test",
          environmentId,
          id: createId("command"),
          idempotencyKey: `dispatch-${scenario}`,
          lastError: null,
          payload: { runId, threadId, type: "run.execute" },
          requestedBy,
          runId,
          status: "dispatched",
          threadId,
          type: "run.execute",
          updatedAt: new Date(),
        } as unknown as CommandRow,
        new AbortController().signal,
      );
      expect(dispatch).toHaveBeenCalledTimes(1);
      if (scenario === "cache-hit") {
        expect(inspectHarnesses).not.toHaveBeenCalled();
        expect(recordHarnessCatalogs).not.toHaveBeenCalled();
      } else {
        expect(inspectHarnesses).toHaveBeenCalledTimes(1);
        expect(inspectHarnesses.mock.calls[0]?.[3]).toEqual({ fresh: true });
        expect(recordHarnessCatalogs).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("sends a Run later while its company's account is only slow or between two sign-ins", async () => {
    const environmentId = createId("environment");
    const harnessInstanceId = createId("harnessInstance");
    const threadId = createId("thread");
    const signedOut = {
      connections: [],
      detail: "The key for Acme AI was refused.",
      driverKind: "codex",
      harnessInstanceId,
      models: [],
      setupMethods: [],
      status: "authentication-required",
    };
    const silent = {
      ...signedOut,
      detail: "ai.acme.com did not answer within 60 seconds",
      status: "unavailable",
    };
    const missing = { ...silent, detail: "Codex is not installed" };
    for (const { catalog, providedBy = "ai", settled = true, disposition } of [
      { catalog: signedOut, settled: false, disposition: "retry" },
      { catalog: signedOut, disposition: "failed" },
      { catalog: silent, disposition: "retry" },
      { catalog: missing, disposition: "failed" },
      // The person's own account: they are told at once, and can do something about it.
      { catalog: silent, providedBy: null, disposition: "failed" },
      // They can sign in to their own, so the Run waits for that.
      { catalog: signedOut, providedBy: null, disposition: "held" },
    ]) {
      const dispatcher = new HostCommandDispatcher({
        companyAccountSettled: () => settled,
        executionLeaseMs: 90_000,
        attachments: { listForRun: async () => [] },
        requestResponseVault: {} as never,
        runToolTokens: {} as never,
        browser: {} as never,
        pluginVersions: async () => [],
        readAgentInstructions: async () => null,
        runners: {
          canRunHarness: () => true,
          connectionGenerationFor: () => 1,
          identityForEnvironment: () => ({
            capabilities: runExecuteRequiredCapabilities,
            connectionGeneration: 1,
            modules: { agents: {} },
            name: "Main",
          }),
          inspectHarnesses: async () => [catalog],
        } as never,
        store: {
          ...standInModelAccess(),
          company: { account: () => ({ models: null, providedBy }), current: null },
          getHarnessInstance: async () => ({
            config: {},
            driverKind: "codex",
            enabled: true,
            environmentId,
            id: harnessInstanceId,
            name: "Acme AI",
            providedBy,
            runtimeRevision: 1,
            sourceId: "openai",
            stateKind: "isolated",
          }),
          loadRunDispatchContext: async () => ({
            run: { environmentId, harnessInstanceId, id: createId("run") },
            thread: { id: threadId, purpose: "task" },
          }),
          recordHarnessCatalogs: async () => [catalog],
        } as never,
        triggerControlTokens: {} as never,
        triggers: {} as never,
      });
      await expect(
        dispatcher.dispatch(
          { ...steerCommand(), environmentId, threadId, type: "run.execute" } as CommandRow,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ disposition });
    }
  });

  it("refuses custom thread folders when the Runner lacks thread-folders-v1", async () => {
    const computerId = createId("runner");
    const environmentId = createId("environment");
    const harnessInstanceId = createId("harnessInstance");
    const requestedBy = createId("user");
    const runId = createId("run");
    const threadId = createId("thread");
    const dispatcher = new HostCommandDispatcher({
      executionLeaseMs: 90_000,
      attachments: { listForRun: async () => [] },
      requestResponseVault: {} as never,
      runToolTokens: { lifetimeSeconds: 120, issue: () => "agent-token" } as never,
      browser: {} as never,
      pluginVersions: async () => [],
      readAgentInstructions: async () => null,
      runners: {
        identityForEnvironment: () => ({
          bootId: "boot-old",
          connectionGeneration: 1,
          capabilities: runExecuteRequiredCapabilities.filter(
            (value) => value !== "thread-folders-v1",
          ),
          name: "Older computer",
          runnerId: computerId,
          modules: { agents: {} },
        }),
      } as never,
      store: {
        ...standInModelAccess(),
        getHarnessInstance: async () => ({
          providedBy: null,
          config: {},
          driverKind: "codex",
          enabled: true,
          environmentId,
          id: harnessInstanceId,
          name: "Codex",
          sourceId: "openai",
          runtimeRevision: 1,
          stateKind: "ambient",
        }),
        loadRunDispatchContext: async () => ({
          agentHome: { computerId, path: "/tmp/dispatcher" },
          run: {
            accessMode: "full",
            environmentId,
            harnessInstanceId,
            id: runId,
            requestedBy,
          },
          thread: { id: threadId, purpose: "task", folder: "taxes-2026" },
        }),
      } as never,
      triggerControlTokens: {} as never,
      triggers: {} as never,
    });
    await expect(
      dispatcher.dispatch(
        {
          attempts: 1,
          createdAt: new Date(),
          dispatcherId: "test",
          environmentId,
          id: createId("command"),
          idempotencyKey: "folder-compat-check",
          lastError: null,
          payload: { runId, threadId, type: "run.execute" },
          requestedBy,
          runId,
          status: "dispatched",
          threadId,
          type: "run.execute",
          updatedAt: new Date(),
        } as unknown as CommandRow,
        new AbortController().signal,
      ),
    ).rejects.toThrow("Update this Runner.");
  });
});
function steerDispatcher(input: {
  readonly companyModelRefusal?: OpensteerStore["companyModelRefusal"];
  readonly refuseSteer: OpensteerStore["refuseSteer"];
  readonly runnersDispatch: () => Promise<undefined>;
  readonly succeedCommand: OpensteerStore["succeedCommand"];
}): HostCommandDispatcher {
  return new HostCommandDispatcher({
    readAgentInstructions: async () => null,
    executionLeaseMs: 90_000,
    attachments: {
      listForRun: async () => [],
    },
    requestResponseVault: {} as never,
    runToolTokens: {} as never,
    browser: {} as never,
    pluginVersions: async () => [],
    runners: {
      dispatch: input.runnersDispatch,
    } as never,
    store: {
      loadSteerDispatchInput: async () => ({
        message: steerMessage(),
        run: { harnessInstanceId: createId("harnessInstance"), modelSelection: {} },
        runId: createId("run"),
        threadId: createId("thread"),
      }),
      companyModelRefusal: input.companyModelRefusal ?? (async () => null),
      refuseSteer: input.refuseSteer,
      succeedCommand: input.succeedCommand,
    } as never,
    triggerControlTokens: {} as never,
    triggers: {} as never,
  });
}
function steerCommand(): CommandRow {
  const now = new Date();
  const runId = createId("run");
  const threadId = createId("thread");
  return {
    requestResponseKeyVersion: null,
    actorPrincipalId: "pri_00000000-0000-4000-8000-000000000099" as CommandRow["actorPrincipalId"],
    attempts: 1,
    authoritySource: {
      kind: "thread-agent",
    },
    createdAt: now,
    dispatcherId: "test",
    encryptedRequestResponse: null,
    environmentId: createId("environment"),
    id: createId("command"),
    idempotencyKey: "inbox-steer",
    lastError: null,
    payload: {
      runId,
      threadId,
      type: "run.steer",
    },
    requestedBy: createId("user"),
    runId,
    status: "dispatched",
    threadId,
    type: "run.steer",
    updatedAt: now,
  };
}
function steerMessage(): Message {
  return {
    author: {
      displayName: "Contract research",
      kind: "agent",
      runId: createId("run"),
      threadId: createId("thread"),
    },
    content: [
      {
        text: "The contract is signed",
        type: "text",
      },
    ],
    createdAt: new Date().toISOString(),
    id: createId("message"),
    kind: "input",
    runId: null,
    sequence: "1" as Message["sequence"],
    threadId: createId("thread"),
  };
}
function readyAttachmentRow(index: number): AttachmentRow {
  const createdAt = new Date();
  return {
    id: `att_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    uploaderId: createId("user"),
    mediaType: "text/plain",
    name: `file-${index}.txt`,
    kind: "file",
    sizeBytes: 1,
    sha256: "a".repeat(64),
    width: null,
    height: null,
    state: "ready",
    idempotencyKey: String(index),
    requestFingerprint: "fixture",
    messageId: null,
    threadId: null,
    requestId: null,
    soleUse: true,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 60_000),
  };
}
function attachmentMessage(rows: readonly AttachmentRow[]): Message {
  return {
    ...steerMessage(),
    content: rows.map(({ id, name, mediaType }) => ({
      type: "artifact",
      artifactId: id,
      name,
      mediaType,
    })),
  };
}
function requestCommand(input: {
  readonly encryptedRequestResponse: Buffer;
  readonly keyVersion: number;
  readonly requestId: ReturnType<typeof createId<"request">>;
  readonly runId: ReturnType<typeof createId<"run">>;
  readonly threadId: ReturnType<typeof createId<"thread">>;
}): CommandRow {
  const now = new Date();
  return {
    requestResponseKeyVersion: input.keyVersion,
    actorPrincipalId: "pri_00000000-0000-4000-8000-000000000099" as CommandRow["actorPrincipalId"],
    attempts: 1,
    authoritySource: {
      kind: "user-session",
    },
    createdAt: now,
    dispatcherId: "test",
    encryptedRequestResponse: input.encryptedRequestResponse,
    environmentId: createId("environment"),
    id: createId("command"),
    idempotencyKey: "request-response",
    lastError: null,
    payload: {
      requestId: input.requestId,
      requestedBy: createId("user"),
      response: {
        answers: {
          token: [],
        },
        kind: "form",
      },
      responseFingerprint: "hmac-sha256-v1:1:test",
      runId: input.runId,
      threadId: input.threadId,
      type: "request.respond",
    },
    requestedBy: createId("user"),
    runId: input.runId,
    status: "dispatched",
    threadId: input.threadId,
    type: "request.respond",
    updatedAt: now,
  };
}
