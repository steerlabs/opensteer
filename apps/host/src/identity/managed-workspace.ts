import { setTimeout as delay } from "node:timers/promises";
import { createPublicHttpsFetch } from "@opensteer/access/host";
import {
  CloudComputerIdSchema,
  ControlPlaneErrorResponseSchema,
  managedWorkspaceCheckPath,
  managedWorkspaceWakePath,
  managedWorkspaceStatusPath,
  workspacePowerHeader,
  workspaceTrafficRestHeader,
  WorkspaceWakeSchema,
  managedWorkspaceEnrollmentPath,
  WorkspacePermitCheckSchema,
  WorkspacePermitReceiptSchema,
  WorkspacePermitSchema,
  workspaceStartsAnewHeader,
  type ManagedHomeClaimAuthority,
} from "@opensteer/control-plane-protocol";
import {
  OpensteerError,
  type EnvironmentId,
  type RunnerId,
  type UserId,
  mainComputerDefaultName,
} from "@opensteer/core";
import {
  environmentAgentsOff,
  executionEnvironmentAdmitted,
  managedWorkspaceEnrollmentPrefix as enrollmentPrefix,
  type OpensteerStore,
  type PendingCommandRow,
} from "@opensteer/database";
import { HostApiErrorSchema, type WorkspaceReturn } from "@opensteer/protocol";
import type { RunnerRegistry } from "@opensteer/orchestration";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import {
  runnerEnrollmentIssuance,
  type RunnerAuthenticator,
} from "../agents/runner-authenticator.js";
import { unversionedRoute } from "../server/unversioned-route.js";
import { anonymousClientAddress } from "./anonymous-client-address.js";

interface JoinOptions {
  readonly accountOrigin: URL;
  readonly cloudComputerId: string;
  readonly generation: number;
  readonly oidc: { readonly clientId: string; readonly clientSecret: string };
  readonly authority: ManagedHomeClaimAuthority;
  readonly owner: (subject: string) => Promise<UserId | null>;
  readonly runners: Pick<RunnerAuthenticator, "createEnrollment"> &
    Partial<Pick<RunnerAuthenticator, "createConfirmedMainEnrollment">>;
  /** Set only by the deployment, never from an enrollment request. */
  readonly mainEnvironment?: EnvironmentId;
  readonly fetch?: typeof globalThis.fetch;
}

function workspaceEnrollment(createdBy: UserId, idempotencyKey: string) {
  return {
    access: { use: true, agents: true, files: true, commands: true, browser: false, apps: false },
    allowedModules: ["agents", "shell"],
    createdBy,
    idempotencyKey,
    lifetimeSeconds: 300,
    name: "Linux workspace",
    runnerKind: "local",
  } as const;
}

function mainEnrollment(createdBy: UserId, idempotencyKey: string) {
  return {
    allowedModules: ["agents", "shell"],
    createdBy,
    idempotencyKey,
    lifetimeSeconds: 300,
  } as const;
}

type WakeOptions = Pick<
  JoinOptions,
  "accountOrigin" | "cloudComputerId" | "generation" | "oidc" | "authority" | "fetch"
>;

function workspaceTransport(options: WakeOptions) {
  const transport =
    options.fetch ??
    createPublicHttpsFetch({ maxRequestBytes: 2048, maxResponseBytes: 1024, timeoutMs: 10000 });
  const id = CloudComputerIdSchema.parse(options.cloudComputerId);
  const { clientId, clientSecret } = options.oidc;
  return async (
    key: string | undefined,
    signal: AbortSignal,
    path: typeof managedWorkspaceWakePath,
  ) => {
    const url = new URL(path(id), options.accountOrigin);
    if (signal.aborted || !key?.startsWith(enrollmentPrefix)) return;
    const body = WorkspaceWakeSchema.safeParse({
      requestId: key.slice(enrollmentPrefix.length),
      generation: options.generation,
      authority: options.authority,
    });
    if (!body.success) return;
    const response = await transport(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
      },
      body: JSON.stringify(body.data),
    });
    let notice: string | undefined;
    if (path === managedWorkspaceWakePath && response.status === 503) {
      const reply = ControlPlaneErrorResponseSchema.safeParse(
        await readBoundedJson(response, { maximumBytes: 1024, signal }).catch(() => undefined),
      );
      if (reply.success && reply.data.error.code === "unavailable")
        notice = reply.data.error.message;
    } else await response.body?.cancel();
    // The pinned transport only accepts manual redirects. Never follow a
    // redirect or treat a move to another origin as an accepted wake.
    if (response.status >= 300 && response.status < 400) throw new Error("Account redirected");
    const until =
      notice || (path === managedWorkspaceStatusPath && response.status === 204)
        ? HostApiErrorSchema.shape.trafficRestUntil.safeParse(
            response.headers.get(workspaceTrafficRestHeader),
          ).data
        : undefined;
    const trafficRestUntil = until && Date.parse(until) > Date.now() ? until : undefined;
    return { status: response.status, headers: response.headers, notice, trafficRestUntil };
  };
}

