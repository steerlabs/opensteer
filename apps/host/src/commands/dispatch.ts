import {
  AgentConnectionIdSchema,
  commandAgentReceipt,
  hiddenTarget,
  OpensteerError,
} from "@opensteer/core";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import {
  runCommandEffect,
  type CommandAttempts,
  type CommandEffectStatus,
} from "./command-effect.js";
import { assertCommandWithinCompany } from "../company/company-limits.js";
import { sanitizeCommandRequestWithSecretDigests } from "./secret-digest.js";
import {
  admitCommand,
  AgentConnectionStore,
  assertCommandAdmitted,
  assertHomeMayStartWork,
  commandAdmission,
  commandCallerHolder,
  commandHolds,
  commandUnavailable,
  commandNotFoundMessage,
  commandSubject,
  connectionAdmissionSubject,
  OpensteerStore,
  personFirst,
  TriggerStore,
  type AuthoritySubject,
  type CommandAdmission,
  type CommandAskReason,
  type CommandHolder,
  type CommandUnavailable,
  type CommandIdentity,
  type Company,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  commandSchemaVariants,
  parseCommandArguments,
  retiredCommand,
  type HostApiCommand,
  type HostApiCommandOutput,
  type HostApiServerContext,
} from "@opensteer/protocol";
import {
  commandAgentOutput,
  commandRow,
  commandTable,
  type CommandAnsweredAsk,
  type CommandRow,
  type CommandType,
} from "@opensteer/protocol/command-table";
import type { Kysely } from "kysely";
import { companyGateCommands } from "../company/company-gate.js";
import type { CompanyService } from "../company/company-service.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { isPersonActor, type Actor, type CommandProposal, type PersonActor } from "./actor.js";
import type { CommandHandler, CommandRegistry } from "./registry.js";
import type { CommandProposed } from "./requests.js";

/**
 * What an agent's command came to. `done`: it ran, and `output` is what an agent may read of the
 * result. `ask`: it waits for the person; nothing ran. When it is the answer to an ask the person
 * already has (a Request, a consent), `answers` names that ask, and no other opens.
 */
export type AgentCommandOutcome =
  | { readonly status: "done"; readonly output: unknown }
  | {
      readonly status: "ask";
      readonly reason: CommandAskReason;
      readonly answers?: CommandAnsweredAsk;
    }
  /**
   * The person has a Request for it: this one, or the same ask open, or (with `answers`) the
   * Request this command would have answered.
   */
  | {
      readonly status: "pending";
      readonly requestId: string;
      readonly reason: CommandAskReason;
      readonly existing: boolean;
      readonly onPending?: "hold" | "notify" | "return";
      readonly waitingFor?: "person-action" | "approval";
      readonly answers?: CommandAnsweredAsk;
    }
  /** The person declined this ask within the last day: answered at once, nothing opened. */
  | { readonly status: "declined"; readonly requestId: string }
  /** The same call again, after its Request ended unapproved: what became of it. */
  | {
      readonly status: "withdrawn" | "closed" | "person-says-done" | "done-by-person";
      readonly requestId: string;
    }
  /** The same call again, after the person approved it: what it came to. */
  | {
      readonly status: "answered";
      readonly requestId: string;
      readonly outcome: import("@opensteer/core").CommandRequestOutcome;
    };
/** The earlier name of the waiting outcome. */
export type CommandAsk = Extract<AgentCommandOutcome, { readonly status: "ask" }>;

/** Gives the caller access to the effect's status separately from its result. */
export type ObserveCommandEffect = (
  type: CommandType,
  status: () => CommandEffectStatus | Promise<CommandEffectStatus>,
) => void;
/** Registers evidence for a handler whose reply can be lost after it commits. */
type RegisterCommandReceipt = (committed: () => Promise<boolean>) => void;

