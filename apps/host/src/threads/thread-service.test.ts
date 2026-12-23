import { createId, ModelSelectionSchema, type Thread } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type { AgentCaller, ConnectionCaller } from "../mcp/agent-caller.js";
import { commandSubject } from "@opensteer/database";
import { dispatchCommand, type CommandAuthority } from "../commands/dispatch.js";
import { ThreadService } from "./thread-service.js";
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
        getAllowedModels: async () => undefined,
        hasAcceptedThreadInput: async () => false,
        getHarnessInstance: async () => ({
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
