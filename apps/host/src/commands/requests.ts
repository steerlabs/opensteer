import { accessChangeTarget, type AccessChange, type AccessTarget } from "@opensteer/protocol";
import { accessRuleChange, accessSubject, companyOf } from "@opensteer/database";
import { installedPluginSources } from "../plugins/engine-storage.js";
import { createHash, randomUUID } from "node:crypto";
import {
  AgentConnectionIdSchema,
  agentConnectionWidened,
  agentGrantNarrowed,
  AgentGrantSchema,
  commandRequestAnswers,
  commandWordsMax,
  OpensteerError,
  raisedBeforeEffect,
  RequestJsonObjectSchema,
  requestTextMaxLength,
  requestTitleMaxLength,
  threadAccessModeAtMost,
  type CommandRequestOutcome,
  type CommandRequestPart,
  type Request,
  type RequestId,
  type RequestPresentation,
  type RequestResponse,
  type AgentGrant,
  type HostRuntimeHomeKind,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
  programsHeld,
} from "@opensteer/core";
import { commandAttempts, laterBy, runCommandEffect, type LaterWork } from "./command-effect.js";
import { homeOffersCommand } from "./owner-commands.js";
import {
  admitCommand,
  readConnectionRowStanding,
  commandNotFoundMessage,
  AgentConnectionStore,
  grantForStorage,
  comparedDigest,
  connectionCompared,
  connectionGrantsAsHeld,
  automationLineageStands,
  commandSubject,
  commandRequestState,
  iphoneScreenMacForSetup,
  listDeviceDrivers,
  proposalSubject,
  standingSubject,
  stillReaches,
  storedProposal,
  withoutProposalFields,
  type AccessStanding,
  type AuthoritySubject,
  type CommandRequestOrigin,
  type CommandRequestOpened,
  type CommandRequestStore,
  type DatabaseSchema,
} from "@opensteer/database";
import { deviceAccess } from "@opensteer/protocol";
import { foldedName, isPlainName, namedOrShown } from "@opensteer/protocol/plain-name";
import type { HostApiCommand, HostApiCommandOutput } from "@opensteer/protocol";
import {
  accessChangeWords,
  accessEffects,
  accessLimitWords,
  accessSubjectWords,
  connectionWords,
  grantBesideWords,
} from "./grant-words.js";
import { CardWords, Sent, type FoundThing, type NamedThing } from "./card-words.js";
import { PersonalActions, type ActionReaders } from "./personal-actions.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  commandAgentOutput,
  commandFace,
  commandResourceKey,
  commandRow,
  commandTable,
  type CommandType,
  type CommandResource,
  type CommandRow,
} from "@opensteer/protocol/command-table";
import {
  commandAskedFace,
  commandEditor,
  commandGives,
  commandSentence,
  type CommandAutomationContext,
  type CommandScriptPlace,
} from "@opensteer/protocol/command-words";
import {
  alsoCoversWords,
  commandPath,
  commandReviewFields,
  commandReviewRows,
  commandReviewText,
  outsideProse,
  quotedName as quoted,
  type CommandReviewNote,
} from "@opensteer/protocol/command-review";
import { sql, type Kysely } from "kysely";
import type { BrowserSourceService } from "../browser/browser-source-service.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import type { CommandAsk } from "./dispatch.js";
import type { PersonActor } from "./actor.js";

/**
 * The root of a proposer's lineage: the top task of a task tree for a Run, the automation for a
 * program, the connection for any of its sessions and Runs. The one open ask, the cap and the
 * remembered decline all count per root, so a child task, another run of the same automation or
 * another session of the same connection is the same proposer. Made only by
 * `proposerLineageKey`.
 */
export type ProposerLineageKey = string & { readonly __proposerLineage: unique symbol };

/** The lineage root of an agent the Home authenticated, from the Home's own rows. */
export async function proposerLineageKey(
  database: Kysely<DatabaseSchema>,
  caller: AgentCaller,
): Promise<ProposerLineageKey> {
  const connectionId =
    caller.kind === "connection" ? caller.connectionId : caller.agentConnection?.agentConnectionId;
  if (connectionId) return `connection:${connectionId}` as ProposerLineageKey;
  if (caller.kind === "program") {
    const triggerId =
      caller.program.kind === "watch"
        ? caller.program.triggerId
        : (
            await database
              .selectFrom("triggerOccurrences")
              .select("triggerId")
              .where("id", "=", caller.program.occurrenceId)
              .executeTakeFirstOrThrow()
          ).triggerId;
    return `automation:${triggerId}` as ProposerLineageKey;
  }
  if (caller.kind !== "run")
    throw new OpensteerError({ code: "internal", message: "Unknown proposer" });
  return `task:${await rootTask(database, caller.thread.id)}` as ProposerLineageKey;
}

/**
 * The top task of a task tree: the lineage root every task delegated or made under another
 * inherits, wherever it is placed.
 */
