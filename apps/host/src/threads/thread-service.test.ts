import { withoutCompany } from "@opensteer/database/test-support/company";
import { standInModelAccess } from "@opensteer/database/test-support/model-access";
import { createId, ModelSelectionSchema, parseCompanyRules, type Thread } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type { AgentCaller, ConnectionCaller } from "../mcp/agent-caller.js";
import { commandSubject, companyInForce } from "@opensteer/database";
import { dispatchCommand, type CommandAuthority } from "../commands/dispatch.js";
import { ThreadService } from "./thread-service.js";
it("looks again for a task started during Stop and asks each task only once", async () => {
  const first = createId("thread"),
    later = createId("thread");
  const connectionIds = [createId("agentConnection")];
  const activeAgentTasks = vi
    .fn()
    .mockResolvedValueOnce([first])
    .mockResolvedValueOnce([first, later])
    .mockResolvedValue([]);
  const stopTask = vi.fn().mockResolvedValue({});
  const service = new ThreadService({
    store: { activeAgentTasks },
    commands: { stopTask },
  } as unknown as ThreadService["options"]);
  await service.stopTasksWith(createId("user"), "stop", { connectionIds, stoppedAt: new Date() });
  expect(stopTask.mock.calls.map(([input]) => input)).toMatchObject([
    { threadId: first },
    { threadId: later },
  ]);
  expect(activeAgentTasks).toHaveBeenCalledTimes(3);
});

describe("new Thread access ceilings", () => {
  it("permits narrower work and forwards the caller's live authority", async () => {
    const actor: ConnectionCaller = {
      kind: "connection",
      grant: { scope: "everything" },
      grantRevision: 1,
      key: "connection:test",
      connectionId: createId("agentConnection"),
      userId: createId("user"),
      accessMode: "auto",
    };
    const thread = {
      id: createId("thread"),
      accessMode: "approval-required",
    } as Thread;
    const result = {
      thread,
      wasDuplicate: true,
      asOfSequence: "0",
    };
    const startThread = vi.fn(async () => result);
    const service = new ThreadService({
      store: {
        ...standInModelAccess(),
        hasAcceptedThreadInput: async () => false,
        getHarnessInstance: async () => ({
          providedBy: null,
          id: command.execution.harnessInstanceId,
          environmentId: command.environmentId,
          enabled: true,
          driverKind: "native",
        }),
        getHarnessCatalog: async () => ({
          status: "ready",
          models: [
            {
              ...command.execution.modelSelection,
              displayName: "Test",
              nativeModelId: "test",
              options: [],
            },
          ],
        }),
      },
      runners: {
        harnessAccessModes: () => null,
        takesWork: () => true,
        canRunHarness: () => true,
      },
      commands: {
        withInputAdmission: (_user: unknown, _key: string, run: () => Promise<unknown>) => run(),
        startThread,
      },
    } as unknown as ThreadService["options"]);
    const command = {
      type: "thread.start" as const,
      content: [{ type: "text" as const, text: "Start task" }],
      execution: {
        harnessInstanceId: createId("harnessInstance"),
        modelSelection: ModelSelectionSchema.parse({
          providerId: "openai",
          modelId: "test",
          options: {},
        }),
        accessMode: "approval-required" as const,
      },
      environmentId: createId("environment"),
      title: "Narrow work",
      idempotencyKey: "narrow",
    };
    // An agent's task write is a command the door admitted (rule 2, A3): without the door's
    // authority it is refused before the store is reached.
    await expect(service.start(actor, command)).rejects.toMatchObject({
      code: "internal",
      message: "An agent's task write goes through the command door",
    });
    expect(startThread).not.toHaveBeenCalled();
    // The door's authority, as the door hands it to the handler it runs.
    let door: CommandAuthority | null = null;
    await dispatchCommand(actor, command as never, {
      registry: {
        "thread.start": {
          accepts: "any",
          run: async (
            _actor: unknown,
            _command: unknown,
            on: { authority: CommandAuthority | null },
          ) => {
            door = on.authority;
            return { type: "thread.start" };
          },
        },
      } as never,
      admit: async (caller: AgentCaller) => ({
        answer: "now",
        face: 0,
        execution: { subject: commandSubject(caller.key) } as never,
      }),
      scope: async () => ({
        scope: "everything",
        grant: { scope: "everything" },
        mode: "auto",
      }),
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    expect(door).not.toBeNull();
    const restarting = new ThreadService({
      ...service.options,
      runners: { ...service.options.runners, takesWork: () => false },
      workspaceFor: async () => ({
        environmentId: command.environmentId,
        runnerId: createId("runner"),
        workspaceReturn: {
          reason: "restarting",
          expectedAt: "2026-12-26T12:02:00.000Z",
          expiresAt: "2026-12-26T12:04:00.000Z",
        },
      }),
    });
    await expect(restarting.start(actor, command, undefined, door!)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringMatching(/Restarting.*Expected back.*12:02:00/),
      retryable: true,
    });
    expect(startThread).not.toHaveBeenCalled();
    expect((await service.start(actor, command, undefined, door!)).thread).toEqual(thread);
    expect(startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        creation: expect.objectContaining({ accessMode: "approval-required" }),
        authority: expect.objectContaining({
          kind: "connection",
          accessMode: "auto",
          connectionId: actor.connectionId,
        }),
      }),
    );
    await expect(
      service.start(
        actor,
        {
          ...command,
          execution: { ...command.execution, accessMode: "full-access" },
        },
        undefined,
        door!,
      ),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(startThread).toHaveBeenCalledOnce();
  });
});