export interface CommandDoor {
  readonly agentReason?: string | undefined;
  readonly registry: CommandRegistry;
  /**
   * The company's limits on what may be added, for the person and for every agent. A stand-in
   * door has none.
   */
  readonly company?: Pick<Company, "policy">;
  /**
   * Which pending proposals a successful change on the person's own screen satisfied.
   */
  readonly afterPerson?: (
    actor: PersonActor,
    command: HostApiCommand,
    output: HostApiCommandOutput,
  ) => Promise<void>;
  /**
   * The one rule for the person's changes while this Home is sealed for a move
   * (`SealedHome.run`): refused, or, when it only takes authority away, applied after the
   * move ends.
   */
  readonly sealedHome?: <T>(command: HostApiCommand, apply: () => Promise<T>) => Promise<T>;
  /** While this Home waits for its company the person can only join it and sign out. */
  readonly companyGate?: Pick<CompanyService, "closed" | "refusal">;
  /** Where an outside command's attempt is recorded and settled (G4); a stand-in door has none. */
  readonly attempts?: CommandAttempts;
}
/** The door as an agent meets it: the same registry, and the one admission. */
export interface AgentCommandDoor extends CommandDoor {
  readonly observeEffect?: ObserveCommandEffect | undefined;
  readonly signal?: AbortSignal | undefined;
  /**
   * Counts this command as running from before its admission until it finishes
   * (`SealedHome.count`), so a seal for a move waits for it and its change is in the
   * snapshot.
   */
  readonly counted?: <T>(apply: () => Promise<T>) => Promise<T>;
  /** Private Host HMAC key (derived from credentialKey) for secret-field idempotency digests. */
  readonly secretDigestKey: Buffer;
  readonly admit: (
    caller: AgentCaller,
    command: HostApiCommand,
    /** What the door just read of this caller, which admission reuses where it can. */
    holder?: CommandHolder,
  ) => Promise<CommandAdmission>;
  /**
   * What the caller holds as the Home has it now, never as it was at sign-in: its scope and
   * effective grant (null for your own agents) and its live mode; `gone` once it may not act.
   */
  readonly scope: (caller: AgentCaller) => Promise<CommandHolder | "gone">;
  /**
   * Set only for opensteer_command itself: a type this caller reaches only through a dedicated
   * tool is refused here, as its listing and lookup refuse it.
   */
  readonly refuseDirect?: (type: CommandType, holder: CommandHolder) => Error | undefined;
  /** The last admission, in the transaction that records the attempt (G3). */
  readonly readmit?: (
    transaction: Kysely<DatabaseSchema>,
    caller: AgentCaller,
    command: HostApiCommand,
    /** The subject the door admitted it as. */
    subject: AuthoritySubject,
  ) => Promise<void>;
  /** Opens the person's Request for a command that waits for them; without it, `ask` is returned. */
  readonly propose?: (
    caller: AgentCaller,
    command: HostApiCommand,
    ask: CommandAsk,
    face: number | undefined,
  ) => Promise<CommandProposed>;
  /**
   * Advisory check for a connectionless agent on a plugin command: whether
   * the proposed connection creates or widens the plugin's active binding (the binding's row lock
   * decides authoritatively at commit).
   */
  readonly pluginBindingWidens?: (
    caller: AgentCaller,
    command: Extract<
      HostApiCommand,
      { readonly type: "plugins.publish" | "plugins.connection.set" }
    >,
  ) => Promise<boolean>;
}

/**
 * The subject an agent is admitted as: a connection as its open direct work when it has some, so
 * that work is its own (G2d); anyone else as its credential says.
 */
function admittedSubject(database: Kysely<DatabaseSchema>, caller: AgentCaller) {
  return caller.kind === "connection"
    ? connectionAdmissionSubject(database, caller.connectionId)
    : Promise.resolve(commandSubject(caller.key));
}

/** What the caller holds, from the one admission's own read of it. */
export function agentCommandScope(database: Kysely<DatabaseSchema>): AgentCommandDoor["scope"] {
  return async (caller) =>
    commandCallerHolder(database, caller.userId, await admittedSubject(database, caller));
}

/**
 * The asking agent's own standing, read again in the transaction that writes: a Run's tool grant
 * and a program's binding. `admitCommand` reads a connection's there itself.
 */
export async function assertCallerStanding(
  transaction: Kysely<DatabaseSchema>,
  caller: AgentCaller,
): Promise<void> {
  if (caller.kind === "run") await new OpensteerStore(transaction).assertActiveGrant(caller.claims);
  else if (caller.kind === "program") {
    const triggers = new TriggerStore(transaction);
    if (caller.program.kind === "trigger")
      await triggers.assertActiveExecutionBinding(caller.program);
    else await triggers.assertActiveWatchBinding(caller.program);
  }
}

