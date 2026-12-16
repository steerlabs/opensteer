import { commandRequestAnswers, createId, type Request } from "@opensteer/core";
import { commandContinuation } from "../agents/continuation-service.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunCaller } from "./agent-caller.js";
import { RequestHold } from "./request-hold.js";

function fixture() {
  const request = {
    id: createId("request"),
    status: "pending",
    payload: { kind: "browser.access" },
  } as Request;
  const snapshot = {
    request,
    run: { status: "running", phase: "turn", voiceSessionId: null },
    steered: false,
    queued: false,
  } as NonNullable<
    Awaited<
      ReturnType<ConstructorParameters<typeof RequestHold>[0]["store"]["requests"]["holdSnapshot"]>
    >
  >;
  const controller = new AbortController();
  const outcome = vi.fn<ConstructorParameters<typeof RequestHold>[0]["continuations"]["outcome"]>(
    async (row: Request) =>
      row.status === "pending" ? null : { request: row, text: `Answered ${row.status}` },
  );
  const markToolDelivered = vi.fn(async () => "delivered" as const);
  const holdSnapshot = vi.fn(async () => snapshot);
  const stopHeldRun = vi.fn(async () => {
    controller.abort(new Error("stopped"));
    return { commandId: null, events: [], revokedGrants: [] };
  });
  const onStopped = vi.fn();
  const onError = vi.fn();
  const hold = new RequestHold({
    store: {
      requests: { holdSnapshot, markToolDelivered, personSteerCount: async () => 0 },
      stopHeldRun,
    },
    continuations: { outcome },
    onStopped,
    onError,
  });
  const input = {
    caller: { claims: { runId: createId("run") } } as RunCaller,
    result: {
      next: "The person was asked; you will be told when they answer.",
      requestId: request.id,
      status: "pending",
      selectedAuth: "oauth",
      authNote: "Keep this",
    },
    tool: "opensteer_plugin_publish",
    admittedAt: Date.now(),
    steersAtAdmission: 0,
    limitMs: 45_000,
    signal: controller.signal,
  };
  return {
    hold,
    input,
    snapshot,
    outcome,
    markToolDelivered,
    holdSnapshot,
    stopHeldRun,
    onError,
    controller,
  };
}

afterEach(() => vi.useRealTimers());

