import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { createId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { runnerEnrollmentIssuance } from "../agents/runner-authenticator.js";
import { managedWorkspaceComputer, managedWorkspaceWake } from "./managed-workspace.js";

const authority = {
  canonicalOrigin: "https://home.example.test",
  deploymentId: createId("deployment"),
  hostKeyFingerprint: "sha256:" + "a".repeat(43),
};
const options = {
  accountOrigin: new URL("https://account.example.test"),
  cloudComputerId: "cc_0192f4a1-1111-4000-8000-000000000001",
  generation: 7,
  authority,
  oidc: { clientId: "test", clientSecret: "fixture" },
};

const environmentId = createId("environment");
const run = { id: createId("command"), environmentId, type: "run.execute" } as const;
const script = { id: createId("command"), environmentId, type: "trigger.execute" } as const;
const requestId = randomUUID();

function scenario() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const signal = new AbortController();
  const enrollment = vi.fn(
    async (): Promise<string | undefined> => "managed-workspace-" + requestId,
  );
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }));
  const reread = vi.fn();
  const disconnected = vi.fn((_id: typeof environmentId) => true);
  const wake = managedWorkspaceWake({ ...options, enrollment, fetch, reread, disconnected });
  return { wake, signal, fetch, reread, enrollment, disconnected };
}

afterEach(() => vi.useRealTimers());

function linkedComputer(main = false) {
  const owner = createId("user");
  const idempotencyKey = "managed-workspace-" + requestId;
  const fingerprint = (lifetimeSeconds: number) =>
    runnerEnrollmentIssuance({
      allowedModules: ["agents", "shell"],
      createdBy: owner,
      idempotencyKey,
      lifetimeSeconds,
      ...(main
        ? { name: "Main computer", purpose: "initial-main" as const, runnerKind: "main" as const }
        : { name: "Linux workspace", purpose: "standard" as const, runnerKind: "local" as const }),
    }).requestFingerprint;
  // A local enrollment can choose the same key and name. The Host, not the
  // client, fixes its lifetime and signs a different issuance transcript.
  const row = {
    admitted: true,
    agentsOff: false,
    environmentId,
    idempotencyKey,
    requestFingerprint: fingerprint(600),
    runnerId: createId("runner"),
  };
  const database = new Kysely<DatabaseSchema>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [
      {
        transformQuery: ({ node }) => node,
        transformResult: async () => ({ rows: [row] }),
      },
    ],
  });
  const { fetch, reread, signal } = scenario();
  const computer = managedWorkspaceComputer({
    ...options,
    ...(main ? { mainEnvironment: environmentId } : {}),
    database,
    fetch,
    reread,
    runners: {
      isAttached: () => false,
      areAgentsStopped: () => false,
      agentsStoppedSince: () => null,
      isRunnerConnected: () => false,
    },
  });
  return { computer, database, fetch, reread, signal, owner, row, fingerprint };
}

it("only offers the approved enrollment and sends a single wake on the owner's request", async () => {
  const { computer, database, fetch, reread, signal, owner, row, fingerprint } = linkedComputer();
  expect(computer.taskMain).toBeUndefined();
  const request = () => computer.request(owner, environmentId, signal.signal);
  expect(await computer.identify(database, owner)).toBeUndefined();
  await expect(request()).rejects.toMatchObject({ code: "conflict" });
  row.requestFingerprint = fingerprint(300);
  expect(await computer.identify(database, owner)).toEqual({ environmentId, canWake: true });
  row.agentsOff = true;
  expect(await computer.identify(database, owner)).toEqual({ environmentId, canWake: false });
  await expect(request()).rejects.toMatchObject({ code: "conflict" });
  row.agentsOff = false;
  row.admitted = false;
  await expect(request()).rejects.toMatchObject({ code: "conflict" });
  row.admitted = true;
  expect(fetch).not.toHaveBeenCalled();

  fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(request()).rejects.toMatchObject({
    code: "conflict",
    reason: "workspace-stopped",
    retryable: false,
  });
  fetch.mockRejectedValueOnce(new Error("private transport failure"));
  await expect(request()).rejects.toMatchObject({
    code: "runner_offline",
    message: expect.not.stringContaining("private transport failure"),
    retryable: false,
  });
  await request();
  signal.abort();
  await expect(request()).rejects.toMatchObject({ code: "runner_offline" });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(reread).not.toHaveBeenCalled();
});

