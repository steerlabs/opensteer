import { AppIdSchema, createId, type App } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { appToolHandlers } from "./apps.js";
import type { ToolCall } from "./types.js";
import type { CommandTools } from "./commands.js";

describe("legacy app lifecycle commands", () => {
  const app: App = {
    appId: AppIdSchema.parse("app_0812d17c-3567-474a-9cb7-4dbc33d96acf"),
    name: "Fixture",
    kind: "server",
    state: "stopped",
    taskId: null,
    computerId: createId("runner"),
    version: 1,
    server: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  const call = {
    input: { appId: app.appId },
    caller: { kind: "connection" },
    operationKey: "legacy-lifecycle",
  } as ToolCall<"app_stop">;
  const requestId = createId("request");
  const fixture = (answer: Awaited<ReturnType<CommandTools["opensteer_command"]>>) => {
    const list = vi.fn(async () => [app]);
    const stop = vi.fn();
    const tools = appToolHandlers(
      { list, publish: vi.fn(), start: vi.fn(), stop, delete: vi.fn() },
      { opensteer_command: vi.fn(async () => answer) },
    );
    return { list, stop, tools };
  };

  it("reads an app through the caller's scope when a completed proposal has a type-only receipt", async () => {
    const { tools, list, stop } = fixture({
      status: "answered",
      requestId,
      outcome: { status: "done", result: { type: "app.stop" } },
    });
    await expect(tools.app_stop(call)).resolves.toEqual({ app });
    expect(list).toHaveBeenCalledWith({ kind: "connection", caller: call.caller }, undefined, call);
    expect(stop).not.toHaveBeenCalled();
  });

  it("reports a decline and a confirmed failure as settled outcomes", async () => {
    const declined = fixture({ status: "declined", requestId });
    await expect(declined.tools.app_stop(call)).rejects.toMatchObject({ reason: "declined" });
    const failed = fixture({
      status: "answered",
      requestId,
      outcome: { status: "failed", code: "conflict", message: "Stop failed" },
    });
    await expect(failed.tools.app_stop(call)).rejects.toMatchObject({
      reason: "failed",
      message: "Stop failed",
    });
  });
});