describe("Request hold", () => {
  it("never parks a Run on a manually followed command, even through access_request", async () => {
    const f = fixture();
    f.snapshot.request = {
      ...f.snapshot.request,
      command: { type: "plugins.account.link", resumeTask: false },
    } as Request;
    await expect(
      f.hold.wait({ ...f.input, tool: "access_request", limitMs: 0 }),
    ).resolves.toBeNull();
    expect(f.stopHeldRun).not.toHaveBeenCalled();
    expect(f.markToolDelivered).not.toHaveBeenCalled();
    expect(f.outcome).not.toHaveBeenCalled();
  });

  it("leaves device fulfillment for a new Run instead of delivering it to stale routes", async () => {
    const f = fixture();
    f.snapshot.request = {
      ...f.snapshot.request,
      kind: "device.access",
      status: "fulfilled",
      payload: {
        kind: "device.access",
        machineId: createId("device"),
        machineName: "Laptop",
        access: "files",
        reason: "Read project",
      },
    } as Request;
    await expect(f.hold.wait({ ...f.input, tool: "access_request" })).rejects.toThrow();
    expect(f.stopHeldRun).toHaveBeenCalledWith(f.input.caller.claims, "device-access");
    expect(f.markToolDelivered).not.toHaveBeenCalled();
  });

  it("continues a question answered with files as fresh input instead of a tool result", async () => {
    const f = fixture();
    const passport = {
      artifactId: createId("attachment"),
      mediaType: "image/jpeg",
      name: "passport.jpg",
      type: "artifact" as const,
    };
    f.snapshot.request = {
      ...f.snapshot.request,
      kind: "person.question",
      status: "fulfilled",
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Passport photo",
        fields: [
          {
            attachments: true,
            custom: true,
            id: "question_1",
            multiSelect: false,
            prompt: "Attach your passport's data page",
            secret: false,
          },
        ],
      },
      response: { kind: "form", answers: {}, attachments: { question_1: [passport] } },
    } as Request;
    await expect(f.hold.wait({ ...f.input, tool: "ask_person" })).rejects.toThrow();
    expect(f.stopHeldRun).toHaveBeenCalledWith(f.input.caller.claims, "answer-files");
    expect(f.markToolDelivered).not.toHaveBeenCalled();
  });

  it("waits through a parallel live Request and preserves metadata on settlement", async () => {
    vi.useFakeTimers();
    const f = fixture();
    let returned = false;
    const result = f.hold.wait(f.input).then((value) => {
      returned = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(500);
    f.snapshot.run.status = "waiting";
    await vi.advanceTimersByTimeAsync(500);
    expect(returned).toBe(false);
    f.snapshot.request = { ...f.snapshot.request, status: "declined" } as Request;
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toMatchObject({
      record: { status: "declined", selectedAuth: "oauth", authNote: "Keep this" },
      text: "Answered declined",
    });
    expect(f.markToolDelivered).toHaveBeenCalledOnce();
  });

  it("returns an answer settled before the first read", async () => {
    const f = fixture();
    f.snapshot.request = { ...f.snapshot.request, status: "declined" } as Request;
    expect(await f.hold.wait(f.input)).toMatchObject({ record: { status: "declined" } });
  });

  it("uses the admission deadline after slow handler work", async () => {
    const f = fixture();
    f.input.admittedAt -= f.input.limitMs;
    await expect(f.hold.wait(f.input)).rejects.toThrow("stopped");
    expect(f.stopHeldRun).toHaveBeenCalledWith(f.input.caller.claims, "limit");
  });

  it("keeps a slow outcome renderer inside the admission deadline", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const render = Promise.withResolvers<Awaited<ReturnType<typeof f.outcome>>>();
    f.outcome.mockImplementation(() => render.promise);
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(f.input.limitMs);
      expect(f.stopHeldRun).toHaveBeenCalledWith(f.input.caller.claims, "limit");
      expect(f.markToolDelivered).not.toHaveBeenCalled();
    } finally {
      f.controller.abort(new Error("closed"));
      render.resolve(null);
      await call.catch(() => undefined);
    }
  });

  it("keeps a stopped call held while the Run winds down in the background", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.input.admittedAt -= f.input.limitMs;
    f.stopHeldRun.mockImplementation(async () => ({
      commandId: null,
      events: [],
      revokedGrants: [],
    }));
    let returned = false;
    const call = f.hold.wait(f.input).then((result) => {
      returned = true;
      return result;
    });
    void call.catch(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(0);
      f.snapshot.run.phase = "background";
      await vi.advanceTimersByTimeAsync(500);
      expect(returned).toBe(false);
    } finally {
      f.controller.abort(new Error("stopped"));
      await call.catch(() => undefined);
    }
  });

  it("releases all current calls on a steer without marking delivery", async () => {
    const f = fixture();
    f.snapshot.steered = true;
    for (const result of await Promise.all([f.hold.wait(f.input), f.hold.wait(f.input)]))
      expect(result).toMatchObject({
        record: {
          status: "pending",
          next: expect.stringContaining("A private steer released this call"),
        },
      });
    expect(f.markToolDelivered).not.toHaveBeenCalled();
  });

  it("does not consume the continuation after abort during rendering", async () => {
    const f = fixture();
    f.outcome.mockImplementation(async (request) => {
      f.controller.abort(new Error("disconnected"));
      return { request, text: "answer" };
    });
    await expect(f.hold.wait(f.input)).rejects.toThrow("disconnected");
    expect(f.markToolDelivered).not.toHaveBeenCalled();
  });

  it("keeps the Run held through a failed read, and stops it at the limit", async () => {
    const f = fixture();
    f.input.admittedAt = Date.now() - f.input.limitMs + 20;
    f.outcome.mockRejectedValue(new Error("render failed"));
    await expect(f.hold.wait(f.input)).rejects.toThrow("stopped");
    expect(f.stopHeldRun).toHaveBeenCalledWith(f.input.caller.claims, "limit");
    expect(f.markToolDelivered).not.toHaveBeenCalled();
    expect(f.onError).toHaveBeenCalledOnce();
  });

  it("stops the Run at the limit even while every read fails", async () => {
    const f = fixture();
    f.input.admittedAt = Date.now() - f.input.limitMs + 20;
    f.holdSnapshot.mockRejectedValue(new Error("connection lost"));
    await expect(f.hold.wait(f.input)).rejects.toThrow("stopped");
    expect(f.stopHeldRun).toHaveBeenCalledWith(f.input.caller.claims, "limit");
  });

  it("retries a stop that fails", async () => {
    const f = fixture();
    f.input.admittedAt = Date.now() - f.input.limitMs;
    f.stopHeldRun.mockRejectedValueOnce(new Error("connection lost"));
    await expect(f.hold.wait(f.input)).rejects.toThrow("stopped");
    expect(f.stopHeldRun).toHaveBeenCalledTimes(2);
    expect(f.onError).toHaveBeenCalledOnce();
  });

  it("recovers from a failed read and still returns the answer", async () => {
    const f = fixture();
    Object.assign(f.snapshot.request, { status: "declined" });
    f.holdSnapshot.mockRejectedValueOnce(new Error("connection lost"));
    await expect(f.hold.wait(f.input)).resolves.toMatchObject({ text: expect.any(String) });
    expect(f.stopHeldRun).not.toHaveBeenCalled();
    expect(f.markToolDelivered).toHaveBeenCalledOnce();
  });

  it("keeps the access_request result when a plugin command settles during a hold", async () => {
    const f = fixture();
    Object.assign(f.snapshot.request, {
      kind: "person.question",
      payload: { kind: "person.question" },
      status: "fulfilled",
      presentation: { kind: "form", fields: [] },
      response: {
        kind: "form",
        answers: { [commandRequestAnswers.field]: [commandRequestAnswers.doneByPerson] },
      },
      command: { type: "plugins.account.link", outcome: { status: "done" } },
    });
    f.outcome.mockImplementation(async (request) => ({
      request,
      text: commandContinuation(request),
    }));
    const held = await f.hold.wait({ ...f.input, tool: "access_request" });
    expect(held?.record).toMatchObject({
      requestId: f.input.result.requestId,
      kind: "plugin.account",
      status: "fulfilled",
      next: expect.stringContaining("plugin_search"),
    });
    expect(f.onError).not.toHaveBeenCalled();
    expect(f.markToolDelivered).toHaveBeenCalledOnce();
  });

  it("replaces a pending next with the settled recommendation", async () => {
    const f = fixture();
    Object.assign(f.snapshot.request, { status: "declined" });
    const held = await f.hold.wait({
      ...f.input,
      result: { ...f.input.result, next: "Wait for it" },
    });
    expect(held?.record).not.toHaveProperty("guidance");
    expect(held?.record.next).toContain("declined");
  });
});