/** The last admission before an outside command acts, as the door admitted it (G3). */
export function agentCommandReadmission(): NonNullable<AgentCommandDoor["readmit"]> {
  return async (transaction, caller, command, subject) => {
    // An agent changes nothing while this Home is held (sealed for a move, or waiting for its
    // lease), as its direct tools do not.
    await assertHomeMayStartWork(transaction);
    await assertCommandAdmitted(transaction, { ownerUserId: caller.userId, subject, command });
  };
}

/**
 * Advisory check for a connectionless agent on a plugin command: whether
 * setting the proposed connection would create or widen the plugin's active binding. The binding's
 * row lock decides authoritatively at commit.
 */
export function agentPluginBindingWidens(
  database: Kysely<DatabaseSchema>,
): NonNullable<AgentCommandDoor["pluginBindingWidens"]> {
  const connections = new AgentConnectionStore(database);
  return async (caller, command) => {
    if (!command.connection) return false;
    return connections.wouldPluginBindingWiden({
      userId: caller.userId,
      pluginId: command.pluginId,
      connection: command.connection,
    });
  };
}

/** `admitCommand` for an agent the Home authenticated, from its live execution. */
export function agentCommandAdmission(database: Kysely<DatabaseSchema>): AgentCommandDoor["admit"] {
  return async (caller, command, holder) => {
    await assertHomeMayStartWork(database);
    return admitCommand(database, {
      ownerUserId: caller.userId,
      // Tree Stop readmits this subject inside the transaction that stops the task.
      subject:
        command.type === "thread.stop" && caller.kind === "connection" && caller.chat
          ? {
              kind: "connection",
              agentConnectionId: caller.connectionId,
              chat: {
                conversationId: caller.chat.conversationId,
                externalUserId: caller.chat.sender.externalUserId,
                revision: caller.chat.revision,
              },
            }
          : await admittedSubject(database, caller),
      command,
      ...(holder?.execution ? { execution: holder.execution } : {}),
    });
  };
}

const notFound = () => hiddenTarget(commandNotFoundMessage, "not_found");

/** A type the table doesn't know is invalid input, not a concealed target: say so plainly. */
export const unknownCommandType = () =>
  new OpensteerError({
    code: "bad_request",
    reason: "unknown-command-type",
    message: "No such command type. Use opensteer_commands with query or family to find one.",
  });

/** These facts describe the caller alone. Never use them to explain a target lookup. */
export function commandRefusal(unavailable: CommandUnavailable, caller: AgentCaller) {
  const messages = {
    "person-only": "Only the person can do this, in Opensteer.",
    "selected-grant": "This connection has selected access. That command needs whole-Home access.",
    "other-connection": "That belongs to another connection. Connected agents can't use it.",
    "caller-kind":
      caller.kind === "program"
        ? "Automations can't do this. It acts with the person's session."
        : "This caller can't act with the person's session.",
    "not-held":
      caller.kind === "connection" || caller.agentConnection
        ? "This connection doesn't have access to that command."
        : "That command isn't offered to this caller.",
  };
  return new OpensteerError({
    code: "forbidden",
    reason: unavailable,
    message: messages[unavailable],
  });
}

// Each Home has one attempt store. Share only the work of overlapping, identical personal
// requests. Each distinct key still gets its own durable answer if that window reconnects.
type CopyFlight = {
  readonly requests: Map<string, Promise<HostApiCommandOutput>>;
  work?: Promise<HostApiCommandOutput>;
};
const liveCopies = new WeakMap<CommandAttempts, Map<string, CopyFlight>>();