describe("a task that a released app opens before its first message", () => {
  it("starts on no account and no model that the company rules out", async () => {
    const company = withoutCompany();
    const limit = (limits: object) => {
      const rules = parseCompanyRules({
        revision: "1",
        files: { "settings.json": JSON.stringify({ name: "Acme", limits }) },
      });
      if (!rules.ok) throw new Error(rules.problem);
      company.set(companyInForce({ rules: rules.rules }));
    };
    const command = {
      type: "thread.create" as const,
      environmentId: createId("environment"),
      harnessInstanceId: createId("harnessInstance"),
      idempotencyKey: "created",
      modelSelection: ModelSelectionSchema.parse({
        providerId: "openai",
        modelId: "test",
        options: {},
      }),
      title: "First question",
    };
    const modes = ["approval-required", "auto", "full-access"];
    const createThread = vi.fn(async () => ({ thread: { id: createId("thread") } }));
    const service = new ThreadService({
      store: {
        ...standInModelAccess(null, company),
        findThreadCreationByIdempotency: async () => undefined,
        getAgentHomeSettings: async () => ({ settings: {} }),
        getExecutionPreferences: async () => ({ history: [] }),
        getHarnessCatalog: async () => ({
          status: "ready",
          models: [{ ...command.modelSelection, displayName: "Test", options: [] }],
        }),
        getHarnessInstance: async () => ({
          providedBy: null,
          id: command.harnessInstanceId,
          environmentId: command.environmentId,
          enabled: true,
          driverKind: "native",
        }),
        listHarnessCatalogs: async () => [],
        listHarnessInstances: async () => [],
      },
      runners: {
        canRunHarness: () => true,
        harnessAccessModes: () => modes,
        takesWork: () => true,
      },
      commands: { createThread },
    } as unknown as ThreadService["options"]);
    const open = () => service.create(createId("user"), command as never);
    await open();
    expect(createThread).toHaveBeenCalledOnce();
    limit({ companyOnly: ["accounts"] });
    await expect(open()).rejects.toThrow("Not allowed by Acme.");
    // An engine without a mode as strict as the company asks for.
    limit({ access: "approval-required" });
    modes.shift();
    await expect(open()).rejects.toThrow("Not allowed by Acme.");
    expect(createThread).toHaveBeenCalledOnce();
  });
});
