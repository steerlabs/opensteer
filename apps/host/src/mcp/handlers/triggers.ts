import {
  hiddenTarget,
  OpensteerError,
  formatReferenceLink,
  TriggerIdSchema,
  RunIdSchema,
  type RequestId,
  type ThreadId,
  type TriggerId,
  type UserId,
} from "@opensteer/core";
import {
  commandAdmission,
  commandNotFoundMessage,
  type CommandIdentity,
  type CommandRequestOrigin,
  type DatabaseSchema,
} from "@opensteer/database";
import type { HostApiCommand } from "@opensteer/protocol";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { triggerSourceFromInput, type TriggerControlInput } from "@opensteer/triggers";
import type { Kysely } from "kysely";
import { z } from "zod";
import {
  agentAutomationTypes,
  agentCommandDoor,
  type AgentAutomationExecutor,
  type TriggerCommand,
} from "../../commands/agent-door.js";
import {
  dispatchCommand,
  type AgentCommandDoor,
  type AgentCommandOutcome,
  type CommandAuthority,
} from "../../commands/dispatch.js";
import type { CommandRegistry } from "../../commands/registry.js";
import {
  proposerLineageKey,
  type CommandProposer,
  type CommandRequestService,
} from "../../commands/requests.js";
import { callerLineage, callerThread, taskTargetId, type AgentCaller } from "../agent-caller.js";
import { idempotencyKey, operationId } from "../operations.js";
import type { ToolCall } from "./types.js";

export interface AgentTriggerManager {
  manage(
    ownerId: UserId,
    input: TriggerControlInput,
    actorThreadId: ThreadId | null,
    context?: {
      readonly commandIdentity?: Pick<CommandIdentity, "admit">;
      readonly operationKey?: string;
      readonly originConnectionId?: string;
      readonly agentConnectionId?: string;
    },
  ): Promise<unknown>;
  setSecrets?(
    ownerId: UserId,
    input: {
      readonly remove?: readonly string[] | undefined;
      readonly set?: Readonly<Record<string, string>> | undefined;
      readonly triggerId: TriggerId;
    },
    actorThreadId: ThreadId | null,
    commandIdentity?: CommandIdentity | Pick<CommandIdentity, "admit">,
    actorConnectionId?: string,
  ): Promise<{ readonly secretNames: readonly string[] }>;
}

export interface TriggerLineage {
  readonly database?: Kysely<DatabaseSchema>;
  triggerOrigins(
    ownerId: UserId,
    ids: readonly TriggerId[],
  ): Promise<ReadonlyMap<TriggerId, string | null>>;
}

export interface TriggerToolHandlerOptions {
  readonly database?: Kysely<DatabaseSchema>;
  readonly requests?: () => CommandRequestService | undefined;
  readonly secretDigestKey?: Buffer;
  /** Counts an agent's command for the seal's drain (`SealedHome.count`). */
  readonly counted?: AgentCommandDoor["counted"];
  /** Unit-test seam when no PostgreSQL database is wired. */
  readonly door?: (caller: AgentCaller, registry: CommandRegistry) => AgentCommandDoor;
}

const personOnlyHandler = {
  accepts: "person" as const,
  run: async (): Promise<never> => {
    throw new OpensteerError({
      code: "internal",
      message: "Not an automation command",
    });
  },
};

export class TriggerToolHandlers implements AgentAutomationExecutor {
  readonly triggers: AgentTriggerManager;
  readonly lineage: TriggerLineage;
  readonly #database: Kysely<DatabaseSchema> | undefined;
  readonly #requests: () => CommandRequestService | undefined;
  readonly #secretDigestKey: Buffer | undefined;
  readonly #counted: AgentCommandDoor["counted"];
  readonly #customDoor: TriggerToolHandlerOptions["door"];