function personalCopy(
  attempts: CommandAttempts,
  actor: PersonActor,
  command: Extract<HostApiCommand, { type: "browser.sign-in.copy" }>,
  runHandler: () => Promise<HostApiCommandOutput>,
): Promise<HostApiCommandOutput> {
  const { type, from, to, sites, idempotencyKey } = command;
  const scope = JSON.stringify([actor.userId, from, to, sites]);
  const copies = liveCopies.get(attempts) ?? new Map<string, CopyFlight>();
  liveCopies.set(attempts, copies);
  const flight: CopyFlight = copies.get(scope) ?? { requests: new Map() };
  copies.set(scope, flight);
  const previous = flight.requests.get(idempotencyKey);
  if (previous) return previous;
  const request = runCommandEffect({
    row: commandRow(type) as CommandRow,
    attempts,
    attempt: {
      requestedBy: actor.userId,
      callerKey: "person",
      connectionId: null,
      type,
      idempotencyKey,
      // A key joining work already under way needs a replay guard, not another visible notice.
      ...(flight.work ? {} : { copy: { from, to } }),
    },
    // An old key can replay without supplying the answer to a new request.
    act: () => (flight.work ??= runHandler()),
  })
    .then((effect) => {
      if (effect.status === "done") return effect.output;
      if (effect.status === "failed") throw effect.error;
      if (effect.output) return effect.output;
      throw effect.error instanceof OperationOutcomeUnknown
        ? effect.error
        : new OperationOutcomeUnknown(
            effect.receipt?.progress.message ??
              "This change may have happened. Check before trying again.",
          );
    })
    .finally(() => {
      flight.requests.delete(idempotencyKey);
      if (!flight.requests.size) copies.delete(scope);
    });
  flight.requests.set(idempotencyKey, request);
  return request;
}

/**
 * The one door every Home command passes. The person's command runs as it always has: no
 * statement before the handler, the same handler; only an actor `personActor` made is the person.
 * An agent's command is, in this order: a known type the caller holds, then parsed and admitted
 * by the one rule, and not found if it is outside the agent's reach; free of anything only the
 * person types; then run by a handler written for agents, with the authority the store rechecks at
 * commit, or put to the person.
 */