export async function rootTask(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<ThreadId> {
  const row = await database
    .selectFrom("threads")
    .select("lineageRootThreadId")
    .where("id", "=", threadId)
    .executeTakeFirst();
  return row?.lineageRootThreadId ?? threadId;
}

/** Who proposed a command, as the person knows them. Built by the tool that carried it. */
export interface CommandProposer {
  readonly kind: CommandRequestPart["proposer"]["kind"];
  /** The engine, the automation or the connected agent's label. */
  readonly name: string;
  readonly taskTitle: string | null;
  readonly key: ProposerLineageKey;
  /** The connection whose lineage it works in, if any, and its grant revision when it asked. */
  readonly connectionId?: string;
  readonly grantRevision?: number;
  readonly connectionName?: string;
}

/** What an agent's proposal came to: a Request the person has, or what became of it. */
export type CommandProposed =
  | { readonly status: "done"; readonly output: unknown }
  | {
      readonly status: "pending";
      readonly requestId: RequestId;
      /** The same ask was already open (or this call already opened it). */
      readonly existing: boolean;
      readonly onPending: "hold" | "notify" | "return";
      readonly waitingFor: "person-action" | "approval";
    }
  | { readonly status: "declined"; readonly requestId: RequestId }
  /** The person says they did it themselves; nothing claims it happened. */
  | { readonly status: "person-says-done"; readonly requestId: RequestId }
  /** The person's own command did what was asked: the Home's record. */
  | { readonly status: "done-by-person"; readonly requestId: RequestId }
  | { readonly status: "withdrawn"; readonly requestId: RequestId }
  /** Closed without an answer: the agent could no longer ask for it, or its task ended. */
  | { readonly status: "closed"; readonly requestId: RequestId }
  /** The person approved it: what it came to. */
  | {
      readonly status: "answered";
      readonly requestId: RequestId;
      readonly outcome: CommandRequestOutcome;
    };

/** The form field an app without the command part answers; whatever it sends declines. */
export const commandDecisionFieldId = commandRequestAnswers.field;
const maxResultBytes = 64 * 1_024;
/** Where a script runs on this Home's own computer, by what this Home is (T4). */
const homeScriptPlaces: Readonly<Record<HostRuntimeHomeKind, CommandScriptPlace>> = {
  mac: { where: "on your Mac", name: null, as: "you" },
  windows: { where: "on your PC", name: null, as: "you" },
  linux: { where: "on your computer", name: null, as: "you" },
  "cloud-computer": { where: "on this Cloud Computer", name: null, as: "its user" },
  server: { where: "on this server", name: null, as: "its user" },
};
/**
 * A name from outside the Home, as every approval sentence carries one: quoted, bounded, on one
 * line, with nothing in it that closes the quotes or turns the text around. The shared cleaner,
 * at the shared limit, cuts only where a character starts, and nothing cuts it again.
 */
const quotedName = (value: string | null | undefined) => (value ? quoted(value) : null);

/** A thing of the person's as a card names it, with every id a command may name it by. */
interface ThingName {
  readonly ids: readonly string[];
  readonly platform?: string | null;
  readonly name: string;
  /** Said with the name: a plugin that isn't from the catalog must not pass for one that is. */
  readonly made?: string;
  /** What else a person knows it by. */
  readonly since?: FoundThing["since"];
}
const since = (did: "connected" | "added" | "started", at: Date) => ({
  since: { did, at: at.toISOString() },
});
const thingName = ({ made, name }: ThingName) => `${quoted(name)}${made ?? ""}`;
const fromElsewhere = (author: string | null | undefined) =>
  author === "catalog" ? {} : { made: " (not from the catalog)" };
/** What the proposer is told of a refusal: the Home's words, never the handler's. */
export const commandRefusedWords = "Opensteer refused it, so nothing changed.";

const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

function completedOnDevice(part: CommandRequestPart) {
  return commandTable[part.type as CommandType]?.personProposal !== undefined;
}

/** The same pending command has the same meaning on submission, list and read. */
export function commandWaitingFor(part: CommandRequestPart) {
  return completedOnDevice(part) || part.secretPaths.length
    ? ("person-action" as const)
    : ("approval" as const);
}

function localInputs(row: CommandRow) {
  return [...(row.secretFields ?? []), ...(row.personProposal?.localFields ?? [])];
}

/** The stable goal, without the execution key or inputs supplied on the person’s device. */
export function proposedCommand(row: CommandRow, command: HostApiCommand): Record<string, unknown> {
  return withoutProposalFields(command, ["idempotencyKey", ...localInputs(row)]);
}

const askForTasks = "Ask for Tasks to use files and commands on the main computer.";

/** A proposal is the change the person can actually make. Never turn a request for
 * main-computer files alone into a replacement grant that takes everything away. */
async function proposalForStorage(
  database: Kysely<DatabaseSchema>,
  command: HostApiCommand,
): Promise<HostApiCommand | null> {
  switch (command.type) {
    case "connection.update":
    case "channel.chat.create": {
      if (!command.grant) return command;
      const grant = await grantForStorage(database, command.grant);
      if (grant === command.grant) return command;
      if (
        command.type === "connection.update" &&
        !command.newBrowser &&
        command.label === undefined &&
        command.accessMode === undefined &&
        grant.scope === "selected" &&
        !grant.tasks &&
        !grant.files?.length &&
        !grant.resources.length
      )
        return null;
      return { ...command, grant };
    }
    case "plugins.connection.set":
    case "plugins.publish": {
      if (!command.connection) return command;
      const grant = await grantForStorage(database, command.connection.grant);
      return grant === command.connection.grant
        ? command
        : { ...command, connection: { ...command.connection, grant } };
    }
    default:
      return command;
  }
}

/**
 * The person's Requests for commands agents propose: what the person sees is the change itself,
 * in the Home's words, never the agent's; approving runs the command as the person, on the
 * person's session, through the door; a secret is typed on the person's screen and never stored.
 */
export class CommandRequestService {
  readonly offersBrowserExits: () => boolean;
  readonly #store: CommandRequestStore;
  readonly #database: Kysely<DatabaseSchema>;
  readonly #requests: { get(id: RequestId): Promise<Request | null> };
  readonly actions: PersonalActions;
  readonly #onObservationError: ActionReaders["onObservationError"];
  readonly #signInSource: BrowserSourceService["proposedSignInSource"] | undefined;
  readonly #homeKind: HostRuntimeHomeKind | undefined;
  /** Runs a lost receipt's one later write: the Request's own, and its outside attempt's. */
  readonly #later: LaterWork;
  /**
   * Approvals in flight in this process, counted from before the approval begins until its
   * receipt is written or given up: a read leaves their receipt alone. A count, so a second
   * approval of the same Request ending first never clears the first's.
   */
  readonly #inFlight = new Map<RequestId, number>();
  #enter(requestId: RequestId) {
    this.#inFlight.set(requestId, (this.#inFlight.get(requestId) ?? 0) + 1);
  }
  #leave(requestId: RequestId) {
    const left = (this.#inFlight.get(requestId) ?? 1) - 1;
    if (left > 0) this.#inFlight.set(requestId, left);
    else this.#inFlight.delete(requestId);
  }
  constructor(
    options: ActionReaders & {
      readonly store: CommandRequestStore;
      readonly database: Kysely<DatabaseSchema>;
      readonly requests: { get(id: RequestId): Promise<Request | null> };
      /** What this Home's own computer is (its configuration): where its own work runs. */
      readonly homeKind?: HostRuntimeHomeKind | undefined;
      readonly signInSource?: BrowserSourceService["proposedSignInSource"];
      readonly offersBrowserExits?: () => boolean;
      /** When a lost receipt is written once more (default: after 30 seconds). */
      readonly later?: LaterWork;
    },
  ) {
    this.#store = options.store;
    this.#database = options.database;
    this.#requests = options.requests;
    this.actions = new PersonalActions(options);
    this.#onObservationError = options.onObservationError;
    this.#homeKind = options.homeKind;
    this.#signInSource = options.signInSource;
    this.offersBrowserExits = options.offersBrowserExits ?? (() => false);
    this.#later = options.later ?? laterBy(30_000);
  }

  /**
   * One later read of a lost receipt from its attempt, so the person's card settles without a
   * restart; the reads the person's apps make stay as they are (rule 7).
   */
  #reconcileLater(requestId: RequestId) {
    this.#later(() =>
      this.reconcile(requestId).catch((error: unknown) =>
        console.warn("A lost receipt could not be read from its attempt", {
          requestId,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
  }

  /** Opens the person's Request for a command the door put to the person. */
  async propose(input: {
    readonly ownerUserId: UserId;
    readonly command: HostApiCommand;
    readonly ask: CommandAsk;
    /** Only an automatic proposal from a resource admission. */
    readonly accessTarget?: AccessTarget;
    readonly face: number | undefined;
    readonly proposer: CommandProposer;
    readonly proposerCallerKey?: string | undefined;
    /** Where the proposal comes from: work in a task, or a connected agent's own (in no task). */
    readonly origin: CommandRequestOrigin;
    /** The agent's own key for this call: the same call is the same Request. */
    readonly callKey: string;
    readonly onPending?: "hold" | "notify" | "return";
    readonly reason?: string | undefined;
  }): Promise<CommandProposed> {
    if (!homeOffersCommand(input.command.type, this))
      throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
    const row = commandRow(input.command.type) as CommandRow;
    const exitDevice =
      input.command.type === "device.exit.enable"
        ? input.command.deviceId
        : input.command.type === "browser.exit.set" && input.command.setting.kind === "device"
          ? input.command.setting.deviceId
          : null;
    if (exitDevice) {
      const d = await this.#database
        .selectFrom("devices")
        .select("accessPolicy")
        .where("id", "=", exitDevice)
        .where("removedAt", "is", null)
        .executeTakeFirst();
      if (!d || !deviceAccess(d.accessPolicy).use)
        throw new OpensteerError({
          code: "forbidden",
          message: "Agents cannot ask to use that computer.",
        });
    }
    if (input.command.type === "trigger.secrets.set") {
      const hasNames = Array.isArray(input.command.names) && input.command.names.length > 0;
      const hasRemove = Array.isArray(input.command.remove) && input.command.remove.length > 0;
      const isClearAll = input.command.clearAll === true;
      if (!hasNames && !hasRemove && !isClearAll) {
        throw new OpensteerError({
          code: "bad_request",
          message:
            "Provide `names` for the secrets you want the person to enter, or `remove` to remove existing secrets.",
        });
      }
      if (hasNames) {
        const seen = new Map<string, string>();
        for (const name of input.command.names!) {
          const lower = name.toLowerCase();
          const existing = seen.get(lower);
          if (existing !== undefined) {
            throw new OpensteerError({
              code: "bad_request",
              ...(existing !== name ? { reason: "automation-secret-case-conflict" } : {}),
              message:
                existing === name
                  ? `Secret "${name}" is listed more than once.`
                  : `Secret "${name}" conflicts with "${existing}" (secret names are case-insensitive).`,
            });
          }
          seen.set(lower, name);
        }
      }
    }
    const face = commandAskedFace(input.command.type, input.face);
    // A close of a group's members names the members the person will be shown, and closes only
    // those: one that joins later is untouched (D4).
    const requested = await proposalForStorage(
      this.#database,
      await this.#withShownMembers(input.command, input.ownerUserId),
    );
    if (!requested) throw new OpensteerError({ code: "bad_request", message: askForTasks });
    const governs = row.governs(requested);
    const stored = proposedCommand(row, requested);
    const callId = `command:${input.proposer.key}:${input.callKey}`.slice(0, 512);
    const askKey = digest([
      input.proposer.key,
      requested.type,
      commandResourceKey(governs),
      ...(row.personProposal ? [stored] : []),
      ...(input.accessTarget ? [callId] : []),
    ]);
    const argumentsDigest = digest(stored);
    const fromCall = input.accessTarget ? { fromCall: true as const } : {};
    // The same call, the same ask, a remembered no and the proposer's waiting asks answer it
    // before the Home looks anything up for it.
    const early = await this.#store.answerBeforeAsking({
      ownerUserId: input.ownerUserId,
      callId,
      part: { askKey, argumentsDigest, proposer: input.proposer, ...fromCall },
    });
    if (early?.status === "answered" && early.outcome.status === "running") {
      await this.reconcile(early.requestId);
      const settled = await this.#store.answerBeforeAsking({
        ownerUserId: input.ownerUserId,
        callId,
        part: { askKey, argumentsDigest, proposer: input.proposer, ...fromCall },
      });
      if (settled && settled.status !== "pending") return settled;
    }
    if (early) return this.#proposalResult(early, requested, input.origin, input.onPending);
    const subject = proposalSubject({
      originatingConnectionId: "connectionId" in input.origin ? input.origin.connectionId : null,
      originatingRunId: "runId" in input.origin ? input.origin.runId : null,
      originatingOccurrenceId: "occurrenceId" in input.origin ? input.origin.occurrenceId : null,
      originatingWatchActivationId:
        "watchActivationId" in input.origin ? input.origin.watchActivationId : null,
      connectionId: input.proposer.connectionId,
    });
    // A retry must find the same ask even if another Chrome has become available.
    const command = await this.#withSignInSource(
      requested,
      input.ownerUserId,
      input.proposer,
      async (tx) => !!subject && stillReaches(tx, input.ownerUserId, subject, requested),
    );
    const observeSince =
      command.type === "plugins.account.link" || command.type === "browser.source.pair"
        ? Date.now()
        : undefined;
    const ready = await this.actions.preflight(input.ownerUserId, command);
    if (ready) return { status: "done", output: ready };
    const words = await this.#words(
      command,
      face,
      input.proposer,
      input.ownerUserId,
      this.#database,
      { origin: input.origin, proposerCallerKey: input.proposerCallerKey },
    );
    const reason = input.reason?.trim().slice(0, 500) || null;
    const faceClass = row.faces[face]!.class;
    // A remove-only `trigger.secrets.set` (`destroy`) carries no secret values; all other
    // faces of a command with `secretFields` carry secret paths and are never approved on the card.
    const secretPaths =
      command.type === "trigger.secrets.set" && faceClass === "destroy" ? [] : localInputs(row);
    const part: CommandRequestPart = {
      type: command.type,
      family: row.family,
      face: faceClass,
      summary: words.summary,
      sentence: words.sentence,
      ...(words.alsoCovers ? { alsoCovers: words.alsoCovers } : {}),
      ...fromCall,
      gives: words.gives,
      ...(words.words ? { words: words.words } : {}),
      ...(words.compared === undefined ? {} : { compared: words.compared }),
      command: RequestJsonObjectSchema.parse(
        JSON.parse(JSON.stringify(command === requested ? stored : proposedCommand(row, command))),
      ),
      ...(command !== requested ? { homeAdded: ["sourceId"] } : {}),
      ...(command !== input.command && command.type === "tab.group.close"
        ? { homeAdded: ["tabIds"] }
        : {}),
      secretPaths,
      ...(observeSince === undefined ? {} : { observeSince }),
      governs: words.governs,
      askKey,
      argumentsDigest,
      proposer: { ...input.proposer },
      agentReason: reason,
      ...(input.onPending === "return" ? { resumeTask: false } : {}),
      notes: words.notes,
      editor: commandEditor(command.type),
    };
    const opened = await this.#store.open({
      ownerUserId: input.ownerUserId,
      callId,
      origin: input.origin,
      part,
      presentation: commandPresentation(part, words.sentence, words.asker),
      // A connection's grant is read once more as the Request is written: narrowed since the door
      // admitted it, what it asked about reads like nothing there and no Request opens, so no name
      // of it is written for that connection to read (rule 5).
      ...((input.proposer.connectionId || input.accessTarget) && subject
        ? {
            stillAsks: async (transaction: Kysely<DatabaseSchema>) =>
              (await stillReaches(transaction, input.ownerUserId, subject, command)) &&
              (!input.accessTarget ||
                (await accessSubject(transaction, input.ownerUserId, input.accessTarget))?.rule
                  .decision === "ask"),
          }
        : {}),
    });
    return this.#proposalResult(opened, command, input.origin, input.onPending);
  }

  async #proposalResult(
    opened: CommandRequestOpened,
    command: HostApiCommand,
    origin: CommandRequestOrigin,
    onPending?: "hold" | "notify" | "return",
  ): Promise<CommandProposed> {
    if (opened.status !== "pending") return opened;
    // A person can finish from Settings between preflight and insert. Recheck
    // on a replay too, in case the first observation failed after commit.
    if ((commandRow(command.type) as CommandRow).personProposal) {
      try {
        await this.actions.observe(command);
        const current = await this.#requests.get(opened.request.id);
        if (current?.command) {
          const answer = commandRequestState({ ...current, command: current.command });
          if (answer) return answer;
        }
      } catch (error) {
        // Both reads are best effort. Once committed, always return the
        // Request ID so the agent can follow it without asking twice.
        this.#onObservationError?.(error);
      }
    }
    return pendingProposal(opened, origin, onPending);
  }

  async #withSignInSource(
    command: HostApiCommand,
    owner: UserId,
    proposer: CommandRequestPart["proposer"],
    stillAsks: (tx: Kysely<DatabaseSchema>) => Promise<boolean>,
  ): Promise<HostApiCommand> {
    if (command.type !== "browser.session.sign-in" || command.sourceId) return command;
    const sourceId = await this.#signInSource?.(owner, command, async (inspect) => {
      // Each read of Chrome's current state has its own lifetime, separate from the copy.
      const lookup = await runCommandEffect({
        row: commandRow(command.type) as CommandRow,
        attempts: commandAttempts(this.#database),
        attempt: {
          requestedBy: owner,
          callerKey: proposer.key,
          connectionId: proposer.connectionId ?? null,
          type: "browser.source.inspect",
          idempotencyKey: randomUUID(),
        },
        readmit: async (tx) => {
          if (!(await stillAsks(tx))) throw proposerGone();
        },
        act: inspect,
        later: this.#later,
      });
      if (lookup.status !== "done") throw lookup.error;
      return lookup.output;
    });
    return sourceId ? { ...command, sourceId } : command;
  }

  /**
   * A group close names the members it closes: the ones the group has as the agent asks, unless
   * the agent named them itself. The card lists them; the close acts on those alone.
   */
  async #withShownMembers(command: HostApiCommand, owner: UserId): Promise<HostApiCommand> {
    if (command.type !== "tab.group.close" || command.tabIds) return command;
    const row = await this.#database
      .selectFrom("tabLayouts")
      .select("items")
      .where("ownerId", "=", owner)
      .executeTakeFirst();
    const items = (row?.items ?? []) as readonly {
      readonly kind?: string;
      readonly group?: { readonly groupId?: string; readonly tabIds?: readonly string[] };
    }[];
    const group = items.find(
      (item) => item.kind === "group" && item.group?.groupId === command.groupId,
    );
    return group?.group?.tabIds
      ? ({ ...command, tabIds: [...group.group.tabIds] } as HostApiCommand)
      : command;
  }

  /** An agent withdraws its own ask; another's is not there for it. */
  withdraw(input: {
    readonly ownerUserId: UserId;
    readonly requestId: RequestId;
    readonly proposerKey: ProposerLineageKey;
    /** Under a connection's grant, the caller as it stands: an ask it no longer reaches is unknown. */
    readonly caller?: AuthoritySubject;
  }) {
    const { caller, ...rest } = input;
    return this.#store.withdraw({
      ...rest,
      ...(caller
        ? {
            reaches: async (transaction, part) => {
              const command = storedProposal(part);
              return command
                ? stillReaches(transaction, input.ownerUserId, caller, command)
                : false;
            },
          }
        : {}),
    });
  }

  /**
   * The person declines. Whatever an app sends through `request.respond` on a command Request,
   * a choice, a form, free text, is a decline: approving is never a form answer.
   */
  async decline(input: {
    readonly requestId: RequestId;
    readonly expectedRevision: string;
    readonly resolvedBy: UserId;
    readonly settlementSessionId?: string;
    readonly response: RequestResponse;
  }) {
    // A command Request has fixed answers and no words: whatever is sent is the plain decline,
    // or, where the card offers it, that the person did it themselves. Nothing typed is kept, and
    // nothing typed reaches the agent (an agent's reason may ask for a secret in the box).
    const pending = await this.#requests.get(input.requestId);
    // A released app may offer "I did it myself" on a newer personal action.
    // A self-report is neither evidence nor a decline to remember.
    if (
      pending?.command &&
      completedOnDevice(pending.command) &&
      input.response.kind === "form" &&
      input.response.answers[commandRequestAnswers.field]?.[0] === commandRequestAnswers.doneMyself
    ) {
      throw new OpensteerError({
        code: "conflict",
        reason: "command-needs-person-screen",
        message: "Opensteer hasn’t verified this yet. Complete it on its own screen or decline.",
      });
    }
    const doneMyself =
      pending?.command !== undefined &&
      !completedOnDevice(pending.command) &&
      pending.command.secretPaths.length > 0 &&
      input.response.kind === "form" &&
      input.response.answers[commandRequestAnswers.field]?.[0] === commandRequestAnswers.doneMyself;
    return this.#store.decline({
      ...input,
      response: {
        kind: "form",
        answers: {
          [commandRequestAnswers.field]: [
            doneMyself ? commandRequestAnswers.doneMyself : commandRequestAnswers.decline,
          ],
        },
      },
    });
  }

  /**
   * The person approves the proposal: the Home runs the command it stored, exactly, for the
   * revision the person reviewed. The approval carries no command of its own, so what the card
   * showed is what runs. A command that carries a value only the person types is never approved
   * here; it is done on its own screen. In the approval's own transaction, under the Request's
   * lock, its proposer must still be able to ask for it as it asked, and the Home's words must
   * still read as the person reviewed them; the proposer is admitted once more where the
   * effect's attempt is recorded. The door receives the approval and the proposer. The answer is
   * recorded before it runs and its outcome after; an outcome lost in between is read back from
   * the attempt, and nothing runs it again.
   */
  async approve(
    actor: PersonActor,
    input: {
      readonly requestId: RequestId;
      readonly expectedRevision: string;
      /** The approving call's own key: the same approval again answers with its outcome. */
      readonly idempotencyKey: string;
    },
    run: (person: PersonActor, command: HostApiCommand) => Promise<HostApiCommandOutput>,
    person: (proposal: NonNullable<PersonActor["proposal"]>) => PersonActor,
  ): Promise<CommandRequestOutcome> {
    let pending = await this.#requests.get(input.requestId);
    if (!pending?.command || pending.requestedBy !== actor.userId)
      throw new OpensteerError({ code: "not_found", message: "Request not found" });
    // Check the current row too. An older card may still offer plain approval.
    if (completedOnDevice(pending.command))
      throw new OpensteerError({
        code: "conflict",
        reason: "command-needs-person-screen",
        message: "Complete this on its own screen in Opensteer.",
      });
    if (pending.command.secretPaths.length > 0)
      throw new OpensteerError({
        code: "conflict",
        reason: "command-needs-person-screen",
        message: "This needs something only you type. Do it on its own screen in Opensteer.",
      });
    // The same approval again: what the first one came to, read back from its attempt if its
    // receipt was lost, and nothing runs twice.
    if (pending.status !== "pending" && pending.command.approvalKey === input.idempotencyKey) {
      if (pending.command.outcome?.status === "running" && !this.#inFlight.has(input.requestId))
        pending = (await this.#store.reconcileRunning(input.requestId)) ?? pending;
      return pending.command!.outcome ?? { status: "running" };
    }
    const parsed = storedProposal(pending.command);
    if (!parsed)
      throw new OpensteerError({
        code: "conflict",
        reason: "command-changed",
        message:
          "This request no longer reads as a change Opensteer can make, so it can’t be approved.",
      });
    // Old cards and asks made while Chrome was offline may still have no source.
    // Resolve outside the transaction. A new choice changes the command under review.
    const stored = pending as Request & { readonly command: CommandRequestPart };
    const command = await this.#withSignInSource(
      parsed,
      actor.userId,
      stored.command.proposer,
      (tx) => this.#proposerStillAsks(tx, actor.userId, stored, parsed),
    );
    const row = commandRow(command.type) as CommandRow;
    const taskConnection =
      command.type.startsWith("thread.") || command.type === "run.interrupt"
        ? stored.command.proposer.connectionId
        : undefined;
    const standingAt = async (transaction: Kysely<DatabaseSchema>, id: string) =>
      (await readConnectionRowStanding(transaction, actor.userId, id, true, { acting: false })).row;
    let reviewed: Awaited<ReturnType<typeof standingAt>>;
    const stillAsks = (transaction: Kysely<DatabaseSchema>) =>
      this.#proposerStillAsks(transaction, actor.userId, stored, command);
    this.#enter(input.requestId);
    try {
      let filesOnly = false;
      const begun = await this.#store.beginApproval({
        // Whoever asked must still be able to ask for this, as it asked, in the approval's own
        // transaction: a Disconnect, a narrowing or a paused automation since closes the ask, and
        // nothing runs.
        stillAsks,
        // Check both the parsed command and its description under the same lock. A change
        // to either requires a fresh decision, even when the other still matches.
        checkWords: async (transaction, part) => {
          const saved = await proposalForStorage(transaction, command);
          if (!saved) {
            filesOnly = true;
            return null;
          }
          if (taskConnection) reviewed = await standingAt(transaction, taskConnection);
          // Only a face decided by stored state needs the class from the original admission.
          const askedFace =
            commandFace(saved) ??
            Math.max(
              0,
              row.faces.findIndex((shape) => shape.class === part.face),
            );
          const face = row.faces[askedFace]!.class;
          // The digest identifies the original call, even after the card has been rewritten.
          const proposed = canonicalJson(proposedCommand(row, saved));
          const words = await this.#words(
            saved,
            askedFace,
            part.proposer as CommandProposer,
            actor.userId,
            transaction,
            null,
          );
          if (
            face === part.face &&
            proposed === canonicalJson(part.command) &&
            words.compared === part.compared &&
            canonicalJson(words.alsoCovers ?? null) === canonicalJson(part.alsoCovers ?? null) &&
            words.sentence === (part.sentence ?? part.summary) &&
            words.gives === part.gives &&
            canonicalJson(words.words ?? null) === canonicalJson(part.words ?? null) &&
            canonicalJson(words.notes) === canonicalJson(part.notes ?? [])
          )
            return null;
          const rewritten: CommandRequestPart = {
            ...part,
            face,
            command: RequestJsonObjectSchema.parse(JSON.parse(proposed)),
            ...(command !== parsed ? { homeAdded: ["sourceId"] } : {}),
            governs: words.governs,
            summary: words.summary,
            sentence: words.sentence,
            gives: words.gives,
            words: words.words,
            alsoCovers: words.alsoCovers,
            compared: words.compared,
            notes: words.notes,
          };
          return {
            part: rewritten,
            presentation: commandPresentation(rewritten, words.sentence, words.asker),
          };
        },
        requestId: input.requestId,
        expectedRevision: input.expectedRevision,
        resolvedBy: actor.userId,
        settlementSessionId: actor.session.id,
        approvalKey: input.idempotencyKey,
        approved: { command: RequestJsonObjectSchema.parse(stored.command.command) },
        accept: () => undefined,
      });
      // The same approval twice at once: the second reads what the first came to; nothing runs twice.
      if (begun.replayed) return begun.replayed;
      if (begun.changed)
        throw new OpensteerError({
          code: "conflict",
          reason: "request-changed",
          message: "This changed since you read it. Look at it again before approving.",
        });
      if (begun.closed) throw proposerGone();
      const { compared } = stored.command;
      const connectionId = stored.command.proposer.connectionId;
      const standing = standingSubject({ ...stored, connectionId });
      const subject =
        standing?.kind === "connection" && stored.originatingThreadId
          ? { ...standing, threadId: stored.originatingThreadId }
          : standing;
      const target = (row.governs as (c: HostApiCommand) => CommandResource)(command);
      const checked = new WeakSet<object>();
      const readmit = async (transaction: Kysely<DatabaseSchema>) => {
        if (!(await stillAsks(transaction))) throw raisedBeforeEffect(proposerGone());
        if (taskConnection) {
          const now = await standingAt(transaction, taskConnection);
          if (
            !reviewed ||
            reviewed.stoppedAt ||
            !now ||
            now.stoppedAt ||
            agentGrantNarrowed(reviewed.grant, now.grant) ||
            !threadAccessModeAtMost(reviewed.accessMode, now.accessMode)
          )
            throw raisedBeforeEffect(proposerGone());
          if (
            compared !== undefined &&
            command.type !== "thread.access.update" &&
            target.kind === "task" &&
            target.id !== null &&
            !checked.has(transaction)
          ) {
            const current = await taskCompared(transaction, actor.userId, target.id);
            if (current !== compared) {
              const key = `command-request:${input.requestId}`;
              const replay =
                command.type === "thread.sendMessage"
                  ? await transaction
                      .selectFrom("threadInputs")
                      .select("messageId")
                      .where("requestedBy", "=", actor.userId)
                      .where("idempotencyKey", "=", key)
                      .executeTakeFirst()
                  : await transaction
                      .selectFrom("commands")
                      .select("id")
                      .where("requestedBy", "=", actor.userId)
                      .where("idempotencyKey", "=", key)
                      .executeTakeFirst();
              if (!replay) throw raisedBeforeEffect(proposerGone());
            }
            if (transaction.isTransaction) checked.add(transaction);
          }
        }
      };
      const approver = person({
        requestId: input.requestId,
        revision: input.expectedRevision,
        proposedBy: { ...stored.command.proposer },
        ...(subject ? { subject } : {}),
        ...(command.type === "browser.session.start" && connectionId
          ? {
              browserOpener:
                stored.originatingRunId && stored.originatingThreadId
                  ? {
                      kind: "task" as const,
                      threadId: stored.originatingThreadId,
                      runId: stored.originatingRunId,
                    }
                  : stored.originatingConnectionId
                    ? {
                        kind: "agent" as const,
                        connectionId: AgentConnectionIdSchema.parse(stored.originatingConnectionId),
                      }
                    : { kind: "automation" as const },
            }
          : {}),
        // The change runs in a transaction of its own, which compares again.
        ...(compared === undefined ? {} : { compared }),
        readmit,
      });
      let outcome: CommandRequestOutcome;
      if (filesOnly) {
        // The old card received a decision, but no edit can run. Settle the original
        // request so both the waiting agent and the person learn why.
        outcome = { status: "failed", code: "bad_request", message: askForTasks, result: null };
      } else {
        // The one way a command acts (G4): its attempt in the proposer's Disconnect set, recorded
        // in one transaction with the proposer's last admission (`readmit`), the act, then what is
        // known of it.
        const effect = await runCommandEffect({
          row,
          attempts: commandAttempts(this.#database),
          attempt: {
            requestedBy: actor.userId,
            callerKey: `request:${input.requestId}`,
            connectionId: connectionId ?? null,
            type: command.type,
            idempotencyKey: `command-request:${input.requestId}`,
          },
          readmit,
          later: this.#later,
          act: () =>
            run(approver, {
              ...command,
              idempotencyKey: `command-request:${input.requestId}`,
            } as HostApiCommand),
        }).catch((error: unknown) => {
          // Refused at the last admission: nothing was recorded or run.
          if (error instanceof OpensteerError && error.reason === "proposer-gone")
            return { status: "refused" as const, error };
          throw error;
        });
        if (effect.status === "refused") {
          await this.#store.closeRefusedApproval(input.requestId);
          throw proposerGone();
        }
        if ("receipt" in effect && effect.receipt) {
          outcome = effect.receipt;
        } else if (effect.status === "done") {
          // Under a connection's grant only explicitly shared result fields
          // can leave the person's approval (rule 5).
          let result: unknown = null;
          try {
            result = JSON.parse(
              JSON.stringify(
                commandAgentOutput(command, effect.output, connectionId !== undefined) ?? null,
              ),
            );
          } catch {
            result = undefined;
          }
          outcome =
            result !== undefined && JSON.stringify(result).length <= maxResultBytes
              ? { status: "done", result: result as never }
              : { status: "done" };
        } else if (effect.status === "failed") {
          // The proposer reads the Home's words only.
          outcome = {
            status: "failed",
            code: effect.error instanceof OpensteerError ? effect.error.code : "internal",
            message: commandRefusedWords,
          };
        } else outcome = { status: "unknown" };
      }
      // The receipt: written again if writing it fails once. If it still fails, the person is
      // told what is known of the effect, never an error for an approval that ran (rule 4): the
      // record is read from the attempt on the next read, and once more a little later for the
      // person, whose own reads do not repair it. The effect itself never runs again.
      try {
        await this.#store.settle(input.requestId, outcome);
      } catch {
        try {
          await this.#store.settle(input.requestId, outcome);
        } catch (error) {
          console.warn("An approval's receipt could not be written; it is read from its attempt", {
            requestId: input.requestId,
            error: error instanceof Error ? error.message : String(error),
          });
          this.#reconcileLater(input.requestId);
        }
      }
      return outcome;
    } finally {
      this.#leave(input.requestId);
    }
  }

  /**
   * An approval left running with no approval of it in flight in this process (its receipt was
   * lost): its outcome is read from the attempt it recorded, done or unknown, and only the record
   * is written. The proposer's reads (the same call again, its requests, its activity) and the
   * person's call this first; startup does it for every one.
   */
  async reconcile(requestId: RequestId): Promise<void> {
    if (!this.#inFlight.has(requestId)) await this.#store.reconcileRunning(requestId);
  }

  /** `reconcile` for each Request shown that reads as running; nothing for any other. */
  async reconcileShown(
    requests: readonly { readonly id: string; readonly command?: unknown }[],
  ): Promise<void> {
    for (const request of requests) {
      const outcome = (request.command as { readonly outcome?: { readonly status?: unknown } })
        ?.outcome;
      if (outcome?.status === "running") await this.reconcile(request.id as RequestId);
    }
  }

  /** Synchronous operations match the reviewed arguments. Personal actions
   * finish on evidence supplied by the owner of the affected resource. */
  async settleDoneByPerson(
    owner: UserId,
    command: HostApiCommand,
    output?: HostApiCommandOutput,
  ): Promise<void> {
    const row = commandRow(command.type) as CommandRow;
    if (!row.secretFields?.length && !row.personProposal) return;
    // A sign-in command can finish before the account has a usable model.
    // The catalog commit below the sign-in coordinator is the wake-up signal.
    if (
      command.type === "harness.authentication.begin" ||
      command.type === "harness.authentication.submit"
    )
      return;
    let stillCurrent: ((tx: Kysely<DatabaseSchema>) => Promise<boolean>) | undefined;
    if (row.personProposal && command.type !== "iphone.screen.attach") {
      // A dispatch can mint a code or open an editor. Only committed state
      // can prove a personal action, including a change made from Settings.
      await this.actions.observe(command);
      return;
    }
    if (command.type === "iphone.screen.attach") {
      if (
        command.target.kind !== "existing" ||
        !command.identityHash ||
        output?.type !== command.type
      )
        return;
      // A retry may return the original success after this Mac was detached.
      // A folded screen can also have a new device ID in the result.
      stillCurrent = async (tx) => {
        const drivers = await listDeviceDrivers(tx, {
          deviceId: output.deviceId,
          runnerId: command.driverRunnerId,
        });
        return drivers.some(
          (driver) => driver.role === "screen" && driver.generation === output.generation,
        );
      };
    }
    await this.#store.settleDoneByPerson({
      ownerUserId: owner,
      ...(stillCurrent ? { stillCurrent } : {}),
      match: { type: command.type, argumentsDigest: digest(proposedCommand(row, command)) },
    });
  }

  /**
   * The Home's own words for a proposal, as they are true now: its sentence (what it is done to,
   * named), the card's title, what it gives to whom, and the notes beside its values. Computed
   * when the agent asks, and again inside the approval's transaction.
   */
  async #words(
    sent: HostApiCommand,
    face: number,
    proposer: CommandProposer,
    owner: UserId,
    database: Kysely<DatabaseSchema>,
    proposal: {
      readonly origin?: CommandRequestOrigin | undefined;
      readonly proposerCallerKey?: string | undefined;
    } | null,
  ) {
    // In one order: an agent sends its keys in any, and the stored command has another.
    const command = JSON.parse(canonicalJson(sent)) as HostApiCommand;
    const row = commandRow(command.type) as CommandRow;
    const governs = (row.governs as (c: HostApiCommand) => CommandResource)(command);
    const named = command.type === "browser.sign-in.copy" ? null : governs;
    const chrome = named?.kind === "chrome" ? await pairedChrome(database, owner, named.id) : null;
    const names =
      named && named.kind !== "chrome"
        ? await this.name(named, owner, database)
        : (chrome?.label ?? null);
    const task =
      proposer.connectionId &&
      governs.kind === "task" &&
      governs.id !== null &&
      command.type !== "thread.access.update" &&
      (command.type.startsWith("thread.") || command.type === "run.interrupt")
        ? await taskCompared(database, owner, governs.id)
        : undefined;
    // A new proposal must be possible. A pending card still needs a fresh comparison
    // and a settled outcome, including cards written by an earlier Home.
    const access = await this.#accessWords(
      command,
      face,
      proposer,
      owner,
      database,
      proposal ? "propose" : "compare",
    );
    const notes = await this.#notes(
      command,
      proposedCommand(row, command),
      owner,
      !!access?.words?.paths.length,
      database,
    );
    if (chrome?.fullName) notes.push({ path: commandPath(["sourceId"]), name: chrome.fullName });
    let sentence = commandSentence(command, () => names);
    if (command.type === "browser.session.sign-in" && names)
      sentence = `Copy a Chrome sign-in from ${names} into a browser your agents use`;
    if (command.type === "browser.sign-in.copy")
      sentence = await signInCopySentence(command, owner, database, notes);
    if (command.type === "ui.activate") {
      const platform = command.platform === "web" ? "desktop and web" : "phones";
      sentence = command.buildId
        ? `Use a custom interface for ${platform}`
        : `Use Standard on ${platform}`;
    }
    if (command.type === "iphone.screen.attach") {
      const name =
        command.target.kind === "existing"
          ? await iphoneScreenMacForSetup(
              database,
              owner,
              command.target.deviceId,
              command.driverRunnerId,
            )
          : null;
      if (!name)
        throw new OpensteerError({
          code: "conflict",
          message:
            "Cannot add this Mac to that iPhone screen. Check Devices for an existing pairing or an eligible Mac.",
        });
      const mac = quotedName(name)!;
      notes.push({ path: "/driverRunnerId", name: mac });
      sentence = `Add ${mac} to ${names ?? "this iPhone screen"}`;
    }
    sentence = sentence.slice(0, requestTitleMaxLength);
    const asker = askedBy(proposer);
    if (access?.question) sentence = access.question;
    else if (access?.less)
      sentence =
        command.type === "access.set"
          ? "Let agents use less"
          : `Give ${names ?? "it"} less access`.slice(0, requestTitleMaxLength);
    // What a person knows a thing by, beside each ID that is shown because its name does not tell.
    for (const [path, { name, since }] of access?.notes ?? []) {
      const at = notes.findIndex((note) => note.path === path);
      const note = { ...notes[at], path, name, ...(since ? { since } : {}) };
      if (at >= 0) notes[at] = note;
      else if (path.length <= notePathLimit && notes.length < noteLimit) notes.push(note);
    }
    const automation = await this.#automationContext(
      {
        ownerUserId: owner,
        command,
        proposer,
        proposerCallerKey: proposal?.proposerCallerKey,
        origin: proposal?.origin,
      },
      database,
    );
    const place = await this.#scriptPlace(automation.anchorThreadId, owner, database);
    // Said before the person agrees to a program that wouldn't run under the company's limit.
    const held = place && programsHeld(companyOf(database).policy);
    const gives =
      access?.gives !== undefined
        ? access.gives
        : commandGives(command, face, place, automation.context);
    return {
      sentence,
      asker,
      governs: JSON.parse(JSON.stringify(governs)) as CommandRequestPart["governs"],
      summary: titleFirst(sentence, ` · ${asker}`),
      ...(access?.words ? { words: access.words } : {}),
      gives: held ? [gives, held].filter(Boolean).join(" ") : gives,
      notes,
      alsoCovers: access?.alsoCovers,
      compared: access?.compared ?? task ?? chrome?.compared,
    };
  }

  /**
   * A change of access in words, made from the command as it is stored: what it gives, where its
   * command says no more than that, the rest of it, and where each value is that these say.
   * Undefined for any other command.
   */
  async #accessWords(
    command: HostApiCommand,
    face: number,
    proposer: CommandProposer,
    owner: UserId,
    database: Kysely<DatabaseSchema>,
    purpose: "propose" | "compare",
  ): Promise<
    | {
        readonly gives?: string | null;
        readonly words?: CommandRequestPart["words"] | undefined;
        /** The one question, where the change allows one thing: the lines say what else changes. */
        readonly question?: string | undefined;
        /** By the comparison, it only takes away. */
        readonly less?: boolean;
        readonly notes?: CardWords["notes"];
        readonly alsoCovers?: string[];
        /** All it was compared with (`comparedDigest`): what the person says yes to. */
        readonly compared?: string | undefined;
      }
    | undefined
  > {
    const connections = new AgentConnectionStore(database);
    const card = new CardWords(this.#cardNames(owner, database));
    const values = JSON.parse(
      JSON.stringify(proposedCommand(commandRow(command.type) as CommandRow, command)),
    ) as Record<string, unknown>;
    const said = (lines: readonly string[]) => {
      const { length, lines: most, paths } = commandWordsMax;
      const fits = lines.length <= most && lines.every((line) => line.length <= length);
      const words = {
        lines: fits
          ? [...lines]
          : [
              ...lines.slice(0, most - 1).map((line) => line.slice(0, length)),
              "There is more than this card can show.",
            ],
        paths: fits ? card.paths(values).slice(0, paths) : [],
      };
      return {
        ...(words.lines.length || words.paths.length ? { words } : {}),
        notes: card.notes,
      };
    };
    // As the store reads it: what that would keep in another form is not what is said here.
    const asStored = (grant: unknown) => {
      const parsed = AgentGrantSchema.safeParse(grant);
      if (!parsed.success || canonicalJson(parsed.data) !== canonicalJson(grant)) card.showAll();
    };
    switch (command.type) {
      case "connection.update": {
        const [now] = await connections.list(owner, { ids: [command.connectionId] });
        if (!now?.grant) return undefined;
        const sent = new Sent(command, "");
        if (command.grant) asStored(command.grant);
        const id = sent.at("connectionId");
        const agent = await card.entry(id, (words) =>
          words.name({ kind: "connection", id: now.id }, "this connected agent", id),
        );
        // "Now" is this version of it: of any other, the card shows which.
        card.say(sent.at("expectedRevision"), command.expectedRevision === now.grantRevision);
        const root = now.plugin?.parentConnectionId ?? now.id;
        const grants = [now.grant, command.grant ?? now.grant];
        const [before, after] = await connectionGrantsAsHeld(database, owner, grants, [root, root]);
        const accessMode = command.accessMode ?? now.accessMode;
        const { gives, lines } = await connectionWords(
          "connected agent",
          {
            grant: command.grant && (sent.at("grant") as Sent<AgentGrant>),
            accessMode: command.accessMode && (sent.at("accessMode") as Sent<ThreadAccessMode>),
          },
          {
            before: { grant: before!, accessMode: now.accessMode },
            after: { grant: after! },
            stored: now.grant,
          },
          card,
        );
        if (command.label !== undefined) {
          const at = sent.at("label") as Sent<string>;
          const label = await card.entry(at, (words) => words.quoted(at));
          lines.push(
            command.label === now.label
              ? `Its name stays ${label}.`
              : `Its name would be ${label} instead of ${agent}.`,
          );
        }
        const less =
          gives === null &&
          (command.label ?? now.label) === now.label &&
          onlyTakes({ grant: before!, accessMode: now.accessMode }, { grant: after!, accessMode });
        const compared = comparedDigest(connectionCompared(now, before!, after!));
        return { gives, less, compared, ...said([...lines, ...card.laterLine()]) };
      }
      case "plugins.publish":
      case "plugins.connection.set": {
        if (!command.connection) return undefined;
        const { connection } = command;
        asStored(connection.grant);
        const at = (
          new Sent(command, "") as Sent<{ connection: typeof connection; pluginId?: string }>
        ).at("connection");
        if (command.type === "plugins.connection.set") {
          const id = new Sent(command, "").at("pluginId");
          await card.entry(id, (words) =>
            words.name({ kind: "plugin", id: id.value }, "this plugin", id),
          );
        }
        // As the store decides it: by what it holds under its agent now, which may have less since.
        const { compared, ...change } = await connections.pluginConnectionChange({
          userId: owner,
          pluginId: command.pluginId,
          connection,
          agentId: proposer.connectionId,
        });
        const { gives, lines } = await connectionWords(
          "plugin",
          { grant: at.at("grant"), accessMode: at.at("accessMode") },
          change,
          card,
        );
        // New code is the first thing to know, whatever else changes.
        const code = command.type === "plugins.publish" ? commandGives(command, 0) : null;
        const all = [...lines, ...card.laterLine()];
        if (code) return { gives: code, compared, ...said([...(gives ? [gives] : []), ...all]) };
        const less =
          gives === null && change.before !== undefined && onlyTakes(change.before, change.after);
        return { gives, less, compared, ...said(all) };
      }
      case "channel.chat.create": {
        asStored(command.grant);
        const sent = new Sent(command, "");
        const id = sent.at("accountId");
        const account = await card.entry(id, (words) =>
          words.name({ kind: "chat-account", id: id.value }, "a chat account (shown below)", id),
        );
        // `commandGives` says who may give it work.
        const gives = commandGives(command, face);
        card.say(sent.at("senders"), gives !== null);
        const [grant] = await connectionGrantsAsHeld(database, owner, [command.grant]);
        const uses = await connectionWords(
          "chat",
          { grant: sent.at("grant"), accessMode: sent.at("accessMode") },
          { before: undefined, after: { grant: grant! } },
          card,
        );
        const at = sent.at("conversation");
        const listens = await card.entry(at, (words) => {
          words.say(at);
          if (!command.conversation) return `It listens to direct messages on ${account}.`;
          const channel = at as Sent<typeof command.conversation>;
          // The name is the agent's own word for it, so its ID stays beside it.
          return `It listens in the channel the agent calls ${words.quoted(channel.at("name"))}, with the ID ${words.quoted(channel.at("id"))}, on ${account}.`;
        });
        return {
          gives,
          ...said([
            listens,
            ...(uses.gives ? [uses.gives] : []),
            ...uses.lines,
            ...card.laterLine(),
          ]),
        };
      }
      case "access.set": {
        const sent = new Sent(command, "");
        const saved = await accessRuleChange(database, owner, command.change, purpose);
        const agent = proposer.connectionId;
        const others = (saved?.agents ?? []).filter(({ id }) => id !== agent);
        const alsoCovers = [...(agent ? ["your tasks"] : []), ...namedOrShown(others, "agents")];
        const { besides, lines } = await accessChangeWords(sent.at("change"), saved, card);
        card.say(sent.at("expectedRevision"), command.expectedRevision === saved?.revision);
        const { changes, own } = accessEffects(command.change, saved);
        const all = said(lines);
        // It asks for the one thing, so only where that is allowed then and no value is left.
        const question =
          own?.decision === "allow" && !commandReviewRows(values, [], all.words?.paths).length
            ? await this.#accessQuestion(command.change, own, proposer, card)
            : undefined;
        return {
          gives:
            saved?.gives && question === undefined
              ? "It could let agents use or ask for more than you allow now."
              : null,
          less: changes.length > 0 && !saved!.gives,
          ...(question === undefined ? all : said(besides)),
          question,
          alsoCovers,
          compared: saved?.compared,
        };
      }
      case "thread.access.update": {
        const sent = new Sent(command, "");
        const id = sent.at("threadId");
        await card.entry(id, (words) => words.name({ kind: "task", id: id.value }, "", id));
        // `commandGives` says the mode, where it says anything.
        const gives = commandGives(command, face);
        card.say(sent.at("accessMode"), gives !== null);
        const now = await database
          .selectFrom("threads")
          .select("accessMode")
          .where("id", "=", command.threadId)
          .executeTakeFirst();
        return { gives, compared: now && comparedDigest(now.accessMode), ...said([]) };
      }
      default:
        return undefined;
    }
  }

  /** "Let “Claude” use “Calendar” on “Studio Mac”", for one thing to allow; none that is too long. */
  async #accessQuestion(
    change: AccessChange,
    own: AccessStanding,
    proposer: CommandProposer,
    card: CardWords,
  ): Promise<string | undefined> {
    if (!allowsOneThing(change)) return undefined;
    const agent = proposer.kind === "connection" ? proposer.name : proposer.connectionName;
    if (agent !== undefined && !isPlainName(agent)) return undefined;
    const words = card.aside();
    const what = await accessSubjectWords(new Sent(accessChangeTarget(change)), words);
    const limits = accessLimitWords(own.thing, own.tools, words);
    const question = `Let ${agent === undefined ? "this task" : quoted(agent)} use ${what}${limits}`;
    return question.length <= requestTitleMaxLength ? question : undefined;
  }

  /**
   * What a card may call the person's things. A name does not tell which one it is where another of
   * them has the same, or where it does not read as what it is (`isPlainName`). Each kind is read
   * once.
   */
  #cardNames(
    owner: UserId,
    database: Kysely<DatabaseSchema>,
  ): (thing: NamedThing) => Promise<FoundThing | null> {
    const reads = new Map<string, Promise<readonly ThingName[]>>();
    const sources = new Map<string, ReturnType<typeof installedPluginSources>>();
    const plugin = async (id: string) => {
      if (!sources.has(id)) sources.set(id, installedPluginSources(database, [id]));
      return (await sources.get(id)!)[0];
    };
    const folded = ({ made, name }: ThingName) => `${foldedName(name)}${made ?? ""}`;
    return async (thing) => {
      if (thing.id === null) return null;
      const { id } = thing;
      const key = `${thing.kind}:${"pluginId" in thing ? thing.pluginId : thing.kind === "task" ? id : ""}`;
      if (!reads.has(key))
        reads.set(
          key,
          "pluginId" in thing
            ? plugin(thing.pluginId).then((found) =>
                (found?.accounts ?? []).map(({ accountId, label }) => ({
                  ids: [accountId],
                  name: label,
                })),
              )
            : this.#thingNames(thing, owner, database),
        );
      const all = await reads.get(key)!;
      const own = all.find(({ ids }) => ids.includes(id));
      if (!own) return null;
      const alone = all.every((other) => other === own || folded(other) !== folded(own));
      const plain = isPlainName(own.name);
      return {
        name: thingName(own),
        ...(own.platform ? { platform: own.platform } : {}),
        plain,
        tells: alone && plain,
        ...(alone || !own.since ? {} : { since: own.since }),
        ...(thing.kind === "plugin"
          ? { takesAccounts: (await plugin(id))?.takesAccounts ?? false }
          : {}),
      };
    };
  }

  /** The person's things of this kind that are there now; of tasks, those whose title is like it. */
  async #thingNames(
    thing: CommandResource,
    owner: UserId,
    database: Kysely<DatabaseSchema>,
  ): Promise<readonly ThingName[]> {
    switch (thing.kind) {
      case "task": {
        const rows = await database
          .selectFrom("threads")
          .select(["id", "title", "createdAt"])
          .where("createdBy", "=", owner)
          // No fewer than `foldedName` takes for the same, which then compares these.
          .where(
            sql<boolean>`${foldedTitle("threads.title")} = (select ${foldedTitle("named.title")}
              from threads named where named.id = ${thing.id})`,
          )
          .execute();
        return rows.map(({ createdAt, id, title }) => ({
          ids: [id],
          name: title,
          ...since("started", createdAt),
        }));
      }
      case "connection": {
        const rows = await database
          .selectFrom("agentConnections")
          .select(["id", "label", "createdAt", "connectedAt"])
          .where("userId", "=", owner)
          .where("pluginId", "is", null)
          .where("revokedAt", "is", null)
          .execute();
        return rows.map(({ connectedAt, createdAt, id, label }) => ({
          ids: [id],
          name: label,
          ...since("connected", connectedAt ?? createdAt),
        }));
      }
      case "device": {
        const rows = await database
          .selectFrom("devices")
          .select(["id", "name", "platform", "createdAt"])
          .where((eb) => eb.or([eb("ownerUserId", "=", owner), eb("ownerKind", "=", "deployment")]))
          .where("removedAt", "is", null)
          .execute();
        return rows.map(({ createdAt, id, name, platform }) => ({
          ids: [id],
          name,
          platform,
          ...since("added", createdAt),
        }));
      }
      case "browser-profile": {
        const rows = await database
          .selectFrom("browserProfiles")
          .select(["id", "name", "createdAt"])
          .where("ownerId", "=", owner)
          .execute();
        return rows.map(({ createdAt, id, name }) => ({
          ids: [id],
          name,
          ...since("added", createdAt),
        }));
      }
      case "plugin": {
        const rows = await pluginNames(database, owner)
          .where("plugins.deleting", "=", false)
          .execute();
        return rows.map(({ author, createdAt, id, name }) => ({
          ids: [id],
          name,
          ...fromElsewhere(author),
          ...since("added", createdAt),
        }));
      }
      case "chat-account": {
        const rows = await database
          .selectFrom("channelAccounts")
          .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
          .select([
            "channelAccounts.id",
            "connectionId",
            "channelAccounts.displayName",
            "channelAccounts.createdAt",
          ])
          .where("channelConnections.ownerUserId", "=", owner)
          .execute();
        return rows.map((row) => ({
          ids: [row.id, row.connectionId],
          name: row.displayName,
          ...since("added", row.createdAt),
        }));
      }
      default:
        return [];
    }
  }

  /**
   * Whether the proposer of a Request could still ask for this command, as it asked: in its
   * direct session, its Run, its automation's run (never the bare connection), and an automation
   * only while it is on, a connected one too.
   */
  async #proposerStillAsks(
    database: Kysely<DatabaseSchema>,
    owner: UserId,
    request: Request,
    command: HostApiCommand,
  ): Promise<boolean> {
    // An automation's lineage (its firing's own ask, or a Run its firings started) stands only
    // while the automation does: refused here, at the click, whatever any later sweep tidies.
    if (!(await automationLineageStands(database, request))) return false;
    // As the task it came from, not the Run or firing that sent it: one that ended on its own
    // leaves its ask standing (D5).
    const subject = standingSubject({
      ...request,
      connectionId: request.command?.proposer.connectionId,
    });
    if (!subject || !(await stillReaches(database, owner, subject, command))) return false;
    return (
      !request.command?.fromCall ||
      command.type !== "access.set" ||
      (await accessSubject(database, owner, accessChangeTarget(command.change)))?.rule.decision ===
        "ask"
    );
  }

  /**
   * What the Home knows beside the proposed values, in its own words: what each id it can name
   * names, and, for a connected agent's settings, what each changed value is now: of its access,
   * where that is `inWords`, only what these can't say. A value itself is never copied: the card
   * reads every value from the proposed command.
   */
  async #notes(
    command: HostApiCommand,
    stored: Readonly<Record<string, unknown>>,
    owner: UserId,
    inWords: boolean,
    database: Kysely<DatabaseSchema>,
  ): Promise<CommandReviewNote[]> {
    // Within what the part holds (its bounds, checked before anything is looked up): a path the
    // part could not carry, or a note past its count, is left out, never failing the proposal.
    const notes = new Map<string, { name?: string; current?: string }>();
    const room = (path: string) => path.length <= notePathLimit && notes.size < noteLimit;
    for (const field of commandReviewFields(stored)) {
      const key = field.path.split("/").at(-1)!;
      const kind = Object.hasOwn(idKinds, key) ? idKinds[key] : undefined;
      if (!kind || field.value === null || !room(field.path)) continue;
      const id = JSON.parse(field.value) as unknown;
      if (typeof id !== "string") continue;
      const name = await this.name({ kind, id }, owner, database);
      if (name) notes.set(field.path, { name });
    }
    if (command.type === "connection.update") {
      // As the person's own list of connections draws it: shown to the person, never admitted by.
      const now = (await new AgentConnectionStore(database).list(owner)).find(
        ({ id }) => id === command.connectionId,
      );
      if (now)
        for (const key of ["label", "accessMode", "grant"] as const) {
          const proposed = command[key];
          if (proposed === undefined || canonicalJson(proposed) === canonicalJson(now[key]))
            continue;
          const path = commandPath([key]);
          const current =
            key === "grant" && now.grant && inWords
              ? await grantBesideWords(now.grant, this.#cardNames(owner, database))
              : commandReviewText(now[key]);
          if (!current || current.length > noteCurrentLimit || (!notes.has(path) && !room(path)))
            continue;
          notes.set(path, { ...notes.get(path), current });
        }
    }
    return [...notes].map(([path, note]) => ({ path, ...note }));
  }

  /**
   * Where an automation's script would run, and as whom (T4): on the anchor task's device. The
   * Home's own computer is what this Home is; another computer is its device, by its own name,
   * quoted as every outside name is. Null for every other command.
   */
  async #scriptPlace(
    anchor: string | null,
    owner: UserId,
    database: Kysely<DatabaseSchema> = this.#database,
  ): Promise<CommandScriptPlace | null> {
    if (anchor === null) return null;
    const device = await database
      .selectFrom("threads")
      .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
      .leftJoin("runners", "runners.id", "executionEnvironments.runnerId")
      .leftJoin("deviceDrivers", (join) =>
        join
          .onRef("deviceDrivers.runnerId", "=", "runners.id")
          .on("deviceDrivers.role", "=", "self")
          .on("deviceDrivers.detachedAt", "is", null),
      )
      .leftJoin("devices", "devices.id", "deviceDrivers.deviceId")
      .select(["runners.kind as runnerKind", "devices.platform", "devices.name"])
      .where("threads.id", "=", anchor as ThreadId)
      .where("threads.createdBy", "=", owner)
      .executeTakeFirst();
    if (!device) return null;
    if (device.runnerKind === "main" || device.runnerKind === null)
      return this.#homeKind
        ? homeScriptPlaces[this.#homeKind]
        : { where: "on this Home's computer", name: null, as: "its user" };
    return device.platform === "macos"
      ? { where: "on your Mac", name: quotedName(device.name), as: "you" }
      : { where: "on the computer", name: quotedName(device.name), as: "its user" };
  }

  /**
   * Facts the Home reads about an automation for approval risk words (O2): its anchor task,
   * whether a connected agent is proposing to act on the person's own automation, whether the
   * proposing agent can change the script that reads a secret, or how many secrets a script edit
   * receives.
   */
  async #automationContext(
    input: {
      readonly ownerUserId: UserId;
      readonly command: HostApiCommand;
      readonly proposer: CommandProposer;
      readonly proposerCallerKey?: string | undefined;
      readonly origin?: CommandRequestOrigin | undefined;
    },
    database: Kysely<DatabaseSchema> = this.#database,
  ): Promise<{
    readonly anchorThreadId: string | null;
    readonly context: CommandAutomationContext | null;
  }> {
    if (input.command.type === "trigger.create") {
      return { anchorThreadId: input.command.input.anchorThreadId ?? null, context: null };
    }
    if (
      input.command.type === "trigger.update" ||
      input.command.type === "trigger.reschedule" ||
      input.command.type === "trigger.run"
    ) {
      const changingScript =
        input.command.type === "trigger.update" && input.command.input.script !== undefined;
      const row = changingScript
        ? await database
            .selectFrom("triggers")
            .select(["anchorThreadId", "originConnectionId", "secretNames", "encryptedSecrets"])
            .where("id", "=", input.command.triggerId)
            .where("createdBy", "=", input.ownerUserId)
            .executeTakeFirst()
        : await database
            .selectFrom("triggers")
            .select(["anchorThreadId", "originConnectionId"])
            .where("id", "=", input.command.triggerId)
            .where("createdBy", "=", input.ownerUserId)
            .executeTakeFirst();
      if (!row) return { anchorThreadId: null, context: null };
      const runsAsOwner = Boolean(input.proposer.connectionId) && row.originConnectionId === null;
      const secretCount: CommandAutomationContext["secretCount"] = changingScript
        ? "secretNames" in row && Array.isArray(row.secretNames)
          ? row.secretNames.length
          : "encryptedSecrets" in row && row.encryptedSecrets !== null
            ? "unknown"
            : 0
        : undefined;
      return {
        anchorThreadId: row.anchorThreadId ?? null,
        context:
          runsAsOwner || secretCount !== undefined
            ? {
                ...(secretCount !== undefined ? { secretCount } : {}),
                ...(runsAsOwner ? { runsAsOwner: true } : {}),
              }
            : null,
      };
    }
    if (
      input.command.type === "trigger.status.set" &&
      input.command.status === "active" &&
      input.proposer.connectionId
    ) {
      const row = await database
        .selectFrom("triggers")
        .select("originConnectionId")
        .where("id", "=", input.command.triggerId)
        .where("createdBy", "=", input.ownerUserId)
        .executeTakeFirst();
      return {
        anchorThreadId: null,
        context: row?.originConnectionId === null ? { runsAsOwner: true } : null,
      };
    }
    if (input.command.type === "trigger.secrets.set") {
      const triggerRow = await database
        .selectFrom("triggers")
        .select("secretNames")
        .where("id", "=", input.command.triggerId)
        .where("createdBy", "=", input.ownerUserId)
        .executeTakeFirst();
      const existingSecretNames = Array.isArray(triggerRow?.secretNames)
        ? triggerRow.secretNames
        : [];
      const subject = input.proposerCallerKey
        ? commandSubject(input.proposerCallerKey)
        : input.origin && "connectionId" in input.origin
          ? ({ kind: "connection", agentConnectionId: input.origin.connectionId } as const)
          : input.origin && "runId" in input.origin && input.origin.runId
            ? ({ kind: "binding", bindingId: `run:${input.origin.runId}` } as const)
            : input.proposer.connectionId
              ? ({ kind: "connection", agentConnectionId: input.proposer.connectionId } as const)
              : null;
      if (!subject) {
        return {
          anchorThreadId: null,
          context: existingSecretNames.length > 0 ? { existingSecretNames } : null,
        };
      }
      try {
        const admission = await admitCommand(database, {
          ownerUserId: input.ownerUserId,
          subject,
          command: {
            type: "trigger.update",
            idempotencyKey: "risk-check",
            triggerId: input.command.triggerId,
            input: {
              expectedRevisionId: "trv_00000000-0000-4000-8000-000000000001",
              script: { interpreter: null, text: "" },
            },
          } as unknown as HostApiCommand,
        });
        return {
          anchorThreadId: null,
          context: {
            ...(existingSecretNames.length > 0 ? { existingSecretNames } : {}),
            proposerCanChangeScript: admission.answer === "now",
          },
        };
      } catch {
        return {
          anchorThreadId: null,
          context: {
            ...(existingSecretNames.length > 0 ? { existingSecretNames } : {}),
            proposerCanChangeScript: false,
          },
        };
      }
    }
    return { anchorThreadId: null, context: null };
  }

  /** The governed thing as the person's apps name it, where the Home can tell cheaply. */
  async name(
    resource: CommandResource,
    owner: UserId,
    database: Kysely<DatabaseSchema> = this.#database,
  ): Promise<string | null> {
    const id = resource.id;
    if (id === null) return null;
    switch (resource.kind) {
      case "task":
        return quotedName(
          (
            await database
              .selectFrom("threads")
              .select("title")
              .where("id", "=", id as ThreadId)
              .where("createdBy", "=", owner)
              .executeTakeFirst()
          )?.title,
        );
      case "connection":
        return quotedName(
          (
            await database
              .selectFrom("agentConnections")
              .select("label")
              .where("id", "=", id)
              .where("userId", "=", owner)
              .executeTakeFirst()
          )?.label,
        );
      case "device":
        return quotedName(
          (
            await database
              .selectFrom("devices")
              .select("name")
              .where("id", "=", id as never)
              .executeTakeFirst()
          )?.name,
        );
      case "chrome":
        return (await pairedChrome(database, owner, id))?.label ?? null;
      case "browser-profile":
        return quotedName(
          (
            await database
              .selectFrom("browserProfiles")
              .select("name")
              .where("id", "=", id as never)
              .where("ownerId", "=", owner)
              .executeTakeFirst()
          )?.name,
        );
      case "plugin": {
        // A plugin's name is its agent's words, marked as such.
        const plugin = await pluginNames(database, owner)
          .where("plugins.id", "=", id)
          .executeTakeFirst();
        return plugin ? thingName({ ids: [id], ...plugin, ...fromElsewhere(plugin.author) }) : null;
      }
      case "automation":
        return quotedName(
          (
            await database
              .selectFrom("triggers")
              .select("name")
              .where("id", "=", id as never)
              .where("createdBy", "=", owner)
              .executeTakeFirst()
          )?.name,
        );
      case "engine":
        // An engine account belongs to its Home's work location; the rule admitted the caller on it.
        return quotedName(
          (
            await database
              .selectFrom("harnessInstances")
              .select("name")
              .where("id", "=", id as never)
              .executeTakeFirst()
          )?.name,
        );
      case "chat-account":
        return quotedName(
          (
            await database
              .selectFrom("channelAccounts")
              .innerJoin(
                "channelConnections",
                "channelConnections.id",
                "channelAccounts.connectionId",
              )
              .select("channelAccounts.displayName")
              // A command names one by its account or by the connection it came with.
              .where((eb) =>
                eb.or([
                  eb("channelAccounts.connectionId", "=", id as never),
                  eb("channelAccounts.id", "=", id as never),
                ]),
              )
              .where("channelConnections.ownerUserId", "=", owner)
              .executeTakeFirst()
          )?.displayName,
        );
      default:
        return null;
    }
  }
}

