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
import { workspaceStartsAnewHeader } from "@opensteer/control-plane-protocol";
import { workspaceReturnLabel } from "@opensteer/protocol";
import { runnerEnrollmentIssuance } from "../agents/runner-authenticator.js";
import { normalizeHostError } from "../server/http-errors.js";
import { returnHint } from "../threads/thread-service.js";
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
const workspace = {
  idempotencyKey: "managed-workspace-" + requestId,
  runnerId: createId("runner"),
  generation: 7,
};

function scenario() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const signal = new AbortController();
  const enrollment = vi.fn(async (): Promise<typeof workspace | undefined> => workspace);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }));
  const reread = vi.fn();
  const disconnected = vi.fn((_id: typeof environmentId) => true);
  const wake = managedWorkspaceWake({ ...options, enrollment, fetch, reread, disconnected });
  return { wake, signal, fetch, reread, enrollment, disconnected };
}

afterEach(() => vi.useRealTimers());

function linkedComputer() {
  const owner = createId("user");
  const idempotencyKey = "managed-workspace-" + requestId;
  const fingerprint = (lifetimeSeconds: number) =>
    runnerEnrollmentIssuance({
      allowedModules: ["agents", "shell"],
      createdBy: owner,
      idempotencyKey,
      lifetimeSeconds,
      name: "Linux workspace",
      purpose: "standard",
      runnerKind: "local",
    }).requestFingerprint;
  // A local enrollment can choose the same key and name. The Host, not the
  // client, fixes its lifetime and signs a different issuance transcript.
  const row = {
    admitted: true,
    connectionGeneration: "7",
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
  const attached = vi.fn(() => false);
  const mayWake = vi.fn(() => true);
  const refused = vi.fn();
  const startsAnew = vi.fn();
  const changed = vi.fn();
  const computer = managedWorkspaceComputer({
    changed,
    ...options,
    database,
    fetch,
    reread,
    mayWake,
    refused,
    startsAnew,
    waking: (anew) =>
      computer.waking(
        { runnerId: row.runnerId, connectionGeneration: Number(row.connectionGeneration) },
        anew,
      ),
    runners: {
      isAttached: attached,
      areAgentsStopped: () => false,
      agentsStoppedSince: () => null,
      isRunnerConnected: () => false,
    },
  });
  return {
    attached,
    changed,
    computer,
    database,
    fetch,
    mayWake,
    refused,
    startsAnew,
    reread,
    signal,
    owner,
    row,
    fingerprint,
  };
}

it.each([
  ["running", false, "restarting"],
  ["starting", false, "restarting"],
  ["running", true, "updating"],
  ["stopped", false, undefined],
  [null, false, undefined],
] as const)(
  "checks a planned stop against Account once, never waking it (%s, updating %s)",
  async (power, updating, expected) => {
    const { computer, database, fetch, owner, row, fingerprint, changed } = linkedComputer();
    row.requestFingerprint = fingerprint(300);
    const read = () => computer.identify(database, owner);
    expect((await read())?.workspaceReturn).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    computer.stopping({ runnerId: row.runnerId, connectionGeneration: 7 }, updating);
    fetch.mockImplementationOnce(async () => {
      if (!power) throw new Error("Account unreachable");
      return new Response(null, { status: 204, headers: { "x-opensteer-workspace-power": power } });
    });
    expect((await read())?.workspaceReturn?.reason).toBe("checking");
    await setImmediate();
    expect((await read())?.workspaceReturn?.reason).toBe(expected);
    expect(String(fetch.mock.calls[0]?.[0])).toMatch(/\/workspace\/status$/u);
    expect(changed).toHaveBeenCalledOnce();
    if (expected) {
      expect((await read())?.workspaceReturn).toMatchObject({
        quiet: true,
        expectedAt: new Date(Date.now() + 120_000).toISOString(),
        expiresAt: new Date(Date.now() + 240_000).toISOString(),
      });
    }
    await vi.advanceTimersByTimeAsync(125_000);
    expect((await read())?.workspaceReturn?.quiet).toBeUndefined();
    expect((await read())?.workspaceReturn?.reason).toBe(expected);
    row.connectionGeneration = "8";
    expect((await read())?.workspaceReturn).toBeUndefined();
    row.connectionGeneration = "7";
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await read())?.workspaceReturn).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    if (expected) expect(changed).toHaveBeenCalledTimes(3);
  },
);

