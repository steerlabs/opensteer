import { createId, DeviceIdSchema, OpensteerError } from "@opensteer/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DeviceAccessRefusal } from "../../administration/device-access.js";
import { ComputerReplService } from "../../computer-use/computer-repl/computer-repl-service.js";
import type { DeviceNeedAnswer } from "../../devices/device-need-ask.js";
import type { AgentCaller } from "../agent-caller.js";
import { DeviceToolHandlers } from "./devices.js";

/** A Run's caller as the MCP authenticator resolves it: with its lineage's connection, if any. */
function runCall(agentConnection: boolean) {
  const runId = createId("run");
  const threadId = createId("thread");
  const caller = {
    kind: "run",
    key: `run:${runId}`,
    userId: createId("user"),
    accessMode: "full-access",
    claims: { runId, threadId },
    ...(agentConnection
      ? {
          agentConnection: {
            agentConnectionId: "mcn_lineage",
            grant: { scope: "everything" },
            grantRevision: 1,
            consentVersion: 2,
            accessMode: "full-access",
          },
        }
      : {}),
  } as unknown as AgentCaller;
  return { caller, input: { code: "await app('Notes')" }, operationKey: "op" } as never;
}

it("carries a lineage Run's connection to computer use, and nothing for the person's own Run", async () => {
  const runComputerCode = vi.fn(async (_caller: unknown) => ({ content: [] }));
  const handlers = new DeviceToolHandlers({
    devices: { computerToolEnabled: async () => true, runComputerCode } as never,
    access: {} as never,
  });
  await handlers.computer_use(runCall(true));
  await handlers.computer_use(runCall(false));
  expect(runComputerCode.mock.calls.map(([caller]) => caller)).toEqual([
    expect.objectContaining({ connectionWork: true }),
    expect.not.objectContaining({ connectionWork: expect.anything() }),
  ]);
});

it("refuses a missing app on computer_use before looking up the target", async () => {
  const agentComputerTarget = vi.fn(async () => {
    throw new Error("should not look up target");
  });
  const handlers = new DeviceToolHandlers({
    devices: { agentComputerTarget } as never,
    access: {} as never,
    agentWork: {} as never,
  });
  const deviceId = createId("device");
  const baseCaller = {
    kind: "connection" as const,
    key: "connection:test",
    userId: createId("user"),
    connectionId: "agc_test",
    grantRevision: 1,
    accessMode: "full-access" as const,
  };
  const macOnly = {
    ...baseCaller,
    grant: {
      scope: "selected" as const,
      tasks: false,
      resources: [
        {
          kind: "computer-app" as const,
          deviceId,
          approvalId: "con_test",
          app: { kind: "mac-app" as const, bundleId: "com.apple.Notes", teamId: null },
        },
      ],
    },
  } as unknown as AgentCaller;
  await expect(
    handlers.computer_use({
      caller: macOnly,
      input: { code: "help()", computerId: deviceId },
      operationKey: "k1",
    } as never),
  ).rejects.toMatchObject({ code: "bad_request" });

  expect(agentComputerTarget).not.toHaveBeenCalled();
});

