import { scheduledExecutionId } from "./plugin-execution.js";
export { scheduledExecutionId } from "./plugin-execution.js";
import { currentTaskMode } from "./plugin-workflow-authority-store.js";
import {
  allTools,
  decideAccess,
  pluginGrantResource,
  pluginAccountRule,
  toolScopeOf,
  OpensteerError,
  minThreadAccessMode,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { commitPersonalMutation } from "./personal-mutation.js";
import { RequestStore } from "./request-store.js";
import {
  pluginOn,
  admitExecution,
  authorizeTarget,
  commandNotFoundMessage,
  type AuthoritySubject,
} from "./resource-access.js";
import { companyPluginStanding, ruleUnderCompany } from "./plugin-company.js";
import { defaultPluginRules } from "./plugin-rule-store.js";
import type { DatabaseSchema } from "./schema.js";
import { lockRequestThreads } from "./request-persistence.js";
import { jsonValue } from "./store-primitives.js";

type Db = Kysely<DatabaseSchema>;
type Tx = Transaction<DatabaseSchema>;
const missing = () => new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
const scheduleAuthorityChanged = Symbol("schedule authority changed");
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
        .selectFrom("plugins as plugin")
        .select("plugin.id")
        .where("plugin.ownerId", "=", ownerId)
        .where("plugin.id", "=", pluginId)
        .where("plugin.deleting", "=", false)
        .executeTakeFirst();
      if (!plugin || authorizeTarget(execution, target(pluginId)) !== "read-write") throw missing();
      if (enabled && !(await pluginOn(tx, ownerId, pluginId))) throw missing();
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
  readonly approvedLegacyRun?: true | undefined;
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
    async (tx): Promise<"run" | "wait" | "decline" | "denied" | "stale"> => {
      const enabler = await tx
        .selectFrom("pluginScheduleAuthority")
        .select("enablerConnectionId")
        .where("pluginId", "=", input.pluginId)
        .where("scheduleName", "=", input.schedule)
        .executeTakeFirst();
      if (!enabler) return "decline";
      await lockEnabler(tx, ownerId, enabler.enablerConnectionId);
      const authority = await tx
        .selectFrom("pluginScheduleAuthority")
        .selectAll()
        .where("pluginId", "=", input.pluginId)
        .where("scheduleName", "=", input.schedule)
        .executeTakeFirst();
      if (!authority || authority.enablerConnectionId !== enabler.enablerConnectionId)
        return "decline";
      const holdSchedule = async () => {
        const held = await tx
          .selectFrom("pluginScheduleAuthority")
          .select("pluginId")
          .where("pluginId", "=", input.pluginId)
          .where("scheduleName", "=", input.schedule)
          .where("modeCeiling", "=", authority.modeCeiling)
          .where("enablerConnectionId", "is not distinct from", authority.enablerConnectionId)
          .where("admittedGrantRevision", "is not distinct from", authority.admittedGrantRevision)
          .where("enablerThreadId", "is not distinct from", authority.enablerThreadId)
          .forShare()
          .executeTakeFirst();
        if (!held) throw scheduleAuthorityChanged;
      };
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
      // The enabler's task as it stands now narrows the firing too, as it narrows a workflow step.
      const taskMode = authority.enablerThreadId
        ? await currentTaskMode(tx, ownerId, authority.enablerThreadId)
        : null;
      const mode = minThreadAccessMode(
        execution.mode,
        authority.modeCeiling,
        ...(taskMode ? [taskMode] : []),
      );
      const plugin = await tx
        .selectFrom("plugins as plugin")
        .innerJoin("pluginVersions as version", (join) =>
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
          "plugin.source",
          "version.version",
          "version.sandbox",
          "settings.author",
          "settings.decision",
          "settings.tools",
          "settings.accountRules",
          "settings.askUnlisted",
        ])
        .where("plugin.id", "=", input.pluginId)
        .where("plugin.ownerId", "=", ownerId)
        .where("plugin.deleting", "=", false)
        .executeTakeFirst();
      const grant = execution.agentConnection?.grant;
      const resource = grant && pluginGrantResource(grant, target(input.pluginId).target);
      if (!plugin || plugin.sandbox?.deploymentId !== input.deploymentId) return "decline";
      const rule = ruleUnderCompany(
        {
          decision: plugin.decision ?? defaultPluginRules.decision,
          tools: plugin.tools ?? defaultPluginRules.tools,
          accountRules: plugin.accountRules ?? defaultPluginRules.accountRules,
          askUnlisted: plugin.askUnlisted ?? defaultPluginRules.askUnlisted,
        },
        companyPluginStanding(tx, plugin.source),
      );
      const tool = { name: input.tool, readOnly: false };
      const given = resource ? toolScopeOf(resource.access, resource.tools) : allTools;
      // The scheduler resolves the final set of linked accounts at dispatch.
      if (
        decideAccess({ rule, given, tool }).answer !== "allow" &&
        !rule.accountRules.some((own) => {
          const account = resource?.accounts?.find((row) => row.accountId === own.accountId);
          if (
            resource?.accounts &&
            (!account ||
              account.access === "read" ||
              (account.tools && !account.tools.includes(input.tool)))
          )
            return false;
          return (
            decideAccess({
              rule: pluginAccountRule(rule, own, rule.askUnlisted),
              given,
              tool,
            }).answer === "allow"
          );
        })
      )
        return "decline";

      const id = scheduledExecutionId(input.id);
      const caller = authority.enablerConnectionId || authority.enablerThreadId ? id : "personal";
      const previous = await tx
        .selectFrom("pluginExecutions")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      const automatic = input.approvedLegacyRun || mode === "full-access" || mode === "auto";
      const revision = execution.agentConnection?.grantRevision ?? null;
      if (previous && previous.scheduledVersion !== plugin.version) return "stale";
      if (
        previous &&
        (previous.connectionId !== authority.enablerConnectionId ||
          previous.admittedGrantRevision !== revision ||
          previous.terminalEvidenceAt ||
          previous.engineUnsent !== true)
      )
        return "decline";
      const request = previous?.requestId
        ? await new RequestStore(tx).get(previous.requestId)
        : null;
      if (request && request.status === "pending") return "wait";
      if (request?.status === "declined") return "denied";
      if (request && request.status !== "fulfilled") return "decline";
      const now = new Date();
      if (previous && request) {
        await holdSchedule();
        await tx
          .updateTable("pluginExecutions")
          .set({
            state: "running",
            handoff: true,
            engineUnsent: null,
            admittedAccessMode: mode,
            caller,
            threadId: authority.enablerThreadId,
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
        // A schedule a live task enabled asks in that task; any other asks the Home's owner.
        const threadId = anchor?.id ?? null;
        await lockRequestThreads(tx, [threadId]);
        await holdSchedule();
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
            caller,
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
      await holdSchedule();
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
          caller,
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
  ).catch((error: unknown) => {
    if (error === scheduleAuthorityChanged) return "decline" as const;
    throw error;
  });
}

export async function scheduleRequestsDecided(
  database: Db,
  runs: readonly { id: string; pluginId: string; schedule: string }[],
) {
  if (!runs.length) return [];
  const { rows } = await sql<{ id: string }>`
    select candidate.id
    from jsonb_to_recordset(${JSON.stringify(runs)}::jsonb)
      as candidate(id text, "pluginId" text, schedule text)
    left join plugin_executions execution on execution.id = 'schedule:' || candidate.id
    left join requests request on request.id = execution.request_id
    left join plugins plugin on plugin.id = candidate."pluginId"
    left join plugin_schedule_authority authority
      on authority.plugin_id = plugin.id and authority.schedule_name = candidate.schedule
    where request.status is distinct from 'pending'
      or plugin.active_version is distinct from execution.scheduled_version
      or authority.plugin_id is null
  `.execute(database);
  return rows.map(({ id }) => id);
}

export async function settlePluginSchedule(
  database: Db,
  runId: string,
  outcome: "completed" | "failed" | "interrupted" | "expired" | "cancelled",
  answered = false,
  reason?: string | null,
) {
  await commitPersonalMutation(database, async (tx) => {
    const row = await tx
      .selectFrom("pluginExecutions")
      .select(["id", "requestId"])
      .where("scheduledRunId", "=", runId)
      .where("terminalEvidenceAt", "is", null)
      .executeTakeFirst();
    if (!row) return;
    if (row.requestId && outcome !== "completed")
      await new RequestStore(tx).cancelPluginRequests(
        [row.requestId],
        outcome === "expired" ? "plugin-expired" : "plugin-interrupted",
      );
    const now = new Date();
    await tx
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
        contactLostAt:
          outcome === "completed" || answered
            ? eb.ref("contactLostAt")
            : sql<Date | null>`coalesce(contact_lost_at, case when handoff then ${now}::timestamptz end)`,
        updatedAt: now,
        reason: eb.fn.coalesce("reason", eb.val(reason ?? null)),
      }))
      .where("id", "=", row.id)
      .where("terminalEvidenceAt", "is", null)
      .execute();
  });
}