export function dispatchCommand(
  actor: PersonActor,
  command: HostApiCommand,
  door: CommandDoor,
  context: HostApiServerContext,
): Promise<HostApiCommandOutput>;
export function dispatchCommand(
  actor: AgentCaller,
  command: HostApiCommand,
  door: AgentCommandDoor,
): Promise<AgentCommandOutcome>;
export async function dispatchCommand(
  actor: Actor,
  command: HostApiCommand,
  door: CommandDoor | AgentCommandDoor,
  context?: HostApiServerContext,
): Promise<HostApiCommandOutput | AgentCommandOutcome> {
  if (actor.kind === "person") {
    // A copy, a cast or a structural look-alike is not the person.
    if (!isPersonActor(actor))
      throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
    if (!context) throw new OpensteerError({ code: "internal", message: "Missing request" });
    if (door.companyGate?.closed && !companyGateCommands.has(command.type))
      throw door.companyGate.refusal();
    assertCommandWithinCompany(door.company?.policy ?? null, command);
    const handler = door.registry[command.type] as CommandHandler<HostApiCommand["type"]>;
    const row = commandRow(command.type) as CommandRow;
    const runHandler = () =>
      handler.accepts === "person"
        ? handler.run(actor, command as never, context)
        : handler.run(actor, command as never, { context, authority: null });
    const apply = async (): Promise<HostApiCommandOutput> => {
      // A person's own sign-in copy uses the same durable attempt and receipt as an agent's so a
      // repeated key replays without overwriting newer sign-ins and `unknown` survives a restart.
      // An approved agent Request is already wrapped in `CommandRequestService.approve`.
      if (!actor.proposal && door.attempts && command.type === "browser.sign-in.copy")
        return personalCopy(door.attempts, actor, command, runHandler);
      return runHandler();
    };
    // Its writes go first until it answers: the person waits for that, also where it takes minutes
    // (a copy of sign-ins), and such a command writes little.
    const output = await personFirst(true, () =>
      door.sealedHome ? door.sealedHome(command, apply) : apply(),
    );
    // Only a successful personal write can satisfy a proposal completed on its own screen.
    // It is a receipt of what already happened: if it cannot be written, the person's command
    // still answers what it did (so they never do it twice), and the asks stay pending, to be
    // answered still (rule 4).
    if (door.afterPerson && (row.secretFields?.length || row.personProposal))
      await door.afterPerson(actor, command, output).catch((error: unknown) => {
        console.warn("The person's command ran; settling the asks it answers failed", {
          type: command.type,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return output;
  }
  if (!("admit" in door))
    throw new OpensteerError({ code: "internal", message: "This door admits no agent" });
  if (!Object.hasOwn(commandTable, command.type)) {
    // Kept for 0.1.808: a type it retired names what replaced it, only to a caller that holds the
    // replacement (or a command on the same subject when replaced by a Request); to any other
    // caller it reads as nothing at all, as any other unknown type does.
    const retired = retiredCommand(command.type);
    if (retired) {
      const holder = await door.scope(actor);
      if (holder !== "gone") {
        const required = retired.heldWith ?? [retired.now];
        if (
          required.some(
            (type) =>
              Object.hasOwn(commandTable, type) && commandHolds(type as CommandType, holder),
          )
        )
          throw new OpensteerError({ code: "bad_request", message: retired.message });
      }
    }
    throw unknownCommandType();
  }
  const row = commandRow(command.type) as CommandRow;
  // Explain type policy before parsing any input or looking up any target.
  const holder = await door.scope(actor);
  if (holder === "gone") throw notFound();
  const unavailable = commandUnavailable(command.type, holder);
  if (unavailable) throw commandRefusal(unavailable, actor);
  const direct = door.refuseDirect?.(command.type, holder);
  if (direct) throw direct;
  // A type it holds is read with its schema; what is wrong with it may be said. A value only the
  // person types is left out by the agent, so a schema that requires it reads the rest without it.
  const parsed = parseHeld(holder, command);
  if (!parsed.success) {
    const customReason = parsed.error.issues.find(
      (issue) =>
        issue.code === "custom" &&
        "params" in issue &&
        typeof issue.params === "object" &&
        issue.params !== null &&
        typeof (issue.params as { readonly reason?: unknown }).reason === "string",
    ) as { readonly params?: { readonly reason?: string } } | undefined;
    throw new OpensteerError({
      code: "bad_request",
      ...(customReason?.params?.reason ? { reason: customReason.params.reason } : {}),
      message: `That ${command.type} command is not valid: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; ")}`.slice(0, 1_000),
    });
  }
  const admitted = parsed.data as HostApiCommand;
  // Said before anyone is asked: the person cannot approve it either.
  assertCommandWithinCompany(door.company?.policy ?? null, admitted);
  const act = () => dispatchAdmittedAgentCommand(door, actor, admitted, row, holder);
  return door.counted ? door.counted(act) : act();
}

/** From the one admission to the answer: what the seal for a move waits for (`counted`). */
async function dispatchAdmittedAgentCommand(
  door: AgentCommandDoor,
  actor: AgentCaller,
  command: HostApiCommand,
  row: CommandRow,
  holder: CommandHolder,
): Promise<AgentCommandOutcome> {
  const admission = await door.admit(actor, command, holder);
  if (admission.answer === "not_found") throw notFound();
  // Only unparented plugin creations and widenings need a separate decision against live state.
  const needsApproval =
    admission.answer === "now" &&
    !admission.execution?.agentConnection &&
    (command.type === "plugins.publish" || command.type === "plugins.connection.set") &&
    command.connection != null &&
    (door.pluginBindingWidens ? await door.pluginBindingWidens(actor, command) : true);
  const runsNow = admission.answer === "now" && !needsApproval;
  assertNoSecretPaths(row, command, runsNow);
  door.signal?.throwIfAborted();
  if (runsNow) {
    // Every type the rule can run has the agents' handler (`listing-truth.test.ts` holds it).
    const handler = door.registry[command.type] as CommandHandler<HostApiCommand["type"]>;
    if (row.personProposal || handler.accepts !== "any")
      throw new OpensteerError({
        code: "internal",
        message: `No agent handler for ${command.type}`,
      });
    // One subject from here on: the one the door just admitted, read again at every later step.
    const subject = admission.execution?.subject;
    if (!subject)
      throw new OpensteerError({
        code: "internal",
        message: "An agent's admission names its subject",
      });
    let status: CommandEffectStatus = "unknown";
    let committed: (() => Promise<boolean>) | undefined;
    const { observeEffect } = door;
    const authority = commandAuthority(
      actor,
      subject,
      command,
      row,
      door.secretDigestKey,
      door.agentReason,
      observeEffect &&
        ((read) => {
          committed = read;
        }),
    );
    observeEffect?.(command.type, async () => {
      // A durable commit can settle an effect whose handler has not received its reply.
      const landed = status === "unknown" && (await committed?.().catch(() => false));
      return status === "unknown" && landed ? "done" : status;
    });
    const readmit = door.readmit;
    const effect = await runCommandEffect({
      row,
      record: handler.record === true,
      attempts: door.attempts,
      attempt: {
        requestedBy: actor.userId,
        callerKey: actor.key,
        connectionId:
          actor.kind === "connection"
            ? actor.connectionId
            : (actor.agentConnection?.agentConnectionId ?? null),
        type: command.type,
        idempotencyKey: (command as { readonly idempotencyKey: string }).idempotencyKey,
      },
      readmit: readmit ? (transaction) => readmit(transaction, actor, command, subject) : undefined,
      onStatus: (next) => {
        status = next;
      },
      act: (replaying) => {
        if (
          replaying &&
          (command.type === "plugins.server.start" ||
            command.type === "plugins.server.stop" ||
            command.type === "plugins.server.uninstall")
        )
          return Promise.resolve({ type: command.type });
        return handler.run(actor, command as never, { context: null, authority, replaying });
      },
    });
    if (effect.status === "done")
      return { status: "done", output: commandAgentOutput(command, effect.output) };
    if (effect.status === "failed") throw effect.error;
    // It may have happened: never failed, never retried by the Home (rule 4).
    throw new OperationOutcomeUnknown(
      effect.receipt?.progress.message ??
        "This change may have happened. Check before trying again.",
    );
  }
  const answers =
    row.answersAsk && admission.face !== undefined && row.answersAsk.faces.includes(admission.face)
      ? (row.answersAsk.of as (c: HostApiCommand) => CommandAnsweredAsk)(command)
      : undefined;
  const ask: CommandAsk = {
    status: "ask",
    reason: needsApproval ? "approval" : (admission.reason ?? "mode"),
    ...(answers ? { answers } : {}),
  };
  // An ask about an ask is not a new ask: the agent is pointed at the one the person has.
  if (answers?.kind === "request")
    return {
      status: "pending",
      requestId: answers.id,
      reason: ask.reason,
      existing: true,
      answers,
    };
  if (answers || !door.propose) return ask;
  const proposed = await door.propose(actor, command, ask, admission.face);
  if (proposed.status === "answered") {
    const { status } = proposed.outcome;
    door.observeEffect?.(command.type, () => (status === "running" ? "unknown" : status));
    return {
      ...proposed,
      outcome: commandAgentReceipt(command.type, proposed.outcome, holder.scope !== null),
    };
  } else if (proposed.status === "done-by-person") {
    door.observeEffect?.(command.type, () => "done");
  }
  return proposed.status === "pending" ? { ...proposed, reason: ask.reason } : proposed;
}

/** What a handler written for agents is given: the identity its store admits at commit. */
export interface CommandAuthority {
  readonly agentReason?: string | undefined;
  readonly approved?: NonNullable<CommandProposal["readmit"]>;
  readonly caller: AgentCaller;
  /** The subject the door admitted this command as: every later admission reads it again. */
  readonly subject: AuthoritySubject;
  readonly identity: CommandIdentity;
  readonly registerReceipt?: RegisterCommandReceipt | undefined;
}
const authorities = new WeakSet<object>();
const approvedTasks = new WeakMap<AgentCaller, HostApiCommand>();

export function approvedTaskCommand(caller: AgentCaller) {
  return approvedTasks.get(caller);
}

/** An approved task command uses the standing connection, including an originating task's limit. */
export async function approvedTaskAuthority(
  database: Kysely<DatabaseSchema>,
  userId: AgentCaller["userId"],
  command: HostApiCommand,
  proposal: CommandProposal,
  secretDigestKey: Buffer,
): Promise<CommandAuthority> {
  const { subject, readmit } = proposal;
  if (
    !readmit ||
    subject?.kind !== "connection" ||
    subject.agentConnectionId !== proposal.proposedBy.connectionId
  )
    throw notFound();
  const { execution, answer } = await admitCommand(database, {
    ownerUserId: userId,
    subject,
    command,
  });
  const connection = execution?.agentConnection;
  if (!execution || !connection || answer === "not_found") throw notFound();
  const connectionId = AgentConnectionIdSchema.parse(connection.agentConnectionId);
  const door = commandAuthority(
    {
      kind: "connection",
      userId,
      connectionId,
      key: `connection:${connectionId}`,
      agentConnection: connection,
      accessMode: execution.mode,
      grant: connection.grant,
      grantRevision: connection.grantRevision,
    },
    subject,
    command,
    commandRow(command.type) as CommandRow,
    secretDigestKey,
    undefined,
    undefined,
    async (transaction) => {
      await readmit(transaction);
      if (command.type === "run.interrupt" || command.type === "thread.input.steer") {
        const runId = command.type === "run.interrupt" ? command.runId : command.expectedRunId;
        const run = await transaction
          .selectFrom("runs")
          .select("connectionId")
          .where("threadId", "=", command.threadId)
          .where("id", "=", runId)
          .executeTakeFirst();
        if (
          !run ||
          (command.type === "thread.input.steer"
            ? run.connectionId !== connectionId
            : run.connectionId !== null && run.connectionId !== connectionId)
        )
          throw notFound();
      }
    },
  );
  approvedTasks.set(door.caller, command);
  return door;
}

function commandAuthority(
  caller: AgentCaller,
  subject: AuthoritySubject,
  command: HostApiCommand,
  row: CommandRow,
  secretDigestKey: Buffer,
  agentReason: string | undefined,
  registerReceipt?: RegisterCommandReceipt,
  approved?: CommandProposal["readmit"],
): CommandAuthority {
  const { type, idempotencyKey, ...request } = command as HostApiCommand & {
    readonly idempotencyKey?: string;
  };
  if (!idempotencyKey)
    throw new OpensteerError({ code: "bad_request", message: "A command needs its key" });
  const sanitized = sanitizeCommandRequestWithSecretDigests({
    commandType: type,
    idempotencyKey,
    key: secretDigestKey,
    request: request as Record<string, unknown>,
    secretFields: row.secretFields ?? [],
    userId: caller.userId,
  });
  const authority = Object.freeze({
    agentReason,
    caller,
    subject,
    ...(registerReceipt ? { registerReceipt } : {}),
    ...(approved ? { approved } : {}),
    identity: {
      requestedBy: caller.userId,
      idempotencyKey,
      type,
      request: sanitized,
      authoritySource: {
        kind: "mcp",
        callerKind: caller.kind,
        callerKey: caller.key,
        ...(caller.kind === "connection" && caller.chat?.occurredAt
          ? { chat: { occurredAt: caller.chat.occurredAt } }
          : {}),
        ...(approved && caller.kind === "connection" ? { connectionId: caller.connectionId } : {}),
      },
      ...(approved
        ? { admit: approved }
        : commandAdmission({ ownerUserId: caller.userId, subject, command })),
    },
  });
  authorities.add(authority);
  return authority;
}

/** Whether the door made this authority: a store given one admits it again at commit. */
export function isCommandAuthority(value: unknown): value is CommandAuthority {
  return typeof value === "object" && value !== null && authorities.has(value);
}

/**
 * Reads a command with its own schema, leaving out each secret field it does not carry: the one
 * rule, shared with the Home's reading of a stored proposal (`parseCommandArguments`).
 */
function parseHeld(holder: CommandHolder, command: HostApiCommand) {
  return parseCommandArguments(command as never, {
    variants: commandSchemaVariants(command.type, holder.scope === "selected"),
  });
}

/**
 * A value only the person types never passes through an agent: found by the table's `secretFields`.
 * Only paths explicitly listed in `row.agentMaySet` are allowed when the call runs now (S1).
 */
function assertNoSecretPaths(row: CommandRow, command: HostApiCommand, runsNow: boolean): void {
  const secretFields = row.secretFields;
  if (!secretFields || secretFields.length === 0) return;
  const allowed = runsNow && row.agentMaySet?.length ? new Set(row.agentMaySet) : null;
  for (const path of secretFields) {
    if (allowed?.has(path)) continue;
    let at: unknown = command;
    for (const key of path.split(".")) {
      at = typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined;
      if (at === undefined) break;
    }
    if (at !== undefined)
      throw new OpensteerError({
        code: "bad_request",
        message: `Leave ${path} out: the person types it.`,
      });
  }
}
