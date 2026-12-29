import { delay } from "@opensteer/shared/delay";
import {
  commandRequestAnswers,
  createId,
  excludedBrowsers,
  requestHoldLimitMs,
  type Request,
} from "@opensteer/core";
import { RealtimeHub, runAuthorityScope } from "@opensteer/orchestration";
import { commandContinuation } from "../agents/continuation-service.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunCaller } from "./agent-caller.js";
import { RequestHold } from "./request-hold.js";
import { agentRequest } from "./request-result.js";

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
  const threadId = createId("thread");
  const realtime = new RealtimeHub();
  /** A commit that changed these scopes, as the Home's hub hears it. */
  const committed = (...scopes: string[]) => realtime.wake("1", new Set(scopes));
  const hold = new RequestHold({
    store: {
      requests: { holdSnapshot, markToolDelivered, personSteerCount: async () => 0 },
      stopHeldRun,
    },
    continuations: { outcome },
    realtime,
    onStopped,
    onError,
  });
  const input = {
    caller: { claims: { runId: createId("run"), threadId } } as RunCaller,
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
    committed,
    thread: `thread:${threadId}`,
  };
}

afterEach(() => vi.useRealTimers());

describe("Request hold", () => {
  it("shows the chosen browser only within the caller's current grant", async () => {
    const f = fixture();
    const profile = { id: createId("browserProfile"), name: "Travel" };
    const grant = { scope: "everything", [excludedBrowsers]: new Set([profile.id]) } as const;
    const request = {
      ...f.snapshot.request,
      kind: "browser.access",
      status: "fulfilled",
      response: { kind: "external", value: { profile } },
      presentation: {
        kind: "external",
        title: "Browser profile",
        subject: { kind: "browser-site", id: "browser-profile" },
      },
    } as Request;
    expect.soft(agentRequest(request, "full", grant)).not.toHaveProperty("profile");
    expect.soft(agentRequest(request, "full")).toMatchObject({ profile });
    f.snapshot.request = request;
    f.outcome.mockResolvedValue({ request, text: "The person chose Travel " + profile.id });
    const result = await f.hold.wait({
      ...f.input,
      tool: "access_request",
      caller: {
        ...f.input.caller,
        agentConnection: {
          grant,
          agentConnectionId: "mcn_example",
          grantRevision: 1,
          consentVersion: 2,
          accessMode: "full-access",
        },
      } as RunCaller,
    });
    expect.soft(JSON.stringify(result)).not.toContain(profile.id);
    expect.soft(JSON.stringify(result)).not.toContain(profile.name);
    expect(result?.record).toMatchObject({ status: "fulfilled" });
  });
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

  it("leaves allowed files and commands for a new Run instead of delivering it to stale routes", async () => {
    const f = fixture();
    f.snapshot.request = {
      ...f.snapshot.request,
      status: "fulfilled",
      command: {
        type: "access.set",
        command: { change: { kind: "files", deviceId: createId("device"), rule: "allow" } },
        outcome: { status: "done" },
      },
    } as unknown as Request;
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
    f.committed(f.thread);
    await vi.advanceTimersByTimeAsync(500);
    expect(returned).toBe(false);
    f.snapshot.request = { ...f.snapshot.request, status: "declined" } as Request;
    f.committed("requests");
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toMatchObject({
      record: { status: "declined", selectedAuth: "oauth", authNote: "Keep this" },
      text: "Answered declined",
    });
    expect(f.markToolDelivered).toHaveBeenCalledOnce();
  });

  it("reads every 15 seconds while nothing it reads changes, then stops the Run at ten minutes", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const call = f.hold.wait({ ...f.input, limitMs: requestHoldLimitMs });
    void call.catch(() => undefined);
    for (let minute = 0; minute < 10; minute++) {
      await vi.advanceTimersByTimeAsync(59_999);
      // Another task's work or Run's end, a browser tab and the sidebar are no concern of this call.
      f.committed(`thread:${createId("thread")}`, "shell", "tab:one");
      f.committed("authority", runAuthorityScope(createId("run")));
    }
    // Then ten times a second for the last two, while an answer can still be handed over.
    expect(f.holdSnapshot).toHaveBeenCalledTimes(40 + 20);
    expect(f.stopHeldRun).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.holdSnapshot).toHaveBeenCalledTimes(61);
    expect(f.stopHeldRun).toHaveBeenCalledExactlyOnceWith(f.input.caller.claims, "limit");
    await expect(call).rejects.toThrow("stopped");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a change that commits while it reads, and many as one more read", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.holdSnapshot.mockImplementationOnce(async () => {
      const before = { ...f.snapshot };
      f.snapshot.request = { ...f.snapshot.request, status: "declined" } as Request;
      for (let commit = 0; commit < 10; commit++) f.committed("requests", f.thread);
      return before;
    });
    const call = f.hold.wait(f.input);
    await vi.advanceTimersByTimeAsync(500);
    expect(await call).toMatchObject({ record: { status: "declined" } });
    expect(f.holdSnapshot).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finds an answer whose commit told nobody", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const call = f.hold.wait({ ...f.input, limitMs: requestHoldLimitMs });
    void call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(20_000);
    // The database committed and its reply was lost, so the Home published nothing.
    f.snapshot.request = { ...f.snapshot.request, status: "declined" } as Request;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.markToolDelivered).toHaveBeenCalledOnce();
    expect(await call).toMatchObject({ record: { status: "declined" } });
  });

  it.each([
    ["whose commit told nobody", 9_000, false, async () => undefined],
    ["found by a slow read", 9_000, false, () => delay(600)],
    ["after a read that failed", 9_000, false, () => Promise.reject(new Error("lost"))],
    ["told of in the last half second", 450, true, async () => undefined],
  ])("hands over an answer just before the limit: %s", async (_, beforeMs, told, firstRead) => {
    vi.useFakeTimers();
    const f = fixture();
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(f.input.limitMs - beforeMs);
    f.snapshot.request = { ...f.snapshot.request, status: "declined" } as Request;
    f.holdSnapshot.mockImplementationOnce(async () => {
      await firstRead();
      return f.snapshot;
    });
    if (told) f.committed("requests");
    await vi.advanceTimersByTimeAsync(beforeMs);
    expect(f.stopHeldRun).not.toHaveBeenCalled();
    expect(await call).toMatchObject({ record: { status: "declined" } });
  });

  it("reads at most twice a second in a busy task, and an answer after a quiet time at once", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const call = f.hold.wait({ ...f.input, limitMs: requestHoldLimitMs });
    void call.catch(() => undefined);
    for (let commit = 0; commit < 20 * 30; commit++) {
      f.committed(f.thread);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(f.holdSnapshot.mock.calls.length).toBeLessThanOrEqual(61);
    await vi.advanceTimersByTimeAsync(1000);
    f.snapshot.request = { ...f.snapshot.request, status: "declined" } as Request;
    f.committed("requests");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.markToolDelivered).toHaveBeenCalledOnce();
    await call;
  });

  it("stops the Run on time when the read before the deadline failed", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(f.input.limitMs - 600);
    f.holdSnapshot.mockRejectedValue(new Error("connection lost"));
    f.committed(f.thread);
    await vi.advanceTimersByTimeAsync(599);
    expect(f.onError).toHaveBeenCalledOnce();
    expect(f.stopHeldRun).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.stopHeldRun).toHaveBeenCalledExactlyOnceWith(f.input.caller.claims, "limit");
    await expect(call).rejects.toThrow("stopped");
  });

  it("tries a stop that keeps failing twice a second, never faster", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.input.admittedAt -= f.input.limitMs;
    f.stopHeldRun.mockRejectedValue(new Error("connection lost"));
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(f.stopHeldRun).toHaveBeenCalledTimes(20);
    f.controller.abort(new Error("closed"));
    await expect(call).rejects.toThrow("closed");
  });

  it("returns the turn when the Run moves to the background or a voice call", async () => {
    vi.useFakeTimers();
    for (const change of [{ phase: "background" as const }, { voiceSessionId: "call" }]) {
      const f = fixture();
      const call = f.hold.wait(f.input);
      await vi.advanceTimersByTimeAsync(0);
      Object.assign(f.snapshot.run, change);
      f.committed(f.thread);
      await vi.advanceTimersByTimeAsync(500);
      expect(await call).toMatchObject({ record: { status: "pending" } });
      expect(f.stopHeldRun).not.toHaveBeenCalled();
    }
  });

  it("stops listening however the wait ends", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const ended = vi.fn();
    const observe = f.hold.options.realtime.observeScopes;
    vi.spyOn(f.hold.options.realtime, "observeScopes").mockImplementation((scopes, wake) => {
      const stop = observe.call(f.hold.options.realtime, scopes, wake);
      return () => {
        ended();
        return stop();
      };
    });
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    f.controller.abort(new Error("disconnected"));
    await expect(call).rejects.toThrow("disconnected");
    expect(ended).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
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
      f.committed(f.thread);
      await vi.advanceTimersByTimeAsync(500);
      expect(returned).toBe(false);
      // The Run's end releases it, even when that commit told nobody.
      const reads = f.holdSnapshot.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.holdSnapshot).toHaveBeenCalledTimes(reads + 4);
      expect(returned).toBe(false);
      f.snapshot.run.status = "interrupted";
      const ended = expect(call).rejects.toThrow("The Request's execution has ended");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(vi.getTimerCount()).toBe(0);
      await ended;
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

  it("recovers from a failed read by itself, and still returns the answer", async () => {
    vi.useFakeTimers();
    const f = fixture();
    Object.assign(f.snapshot.request, { status: "declined" });
    f.holdSnapshot.mockRejectedValueOnce(new Error("connection lost"));
    const call = f.hold.wait(f.input);
    // No commit says a database answers again.
    await vi.advanceTimersByTimeAsync(500);
    await expect(call).resolves.toMatchObject({ text: expect.any(String) });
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
