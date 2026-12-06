import { OpensteerError, minThreadAccessMode, type UserId } from "@opensteer/core";
import type { Kysely, Transaction } from "kysely";
import { createExternalWorkTask } from "./agent-session-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { RequestStore } from "./request-store.js";
import {
  admitExecution,
  authorizeTarget,
  commandNotFoundMessage,
  type AuthoritySubject,
} from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { lockRequestThreads } from "./request-persistence.js";
import { jsonValue } from "./store-primitives.js";

type Db = Kysely<DatabaseSchema>;
type Tx = Transaction<DatabaseSchema>;
const missing = () => new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
const target = (pluginId: string) =>
  ({ kind: "plugin", target: { kind: "installed", pluginId } }) as const;

async function lockEnabler(tx: Tx, ownerId: UserId, connectionId: string | null | undefined) {
  if (!connectionId) return;
  await tx
    .selectFrom("agentConnections")
    .select("id")
    .where("id", "=", connectionId)
    .where("userId", "=", ownerId)
    .forShare()
    .executeTakeFirstOrThrow();
}

export function configurePluginSchedule(
  database: Db,
  ownerId: UserId,
  subject: AuthoritySubject,
  pluginId: string,
  scheduleName: string,
  enabled: boolean,
) {
  return commitPersonalMutation(
    database,
    async (tx) => {
      const first = await admitExecution(tx, { ownerUserId: ownerId, subject });
      await lockEnabler(tx, ownerId, first.agentConnection?.agentConnectionId);
      const execution = first.agentConnection
        ? await admitExecution(tx, { ownerUserId: ownerId, subject })
        : first;
      const plugin = await tx
        .selectFrom("pluginRegistryPlugins")
        .select("id")
        .where("ownerId", "=", ownerId)
        .where("id", "=", pluginId)
        .where("deleting", "=", false)
        .executeTakeFirst();
      if (!plugin || authorizeTarget(execution, target(pluginId)) !== "read-write") throw missing();
      if (!enabled) {
        await tx
          .deleteFrom("pluginScheduleAuthority")
          .where("pluginId", "=", pluginId)
          .where("scheduleName", "=", scheduleName)
          .execute();
        return;
      }
      const values = {
        enablerThreadId: execution.threadId,
        enablerConnectionId: execution.agentConnection?.agentConnectionId ?? null,
        admittedGrantRevision: execution.agentConnection?.grantRevision ?? null,
        modeCeiling: execution.mode,
        updatedAt: new Date(),
      };
      await tx
        .insertInto("pluginScheduleAuthority")
        .values({ pluginId, scheduleName, ...values })
        .onConflict((conflict) =>
          conflict.columns(["pluginId", "scheduleName"]).doUpdateSet(values),
        )
        .execute();
    },
    undefined,
    "non-retrying",
  );
}

export interface ScheduledPluginInvocation {
  readonly id: string;
  readonly pluginId: string;
  readonly schedule: string;
  readonly deploymentId: string;
  readonly tool: string;
  readonly input: import("zod").JSONType;
  readonly approvedLegacyRun?: true;
}

export function scheduledExecutionId(run: string) {
  return `schedule:${run}`;
}