/** Shorten only the heading. Check both full names and show a longer profile beside its ID. */
async function pairedChrome(database: Kysely<DatabaseSchema>, owner: UserId, id: string | null) {
  if (!id) return null;
  const source = await database
    .selectFrom("browserSources as source")
    .leftJoin("devices", "devices.id", "source.deviceId")
    .select(["source.name", "devices.name as computer"])
    .where("source.id", "=", id as never)
    .where("source.ownerId", "=", owner)
    .where("source.revokedAt", "is", null)
    .executeTakeFirst();
  if (!source) return null;
  const name = quoted(source.name);
  const fullName = quoted(source.name, 120);
  return {
    label: name + (source.computer ? ` on ${quoted(source.computer)}` : ""),
    fullName: fullName === name ? null : fullName,
    compared: comparedDigest([source.name, source.computer]),
  };
}

/** Compare both ends with all the person's browsers, again when the person answers. */
async function signInCopySentence(
  command: Extract<HostApiCommand, { type: "browser.sign-in.copy" }>,
  owner: UserId,
  database: Kysely<DatabaseSchema>,
  notes: CommandReviewNote[],
) {
  const profiles = await database
    .selectFrom("browserProfiles as profile")
    .leftJoin("deviceDrivers as driver", (join) =>
      join
        .onRef("driver.runnerId", "=", "profile.homeRunnerId")
        .on("driver.role", "=", "self")
        .on("driver.detachedAt", "is", null),
    )
    .leftJoin("devices", "devices.id", "driver.deviceId")
    .select(["profile.id", "profile.name", "profile.createdAt", "devices.name as computer"])
    .where("profile.ownerId", "=", owner)
    .where("profile.purpose", "=", "person")
    .where("profile.archivedAt", "is", null)
    .execute();
  const paired = await database
    .selectFrom("browserSources as source")
    .leftJoin("devices", "devices.id", "source.deviceId")
    .select(["source.id", "source.name", "source.createdAt", "devices.name as computer"])
    .where("source.ownerId", "=", owner)
    .where("source.revokedAt", "is", null)
    .execute();
  const browsers = [...profiles, ...paired].map((browser) => ({
    ...browser,
    label: foldedName(quoted(browser.name)),
    chrome: browser.id.startsWith("bsr_") ? " in Chrome" : "",
  }));
  const describe = (key: "from" | "to") => {
    const own = browsers.find(({ id }) => id === command[key]);
    if (!own) return command[key];
    const same = browsers.filter((other) => other !== own && other.label === own.label);
    const alike = same.some(
      (other) =>
        other.chrome === own.chrome &&
        foldedName(other.computer ?? "") === foldedName(own.computer ?? ""),
    );
    const name = (limit?: number) => {
      const on = same.length && own.computer ? ` on ${quoted(own.computer, limit)}` : "";
      return quoted(own.name, limit ?? 120) + own.chrome + on;
    };
    // Keep the full profile name beside its id, with the app's "added" date for ties.
    notes.push({
      path: commandPath([key]),
      name: name(),
      ...(alike ? since("added", own.createdAt) : {}),
    });
    // Leave room for both browser names and both computers in the question.
    return same.length ? name(44) : quoted(own.name);
  };
  return `Copy sign-ins from ${describe("from")} to ${describe("to")}`;
}