  constructor(
    triggers: AgentTriggerManager,
    lineage: TriggerLineage,
    options?: TriggerToolHandlerOptions,
  ) {
    this.triggers = triggers;
    this.lineage = lineage;
    this.#database = options?.database ?? lineage.database;
    this.#requests = options?.requests ?? (() => undefined);
    this.#secretDigestKey = options?.secretDigestKey;
    this.#counted = options?.counted;
    this.#customDoor = options?.door;
  }

  #door(caller: AgentCaller, registry: CommandRegistry): AgentCommandDoor {
    if (this.#customDoor) return this.#customDoor(caller, registry);
    if (!this.#database)
      throw new OpensteerError({
        code: "internal",
        message: "Automation door has no database",
      });
    const database = this.#database;
    const requests = this.#requests();
    return agentCommandDoor({
      database,
      registry,
      secretDigestKey: this.#secretDigestKey ?? Buffer.alloc(0),
      ...(this.#counted ? { counted: this.#counted } : {}),
      ...(requests
        ? {
            propose: async (agent, command, ask, face) => {
              // A connected agent asks as itself, in no task; a task's work from its Run or
              // automation.
              const origin: CommandRequestOrigin =
                caller.kind === "connection"
                  ? { connectionId: caller.connectionId }
                  : caller.kind === "run"
                    ? { runId: caller.claims.runId, threadId: caller.thread.id }
                    : caller.program.kind === "watch"
                      ? {
                          watchActivationId: caller.program.activationId,
                          threadId: caller.anchor.id,
                        }
                      : { occurrenceId: caller.program.occurrenceId, threadId: caller.anchor.id };
              return requests.propose({
                ownerUserId: agent.userId,
                command,
                ask,
                face,
                proposer: await triggerProposer(
                  database,
                  caller,
                  "threadId" in origin ? origin.threadId : null,
                ),
                origin,
                callKey: (command as { idempotencyKey: string }).idempotencyKey,
              });
            },
          }
        : {}),
    });
  }

  async execute(
    actor: AgentCaller,
    command: TriggerCommand,
    authority: CommandAuthority,
    options?: { readonly operationKey?: string; readonly ownTask?: true },
  ): Promise<unknown> {
    const actorThreadId = actor.kind === "connection" ? null : callerThread(actor).id;
    const lineage = callerLineage(actor);
    const context = {
      commandIdentity: authority.identity,
      operationKey: options?.operationKey ?? command.idempotencyKey,
      ...(lineage ? { agentConnectionId: lineage.agentConnectionId } : {}),
    };
    let control: TriggerControlInput;
    switch (command.type) {
      case "trigger.create":
        control = {
          operation: "create",
          anchorThreadId: command.input.anchorThreadId,
          idempotencyKey: command.idempotencyKey,
          name: command.input.name,
          script: command.input.script,
          source: command.input.source,
          ...(options?.ownTask ? { ownTask: true } : {}),
        };
        break;
      case "trigger.update":
        control = {
          operation: "update",
          triggerId: command.triggerId,
          expectedRevisionId: command.input.expectedRevisionId,
          ...(command.input.name === undefined ? {} : { name: command.input.name }),
          ...(command.input.script === undefined ? {} : { script: command.input.script }),
          ...(command.input.source === undefined ? {} : { source: command.input.source }),
        };
        break;
      case "trigger.status.set":
        control = {
          operation: "set_status",
          triggerId: command.triggerId,
          status: command.status,
        };
        break;
      case "trigger.run":
        control = {
          operation: "run",
          triggerId: command.triggerId,
          ...(command.payload === undefined ? {} : { payload: command.payload }),
        };
        break;
      case "trigger.cancel":
        control = {
          operation: "cancel",
          triggerId: command.triggerId,
          ...(command.occurrenceId === undefined ? {} : { occurrenceId: command.occurrenceId }),
        };
        break;
      case "trigger.secrets.set": {
        if (!this.triggers.setSecrets) {
          throw new OpensteerError({
            code: "internal",
            message: "Automation secrets are unavailable.",
          });
        }
        const updated = await this.triggers.setSecrets(
          actor.userId,
          {
            triggerId: command.triggerId,
            ...(command.clearAll === true ? { clearAll: true as const } : {}),
            ...(command.remove === undefined ? {} : { remove: command.remove }),
            ...(command.set === undefined ? {} : { set: command.set }),
          },
          actorThreadId,
          context.commandIdentity,
          context.agentConnectionId,
        );
        return {
          secretNames: [...updated.secretNames],
          type: command.type,
        };
      }
      default:
        throw new OpensteerError({ code: "internal", message: "Unexpected automation command" });
    }
    const result = await this.triggers.manage(actor.userId, control, actorThreadId, context);
    if (command.type === "trigger.status.set") return { trigger: result };
    return result;
  }

  #registry(writeKey: string, ownTask?: true): CommandRegistry {
    return Object.fromEntries(
      (Object.keys(commandTable) as CommandType[]).map((type) => [
        type,
        agentAutomationTypes.has(type)
          ? {
              accepts: "any" as const,
              run: async (
                actor: { readonly kind: string },
                command: HostApiCommand,
                extra: { readonly authority: CommandAuthority | null },
              ) => {
                if (actor.kind === "person" || !extra.authority)
                  throw new OpensteerError({ code: "internal", message: "Not the person's door" });
                return this.execute(
                  actor as AgentCaller,
                  command as TriggerCommand,
                  extra.authority,
                  { operationKey: writeKey, ...(ownTask ? { ownTask } : {}) },
                );
              },
            }
          : personOnlyHandler,
      ]),
    ) as unknown as CommandRegistry;
  }

  async read(call: ToolCall<"opensteer_automation_list"> | ToolCall<"opensteer_automation_read">) {
    const { caller, input } = call;
    const lineage = callerLineage(caller);
    const door =
      this.#customDoor || this.#database ? this.#door(caller, this.#registry("read")) : undefined;
    if ("automationId" in input && door) {
      const admission = await door.admit(caller, {
        type: "trigger.cancel",
        idempotencyKey: "read",
        triggerId: input.automationId,
      });
      if (admission.answer === "not_found") throw hiddenTarget("Automation not found", "not_found");
    }
    const output = automationOutput(
      await this.triggers.manage(
        caller.userId,
        "automationId" in input
          ? {
              operation: "get",
              triggerId: input.automationId,
              occurrenceLimit: input.occurrenceLimit,
            }
          : {
              operation: "list",
              limit: input.limit,
              ...(input.systemRole ? { systemRole: input.systemRole } : {}),
            },
        caller.kind === "connection" ? null : callerThread(caller).id,
        lineage?.grant.scope === "selected"
          ? { originConnectionId: lineage.agentConnectionId }
          : undefined,
      ),
    );
    const hasWebhook = (item: Record<string, unknown>) =>
      Boolean(item["webhookRouteKey"]) || Boolean(item["webhook"]);
    const webhookIds = new Set<TriggerId>();
    if (
      output.trigger &&
      (hasWebhook(output.trigger) || Boolean("webhook" in output && output.webhook))
    )
      webhookIds.add(output.trigger.id);
    for (const item of output.triggers ?? []) {
      if (hasWebhook(item)) webhookIds.add(item.id);
    }
    const needsOrigins = Boolean(lineage) || webhookIds.size > 0;
    const origins =
      needsOrigins && output.triggers
        ? await this.lineage.triggerOrigins(
            caller.userId,
            output.triggers.map(({ id }) => id),
          )
        : needsOrigins && output.trigger
          ? await this.lineage.triggerOrigins(caller.userId, [output.trigger.id])
          : undefined;
    const webhookAllowed = new Map<TriggerId, boolean>();
    for (const id of webhookIds) {
      if (!door) {
        webhookAllowed.set(id, false);
        continue;
      }
      const admission = await door
        .admit(caller, {
          type: "trigger.run",
          idempotencyKey: "read-webhook",
          triggerId: id,
        })
        .catch(() => ({ answer: "ask" as const }));
      // Until the door enforces own-lineage for your own agents, also redact foreign-lineage webhooks.
      const ownLineage = lineage
        ? origins?.get(id) === lineage.agentConnectionId
        : origins !== undefined && (origins.get(id) ?? null) === null;
      webhookAllowed.set(id, admission.answer === "now" && ownLineage);
    }
    const redactWebhookField = (webhook: unknown) => {
      if (webhook && typeof webhook === "object" && "scope" in webhook) {
        return { ...(webhook as Record<string, unknown>), url: null };
      }
      return webhook;
    };
    const redactWebhook = <
      T extends {
        readonly id: TriggerId;
        readonly webhookRouteKey?: unknown;
        readonly webhook?: unknown;
      },
    >(
      item: T,
    ): T => {
      if (webhookAllowed.get(item.id)) return item;
      const next: Record<string, unknown> = { ...item };
      if ("webhookRouteKey" in item && item.webhookRouteKey) next.webhookRouteKey = null;
      if ("webhook" in item && item.webhook) next.webhook = redactWebhookField(item.webhook);
      return next as T;
    };
    if (output.trigger) {
      const allowed = webhookAllowed.get(output.trigger.id) ?? false;
      return {
        ...output,
        trigger: redactWebhook(output.trigger),
        ...("webhook" in output && output.webhook && !allowed
          ? {
              webhook: redactWebhookField(output.webhook),
              next: "The webhook address is withheld for this caller.",
            }
          : {}),
      };
    }
    if (!output.triggers) return output;
    const visible =
      lineage?.grant.scope === "selected"
        ? output.triggers.filter(({ id }) => origins?.get(id) === lineage.agentConnectionId)
        : output.triggers;
    return {
      ...output,
      triggers: visible.map(redactWebhook),
    };
  }

  async write(
    call:
      | ToolCall<"opensteer_automation_create">
      | ToolCall<"opensteer_automation_update">
      | ToolCall<"opensteer_automation_control">,
  ) {
    const { caller, input, operationKey } = call;
    const requestId = operationId(
      caller,
      operationKey,
      !("automationId" in input)
        ? "opensteer_automation_create"
        : "action" in input
          ? "opensteer_automation_control"
          : "opensteer_automation_update",
    );
    const writeKey = idempotencyKey(caller, requestId, "trigger.write");
    const actorThreadId = caller.kind === "connection" ? null : callerThread(caller).id;
    const lineage = callerLineage(caller);

    if ("action" in input && input.action === "reschedule") {
      const admitCmd: HostApiCommand = {
        type: "trigger.status.set",
        idempotencyKey: writeKey,
        triggerId: input.automationId,
        status: "active",
      };
      const door = this.#door(caller, this.#registry(writeKey));
      const admission = await door.admit(caller, admitCmd);
      if (admission.answer === "not_found") throw hiddenTarget(commandNotFoundMessage, "not_found");
      if (admission.answer === "ask") throw askAsForbidden(admission.reason, "reschedule");
      const updated = await this.triggers.manage(
        caller.userId,
        {
          operation: "set_next_fire",
          triggerId: input.automationId,
          nextFireAt: input.nextFireAt!,
        },
        actorThreadId,
        {
          commandIdentity: commandAdmission({
            ownerUserId: caller.userId,
            // As the door just admitted it.
            subject: admission.execution!.subject,
            command: admitCmd,
          }),
          operationKey: writeKey,
          ...(lineage ? { agentConnectionId: lineage.agentConnectionId } : {}),
        },
      );
      return {
        ...automationOutput({ trigger: updated }),
        action: "reschedule",
        next: "Next firing rescheduled. Its occurrences in opensteer_automation_read show each run.",
      };
    }

    let command: HostApiCommand;
    let ownTask: true | undefined;
    if (!("automationId" in input)) {
      const anchor = taskTargetId(caller, input.taskId);
      ownTask = input.ownTask ? true : undefined;
      command = {
        type: "trigger.create",
        idempotencyKey: idempotencyKey(caller, requestId, "trigger.create"),
        input: {
          anchorThreadId: anchor,
          name: input.name,
          script: { interpreter: input.script.interpreter ?? null, text: input.script.text },
          source: triggerSourceFromInput(input.source),
        },
      };
    } else if (!("action" in input)) {
      command = {
        type: "trigger.update",
        idempotencyKey: writeKey,
        triggerId: input.automationId,
        input: {
          expectedRevisionId: input.expectedRevisionId,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.script === undefined
            ? {}
            : {
                script: {
                  interpreter: input.script.interpreter ?? null,
                  text: input.script.text,
                },
              }),
          ...(input.source === undefined ? {} : { source: triggerSourceFromInput(input.source) }),
        },
      };
    } else {
      const triggerId = input.automationId;
      switch (input.action) {
        case "pause":
        case "resume":
        case "archive":
          command = {
            type: "trigger.status.set",
            idempotencyKey: writeKey,
            triggerId,
            status:
              input.action === "pause"
                ? "paused"
                : input.action === "resume"
                  ? "active"
                  : "archived",
          };
          break;
        case "run_now":
          command = {
            type: "trigger.run",
            idempotencyKey: writeKey,
            triggerId,
            ...(input.payload === undefined ? {} : { payload: input.payload }),
          };
          break;
        case "cancel_pending":
          command = {
            type: "trigger.cancel",
            idempotencyKey: writeKey,
            triggerId,
            ...(input.occurrenceId === undefined ? {} : { occurrenceId: input.occurrenceId }),
          };
          break;
        default:
          throw new OpensteerError({ code: "internal", message: "Unexpected automation action" });
      }
    }

    const outcome = await dispatchCommand(
      caller,
      command,
      this.#door(caller, this.#registry(writeKey, ownTask)),
    );
    const action = !("automationId" in input)
      ? "create"
      : "action" in input
        ? input.action
        : "update";
    const scriptOrSource =
      ("script" in input && !!input.script) || ("source" in input && !!input.source);
    return toToolWriteResult(outcome, action, scriptOrSource);
  }
}