type WakeIdentity = { runnerId: RunnerId; generation: number; idempotencyKey: string };

function sameIdentity(a: WakeIdentity, b: WakeIdentity) {
  return (
    a.runnerId === b.runnerId &&
    a.generation === b.generation &&
    a.idempotencyKey === b.idempotencyKey
  );
}

function wakeTransport(
  options: WakeOptions & {
    readonly startsAnew?: () => void;
    readonly waking?: (anew: boolean) => void;
  },
) {
  const post = workspaceTransport(options);
  return async ({ idempotencyKey }: WakeIdentity, signal: AbortSignal) => {
    const response = await post(idempotencyKey, signal, managedWorkspaceWakePath);
    if (!response) return;
    if (response.status === 204) options.waking?.(response.headers.has(workspaceStartsAnewHeader));
    if (response.status === 204 && response.headers.has(workspaceStartsAnewHeader))
      options.startsAnew?.();
    return response;
  };
}

/** Account will not start the computer: the person shut it down or removed it. */
function refusesWake(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export type WakeAnswer = "accepted" | "unconfirmed" | "refused";

/**
 * When Account is asked again while the computer still is not there: every 30 seconds. An answer
 * that was lost may have been a yes, one that was a yes may have more to say, and waking a computer
 * twice does nothing. Never once it refused: the computer connects by itself when the person starts
 * it.
 */
const askAgainAfter = { accepted: 30_000, unconfirmed: 30_000, refused: undefined };

async function askToWake(
  send: ReturnType<typeof wakeTransport>,
  computer: WakeIdentity,
  signal: AbortSignal,
): Promise<WakeAnswer | undefined> {
  const status = await send(computer, signal).then(
    (response) => response?.status,
    () => "lost" as const,
  );
  if (signal.aborted || status === undefined) return undefined;
  if (status === 204) return "accepted";
  return status !== "lost" && refusesWake(status) ? "refused" : "unconfirmed";
}

// An automatic wake always starts with a fresh read of the durable queue.
// Batch the disconnected destinations so a backlog for other computers
// cannot starve this Home's workspace or fan out Account requests.
export function managedWorkspaceWake(
  options: WakeOptions & {
    readonly disconnected: (environment: EnvironmentId) => boolean;
    /** The enrollment to wake for the computers queued work waits on, or none where none may be. */
    readonly enrollment: (
      environments: readonly EnvironmentId[],
    ) => Promise<WakeIdentity | undefined>;
    readonly reread: () => void;
  },
  send = wakeTransport(options),
) {
  let flight: AbortController | undefined;
  let retry: NodeJS.Timeout | undefined;
  let next = 0;
  function clearRetry() {
    clearTimeout(retry);
    retry = undefined;
  }
  function rereadAfterCooldown(signal: AbortSignal) {
    if (retry || signal.aborted) return;
    retry = setTimeout(
      () => {
        retry = undefined;
        signal.removeEventListener("abort", clearRetry);
        if (!signal.aborted) options.reread();
      },
      Math.max(1, next - Date.now()),
    );
    retry.unref();
    signal.addEventListener("abort", clearRetry, { once: true });
  }
  async function request(environments: readonly EnvironmentId[], signal: AbortSignal) {
    const computer = await options.enrollment(environments);
    if (!computer) {
      // Nothing was asked of Account, so work that may wake the computer is not held back.
      next = 0;
      if (retry) {
        clearRetry();
        options.reread();
      }
      return;
    }
    const answer = await askToWake(send, computer, signal);
    const again = answer && askAgainAfter[answer];
    if (again === undefined) return;
    next = Date.now() + again;
    rereadAfterCooldown(signal);
  }
  return (
    commands: readonly Pick<PendingCommandRow, "type" | "environmentId">[],
    signal: AbortSignal,
  ) => {
    if (signal.aborted) return;
    const waiting = [
      ...new Set(
        commands.flatMap(({ type, environmentId }) =>
          (type === "run.execute" || type === "trigger.execute") &&
          environmentId &&
          options.disconnected(environmentId)
            ? [environmentId]
            : [],
        ),
      ),
    ];
    if (!waiting.length) {
      next = 0;
      flight?.abort();
      signal.removeEventListener("abort", clearRetry);
      clearRetry();
      return;
    }
    if (flight || Date.now() < next) {
      rereadAfterCooldown(signal);
      return;
    }
    signal.removeEventListener("abort", clearRetry);
    clearRetry();
    next = Date.now() + 30_000;
    const active = new AbortController();
    flight = active;
    // A transient failure rechecks the durable commands and the enrollment.
    // Never replay a stale command, an Account credential or a canceled wake.
    void request(waiting, AbortSignal.any([signal, active.signal]))
      .catch(() => {
        if (!active.signal.aborted) rereadAfterCooldown(signal);
      })
      .finally(() => {
        flight = undefined;
      });
  };
}

type Database = OpensteerStore["database"];

function workspaceEnrollments(database: Database, mainEnvironment?: EnvironmentId) {
  const query = database
    .selectFrom("executionEnvironments")
    .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .innerJoin("runnerEnrollments", "runnerEnrollments.runnerId", "runners.id")
    .select([
      "runnerEnrollments.idempotencyKey",
      "runners.id as runnerId",
      "runners.connectionGeneration",
    ])
    .where("runnerEnrollments.idempotencyKey", "like", enrollmentPrefix + "%")
    .where("runnerEnrollments.consumedAt", "is not", null)
    .where("runners.ephemeral", "=", false)
    .orderBy("runnerEnrollments.consumedAt", "desc");
  if (mainEnvironment)
    return query
      .where("executionEnvironments.kind", "=", "main")
      .where("executionEnvironments.id", "=", mainEnvironment)
      .where("runners.kind", "=", "main")
      .where("runners.ownerKind", "=", "deployment")
      .where("runners.ownerUserId", "is", null)
      .where("runnerEnrollments.runnerKind", "=", "main")
      .where("runnerEnrollments.ownerKind", "=", "deployment");
  return query
    .where("executionEnvironments.kind", "=", "local")
    .where("runners.kind", "=", "local")
    .where("runners.ownerKind", "=", "user")
    .whereRef("runners.ownerUserId", "=", "runnerEnrollments.ownerUserId");
}

// The observed cold restarts took about two minutes. Give a slow one that long again.
const expiryMs = 4 * 60_000;
const quietMs = 5_000;
// One that sleeps was back after 44 seconds. After a long rest it can take five minutes.
const wakeMs = 60_000;
const wakeExpiryMs = 6 * 60_000;

export function managedWorkspaceComputer(
  options: WakeOptions & {
    readonly database: Database;
    readonly mainEnvironment?: EnvironmentId;
    readonly runners: Pick<
      RunnerRegistry,
      "isAttached" | "areAgentsStopped" | "isRunnerConnected" | "agentsStoppedSince"
    >;
    readonly reread: () => void;
    /** Whether the computer may come in once it is awake; nobody starts it to be turned away. */
    readonly mayWake?: () => boolean;
    /** The computer is off, not asleep, until it connects again. */
    readonly refused: () => void;
    readonly changed?: () => void;
    readonly waking?: (anew: boolean) => void;
    /** It slept, and comes back without what was open. */
    readonly startsAnew: () => void;
  },
) {
  const transport = wakeTransport(options);
  const send = async (computer: WakeIdentity, signal: AbortSignal) => {
    const read = traffic;
    const stop = departures.get(computer.runnerId);
    const response = await transport(computer, signal);
    // A queued task or a watch can also be the first to hear about the rest or its end.
    if (
      read === traffic &&
      (!read || sameIdentity(read, computer)) &&
      stop === departures.get(computer.runnerId) &&
      (!stop || stop.generation === computer.generation) &&
      !signal.aborted &&
      !ending.signal.aborted &&
      !runners.isRunnerConnected(computer.runnerId) &&
      response &&
      (response.trafficRestUntil ||
        (read && (response.status === 204 || refusesWake(response.status))))
    ) {
      if (response.trafficRestUntil && (stop?.reason === "waking" || stop?.reason === "starting"))
        stop.hidden = true;
      rememberTraffic(computer, response.trafficRestUntil);
    }
    if (response && refusesWake(response.status)) {
      if (departures.size) {
        departures.clear();
        options.changed?.();
      }
      options.refused();
    }
    return response;
  };
  const { runners, mayWake = () => true } = options;

  // Read the latest consumed enrollment before checking its access. Removing it
  // or turning Agents off must never make an older connection eligible again.
  async function target(database: Database, ownerId: UserId, purpose: "identify" | "wake") {
    const environment = sql.ref("executionEnvironments.id");
    const row = await workspaceEnrollments(database, options.mainEnvironment)
      .select([
        "executionEnvironments.id as environmentId",
        "runnerEnrollments.requestFingerprint",
        executionEnvironmentAdmitted(environment, ownerId).as("admitted"),
        environmentAgentsOff(environment).as("agentsOff"),
      ])
      .where("runnerEnrollments.createdBy", "=", ownerId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("personalRemoteAccountLink")
            .select("singletonKey")
            .where("singletonKey", "=", "opensteer-account")
            .where("state", "=", "active")
            .where("issuer", "=", options.accountOrigin.origin),
        ),
      )
      .limit(1)
      .executeTakeFirst();
    if (
      !row?.admitted ||
      !WorkspaceWakeSchema.shape.requestId.safeParse(
        row.idempotencyKey.slice(enrollmentPrefix.length),
      ).success
    )
      return;
    // Local enrollments accept a person-supplied key. A name or prefix is
    // insufficient to identify an Account-approved workspace.
    const { requestFingerprint } = runnerEnrollmentIssuance(
      options.mainEnvironment
        ? {
            ...mainEnrollment(ownerId, row.idempotencyKey),
            name: mainComputerDefaultName,
            runnerKind: "main",
            purpose: "initial-main",
          }
        : {
            ...workspaceEnrollment(ownerId, row.idempotencyKey),
            purpose: "standard",
          },
    );
    if (row.requestFingerprint !== requestFingerprint) return;
    const enabled = !row.agentsOff && !runners.agentsStoppedSince(row.runnerId);
    const canWake = enabled && mayWake() && !runners.isRunnerConnected(row.runnerId);
    if (purpose === "wake" && !canWake) return;
    return {
      environmentId: row.environmentId,
      runnerId: row.runnerId,
      generation: Number(row.connectionGeneration),
      idempotencyKey: row.idempotencyKey,
      enabled,
      canWake,
    };
  }

  async function request(ownerId: UserId, environmentId: EnvironmentId, signal: AbortSignal) {
    const row = await target(options.database, ownerId, "wake");
    if (!row || row.environmentId !== environmentId)
      throw new OpensteerError({
        code: "conflict",
        message: "Check this computer’s connection and access before trying again.",
      });
    const stop = departures.get(row.runnerId);
    const response = await send(row, signal).catch(() => undefined);
    // A notice supersedes an old wake estimate, without stopping work or moving the deadline.
    if (
      response?.notice &&
      stop?.generation === row.generation &&
      stop === departures.get(row.runnerId) &&
      (stop.reason === "waking" || stop.reason === "starting") &&
      !stop.hidden
    ) {
      stop.hidden = true;
      options.changed?.();
    }
    if (response?.status === 204) return;
    if (response?.status === 409)
      throw new OpensteerError({
        code: "conflict",
        reason: "workspace-stopped",
        message: "Linux was stopped manually. Start it in Cloud Computer settings.",
      });
    throw new OpensteerError({
      code: "runner_offline",
      ...(response?.notice ? { reason: "workspace-wake-notice" } : {}),
      ...(response?.trafficRestUntil
        ? { details: { trafficRestUntil: response.trafficRestUntil } }
        : {}),
      message:
        response?.notice ??
        "Couldn’t confirm a wake request. Check Linux in Cloud Computer settings.",
    });
  }

  // A planned stop alone can also mean the person turned the machine off. Only ask
  // Account for a departing, approved workspace. Never wait on it in a database read.
  const post = workspaceTransport(options);
  type Connection = { runnerId: RunnerId; connectionGeneration: number };
  type Departure = {
    generation: number;
    since: number;
    reason: Exclude<WorkspaceReturn["reason"], "checking">;
    confirmed?: boolean;
    hidden?: boolean;
  };
  const departures = new Map<RunnerId, Departure>();
  const ending = new AbortController();

  // A Home has one managed workspace. Share a read across all its screens, never across
  // enrollments or connections. Never wait on Account inside a database read.
  type Target = NonNullable<Awaited<ReturnType<typeof target>>>;
  type Traffic = WakeIdentity & {
    until: string | null | undefined;
    checkedAt: number;
  };
  let traffic: Traffic | undefined;
  let reset: NodeJS.Timeout | undefined;
  function forgetTraffic() {
    clearTimeout(reset);
    traffic = undefined;
  }
  function rememberTraffic(
    { runnerId, generation, idempotencyKey }: WakeIdentity,
    until: string | undefined,
  ) {
    const changed = traffic?.until !== until;
    forgetTraffic();
    traffic = { runnerId, generation, idempotencyKey, until, checkedAt: Date.now() };
    if (until) {
      reset = setTimeout(
        () => {
          forgetTraffic();
          options.changed?.();
        },
        Math.min(Date.parse(until) - Date.now(), 86_400_000),
      );
      reset.unref();
    }
    if (changed) options.changed?.();
  }
  function trafficStatus(row: Target, check: boolean) {
    if (!row.canWake || ending.signal.aborted) return;
    if (traffic && !sameIdentity(traffic, row)) forgetTraffic();
    if (check && (!traffic || (!traffic.until && Date.now() - traffic.checkedAt >= 30_000))) {
      const pending: Traffic = {
        runnerId: row.runnerId,
        generation: row.generation,
        idempotencyKey: row.idempotencyKey,
        until: traffic ? undefined : null,
        checkedAt: Date.now(),
      };
      traffic = pending;
      const signal = AbortSignal.any([ending.signal, AbortSignal.timeout(quietMs)]);
      void post(row.idempotencyKey, signal, managedWorkspaceStatusPath)
        .catch(() => undefined)
        .then((reply) => {
          if (traffic === pending) rememberTraffic(row, reply?.trafficRestUntil);
        });
    }
    return traffic?.until;
  }

  function expectBack({ runnerId, connectionGeneration }: Connection, reason: Departure["reason"]) {
    const prior = departures.get(runnerId);
    // Repeated wake requests must never move the estimate or the deadline.
    if (prior && prior.generation > connectionGeneration) return;
    if (prior?.generation === connectionGeneration) {
      if (prior.reason === "waking" && reason === "starting") prior.reason = reason;
      if (prior.hidden && (reason === "waking" || reason === "starting")) {
        prior.hidden = false;
        options.changed?.();
      }
      return;
    }
    const stop: Departure = { generation: connectionGeneration, reason, since: Date.now() };
    if (reason === "waking" || reason === "starting") stop.confirmed = true;
    departures.set(runnerId, stop);
    for (const ms of stop.confirmed ? [quietMs, wakeMs, wakeExpiryMs] : [quietMs, expiryMs]) {
      setTimeout(() => {
        if (departures.get(runnerId) !== stop) return;
        // An accepted wake can be repeated every 30 seconds. Keep its original
        // timestamp until attachment or refusal, even after we stop showing it.
        if (ms === expiryMs && stop.reason !== "waking" && stop.reason !== "starting")
          departures.delete(runnerId);
        if (!runners.isRunnerConnected(runnerId)) options.changed?.();
      }, ms).unref();
    }
  }
  function returning(row: Target): WorkspaceReturn | undefined {
    const stop = departures.get(row.runnerId);
    if (!row.canWake || !stop || stop.hidden || stop.generation !== row.generation) return;
    const wakes = stop.reason === "waking" || stop.reason === "starting";
    const expires = stop.since + (wakes ? wakeExpiryMs : expiryMs);
    if (Date.now() >= expires) return;
    // A wake that is late may take until the end: `workspaceReturnLabel` says so of equal times.
    const expected =
      stop.reason !== "waking"
        ? stop.since + 120_000
        : Date.now() < stop.since + wakeMs
          ? stop.since + wakeMs
          : expires;
    if (stop.confirmed === undefined) {
      stop.confirmed = false;
      const signal = AbortSignal.any([ending.signal, AbortSignal.timeout(quietMs)]);
      void post(row.idempotencyKey, signal, managedWorkspaceStatusPath)
        .catch(() => undefined)
        .then((response) => {
          if (departures.get(row.runnerId) !== stop) return;
          if (response?.trafficRestUntil) {
            departures.delete(row.runnerId);
            rememberTraffic(row, response.trafficRestUntil);
            return;
          }
          const power = response?.status === 204 && response.headers.get(workspacePowerHeader);
          if (power === "running" || power === "starting") stop.confirmed = true;
          else departures.delete(row.runnerId);
          options.changed?.();
        });
    }
    return {
      reason: stop.confirmed ? stop.reason : "checking",
      expectedAt: new Date(expected).toISOString(),
      expiresAt: new Date(expires).toISOString(),
      ...(!stop.confirmed || Date.now() < stop.since + quietMs ? { quiet: true as const } : {}),
    };
  }

  let watchCooldown = 0;
  return {
    attached({ runnerId, connectionGeneration }: Connection) {
      if (traffic?.runnerId === runnerId && traffic.generation < connectionGeneration)
        forgetTraffic();
      const prior = departures.get(runnerId);
      if (prior && prior.generation < connectionGeneration) departures.delete(runnerId);
    },
    close() {
      ending.abort();
      forgetTraffic();
      departures.clear();
    },
    stopping(connection: Connection, updating: boolean) {
      expectBack(connection, updating ? "updating" : "restarting");
    },
    waking(connection: Connection, anew: boolean) {
      if (traffic?.runnerId === connection.runnerId) forgetTraffic();
      expectBack(connection, anew ? "starting" : "waking");
    },
    /** Read this fact on demand only while a managed computer is expected back. */
    async workspaceFor(ownerId: UserId) {
      if (!departures.size) return;
      const row = await target(options.database, ownerId, "identify");
      if (!row) return;
      const workspaceReturn = returning(row);
      if (!workspaceReturn) return;
      return { runnerId: row.runnerId, environmentId: row.environmentId, workspaceReturn };
    },
    // Watches have no dispatch queue. The watch service repeats this read
    // on changes, on reconnection and after the time it returns.
    async wakeWatch(
      environmentId: EnvironmentId,
      signal: AbortSignal,
      readOwner: (id: EnvironmentId) => Promise<UserId | undefined>,
    ): Promise<number | undefined> {
      if (runners.isAttached(environmentId)) {
        watchCooldown = 0;
        return;
      }
      if (signal.aborted || runners.areAgentsStopped(environmentId)) return;
      const ownerId = await readOwner(environmentId);
      if (!ownerId || signal.aborted) return;
      const row = await target(options.database, ownerId, "wake");
      if (!row || row.environmentId !== environmentId || signal.aborted) return;
      const remaining = watchCooldown - Date.now();
      if (remaining > 0) return remaining;
      watchCooldown = Date.now() + 30_000;
      const answer = await askToWake(send, row, signal);
      const again = answer && askAgainAfter[answer];
      if (again !== undefined) watchCooldown = Date.now() + again;
      return again;
    },
    /**
     * Keeps asking for the wake for a caller that waits, until `until` ends: the computer is
     * there, or they waited long enough. Says what is known by then.
     */
    async wakeUntil(runnerId: RunnerId, ownerId: UserId, until: AbortSignal): Promise<WakeAnswer> {
      let known: WakeAnswer = "unconfirmed";
      while (!until.aborted) {
        // Whether its caller may use it is the caller's to check: a computer that runs no tasks
        // can still be reached over SSH.
        const row = await target(options.database, ownerId, "identify");
        if (row?.runnerId !== runnerId) return "refused";
        // Connected already, it is on its way up.
        known = runners.isRunnerConnected(runnerId)
          ? "accepted"
          : ((await askToWake(send, row, until)) ?? known);
        const again = askAgainAfter[known];
        if (again === undefined) return known;
        await delay(again, undefined, { signal: until }).catch(() => undefined);
      }
      return known;
    },
    onPending: managedWorkspaceWake(
      {
        ...options,
        disconnected: (id) => mayWake() && !runners.isAttached(id) && !runners.areAgentsStopped(id),
        enrollment: async (environments) => {
          const row = await workspaceEnrollments(options.database, options.mainEnvironment)
            .where("executionEnvironments.id", "in", environments)
            .where("runners.revokedAt", "is", null)
            .executeTakeFirst();
          return row && { ...row, generation: Number(row.connectionGeneration) };
        },
      },
      send,
    ),
    // The owner needs the device identity for saved drafts and the removal
    // warning even when Agents is off. Only an offline, enabled device can wake.
    async identify(database: Database, ownerId: UserId, forDisplay = false) {
      const row = await target(database, ownerId, "identify");
      if (!row) return;
      const workspaceReturn = returning(row);
      const trafficRestUntil = trafficStatus(row, forDisplay && !workspaceReturn);
      return {
        environmentId: row.environmentId,
        canWake: row.canWake,
        ...(trafficRestUntil !== undefined ? { trafficRestUntil } : {}),
        ...(workspaceReturn && !trafficRestUntil ? { workspaceReturn } : {}),
      };
    },
    request,
  };
}