it("reads a traffic rest for the displayed computer without a wake, and releases it at reset", async () => {
  const { computer, database, owner, row, fingerprint, fetch, changed } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const until = new Date(Date.now() + 60_000).toISOString();
  const headers = { "x-opensteer-workspace-traffic-rest-until": until };
  fetch.mockResolvedValueOnce(new Response(null, { status: 204, headers }));
  const read = () => computer.identify(database, owner, true);
  await read();
  await setImmediate();
  expect(await read()).toMatchObject({ environmentId, trafficRestUntil: until });
  expect(String(fetch.mock.calls[0]?.[0])).toMatch(/\/workspace\/status$/u);
  expect(fetch).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(changed).toHaveBeenCalledTimes(2);
  expect((await read())?.trafficRestUntil).toBeNull();
  await setImmediate();
  expect((await read())?.trafficRestUntil).toBeUndefined();
  computer.close();
});

it("ignores a late traffic rest from a previous connection and does not wake an older Account", async () => {
  const { computer, database, owner, row, fingerprint, fetch } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const late = Promise.withResolvers<Response>();
  fetch
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  const read = () => computer.identify(database, owner, true);
  expect((await read())?.trafficRestUntil).toBeNull();
  row.connectionGeneration = "8";
  computer.attached({ runnerId: row.runnerId, connectionGeneration: 8 });
  await read();
  late.resolve(
    new Response(null, {
      status: 204,
      headers: {
        "x-opensteer-workspace-traffic-rest-until": new Date(Date.now() + 60_000).toISOString(),
      },
    }),
  );
  await setImmediate();
  expect(await read()).toEqual({ environmentId, canWake: true });
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    expect.stringMatching(/\/workspace\/status$/u),
    expect.stringMatching(/\/workspace\/status$/u),
  ]);
  computer.close();
});

it("passes a confirmed traffic deadline with a wake refusal, never inferring it from the notice", async () => {
  const { computer, database, owner, row, fingerprint, fetch, signal } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const until = new Date(Date.now() + 60_000).toISOString();
  const message = "The computer needs to rest.";
  for (const deadline of ["tomorrow", new Date(0).toISOString(), until]) {
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { code: "unavailable", message } },
        {
          status: 503,
          headers: { "x-opensteer-workspace-traffic-rest-until": deadline },
        },
      ),
    );
    const reply = await computer
      .request(owner, environmentId, signal.signal)
      .catch(normalizeHostError);
    expect(reply?.error).toMatchObject({
      code: "runner_offline",
      reason: "workspace-wake-notice",
      message,
    });
    expect(reply?.error.trafficRestUntil).toBe(deadline === until ? until : undefined);
  }
  expect((await computer.identify(database, owner))?.trafficRestUntil).toBe(until);
  computer.attached({ runnerId: row.runnerId, connectionGeneration: 8 });
  expect((await computer.identify(database, owner))?.trafficRestUntil).toBeUndefined();
  computer.close();
});

function trafficRest(until: string) {
  return Response.json(
    { error: { code: "unavailable", message: "The computer needs to rest." } },
    { status: 503, headers: { "x-opensteer-workspace-traffic-rest-until": until } },
  );
}