function askAsForbidden(
  reason: string | undefined,
  action: string,
  scriptOrSource = false,
): OpensteerError {
  const operation =
    action === "update"
      ? scriptOrSource
        ? "Changing the script or source"
        : "Renaming this automation"
      : action === "create"
        ? "Creating this automation"
        : action === "run_now"
          ? "Running this automation now"
          : action === "reschedule"
            ? "Rescheduling the next firing"
            : "Changing this automation";
  const requirement =
    reason === "lineage"
      ? "an agent in the same lineage as the automation’s task"
      : reason === "mode"
        ? scriptOrSource || action === "run_now"
          ? "Full access"
          : "access at least as high as the automation’s task"
        : "the person’s approval";
  return new OpensteerError({
    code: "forbidden",
    reason: "asks-person",
    message: operation + " directly requires " + requirement + ".",
  });
}

function toToolWriteResult(outcome: AgentCommandOutcome, action: string, scriptOrSource: boolean) {
  if (outcome.status === "ask") throw askAsForbidden(outcome.reason, action, scriptOrSource);
  if (outcome.status === "pending")
    return {
      status: outcome.status,
      action,
      requestId: outcome.requestId as RequestId,
      link: formatReferenceLink(outcome.requestId as RequestId, "Request"),
      waitingFor: outcome.waitingFor ?? "approval",
      onPending: outcome.onPending ?? "return",
      next: "The person decides in Opensteer and can edit it before approving. opensteer_request_read shows the decision.",
    };
  const applied =
    outcome.status === "done" ||
    (outcome.status === "answered" && outcome.outcome.status === "done");
  const receipt =
    outcome.status === "done"
      ? automationOutput(outcome.output)
      : { ...outcome, requestId: outcome.requestId as RequestId };
  if (!applied) return { ...receipt, action };
  const saved = action === "create" || action === "update";
  const next = saved
    ? "Automation saved. Its occurrences in opensteer_automation_read show each run and how it ended."
    : action === "run_now"
      ? "Run requested. Its occurrence in opensteer_automation_read shows when it completes."
      : action === "cancel_pending"
        ? "Cancellation processed. canceledOccurrenceIds lists the affected occurrences."
        : "opensteer_automation_read shows its status and recent occurrences.";
  return {
    ...receipt,
    action,
    next,
    ...(saved
      ? {
          accessNote:
            "Opensteer checks access at run time. For access set to Ask first, the person receives a request in Needs you.",
        }
      : {}),
  };
}