export type WorkspaceFor = ReturnType<typeof managedWorkspaceComputer>["workspaceFor"];

function denied(): never {
  throw new OpensteerError({
    code: "forbidden",
    message: "Request a new connection from your Cloud Computer.",
  });
}

// The only thing accepted from Linux is an opaque, short-lived permit.
// Account's independent backchannel checks the owner's request, exact Home,
// machine and generation. No polling and no OIDC credentials on Linux.
export function managedWorkspaceEnrollment(options: JoinOptions) {
  const transport =
    options.fetch ??
    createPublicHttpsFetch({ maxRequestBytes: 2048, maxResponseBytes: 1024, timeoutMs: 10000 });
  const id = CloudComputerIdSchema.parse(options.cloudComputerId);
  const url = new URL(managedWorkspaceCheckPath(id), options.accountOrigin);
  const { clientId, clientSecret } = options.oidc;
  return async (body: unknown) => {
    const parsed = WorkspacePermitSchema.safeParse(body);
    if (!parsed.success) denied();
    const permit = parsed.data;
    const signal = AbortSignal.timeout(10000);
    const input = WorkspacePermitCheckSchema.parse({
      authority: options.authority,
      generation: options.generation,
      permit,
    });
    try {
      const response = await transport(url, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          "content-type": "application/json",
          authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        },
        body: JSON.stringify(input),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 500 || response.status === 429)
          throw new Error("Account unavailable");
        denied();
      }
      const receipt = WorkspacePermitReceiptSchema.safeParse(
        await readBoundedJson(response, { maximumBytes: 1024, signal }),
      );
      if (!receipt.success || receipt.data.requestId !== permit.requestId) denied();
      const owner = await options.owner(receipt.data.subject);
      if (!owner || Boolean(receipt.data.personalLinux) !== Boolean(options.mainEnvironment))
        denied();
      if (options.mainEnvironment) {
        if (!options.runners.createConfirmedMainEnrollment) denied();
        // This token is one-use like local bootstrap. Account and Host must
        // independently authorize the role. The guest cannot request main.
        // A machine in the place of an earlier one is told the id to enroll under (`runnerId`).
        const grant = await options.runners.createConfirmedMainEnrollment(
          mainEnrollment(owner, enrollmentPrefix + permit.requestId),
        );
        return { ...grant, mainEnvironment: options.mainEnvironment };
      }
      return await options.runners.createEnrollment(
        workspaceEnrollment(owner, enrollmentPrefix + permit.requestId),
      );
    } catch (error) {
      if (error instanceof OpensteerError) throw error;
      throw new OpensteerError({
        code: "internal",
        message: "Workspace enrollment is temporarily unavailable.",
        retryable: true,
      });
    }
  };
}

export function registerManagedWorkspaceRoute(
  app: FastifyInstance,
  enroll: ReturnType<typeof managedWorkspaceEnrollment>,
  admit: (address: string) => Promise<boolean>,
) {
  // A Linux service, outside the versioned app API, exchanges this permit once.
  app.post(
    managedWorkspaceEnrollmentPath,
    { bodyLimit: 1024, config: { ...unversionedRoute, browser: "action" } },
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      if (!(await admit(anonymousClientAddress(request))))
        throw new OpensteerError({
          code: "resource_exhausted",
          message: "Too many workspace requests. Try again shortly.",
          retryable: true,
        });
      return reply.send(await enroll(request.body));
    },
  );
}