/** The person's plugins by name, with who wrote the version that is on. */
const pluginNames = (database: Kysely<DatabaseSchema>, owner: UserId) =>
  database
    .selectFrom("plugins")
    .leftJoin("pluginAgentSettings as settings", (join) =>
      join
        .onRef("settings.pluginId", "=", "plugins.id")
        .onRef("settings.ownerUserId", "=", "plugins.ownerId"),
    )
    .select(["plugins.id", "plugins.name", "plugins.createdAt", "settings.author"])
    .where("plugins.ownerId", "=", owner);

/**
 * What a title has of a–z and 0–9, without accents and in one case. It finds every title
 * `foldedName` takes for the same, and more: two without any such letter are equal here. "C" keeps
 * it so whatever this database's locale, since another may count vowel signs as letters.
 */
const foldedTitle = (column: "threads.title" | "named.title") =>
  sql<string>`regexp_replace(translate(lower(normalize(${sql.ref(column)}, NFKD) collate "C"),
    'ĐđŁłØøĦħŦŧ', 'ddlloohhtt'), '[^a-z0-9]+', '', 'g')`;

/** Whether a change of what one holds only takes away, by the comparison that decides it. */
const onlyTakes = (
  before: Parameters<typeof agentConnectionWidened>[0],
  after: Parameters<typeof agentConnectionWidened>[1],
) =>
  !agentConnectionWidened(before, after) &&
  (agentGrantNarrowed(before.grant, after.grant) ||
    !threadAccessModeAtMost(before.accessMode, after.accessMode));