async function triggerProposer(
  database: Kysely<DatabaseSchema>,
  caller: AgentCaller,
  taskId: ThreadId | null,
): Promise<CommandProposer> {
  const task = taskId
    ? await database
        .selectFrom("threads")
        .select(["title", "harnessInstanceId"])
        .where("id", "=", taskId)
        .executeTakeFirst()
    : undefined;
  const connectionId =
    caller.kind === "connection" ? caller.connectionId : caller.agentConnection?.agentConnectionId;
  const connection = connectionId
    ? await database
        .selectFrom("agentConnections")
        .select(["label", "grantRevision"])
        .where("id", "=", connectionId)
        .executeTakeFirst()
    : undefined;
  const name =
    caller.kind === "connection"
      ? (connection?.label ?? "A connected agent")
      : caller.kind === "program"
        ? ((
            await database
              .selectFrom("triggers")
              .select("name")
              .where(
                "id",
                "=",
                caller.program.kind === "watch"
                  ? caller.program.triggerId
                  : (
                      await database
                        .selectFrom("triggerOccurrences")
                        .select("triggerId")
                        .where("id", "=", caller.program.occurrenceId)
                        .executeTakeFirstOrThrow()
                    ).triggerId,
              )
              .executeTakeFirst()
          )?.name ?? "An automation")
        : ((
            await database
              .selectFrom("harnessInstances")
              .select("name")
              .where("id", "=", task?.harnessInstanceId ?? ("" as never))
              .executeTakeFirst()
          )?.name ?? "Your agent");
  return {
    kind: caller.kind,
    name: name.slice(0, 200),
    taskTitle: task?.title?.slice(0, 240) ?? null,
    key: await proposerLineageKey(database, caller),
    ...(connectionId && connection
      ? { connectionId, grantRevision: connection.grantRevision }
      : {}),
  };
}