export function admitPluginSchedule(
  database: Db,
  ownerId: UserId,
  input: ScheduledPluginInvocation,
  engineProcess?: NonNullable<
    import("kysely").Selectable<DatabaseSchema["pluginExecutions"]>["engineProcess"]
  >,
) {
  return commitPersonalMutation(
    database,
    async (tx): Promise<"run" | "wait" | "decline"> => {
      const authority = await tx
        .selectFrom("pluginScheduleAuthority")
        .selectAll()
        .where("pluginId", "=", input.pluginId)
        .where("scheduleName", "=", input.schedule)
        .executeTakeFirst();
      if (!authority) return "decline";
      await lockEnabler(tx, ownerId, authority.enablerConnectionId);
      const execution = await admitExecution(tx, {
        ownerUserId: ownerId,
        subject: authority.enablerConnectionId
          ? { kind: "connection", agentConnectionId: authority.enablerConnectionId }
          : { kind: "person" },
      }).catch((error: unknown) => {
        if (error instanceof OpensteerError && ["forbidden", "not_found"].includes(error.code))
          return null;
        throw error;
      });
      if (!execution || authorizeTarget(execution, target(input.pluginId)) !== "read-write")
        return "decline";
      const mode = minThreadAccessMode(execution.mode, authority.modeCeiling);
      const plugin = await tx
        .selectFrom("pluginRegistryPlugins as plugin")
        .innerJoin("pluginRegistryVersions as version", (join) =>
          join
            .onRef("version.pluginId", "=", "plugin.id")
            .onRef("version.version", "=", "plugin.activeVersion"),
        )
        .leftJoin("pluginAgentSettings as settings", (join) =>
          join
            .onRef("settings.pluginId", "=", "plugin.id")
            .onRef("settings.ownerUserId", "=", "plugin.ownerId"),
        )
        .select([
          "plugin.name",
          "version.version",
          "version.sandbox",
          "settings.author",
          "settings.access",
        ])
        .where("plugin.id", "=", input.pluginId)
        .where("plugin.ownerId", "=", ownerId)
        .where("plugin.deleting", "=", false)
        .executeTakeFirst();
      if (
        !plugin ||
        plugin.sandbox?.deploymentId !== input.deploymentId ||
        (plugin.access && plugin.access !== "all")
      )
        return "decline";

      const id = scheduledExecutionId(input.id);
      const previous = await tx
        .selectFrom("pluginExecutions")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      const automatic = input.approvedLegacyRun || mode === "full-access" || mode === "auto";
      const revision = execution.agentConnection?.grantRevision ?? null;
      if (
        previous &&
        (previous.scheduledVersion !== plugin.version ||
          previous.connectionId !== authority.enablerConnectionId ||
          previous.admittedGrantRevision !== revision ||
          previous.terminalEvidenceAt ||
          previous.engineUnsent !== true)
      )
        return "decline";
      const request = previous?.requestId
        ? await new RequestStore(tx).get(previous.requestId)
        : null;
      if (request && request.status === "pending") return "wait";
      if (
        request &&
        (request.status !== "fulfilled" ||
          request.response?.kind !== "choice" ||
          request.response.optionId !== "accept")
      )
        return "decline";
      const now = new Date();
      if (previous && request) {
        await tx
          .updateTable("pluginExecutions")
          .set({
            state: "running",
            handoff: true,
            engineUnsent: null,
            admittedAccessMode: mode,
            engineProcess: engineProcess ? jsonValue(engineProcess) : null,
            updatedAt: now,
          })
          .where("id", "=", id)
          .execute();
        return "run";
      }
      if (!automatic && !request) {
        const anchor =
          authority.enablerThreadId &&
          (await tx
            .selectFrom("threads")
            .select("id")
            .where("id", "=", authority.enablerThreadId)
            .where("createdBy", "=", ownerId)
            .where("removedAt", "is", null)
            .where("status", "!=", "archived")
            .executeTakeFirst());
        const threadId =
          anchor?.id ??
          (await createExternalWorkTask(
            tx,
            ownerId,
            authority.enablerConnectionId,
            mode,
            `${plugin.name}: ${input.schedule}`.slice(0, 240),
          ));
        await lockRequestThreads(tx, [threadId]);
        const approval = await new RequestStore(tx).create(
          {
            callId: id,
            originatingHomeKey: id,
            originatingThreadId: threadId,
            kind: "plugin.approval",
            mode: "durable",
            requestedBy: ownerId,
            requiredActor: "owner",
            payload: { kind: "plugin.approval", executionId: id, interactionId: input.id },
            presentation: {
              kind: "choice",
              title: `${plugin.name}: ${input.schedule}`.slice(0, 240),
              detail: "Allow this scheduled invocation once?",
              options: [
                { id: "accept", label: "Allow once", hint: "allow-once" },
                { id: "decline", label: "Decline", hint: "reject-once" },
              ],
              plugin: {
                plugin: { id: input.pluginId, name: plugin.name, author: plugin.author ?? "agent" },
                decision: {
                  kind: "approval",
                  executionId: id,
                  tool: input.tool,
                  arguments: input.input,
                },
              },
            },
          },
          tx,
        );
        await tx
          .insertInto("pluginExecutions")
          .values({
            id,
            ownerUserId: ownerId,
            threadId,
            scheduledRunId: input.id,
            scheduledVersion: plugin.version,
            connectionId: authority.enablerConnectionId,
            admittedAccessMode: mode,
            admittedGrantRevision: revision,
            caller: "personal",
            mode: "automatic",
            state: "waiting",
            engineUnsent: true,
            handoff: false,
            requestId: approval.request.id,
            interactionId: input.id,
            runId: null,
            occurrenceId: null,
            watchActivationId: null,
            result: null,
            reason: null,
          })
          .execute();
        return "wait";
      }
      await tx
        .insertInto("pluginExecutions")
        .values({
          id,
          ownerUserId: ownerId,
          threadId: authority.enablerThreadId,
          scheduledRunId: input.id,
          scheduledVersion: plugin.version,
          connectionId: authority.enablerConnectionId,
          admittedAccessMode: mode,
          admittedGrantRevision: revision,
          caller: "personal",
          mode: "automatic",
          state: "running",
          engineUnsent: null,
          engineProcess: engineProcess ? jsonValue(engineProcess) : null,
          handoff: true,
          requestId: null,
          interactionId: null,
          runId: null,
          occurrenceId: null,
          watchActivationId: null,
          result: null,
          reason: null,
        })
        .execute();
      return "run";
    },
    undefined,
    "non-retrying",
  );
}

export async function scheduleRequestDecided(database: Db, runId: string) {
  const row = await database
    .selectFrom("pluginExecutions as execution")
    .leftJoin("requests as request", "request.id", "execution.requestId")
    .select("request.status")
    .where("execution.scheduledRunId", "=", runId)
    .executeTakeFirst();
  return row?.status !== "pending";
}

export async function settlePluginSchedule(
  database: Db,
  runId: string,
  outcome: "completed" | "failed" | "interrupted" | "expired",
  answered = false,
) {
  const now = new Date();
  const row = await database
    .updateTable("pluginExecutions")
    .set(({ eb }) => ({
      state: eb
        .case()
        .when("contactLostAt", "is not", null)
        .then("interrupted" as const)
        .when(eb.and([eb.val(outcome === "failed" && !answered), eb("handoff", "=", true)]))
        .then("interrupted" as const)
        .else(outcome)
        .end(),
      terminalEvidenceAt: now,
      contactLostAt: eb.fn.coalesce(
        "contactLostAt",
        outcome === "completed" || answered
          ? eb.val(null)
          : eb.case().when("handoff", "=", true).then(now).else(null).end(),
      ),
      updatedAt: now,
    }))
    .where("scheduledRunId", "=", runId)
    .where("terminalEvidenceAt", "is", null)
    .returning("requestId")
    .executeTakeFirst();
  if (row?.requestId && outcome !== "completed")
    await new RequestStore(database).cancelPluginRequests(
      [row.requestId],
      outcome === "expired" ? "plugin-expired" : "plugin-interrupted",
    );
}
