import { createId, DeviceIdSchema, type DevicePermissionsMap } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type { ProgramCaller, RunCaller } from "../mcp/agent-caller.js";
import { DeviceNeedAsk, refusedDeviceNeeds, type DeviceNeeds } from "./device-need-ask.js";

const deviceId = DeviceIdSchema.parse(createId("runner"));
type Refusal = Omit<Parameters<typeof refusedDeviceNeeds>[0], "deviceId" | "deviceName" | "facts">;
const refused = (refusal: Refusal, permissions: DevicePermissionsMap = {}) =>
  refusedDeviceNeeds({
    ...refusal,
    deviceId,
    deviceName: "Studio Mac",
    facts: { permissions },
  });

describe("what a device's refusal asks the person for", () => {
  const asked = (refusal: Omit<Refusal, "code">, permissions: DevicePermissionsMap) =>
    refused({ code: "permission_required", ...refusal }, permissions)?.needs.map((need) =>
      need.kind === "os-permission" ? [need.permission, need.state] : need.kind,
    );

  it("asks for both permissions Computer Use takes, whichever one refused", () => {
    const off = { "screen-recording": "denied", accessibility: "needs_restart" } as const;
    expect(asked({ permission: "screen-recording" }, off)).toEqual([
      ["screen-recording", "denied"],
      ["accessibility", "needs_restart"],
    ]);
    expect(asked({ permission: "accessibility" }, off)).toEqual([
      ["accessibility", "needs_restart"],
      ["screen-recording", "denied"],
    ]);
    expect(refused({ code: "permission_required", permission: "accessibility" }, off)?.title).toBe(
      "Computer Use is off on Studio Mac",
    );
  });

  it("asks for nothing more than the call lacks", () => {
    for (const accessibility of ["granted", "unknown", undefined] as const)
      expect(
        asked(
          { permission: "screen-recording" },
          { "screen-recording": "denied", ...(accessibility ? { accessibility } : {}) },
        ),
      ).toEqual([["screen-recording", "denied"]]);
    expect(
      asked(
        { permission: "full-disk-access" },
        { "full-disk-access": "denied", automation: "denied", calendars: "denied" },
      ),
    ).toEqual([["full-disk-access", "denied"]]);
  });

  it("asks for a plugin's own permission under its name, whatever Opensteer itself has", () => {
    const plugin = { bundleId: "com.opensteer.plugin.apple-calendar", name: "Opensteer Calendar" };
    const needs = (plugins: Record<string, { calendars: "granted" | "denied" }>) =>
      refusedDeviceNeeds({
        code: "permission_required",
        permission: "calendars",
        plugin,
        deviceId,
        deviceName: "Studio Mac",
        facts: { permissions: { calendars: "granted" }, plugins },
      });
    expect(needs({})).toMatchObject({
      title: "Calendar is off on Studio Mac",
      needs: [{ kind: "os-permission", permission: "calendars", plugin, state: "unknown" }],
    });
    expect(needs({ [plugin.bundleId]: { calendars: "granted" } })?.needs).toMatchObject([
      { state: "denied" },
    ]);
  });

  it("believes the refusal over what the Mac said before it", () => {
    expect(asked({ permission: "full-disk-access" }, { "full-disk-access": "granted" })).toEqual([
      ["full-disk-access", "denied"],
    ]);
  });

  it.each([
    [{ code: "device-asleep" }, { kind: "awake" }],
    [{ code: "update_required" }, { kind: "update" }],
  ])("asks for the one thing that answers %o", (refusal, need) => {
    expect(refused(refusal)?.needs).toEqual([expect.objectContaining({ ...need, deviceId })]);
  });

  it("asks for nothing where the person has nothing to turn on", () => {
    // Windows and Linux name no permission: the driver's own sentence is the answer.
    expect(refused({ code: "permission_required" })).toBeNull();
    for (const code of [
      "device-access-off",
      "device-offline",
      "device-stopped",
      "unavailable",
      "failed",
    ])
      expect(refused({ code, permission: "accessibility" })).toBeNull();
  });
});

describe("how a call asks", () => {
  const requestId = createId("request");
  const needs = refused({ code: "device-asleep" }) as DeviceNeeds;
  const ids = { userId: createId("user"), threadId: createId("thread"), runId: createId("run") };
  const run = {
    kind: "run",
    key: `run:${ids.runId}`,
    userId: ids.userId,
    claims: { runId: ids.runId, threadId: ids.threadId },
  } as unknown as RunCaller;
  const automation = {
    kind: "program",
    key: "trigger:1",
    userId: ids.userId,
    anchor: { id: ids.threadId },
    program: { kind: "trigger", occurrenceId: "occ_1" },
  } as unknown as ProgramCaller;

  function needAsk(wait: () => Promise<{ record: Record<string, unknown>; text?: string } | null>) {
    const createDeviceNeedsRequest = vi.fn(async (_input: object) => ({
      replayed: false,
      request: { id: requestId, status: "pending" },
    }));
    const hold = { admit: vi.fn(async () => 0), wait: vi.fn(wait) };
    const asks = new DeviceNeedAsk({
      database: {} as never,
      requests: { createDeviceNeedsRequest } as never,
      hold,
    });
    const ask = (caller: RunCaller | ProgramCaller, call: { hold?: boolean } = {}) =>
      asks.ask(caller, needs, { tool: "computer_use", operationKey: "use-notes", ...call });
    return { ask, hold, createDeviceNeedsRequest };
  }

  it("answers an automation at once, in the task the person reads it in", async () => {
    const { ask, hold, createDeviceNeedsRequest } = needAsk(async () => null);
    expect(await ask(automation)).toMatchObject({
      status: "pending",
      text: expect.stringContaining("The person was asked in this task"),
    });
    expect(hold.wait).not.toHaveBeenCalled();
    expect(createDeviceNeedsRequest.mock.calls[0]![0]).toMatchObject({
      originatingOccurrenceId: "occ_1",
      originatingThreadId: ids.threadId,
    });
  });

  it("does not hold a Run that asked not to wait", async () => {
    const { ask, hold } = needAsk(async () => null);
    expect(await ask(run, { hold: false })).toMatchObject({ status: "pending" });
    expect(hold.wait).not.toHaveBeenCalled();
  });

  it("tells a Run released before the answer that the Request is still open", async () => {
    const { ask } = needAsk(async () => ({
      record: { status: "pending", next: "The Request is still open." },
    }));
    expect(await ask(run)).toEqual({
      requestId,
      replayed: false,
      status: "pending",
      text: `Waiting for Studio Mac. The person was asked in this task (Request ${requestId}). The Request is still open.`,
    });
  });

  it.each(["cancelled", "expired"])("ends with a Request that was %s", async (status) => {
    const { ask } = needAsk(async () => ({ record: { status } }));
    expect(await ask(run)).toMatchObject({
      status: "ended",
      text: expect.stringContaining("Continue without it."),
    });
  });
});