it.each(["queue", "watch"])(
  "replaces an accepted wake with a confirmed traffic rest on the next %s retry",
  async (source) => {
    const { computer, database, owner, row, fingerprint, fetch, signal, reread, changed, refused } =
      linkedComputer();
    row.requestFingerprint = fingerprint(300);
    const read = () => computer.identify(database, owner, true);
    const watch = () => computer.wakeWatch(environmentId, signal.signal, async () => owner);
    const pending = () => computer.onPending([run], signal.signal);
    reread.mockImplementation(pending);
    if (source === "queue") pending();
    else expect(await watch()).toBe(30_000);
    await setImmediate();
    const wake = (await read())?.workspaceReturn;
    expect(wake?.reason).toBe("waking");
    await vi.advanceTimersByTimeAsync(5_000);
    changed.mockClear();

    const until = new Date(Date.now() + 120_000).toISOString();
    fetch.mockResolvedValueOnce(trafficRest(until));
    await vi.advanceTimersByTimeAsync(25_000);
    if (source === "watch") expect(await watch()).toBe(30_000);
    await setImmediate();
    expect(await read()).toEqual({ environmentId, canWake: true, trafficRestUntil: until });
    expect(await computer.workspaceFor(owner)).toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
    expect(refused).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30_000);
    if (source === "watch") expect(await watch()).toBe(30_000);
    await setImmediate();
    expect((await read())?.workspaceReturn).toMatchObject({
      reason: "waking",
      expiresAt: wake?.expiresAt,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    signal.abort();
    computer.close();
  },
);

it("ignores a queued traffic reply after a newer connection starts waking", async () => {
  const { computer, database, owner, row, fingerprint, fetch, signal, changed } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  computer.waking({ runnerId: row.runnerId, connectionGeneration: 7 }, false);
  const late = Promise.withResolvers<Response>();
  fetch.mockReturnValueOnce(late.promise);
  computer.onPending([run], signal.signal);
  await setImmediate();
  expect(fetch).toHaveBeenCalledOnce();
  row.connectionGeneration = "8";
  const next = { runnerId: row.runnerId, connectionGeneration: 8 };
  computer.attached(next);
  computer.waking(next, false);
  late.resolve(trafficRest(new Date(Date.now() + 60_000).toISOString()));
  await setImmediate();
  expect(changed).not.toHaveBeenCalled();
  expect((await computer.identify(database, owner, true))?.workspaceReturn?.reason).toBe("waking");
  signal.abort();
  computer.close();
});

it("measures the wake from the first acceptance, including a later cold start", async () => {
  const { computer, database, owner, row, fingerprint, fetch } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const read = async () => (await computer.identify(database, owner))?.workspaceReturn;
  const connection = { runnerId: row.runnerId, connectionGeneration: 7 };
  computer.waking(connection, false);
  const wake = await read();
  expect(wake).toMatchObject({
    quiet: true,
    reason: "waking",
    expectedAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect((await read())?.quiet).toBeUndefined();
  computer.waking(connection, true);
  expect(await read()).toMatchObject({ reason: "starting", expiresAt: wake?.expiresAt });
  await vi.advanceTimersByTimeAsync(355_000);
  computer.waking(connection, true);
  expect(await read()).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it("says of a wake that takes long that it goes on, for as long as one can take", async () => {
  const { changed, computer, database, owner, row, fingerprint } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const told = async () => {
    const notice = (await computer.identify(database, owner))?.workspaceReturn;
    return notice && { hint: returnHint(notice), label: workspaceReturnLabel(notice) };
  };
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  computer.waking({ runnerId: row.runnerId, connectionGeneration: 7 }, false);
  const [soon, latest] = [at(60_000), at(360_000)];
  await vi.advanceTimersByTimeAsync(44_000);
  expect(await told()).toEqual({
    hint: `Waking, usually under a minute. Expected back around ${soon}.`,
    label: "Waking, usually under a minute",
  });
  // Every page hears of it when that minute is over, and reads what is true then.
  changed.mockClear();
  await vi.advanceTimersByTimeAsync(16_000);
  expect(changed).toHaveBeenCalledOnce();
  const late = {
    hint: `Still waking, can take 5 min. Expected back around ${latest}.`,
    label: "Still waking, can take 5 min",
  };
  expect(await told()).toEqual(late);
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(await told()).toEqual(late);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await told()).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(2);
});

it("hides a slow wake estimate on an Account notice without extending its deadline", async () => {
  const { computer, database, owner, row, fingerprint, signal, fetch, changed, refused } =
    linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const read = async () => (await computer.identify(database, owner))?.workspaceReturn;
  const connection = { runnerId: row.runnerId, connectionGeneration: 7 };
  computer.waking(connection, false);
  const expiresAt = (await read())?.expiresAt;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(workspaceReturnLabel((await read())!)).toBe("Still waking, can take 5 min");
  changed.mockClear();
  const message = "This computer rests until 2027-01-08 00:00 UTC.";
  fetch.mockResolvedValueOnce(
    Response.json({ error: { code: "unavailable", message } }, { status: 503 }),
  );
  await expect(computer.request(owner, environmentId, signal.signal)).rejects.toMatchObject({
    reason: "workspace-wake-notice",
    message,
  });
  expect(changed).toHaveBeenCalledOnce();
  expect(await read()).toBeUndefined();
  expect(refused).not.toHaveBeenCalled();
  computer.waking(connection, false);
  expect(await read()).toMatchObject({ reason: "waking", expiresAt });
});

it("a refused wake clears the expected return of a machine manually stopped in the meantime", async () => {
  const { computer, database, owner, row, fingerprint, signal, fetch } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  computer.waking({ runnerId: row.runnerId, connectionGeneration: 7 }, false);
  fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(computer.request(owner, environmentId, signal.signal)).rejects.toThrow();
  expect((await computer.identify(database, owner))?.workspaceReturn).toBeUndefined();
});

it("passes the Account’s wake notice to the person and keeps waiting work eligible", async () => {
  const { computer, row, owner, fingerprint, signal, fetch, refused } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const message = "This computer rests until 2027-01-08 00:00 UTC.";
  const reply = () => Response.json({ error: { code: "unavailable", message } }, { status: 503 });
  fetch.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply());
  await expect(computer.request(owner, environmentId, signal.signal)).rejects.toMatchObject({
    code: "runner_offline",
    reason: "workspace-wake-notice",
    message,
  });
  expect(await computer.wakeWatch(environmentId, signal.signal, async () => owner)).toBe(30_000);
  expect(refused).not.toHaveBeenCalled();
});

it("keeps the generic wake response for an unreadable or unrelated reply", async () => {
  const { computer, row, owner, fingerprint, signal, fetch } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  for (const response of [
    new Response("Gateway unavailable", { status: 503 }),
    Response.json({ error: { code: "conflict", message: "Other failure." } }, { status: 503 }),
    Response.json({ error: { code: "unavailable", message: "Other failure." } }, { status: 500 }),
    Response.json({ error: { code: "unavailable", message: "x".repeat(1025) } }, { status: 503 }),
  ]) {
    fetch.mockResolvedValueOnce(response);
    await expect(computer.request(owner, environmentId, signal.signal)).rejects.toMatchObject({
      code: "runner_offline",
      reason: undefined,
      message: expect.stringContaining("Couldn’t confirm a wake request"),
    });
  }
});

it("only offers the approved enrollment and sends a single wake on the owner's request", async () => {
  const { computer, database, fetch, refused, reread, signal, owner, row, fingerprint } =
    linkedComputer();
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
  expect(refused).toHaveBeenCalledOnce();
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
  expect(refused).toHaveBeenCalledOnce();
  expect(reread).not.toHaveBeenCalled();
});

it("starts no computer that the company would turn away, whoever asks", async () => {
  const { computer, database, fetch, mayWake, signal, owner, row, fingerprint } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  mayWake.mockReturnValue(false);
  expect(await computer.identify(database, owner)).toEqual({ environmentId, canWake: false });
  await expect(computer.request(owner, environmentId, signal.signal)).rejects.toMatchObject({
    code: "conflict",
  });
  await computer.wakeWatch(environmentId, signal.signal, async () => owner);
  computer.onPending([run], signal.signal);
  await setImmediate();
  await vi.advanceTimersByTimeAsync(90_000);
  expect(fetch).not.toHaveBeenCalled();
  // The limit went.
  mayWake.mockReturnValue(true);
  await computer.request(owner, environmentId, signal.signal);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("only wakes a matching approved watch and respects a manual stop or canceled retry", async () => {
  const { attached, computer, fetch, refused, startsAnew, signal, owner, row, fingerprint } =
    linkedComputer();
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
  expect(refused).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect(await wake()).toBe(30_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await wake()).toBe(29_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(29_000);
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await wake()).toBe(30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  row.admitted = false;
  expect(await wake()).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(3);
  row.admitted = true;
  // Accepted, and asked again only while the computer is still not there.
  expect(await wake()).toBe(30_000);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await wake()).toBe(10_000);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
    authority,
    generation: options.generation,
    requestId,
  });
  attached.mockReturnValueOnce(true);
  expect(await wake()).toBeUndefined();
  expect(startsAnew).not.toHaveBeenCalled();
  // It was there in between: its next sleep is asked about at once. Now there is no room for it.
  fetch.mockResolvedValueOnce(
    new Response(null, { status: 204, headers: { [workspaceStartsAnewHeader]: "1" } }),
  );
  expect(await wake()).toBe(30_000);
  expect(startsAnew).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(5);
  signal.abort();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(await wake()).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(5);
  // Only the shut-down computer was reported off; "later" and a yes were not.
  expect(refused).toHaveBeenCalledOnce();
});

it("asks for a waiting caller until the computer is there, and says what is known", async () => {
  const { computer, fetch, refused, owner, row, fingerprint } = linkedComputer();
  row.requestFingerprint = fingerprint(300);
  const waiting = (runnerId = row.runnerId) => {
    const until = new AbortController();
    const answer = computer.wakeUntil(runnerId, owner, until.signal);
    return { answer, until };
  };
  // Any other computer is not started. One that runs no tasks is: SSH reaches it too.
  expect(await waiting(createId("runner")).answer).toBe("refused");
  expect(fetch).not.toHaveBeenCalled();
  row.agentsOff = true;

  fetch.mockRejectedValueOnce(new Error("Account offline"));
  const lost = waiting();
  await setImmediate();
  lost.until.abort();
  expect(await lost.answer).toBe("unconfirmed");
  row.agentsOff = false;

  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const found = waiting();
  await setImmediate();
  await vi.advanceTimersByTimeAsync(0);
  found.until.abort();
  expect(await found.answer).toBe("unconfirmed");

  const yes = waiting();
  await setImmediate();
  yes.until.abort();
  expect(await yes.answer).toBe("accepted");
  expect(refused).not.toHaveBeenCalled();

  fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  expect(await waiting().answer).toBe("refused");
  expect(refused).toHaveBeenCalledOnce();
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
  expect(enrollment).toHaveBeenCalledExactlyOnceWith([other.environmentId, environmentId]);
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
  await vi.advanceTimersByTimeAsync(30_000 - 1);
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
    enrollment.mockResolvedValueOnce(key ? { ...workspace, idempotencyKey: key } : undefined);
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
  const lookup = Promise.withResolvers<typeof workspace | undefined>();
  enrollment.mockImplementationOnce(() => lookup.promise);
  wake([script], signal.signal);
  wake([script, run], signal.signal);
  lookup.resolve(undefined);
  await setImmediate();
  expect(reread).toHaveBeenCalledOnce();
  wake([script, run], signal.signal);
  await setImmediate();
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30_000 - 1);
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
    await vi.advanceTimersByTimeAsync(30_000 - 1);
    expect(reread).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(failure === "lookup" ? 0 : 1);
    wake([script], signal.signal);
    await setImmediate();
    expect(fetch).toHaveBeenCalledTimes(failure === "lookup" ? 1 : 2);
    await vi.advanceTimersByTimeAsync(30_000 - 1);
    expect(reread).toHaveBeenCalledTimes(1);
  },
);

it("asks every 30 seconds until the computer is there", async () => {
  const { wake, signal, fetch, reread, disconnected } = scenario();
  const queue = [run];
  reread.mockImplementation(() => wake(queue, signal.signal));
  fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  wake(queue, signal.signal);
  const asked = async (after: number, times: number) => {
    await vi.advanceTimersByTimeAsync(after - 1);
    // A task queued meanwhile does not ask any sooner.
    wake(queue, signal.signal);
    await setImmediate();
    expect(fetch).toHaveBeenCalledTimes(times - 1);
    await vi.advanceTimersByTimeAsync(1);
    await setImmediate();
    expect(fetch).toHaveBeenCalledTimes(times);
  };
  await setImmediate();
  expect(fetch).toHaveBeenCalledOnce();
  await asked(30_000, 2);
  await asked(30_000, 3);
  await asked(30_000, 4);
  await asked(30_000, 5);

  // It came, did its work and slept again: the next task wakes it at once.
  disconnected.mockReturnValueOnce(false);
  wake(queue, signal.signal);
  wake(queue, signal.signal);
  await setImmediate();
  expect(fetch).toHaveBeenCalledTimes(6);

  // The person shut it down: no more asking until something changes.
  await vi.advanceTimersByTimeAsync(30_000 - 1);
  fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await vi.advanceTimersByTimeAsync(1);
  await setImmediate();
  expect(fetch).toHaveBeenCalledTimes(7);
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(fetch).toHaveBeenCalledTimes(7);
});

it("cancels an in-flight lookup if the queue clears, including its scheduled retry", async () => {
  const { wake, signal, fetch, reread, enrollment } = scenario();
  const blocked = Promise.withResolvers<typeof workspace>();
  enrollment.mockImplementationOnce(() => blocked.promise);
  for (let i = 0; i < 50; i++) wake([run], signal.signal);
  expect(enrollment).toHaveBeenCalledTimes(1);
  wake([], signal.signal);
  blocked.resolve(workspace);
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