it("coalesces only task wakes of the same main and respects Account's cooldown", async () => {
  const { computer, fetch, reread, signal, owner, row, fingerprint } = linkedComputer(true);
  const identify = () => computer.taskMain!.identify(owner);
  expect(await identify()).toBeUndefined();
  row.requestFingerprint = fingerprint(300);
  const target = (await identify())!;
  expect(target.canWake).toBe(true);
  const answer = Promise.withResolvers<Response>();
  fetch.mockReturnValueOnce(answer.promise);
  const wake = () => target.request(signal.signal);
  const calls = Promise.all([wake(), wake(), wake()]);
  await setImmediate();
  expect(fetch).toHaveBeenCalledOnce();
  answer.resolve(new Response(null, { status: 204 }));
  await calls;
  await wake();
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30_000);
  fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(wake()).rejects.toMatchObject({ retryable: true });
  await vi.advanceTimersByTimeAsync(59_999);
  await expect(wake()).rejects.toMatchObject({ retryable: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(wake()).rejects.toMatchObject({ reason: "workspace-stopped", retryable: false });
  await expect(wake()).rejects.toMatchObject({ reason: "workspace-stopped", retryable: false });
  expect(fetch).toHaveBeenCalledTimes(3);
  // A manual owner request has its own semantics.
  await computer.request(owner, environmentId, signal.signal);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(reread).not.toHaveBeenCalled();
});

it("checks the main again before posting and after wake, including Agents and cancellation", async () => {
  const { computer, fetch, signal, owner, row, fingerprint } = linkedComputer(true);
  row.requestFingerprint = fingerprint(300);
  const target = (await computer.taskMain!.identify(owner))!;
  expect(await target.current()).toBe(true);
  row.agentsOff = true;
  expect(await target.current()).toBe(false);
  await expect(target.request(signal.signal)).rejects.toMatchObject({ code: "conflict" });
  row.agentsOff = false;
  const runnerId = row.runnerId;
  row.runnerId = createId("runner");
  expect(await target.current()).toBe(false);
  await expect(target.request(signal.signal)).rejects.toMatchObject({ code: "conflict" });
  row.runnerId = runnerId;
  const pending = target.request(signal.signal);
  signal.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).not.toHaveBeenCalled();
});

it("only wakes a matching approved watch and respects a manual stop or canceled retry", async () => {
  const { computer, fetch, signal, owner, row, fingerprint } = linkedComputer();
  const readOwner = vi.fn(async () => owner);
  const wake = () => computer.wakeWatch(environmentId, signal.signal, readOwner);
  expect(await wake()).toBeUndefined();
  row.requestFingerprint = fingerprint(300);
  await computer.wakeWatch(createId("environment"), signal.signal, readOwner);
  row.agentsOff = true;
  expect(await wake()).toBeUndefined();
  row.agentsOff = false;
  await computer.wakeWatch(environmentId, signal.signal, async () => undefined);
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  expect(await wake()).toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect(await wake()).toBe(60_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await wake()).toBe(59_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(59_000);
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await wake()).toBe(30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  row.admitted = false;
  expect(await wake()).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(3);
  row.admitted = true;
  expect(await wake()).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
    authority,
    generation: options.generation,
    requestId,
  });
  signal.abort();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await wake()).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("checks all disconnected destinations in one read and only signals the managed enrollment", async () => {
  const { wake, signal, fetch, reread, enrollment, disconnected } = scenario();
  const other = { ...run, id: createId("command"), environmentId: createId("environment") };
  const attached = { ...run, environmentId: createId("environment") };
  disconnected.mockImplementation((id) => id !== attached.environmentId);
  wake(
    [
      other,
      run,
      script,
      attached,
      { ...run, environmentId: null },
      { ...run, type: "run.interrupt" },
    ],
    signal.signal,
  );
  await setImmediate();
  expect(enrollment).toHaveBeenCalledExactlyOnceWith([other.id, run.id, script.id]);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [target, init] = fetch.mock.calls[0]!;
  expect(String(target)).toBe(
    options.accountOrigin.origin +
      "/v1/cloud-computers/" +
      options.cloudComputerId +
      "/workspace/wake",
  );
  expect(init).toMatchObject({ method: "POST", redirect: "manual" });
  expect(new Headers(init?.headers).get("authorization")).toBe(
    "Basic " + Buffer.from("test:fixture").toString("base64"),
  );
  expect(JSON.parse(String(init?.body))).toEqual({ generation: 7, authority, requestId });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(reread).not.toHaveBeenCalled();
});