/** A rule that only allows one thing: the short question asks it whole. */
const allowsOneThing = (change: AccessChange) =>
  change.kind !== "device" &&
  change.kind !== "apps" &&
  change.rule === "allow" &&
  !("tools" in change && change.tools) &&
  !(change.kind === "files" && (change.folders ?? change.runTasks) !== undefined);

/** What a part's notes may hold (`CommandRequestPartSchema`'s bounds). */
const noteLimit = 200;
const notePathLimit = 400;
const noteCurrentLimit = 16_000;

/** The ids inside a command the Home names, by the field that holds one. */
const idKinds: Readonly<Record<string, CommandResource["kind"]>> = {
  agentConnectionId: "connection",
  automationId: "automation",
  connectionId: "connection",
  deviceId: "device",
  harnessInstanceId: "engine",
  machineId: "device",
  pluginId: "plugin",
  profileId: "browser-profile",
  taskId: "task",
  threadId: "task",
  triggerId: "automation",
};

/** Who asked, marked as the agent's own: its name and its task's title are its words. */
function askedBy(proposer: CommandProposer): string {
  const who = proposer.kind === "connection" ? "the connected agent" : "the agent";
  return proposer.taskTitle
    ? `Asked by ${who} ${quotedName(proposer.name)}, in its task ${quotedName(proposer.taskTitle)}`
    : `Asked by ${who} ${quotedName(proposer.name)}`;
}