const automation = z.looseObject({
  id: TriggerIdSchema,
  name: z.string(),
  currentRevisionId: z.string().optional(),
});
const automationResult = z.looseObject({
  trigger: automation.optional(),
  triggers: z.array(automation).optional(),
  downstreamRuns: z
    .array(
      z.looseObject({
        run: z.looseObject({ id: RunIdSchema, runOrdinal: z.number() }),
        threadTitle: z.string(),
      }),
    )
    .optional(),
});
function automationOutput(value: unknown) {
  const result = automationResult.parse(value);
  return {
    ...result,
    ...(result.trigger
      ? {
          trigger: {
            ...result.trigger,
            link: formatReferenceLink(result.trigger.id, result.trigger.name),
          },
        }
      : {}),
    ...(result.triggers
      ? {
          triggers: result.triggers.map((trigger) => ({
            ...trigger,
            link: formatReferenceLink(trigger.id, trigger.name),
          })),
        }
      : {}),
    ...(result.downstreamRuns
      ? {
          downstreamRuns: result.downstreamRuns.map((row) => ({
            ...row,
            run: {
              ...row.run,
              link: formatReferenceLink(
                row.run.id,
                `Run ${row.run.runOrdinal} · ${row.threadTitle}`,
              ),
            },
          })),
        }
      : {}),
  };
}