it("ignores connected or paused devices, missing targets and control commands", async () => {
  const { wake, signal, fetch, enrollment, disconnected } = scenario();
  disconnected.mockImplementation((id) => id !== environmentId);
  wake(
    [
      run,
      script,
      { ...run, environmentId: createId("environment"), type: "run.interrupt" },
      { ...run, environmentId: null },
    ],
    signal.signal,
  );
  await setImmediate();
  expect(enrollment).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([undefined, "bootstrap-main", "managed-workspace-bad", randomUUID()])(
  "ignores absent or unrelated enrollment %s",
  async (key) => {
    const { wake, signal, fetch, reread, enrollment } = scenario();
    enrollment.mockResolvedValueOnce(key);
    wake([script], signal.signal);
    await setImmediate();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(reread).not.toHaveBeenCalled();
  },
);

it("does not hold back a wake behind queued work that may not wake the computer", async () => {
  const { wake, signal, fetch, reread, enrollment } = scenario();
  // The Home's housekeeping alone: looked at, and no wake asked for.
  enrollment.mockResolvedValueOnce(undefined);
  wake([script], signal.signal);
  await setImmediate();
  expect(fetch).not.toHaveBeenCalled();
  // A task a second later wakes the computer at once.
  await vi.advanceTimersByTimeAsync(1_000);
  wake([script, run], signal.signal);
  await setImmediate();
  expect(fetch).toHaveBeenCalledOnce();
  expect(reread).not.toHaveBeenCalled();
});

it("reads the queue again at once for a task queued while housekeeping was looked at", async () => {
  const { wake, signal, fetch, reread, enrollment } = scenario();
  const lookup = Promise.withResolvers<string | undefined>();
  enrollment.mockImplementationOnce(() => lookup.promise);
  wake([script], signal.signal);
  wake([script, run], signal.signal);
  lookup.resolve(undefined);
  await setImmediate();
  expect(reread).toHaveBeenCalledOnce();
  wake([script, run], signal.signal);
  await setImmediate();
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(reread).toHaveBeenCalledOnce();
});

it.each(["lookup", "transport", 408, 503, 429] as const)(
  "rereads the queue after %s failure without replaying a wake",
  async (failure) => {
    const { wake, signal, fetch, reread, enrollment } = scenario();
    if (failure === "lookup") enrollment.mockRejectedValueOnce(new Error("DB offline"));
    else if (failure === "transport") fetch.mockRejectedValueOnce(new Error("Account offline"));
    else fetch.mockResolvedValueOnce(new Response(null, { status: failure }));
    wake([script], signal.signal);
    await setImmediate();
    await vi.advanceTimersByTimeAsync((failure === 429 ? 60_000 : 30_000) - 1);
    expect(reread).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(failure === "lookup" ? 0 : 1);
    wake([script], signal.signal);
    await setImmediate();
    expect(fetch).toHaveBeenCalledTimes(failure === "lookup" ? 1 : 2);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(reread).toHaveBeenCalledTimes(1);
  },
);

it("cancels an in-flight lookup if the queue clears, including its scheduled retry", async () => {
  const { wake, signal, fetch, reread, enrollment } = scenario();
  const blocked = Promise.withResolvers<string>();
  enrollment.mockImplementationOnce(() => blocked.promise);
  for (let i = 0; i < 50; i++) wake([run], signal.signal);
  expect(enrollment).toHaveBeenCalledTimes(1);
  wake([], signal.signal);
  blocked.resolve("managed-workspace-" + requestId);
  await setImmediate();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).not.toHaveBeenCalled();
  expect(reread).not.toHaveBeenCalled();
});

it("coalesces demand and drops retry timers when the Host stops", async () => {
  const { wake, signal, fetch, reread } = scenario();
  fetch.mockRejectedValue(new Error("Offline"));
  for (let i = 0; i < 20; i++) wake([run], signal.signal);
  await setImmediate();
  expect(fetch).toHaveBeenCalledTimes(1);
  signal.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reread).not.toHaveBeenCalled();
});

it.each([403, 409])("does not retry a definitive denial (%s)", async (status) => {
  const { wake, signal, fetch, reread } = scenario();
  fetch.mockResolvedValueOnce(new Response(null, { status }));
  wake([run], signal.signal);
  await setImmediate();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(reread).not.toHaveBeenCalled();
});