/** The Home's sentence first and whole; whatever follows is cut to fit the title. */
export function titleFirst(sentence: string, rest: string): string {
  const room = requestTitleMaxLength - sentence.length;
  if (room <= 1) return sentence.slice(0, requestTitleMaxLength);
  return rest.length <= room ? `${sentence}${rest}` : `${sentence}${rest.slice(0, room - 1)}…`;
}

/** What an app shows that does not read the command part: true, and enough by itself. */
export function commandPresentation(
  part: CommandRequestPart,
  sentence: string,
  asker: string,
): RequestPresentation {
  const lines = [
    `What changes: ${sentence}`,
    `${asker}.`,
    ...(commandReviewRows(part.command, [], part.words?.paths).length
      ? [`As proposed: ${JSON.stringify(part.command)}`.slice(0, 4_000)]
      : []),
  ];
  if (part.gives) lines.push(part.gives);
  lines.push(...(part.words?.lines ?? []));
  const covers = alsoCoversWords(part.alsoCovers ?? []);
  if (covers) lines.push(covers);
  if (part.agentReason)
    lines.push(
      `The agent's own reason (its words, not checked): ${outsideProse(part.agentReason).replace(/\n/gu, " ")}`,
    );
  return {
    kind: "form",
    title: part.summary,
    detail: lines.join("\n\n").slice(0, requestTextMaxLength),
    detailFormat: "plain",
    fields: [
      {
        id: commandDecisionFieldId,
        ...(part.secretPaths.length > 0 && !completedOnDevice(part)
          ? {
              prompt:
                "It needs something only you type, so it is not allowed here. Do it yourself on its own screen, then say so here, or choose Not now.",
              choices: [
                { label: "I did it myself", value: commandRequestAnswers.doneMyself },
                { label: "Not now", value: commandRequestAnswers.decline },
              ],
            }
          : {
              prompt: completedOnDevice(part)
                ? "Continue in Opensteer, or choose Not now."
                : part.fromCall
                  ? "Always allow saves this for next time. Not now tells the agent no."
                  : "Allow runs it as you, exactly as shown. Not now tells the agent no.",
              choices: [{ label: "Not now", value: commandRequestAnswers.decline }],
            }),
        // Fixed answers only: nothing typed here could reach the agent.
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  };
}

function pendingProposal(
  { request, replayed }: { request: Request; replayed: boolean },
  origin: CommandRequestOrigin,
  choice: "hold" | "notify" | "return" = "hold",
): CommandProposed {
  // A replay cannot move the continuation to another task or hold another Run.
  const canNotify =
    "runId" in origin &&
    request.originatingThreadId === origin.threadId &&
    request.command?.resumeTask !== false;
  return {
    status: "pending",
    requestId: request.id,
    existing: replayed,
    onPending: !canNotify
      ? "return"
      : choice === "hold" && request.originatingRunId === origin.runId
        ? "hold"
        : "notify",
    waitingFor: request.command ? commandWaitingFor(request.command) : "approval",
  };
}

async function taskCompared(database: Kysely<DatabaseSchema>, owner: UserId, threadId: string) {
  const task = await database
    .selectFrom("threads")
    .select(["accessMode", "doneAt", "inputQueuePaused"])
    .where("id", "=", threadId as ThreadId)
    .where("createdBy", "=", owner)
    .executeTakeFirst();
  return task && comparedDigest({ ...task, doneAt: task.doneAt?.toISOString() ?? null });
}

function proposerGone(): OpensteerError {
  return new OpensteerError({
    code: "forbidden",
    reason: "proposer-gone",
    message: "The agent that asked can no longer ask for this, so its Request closed.",
  });
}
