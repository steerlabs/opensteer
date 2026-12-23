import { createPublicHttpsFetch } from "@opensteer/access/host";
import {
  CloudComputerIdSchema,
  managedWorkspaceCheckPath,
  managedWorkspaceWakePath,
  WorkspaceWakeSchema,
  managedWorkspaceEnrollmentPath,
  WorkspacePermitCheckSchema,
  WorkspacePermitReceiptSchema,
  WorkspacePermitSchema,
  type ManagedHomeClaimAuthority,
} from "@opensteer/control-plane-protocol";
import { OpensteerError, type CommandId, type UserId, type EnvironmentId } from "@opensteer/core";
import {
  environmentAgentsOff,
  environmentsToWake,
  executionEnvironmentAdmitted,
  type OpensteerStore,
  type PendingCommandRow,
} from "@opensteer/database";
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
    Partial<Pick<RunnerAuthenticator, "createInitialMainEnrollment">>;
  /** Set only by the deployment, never from an enrollment request. */
  readonly mainEnvironment?: EnvironmentId;
  readonly fetch?: typeof globalThis.fetch;
}

const enrollmentPrefix = "managed-workspace-";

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

function wakeTransport(options: WakeOptions) {
  const transport =
    options.fetch ??
    createPublicHttpsFetch({ maxRequestBytes: 2048, maxResponseBytes: 1024, timeoutMs: 10000 });
  const url = new URL(
    managedWorkspaceWakePath(CloudComputerIdSchema.parse(options.cloudComputerId)),
    options.accountOrigin,
  );
  const { clientId, clientSecret } = options.oidc;
  return async (key: string | undefined, signal: AbortSignal) => {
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
    await response.body?.cancel();
    // The pinned transport only accepts manual redirects. Never follow a
    // redirect or treat a move to another origin as an accepted wake.
    if (response.status >= 300 && response.status < 400) throw new Error("Account redirected");
    return response.status;
  };
}