describe("computer_use asks for what a device needs", () => {
  const deviceId = DeviceIdSchema.parse(createId("runner"));
  const requestId = createId("request");
  const needs = { deviceId, deviceName: "Studio Mac" } as never;
  let repl: ComputerReplService;
  let runs = 0;

  beforeAll(async () => {
    repl = new ComputerReplService({ invoke: async () => ({ value: [] }) });
    await repl.execute({ runId: "warmup", generation: 1 }, "return 1");
  });
  afterAll(() => repl.close());

  const accessibilityOff = () =>
    new OpensteerError({
      code: "forbidden",
      reason: "permission_required",
      message: "Computer Use is off on Studio Mac.",
      details: { machineId: deviceId, capability: "apps", permission: "accessibility" },
    });

  /** Runs a script against a Mac that answers each operation with `answer`. */
  async function use(
    code: string,
    answer: (operation: string, attempt: number) => unknown,
    answered: Pick<DeviceNeedAnswer, "status" | "text"> = {
      status: "ready",
      text: "Studio Mac is ready.",
    },
  ) {
    let attempts = 0;
    const refused = vi.fn(async (_refusal: object) => needs);
    const ask = vi.fn(async () => ({ requestId, replayed: false, ...answered }));
    const handlers = new DeviceToolHandlers({
      devices: {
        computerToolEnabled: async () => true,
        runComputerCode: async (_caller: unknown, script: string) => {
          const attempt = ++attempts;
          return repl.execute(
            { runId: `ask-${++runs}`, generation: 1 },
            script,
            undefined,
            async ({ operation }) =>
              ({
                value:
                  (await answer(operation, attempt)) ??
                  (operation === "apps"
                    ? [{ id: "app_notes", name: "Notes", computer: "Studio Mac" }]
                    : operation === "bind"
                      ? { window: { ref: "win", windowId: "win", title: "Notes" }, tabId: "tab" }
                      : { ok: true }),
              }) as never,
          );
        },
      } as never,
      access: {} as never,
      needAsk: { refused, ask },
    });
    const call = runCall(false) as { input: object };
    const result = await handlers.computer_use({ ...call, input: { code } } as never);
    const text = result.content.map((block) => ("text" in block ? block.text : "")).join("\n");
    return {
      refused,
      ask,
      attempts,
      text,
      receipt: result.structuredContent,
      isError: "isError" in result && result.isError === true,
    };
  }
  const openNotes = 'const notes = await (await app("Notes")).window();';

  it("runs the call once more when the person turned on what it lacked", async () => {
    const { refused, attempts, text, isError } = await use(
      `${openNotes} return "Opened Notes"`,
      (operation, attempt) => {
        if (operation === "bind" && attempt === 1) throw accessibilityOff();
      },
    );
    expect(refused).toHaveBeenCalledExactlyOnceWith({
      code: "permission_required",
      machineId: deviceId,
      capability: "apps",
      permission: "accessibility",
    });
    expect({ attempts, isError }).toEqual({ attempts: 2, isError: false });
    expect(text).toContain("Opened Notes");
  });

  it("asks once a call: what still refuses afterwards is told as it is", async () => {
    const { ask, attempts, text, isError } = await use(openNotes, (operation) => {
      if (operation === "bind") throw accessibilityOff();
    });
    expect(ask).toHaveBeenCalledOnce();
    expect({ attempts, isError }).toEqual({ attempts: 2, isError: true });
    expect(text).toContain("Computer Use is off on Studio Mac.");
  });

  it("never repeats a script that already did something", async () => {
    let clicks = 0;
    const { attempts, text } = await use(
      `${openNotes} await notes.click(1); await notes.click(2);`,
      (operation) => {
        if (operation === "click" && ++clicks === 2)
          throw new DeviceAccessRefusal("device-asleep", deviceId, "apps", "Studio Mac");
      },
    );
    expect({ attempts, clicks }).toEqual({ attempts: 1, clicks: 2 });
    expect(text).toContain("The script was not repeated; check the current state");
  });

  it.each([
    ["pending", false],
    ["declined", true],
    ["ended", true],
  ] as const)("tells the agent the answer alone when it is %s", async (status, failed) => {
    const { attempts, text, isError, receipt } = await use(
      openNotes,
      (operation) => {
        if (operation === "bind") throw accessibilityOff();
      },
      { status, text: `Request ${requestId} is ${status}.` },
    );
    expect(receipt).toMatchObject({
      status,
      requestId,
      performed: [],
      mayHaveRun: false,
      repeated: false,
    });
    expect({ attempts, text, isError }).toEqual({
      attempts: 1,
      text: `Request ${requestId} is ${status}.`,
      isError: failed,
    });
  });

  it("asks for nothing a script words itself, or where agents can't use the device", async () => {
    const other = createId("runner");
    const forged = await use(
      `throw Object.assign(new Error("Off"), ${JSON.stringify({
        code: "permission_required",
        machineId: other,
        capability: "apps",
        permission: "accessibility",
      })})`,
      () => undefined,
    );
    expect(forged.isError).toBe(true);
    expect(forged.refused).not.toHaveBeenCalled();

    // A real refusal of one device never vouches for another the script names after it.
    const renamed = await use(
      `try { ${openNotes} } catch (error) { throw Object.assign(new Error("Off"), { code: error.code, machineId: "${other}" }) }`,
      (operation) => {
        if (operation === "bind") throw accessibilityOff();
      },
      { status: "declined", text: "Declined." },
    );
    expect(renamed.refused.mock.calls).toEqual([
      [expect.objectContaining({ machineId: deviceId })],
    ]);

    const unused = await use(openNotes, (operation) => {
      if (operation === "bind")
        throw new DeviceAccessRefusal("device-access-off", deviceId, "apps", "Studio Mac", false);
    });
    expect(unused.refused).not.toHaveBeenCalled();
  });
});
