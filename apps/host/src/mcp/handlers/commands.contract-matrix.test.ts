import { createId, OpensteerError } from "@opensteer/core";
import { commandHolds, commandSubject, type CommandHolder } from "@opensteer/database";
import { commandTable, type CommandRow, type CommandType } from "@opensteer/protocol/command-table";
import { afterEach, expect, it, vi } from "vitest";
import * as dispatch from "../../commands/dispatch.js";
import type { AgentCaller } from "../agent-caller.js";
import { commandListed } from "../command-input.js";
import { taskChangeReceipt } from "../request-result.js";
import { ProductToolHandlers } from "./product.js";
import { CommandTools, commandMark } from "./commands.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ["pending", "asks-person", /waits/],
  ["declined", "person-declined", /declined/],
  ["withdrawn", "request-settled", /withdrawn/],
  ["closed", "request-settled", /closed/],
  ["done-by-person", "request-settled", /did this/],
  ["person-says-done", "request-settled", /says they did/],
  ["answered", "request-settled", /answered/],
] as const)(
  "translates %s through the older task door without repeating the write",
  async (status, reason, message) => {
    const requestId = createId("request");
    const act = vi.fn();
    const tools = new CommandTools({
      database: {} as never,
      registry: {} as never,
      administration: {} as never,
      requests: () => undefined,
      secretDigestKey: Buffer.alloc(32),
    });
    vi.spyOn(dispatch, "dispatchCommand").mockResolvedValue({
      status,
      requestId,
      waitingFor: "approval",
    } as never);
    for (const kind of ["connection", "run", "program"]) {
      const caller = {
        kind,
        thread: {},
        claims: {},
        anchor: {},
        program: { kind: "trigger" },
      } as unknown as AgentCaller;
      const result = await tools
        .through(caller, { type: "thread.inputQueue.resume" } as never, act)
        .catch((error: unknown) => error);
      expect(result).toBeInstanceOf(OpensteerError);
      expect(result).toMatchObject({ reason, message, details: { requestId } });
      if (status === "pending")
        expect(taskChangeReceipt(result)).toMatchObject({
          status,
          requestId,
          waitingFor: "approval",
        });
      else expect(taskChangeReceipt(result)).toBeUndefined();
    }
    expect(act).not.toHaveBeenCalled();

    // A title write succeeded before the Done change reached this same decision.
    const product = new ProductToolHandlers({} as never);
    product.useDoor(tools);
    const taskId = createId("thread");
    vi.spyOn(tools, "through").mockResolvedValueOnce({
      thread: { id: taskId, title: "Saved title", doneAt: null },
    });
    const partial = await product.opensteer_task_update({
      caller: {
        kind: "program",
        key: "trigger:test",
        program: { kind: "trigger" },
        anchor: {},
      } as unknown as AgentCaller,
      operationKey: "partial",
      input: { taskId, title: "Saved title", done: true },
    });
    expect(partial).toMatchObject({ status: "partial", applied: ["title"], remaining: ["done"] });
    if (status === "pending") expect(partial).toMatchObject({ requestId, waitingFor: "approval" });
    else expect(partial).not.toHaveProperty("requestId");
  },
);

it("keeps person-only faces out of reach even for automation and anyone-chat subjects", () => {
  for (const key of ["run:owner", "trigger:t", "watch:w", "connection:chat", "run:chat"]) {
    const chat = key.endsWith(":chat");
    const kind = key.startsWith("run:") ? "run" : chat ? "connection" : "program";
    const holder: CommandHolder = {
      mode: "full-access",
      scope: chat ? "selected" : null,
      grant: chat ? { scope: "selected", tasks: true, resources: [] } : null,
      anyoneChat: chat,
      execution: { subject: commandSubject(key) } as NonNullable<CommandHolder["execution"]>,
    };
    for (const type of Object.keys(commandTable) as CommandType[]) {
      const row = commandTable[type] as CommandRow;
      const listed = commandListed(type, holder, kind);
      if ((chat && row.family === "automations") || (row.personOnHome && key !== "run:owner"))
        expect(listed, key + " " + type).toBe(false);
      if (
        commandHolds(type, holder) &&
        (row.faces.every((_, index) => row.answersAsk?.faces.includes(index)) ||
          (kind === "connection" && type === "request.respond"))
      ) {
        expect(listed, key + " " + type).toBe(false);
        expect(commandMark(type, holder)?.answer, key + " " + type).toBe(
          type === "request.respond" ? "now or ask" : "ask",
        );
      }
      for (const [index, face] of row.faces.entries()) {
        const mark = commandMark(type, holder, index);
        if (face.personOnly || face.class === "person-view")
          expect(mark, key + " " + type).toBeUndefined();
        if (listed && mark && row.personProposal)
          expect(mark.answer, key + " " + type).toBe("person action");
      }
    }
  }
});

it("explains failed engine sign-ins in opensteer_state(engines) until active or ready", async () => {
  const userId = createId("user");
  const environmentId = createId("environment");
  const harnessId = createId("harnessInstance");
  let catalogStatus: "authentication-required" | "ready" = "authentication-required";
  let active: { methodId: string; expiresAt: string } | null = null;
  const failure = {
    methodId: "muse-login",
    detail: "Provider rejected the sign-in",
    failedAt: "2026-12-24T12:00:00.000Z",
  };
  vi.spyOn(dispatch, "agentCommandScope").mockReturnValue(
    async () =>
      ({
        mode: "full-access",
        scope: null,
        grant: null,
        anyoneChat: false,
      }) as never,
  );
  const tools = new CommandTools({
    database: {} as never,
    registry: {} as never,
    requests: () => undefined,
    secretDigestKey: Buffer.alloc(32),
    reads: () => ({
      harnesses: async () => [
        {
          id: harnessId,
          environmentId,
          driverKind: "muse",
          name: "Muse Code",
          enabled: true,
          config: {},
          reportedSignedOut: false,
        } as never,
      ],
    }),
    administration: {
      service: {
        dependencies: {
          store: {
            listEnvironmentsForUser: async () => [{ id: environmentId, runnerId: "run_1" }],
            listHarnessCatalogs: async () => [
              {
                environmentId,
                harnessInstanceId: harnessId,
                capturedAt: "2026-12-24T12:00:00.000Z",
                catalog: {
                  driverKind: "muse",
                  status: catalogStatus,
                  connections: [],
                  setupMethods: [],
                  models: [],
                },
              },
            ],
          },
          runners: {
            identityForEnvironment: () => undefined,
            isRunnerConnected: () => true,
          },
        },
      },
    } as never,
    authentication: {
      activeMethod: () => active,
      lastFailure: () => failure,
    } as never,
  });
  const caller = { kind: "run", userId } as unknown as AgentCaller;
  const read = () =>
    tools.opensteer_state({
      caller,
      input: { area: "engines" },
      operationKey: "read-engines",
      signal: new AbortController().signal,
    }) as Promise<{ view: { harnesses: Record<string, unknown>[] } }>;

  // Signed-out account with a recent sign-in failure surfaces the reason.
  expect((await read()).view.harnesses[0]).toMatchObject({
    status: "authentication-required",
    signIn: null,
    signInFailure: failure,
  });

  // An active sign-in hides the old failure.
  active = { methodId: "muse-login", expiresAt: "2026-12-24T12:15:00.000Z" };
  expect((await read()).view.harnesses[0]).not.toHaveProperty("signInFailure");

  // Once the account is ready, stale failures are not shown even if active is null.
  active = null;
  catalogStatus = "ready";
  expect((await read()).view.harnesses[0]).not.toHaveProperty("signInFailure");
});