// An automatic wake always starts with a fresh read of the durable queue.
// Batch the disconnected destinations so a backlog for other computers
// cannot starve this Home's workspace or fan out Account requests.
export function managedWorkspaceWake(
  options: WakeOptions & {
    readonly disconnected: (environment: EnvironmentId) => boolean;
    /** The enrollment to wake for this queued work, or none where none of it may wake one. */
    readonly enrollment: (commands: readonly CommandId[]) => Promise<string | undefined>;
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
  async function request(commands: readonly CommandId[], signal: AbortSignal) {
    const key = await options.enrollment(commands);
    if (!key) {
      // Nothing was asked of Account, so work that may wake the computer is not held back.
      next = 0;
      if (retry) {
        clearRetry();
        options.reread();
      }
      return;
    }
    const status = await send(key, signal);
    if (status === 429) next = Date.now() + 60_000;
    if (status === 429 || status === 408 || (status !== undefined && status >= 500))
      throw new Error("Wake temporarily unavailable");
  }
  return (
    commands: readonly Pick<PendingCommandRow, "id" | "type" | "environmentId">[],
    signal: AbortSignal,
  ) => {
    if (signal.aborted) return;
    const waiting = commands
      .filter(
        ({ type, environmentId }) =>
          (type === "run.execute" || type === "trigger.execute") &&
          environmentId &&
          options.disconnected(environmentId),
      )
      .map(({ id }) => id);
    if (!waiting.length) {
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
    .select("runnerEnrollments.idempotencyKey")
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

export function managedWorkspaceComputer(
  options: WakeOptions & {
    readonly database: Database;
    readonly mainEnvironment?: EnvironmentId;
    readonly runners: Pick<
      RunnerRegistry,
      "isAttached" | "areAgentsStopped" | "isRunnerConnected" | "agentsStoppedSince"
    >;
    readonly reread: () => void;
  },
) {
  const send = wakeTransport(options);
  const { runners } = options;

  // Read the latest consumed enrollment before checking its access. Removing it
  // or turning Agents off must never make an older connection eligible again.
  async function target(database: Database, ownerId: UserId, purpose: "identify" | "wake") {
    const environment = sql.ref("executionEnvironments.id");
    const row = await workspaceEnrollments(database, options.mainEnvironment)
      .select([
        "executionEnvironments.id as environmentId",
        "runners.id as runnerId",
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
            name: "Main computer",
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
    const canWake = enabled && !runners.isRunnerConnected(row.runnerId);
    if (purpose === "wake" && !canWake) return;
    return {
      environmentId: row.environmentId,
      runnerId: row.runnerId,
      idempotencyKey: row.idempotencyKey,
      enabled,
      canWake,
    };
  }

  type Target = NonNullable<Awaited<ReturnType<typeof target>>>;
  function sameMain(row: Target | undefined, expected: Target) {
    return (
      row?.enabled === true &&
      row.environmentId === options.mainEnvironment &&
      row.runnerId === expected.runnerId &&
      row.idempotencyKey === expected.idempotencyKey
    );
  }

  // Only the Account POST is shared. Each task must still pass its own admission,
  // wait for its own model, and stop waiting if its caller goes away.
  let lastTaskWake:
    { target: Target; until: number; result: Promise<number | undefined> } | undefined;
  function taskWake(row: Target, signal: AbortSignal) {
    signal.throwIfAborted();
    if (lastTaskWake && Date.now() < lastTaskWake.until && sameMain(row, lastTaskWake.target))
      return lastTaskWake.result;
    // Once sent, one caller leaving must not cancel a second caller's request.
    const result = send(row.idempotencyKey, AbortSignal.timeout(10_000)).catch(() => undefined);
    const wake = { target: row, until: Date.now() + 30_000, result };
    lastTaskWake = wake;
    void result.then((status) => {
      if (status === 429) wake.until = Date.now() + 60_000;
    });
    return result;
  }

  async function request(
    ownerId: UserId,
    environmentId: EnvironmentId,
    signal: AbortSignal,
    task?: Target,
  ) {
    const row = await target(options.database, ownerId, task ? "identify" : "wake");
    if (!row || row.environmentId !== environmentId || (task && !sameMain(row, task)))
      throw new OpensteerError({
        code: "conflict",
        message: "Check this computer’s connection and access before trying again.",
      });
    // The same main may already have reconnected since the task's first read.
    if (task && !row.canWake) return;
    // One request, with no scheduled retries and no queued task.
    const status = task
      ? await taskWake(row, signal)
      : await send(row.idempotencyKey, signal).catch(() => undefined);
    if (status === 204) return;
    if (status === 409)
      throw new OpensteerError({
        code: "conflict",
        reason: "workspace-stopped",
        message: "Linux was stopped manually. Start it in Cloud Computer settings.",
      });
    throw new OpensteerError({
      code: "runner_offline",
      message: "Couldn’t confirm a wake request. Check Linux in Cloud Computer settings.",
      ...(task && (status === undefined || status === 408 || status === 429 || status >= 500)
        ? { retryable: true, next: "Retry later with the same operationKey. No task was created." }
        : {}),
    });
  }

  let watchCooldown = 0;
  return {
    // Watches have no dispatch queue. The watch service repeats this
    // read on changes, reconnection or a transient failure. A successful
    // request leaves cold-start retries with Account, just like a run.
    async wakeWatch(
      environmentId: EnvironmentId,
      signal: AbortSignal,
      readOwner: (id: EnvironmentId) => Promise<UserId | undefined>,
    ): Promise<number | undefined> {
      if (
        signal.aborted ||
        runners.isAttached(environmentId) ||
        runners.areAgentsStopped(environmentId)
      )
        return;
      const ownerId = await readOwner(environmentId);
      if (!ownerId || signal.aborted) return;
      const row = await target(options.database, ownerId, "wake");
      if (!row || row.environmentId !== environmentId || signal.aborted) return;
      const remaining = watchCooldown - Date.now();
      if (remaining > 0) return remaining;
      watchCooldown = Date.now() + 30_000;
      const status = await send(row.idempotencyKey, signal).catch(() => undefined);
      if (signal.aborted) return;
      if (status === 429) watchCooldown = Date.now() + 60_000;
      // Account refuses an owner stop or a removed workspace. Neither
      // permits a retry. A later explicit start will reconcile the watch.
      if (status === undefined || status === 429 || status === 408 || status >= 500)
        return Math.max(1, watchCooldown - Date.now());
      return undefined;
    },
    onPending: managedWorkspaceWake(
      {
        ...options,
        disconnected: (id) => !runners.isAttached(id) && !runners.areAgentsStopped(id),
        enrollment: async (commands) => {
          const ids = await environmentsToWake(options.database, commands);
          if (!ids.length) return undefined;
          const row = await workspaceEnrollments(options.database, options.mainEnvironment)
            .where("executionEnvironments.id", "in", ids)
            .where("runners.revokedAt", "is", null)
            .executeTakeFirst();
          return row?.idempotencyKey;
        },
      },
      send,
    ),
    // The owner needs the device identity for saved drafts and the removal
    // warning even when Agents is off. Only an offline, enabled device can wake.
    async identify(database: Database, ownerId: UserId) {
      const row = await target(database, ownerId, "identify");
      return row && { environmentId: row.environmentId, canWake: row.canWake };
    },
    request: (ownerId: UserId, environmentId: EnvironmentId, signal: AbortSignal) =>
      request(ownerId, environmentId, signal),
    // Only the deployment's personal Linux main can be started by a connected agent.
    // Keep the enrollment key inside this service, including across a cold start.
    taskMain: options.mainEnvironment && {
      environmentId: options.mainEnvironment,
      async identify(ownerId: UserId) {
        const row = await target(options.database, ownerId, "identify");
        if (!row?.enabled) return;
        return {
          runnerId: row.runnerId,
          canWake: row.canWake,
          request: (signal: AbortSignal) => request(ownerId, row.environmentId, signal, row),
          current: async () => sameMain(await target(options.database, ownerId, "identify"), row),
        };
      },
    },
  };
}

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
        if (!options.runners.createInitialMainEnrollment) denied();
        // This token is one-use like local bootstrap. Account and Host must
        // independently authorize the role. The guest cannot request main.
        const grant = await options.runners.createInitialMainEnrollment(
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
