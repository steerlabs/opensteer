import { accessView } from "../../access/access-view.js";
import {
  commandInputSchemas,
  compactCommandInput,
  commandInputSources,
  commandListed,
  directSendRefusal,
  unsupportedCommand,
} from "../command-input.js";
import { agentRequest } from "../request-result.js";
import type { ScreenTools } from "./screens.js";
import { connectionStateAreas } from "@opensteer/agent-tools/tools";
import {
  AgentConnectionIdSchema,
  agentGrantAllows,
  commandAgentStatus,
  formatReferenceLink,
  hiddenTarget,
  CommandRequestPartSchema,
  OpensteerError,
  raisedBeforeEffect,
  taskLineageMaxDepth,
  type EnvironmentId,
  type HarnessInstanceId,
  type Request,
  type RequestId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  chatWaitingError,
  readConnectionRowStanding,
  commandHolds,
  commandNotFoundMessage,
  commandRule,
  commandUnavailable,
  type CommandHolder,
  commandSubject,
  connectionRequests,
  connectionDirectoryScope,
  shownDeviceThings,
  PluginSettingsStore,
  listAgentOperations,
  readTaskUsage,
  requestFromRow,
  stillReaches,
  storedProposal,
  withDatabaseTransaction,
  type CommandRequestOrigin,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  PluginCommandResultSchema,
  type BrowserSourcesState,
  type CompanyState,
  type UiState,
  type hostApi,
  type HostBootstrapHarness,
  type PersonalRemoteAdministrationStatus,
  type HostApiCommand,
} from "@opensteer/protocol";
import { commandActivity, reconcileCommandActivity } from "../../commands/activity.js";
import {
  commandFamilies,
  commandRow,
  commandTable,
  type CommandRow,
  type CommandType,
} from "@opensteer/protocol/command-table";
import { commandAliases, commandTitles } from "@opensteer/protocol/command-words";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { agentCommandDoor } from "../../commands/agent-door.js";
import { homeOffersCommand } from "../../commands/owner-commands.js";
import {
  agentCommandScope,
  dispatchCommand,
  commandRefusal,
  unknownCommandType,
  type AgentCommandDoor,
  type AgentCommandOutcome,
  type CommandAuthority,
  type ObserveCommandEffect,
} from "../../commands/dispatch.js";
import { uncertainCommandFailure } from "../agent-tool-failure.js";
import type { CommandRegistry } from "../../commands/registry.js";
import {
  proposerLineageKey,
  commandWaitingFor,
  rootTask,
  type CommandProposer,
  type CommandRequestService,
} from "../../commands/requests.js";
import { readsListedTasksOnly, type AgentCaller } from "../agent-caller.js";
import { readConnectionDirectory } from "../connection-directory.js";
import { operationId } from "../operations.js";
import type { AdministrationToolHandlers } from "./administration.js";
import { lentDevice, lentNow, lentMachineView } from "../lent-now.js";
import type { ToolCall } from "./types.js";
import type { HarnessAuthenticationCoordinator } from "../../identity/harness-authentication-coordinator.js";

type Answer = "now" | "ask" | "now or ask" | "person action";
const notFound = () => hiddenTarget(commandNotFoundMessage, "not_found");
/** A state area outside the caller's own access: said plainly, since every area name is public. */
const areaRefusal = (area: string, connection: boolean) =>
  new OpensteerError({
    code: "forbidden",
    reason: "selected-grant",
    message: `${connection ? "This connection's" : "This task's"} access doesn't include the ${area} area.`,
  });
type ListedCommand = {
  type: CommandType;
  family: string;
  title: string;
  answer: Answer;
};

/** Rank only commands the caller can see. "auto" finds "automation", "use" misses "Pause". */
function searchCommands(held: readonly ListedCommand[], query: string): ListedCommand[] {
  const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  const terms = [...new Set(words(query))];
  const normalized = query.toLowerCase();
  const found = held.flatMap((entry) => {
    const tokens = words(
      [entry.type, entry.title, entry.family, commandAliases[entry.type]].join(" "),
    );
    const matches = terms.filter((term) => tokens.some((word) => word.startsWith(term)));
    if (!matches.length) return [];
    const whole = matches.filter((term) => tokens.includes(term)).length;
    return [
      { entry, exact: entry.type.toLowerCase() === normalized, whole, matched: matches.length },
    ];
  });
  return found
    .sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        b.whole - a.whole ||
        b.matched - a.matched ||
        a.entry.type.localeCompare(b.entry.type),
    )
    .slice(0, 15)
    .map(({ entry }) => entry);
}

/** The read side of the same resources the apps use. A caller is admitted by
 * agentCommandScope. These readers need the owner ID, never a session. */
type OwnerRead<T> = (owner: UserId) => Promise<T>;
export interface OwnerStateReads {
  machines: OwnerRead<{
    browserExit?: z.output<(typeof hostApi)["machines.list"]["success"]>["browserExit"];
    machines: readonly { id: string; selfRunnerId?: string | null | undefined }[];
  }>;
  requests: OwnerRead<readonly AgentReadRequest[]>;
  harnesses: OwnerRead<readonly HostBootstrapHarness[]>;
  chrome: OwnerRead<BrowserSourcesState>;
  chats: OwnerRead<z.output<(typeof hostApi)["channels.get"]["success"]>>;
  remoteAccess?: OwnerRead<PersonalRemoteAdministrationStatus>;
  ui?: OwnerRead<UiState>;
  problems?: OwnerRead<readonly unknown[]>;
}

/**
 * The three tools for Home commands. What a caller may change is listed from the one rule, cut
 * to what it holds; a command goes through the one door, and a connection's call is one recorded
 * operation of its session (`AgentWorkService.run`).
 */
export class CommandTools {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #screens: Pick<ScreenTools, "look"> | undefined;
  readonly #registry: CommandRegistry;
  readonly #requests: () => CommandRequestService | undefined;
  readonly #administration: AdministrationToolHandlers;
  readonly #authentication:
    Pick<HarnessAuthenticationCoordinator, "activeMethod" | "failure"> | undefined;
  readonly #reads: () => Partial<OwnerStateReads> | undefined;
  readonly #secretDigestKey: Buffer;
  readonly #counted: AgentCommandDoor["counted"];
  readonly #company: () => CompanyState | null;
  readonly #scope: AgentCommandDoor["scope"];
  constructor(options: {
    /** The person's read handlers, as the Host registered them. */
    readonly screens?: Pick<ScreenTools, "look">;
    readonly reads?: () => Partial<OwnerStateReads> | undefined;
    readonly database: Kysely<DatabaseSchema>;
    readonly registry: CommandRegistry;
    readonly requests: () => CommandRequestService | undefined;
    readonly administration: AdministrationToolHandlers;
    readonly authentication?: Pick<HarnessAuthenticationCoordinator, "activeMethod" | "failure">;
    readonly secretDigestKey: Buffer;
    /** Counts an agent's command for the seal's drain (`SealedHome.count`). */
    readonly counted?: AgentCommandDoor["counted"];
    /** The company this Home works for, as the person's apps read it. */
    readonly company?: () => CompanyState | null;
    /** What the caller holds; read from the database by default. */
    readonly scope?: AgentCommandDoor["scope"];
  }) {
    this.#database = options.database;
    this.#scope = options.scope ?? agentCommandScope(options.database);
    this.#screens = options.screens;
    this.#registry = options.registry;
    this.#requests = options.requests;
    this.#administration = options.administration;
    this.#authentication = options.authentication;
    this.#reads = options.reads ?? (() => undefined);
    this.#secretDigestKey = options.secretDigestKey;
    this.#counted = options.counted;
    this.#company = options.company ?? (() => null);
  }

  async reconcileRequest(id: RequestId) {
    await this.#requests()?.reconcile(id);
  }

  /** What this caller holds, and how the Home answers each: from the rule, cut to the caller. */
  #held(caller: AgentCaller, holder: CommandHolder): ListedCommand[] {
    const requests = this.#requests();
    return (Object.keys(commandTable) as CommandType[]).flatMap((type) => {
      if (!homeOffersCommand(type, requests) || !commandListed(type, holder, caller.kind))
        return [];
      const mark = commandMark(type, holder);
      return mark
        ? [{ type, family: commandRow(type).family, title: commandTitles[type], ...mark }]
        : [];
    });
  }

  async opensteer_commands({ caller, input }: ToolCall<"opensteer_commands">) {
    const holder = await this.#scope(caller);
    if (holder === "gone") throw notFound();
    if (input.type) {
      if (!Object.hasOwn(commandTable, input.type)) throw unknownCommandType();
      const type = input.type as CommandType;
      if (!homeOffersCommand(type, this.#requests())) throw unsupportedCommand();
      // One type by name answers as sending it does. The list leaves out what only answers the
      // person's own ask; asked for by name, that reads as the ask the send points back to.
      const direct = directSendRefusal(type, holder);
      const mark = commandHolds(type, holder) && !direct ? commandMark(type, holder) : undefined;
      if (!mark) {
        const unavailable = commandUnavailable(type, holder);
        throw unavailable
          ? commandRefusal(unavailable, caller)
          : (direct ?? commandRefusal("not-held", caller));
      }
      const found = { type, title: commandTitles[type], ...mark };
      const row = commandRow(found.type) as CommandRow;
      let allowedSecretPaths: readonly string[] = [];
      // S2: only commands declaring `agentMaySet` can expose a secret field, and only when the
      // caller's live admission can run that face directly.
      if (row.agentMaySet?.length) {
        const connection = holder.scope ? { grant: holder.scope } : null;
        const setFaceIndex = found.type === "trigger.secrets.set" ? 1 : 0;
        const canRunInOwnLineage =
          commandRule(row, setFaceIndex, {
            connection,
            mode: holder.mode,
            subject: holder.execution?.subject,
            reach: true,
            ownWork: true,
            ownLineage: true,
          }).answer === "now";
        if (canRunInOwnLineage) allowedSecretPaths = row.agentMaySet;
      }
      const schemas = commandInputSchemas(
        found.type,
        allowedSecretPaths,
        holder.scope === "selected",
      );
      const sources = commandInputSources(found.type, schemas, holder, caller.kind);
      // Compact each variant on its own so the required fields stay with their command kind.
      const inputs = schemas.map(compactCommandInput);
      return {
        type: found.type,
        title: found.title,
        answer: found.answer,
        ...(Object.keys(sources).length ? { sources } : {}),
        input: inputs.length === 1 ? inputs[0]! : { anyOf: inputs },
      };
    }
    const held = this.#held(caller, holder);
    // A family, or the first part of a command's own name, such as ui.
    const inFamily = ({ family, type }: { family: string; type: string }) =>
      family === input.family || type.startsWith(`${input.family}.`);
    // These names are public: an unknown one is a mistake, a known one may hold nothing for you.
    if (
      input.family &&
      !(commandFamilies as readonly string[]).includes(input.family) &&
      !Object.keys(commandTable).some((type) => type.startsWith(`${input.family}.`))
    )
      throw new OpensteerError({
        code: "bad_request",
        message: `No such family. Families: ${commandFamilies.join(", ")}.`,
      });
    if (input.query) {
      const commands = input.family ? held.filter(inFamily) : held;
      return { query: input.query, commands: searchCommands(commands, input.query) };
    }
    if (input.family) {
      const commands = held.filter(inFamily);
      return {
        family: input.family,
        commands: commands.map(({ type, title, answer }) => ({ type, title, answer })),
      };
    }
    return {
      families: commandFamilies.flatMap((family) => {
        const commands = held.filter((entry) => entry.family === family);
        return commands.length
          ? [
              {
                family,
                title: family,
                now: commands.filter((entry) => entry.answer === "now").length,
                ask: commands.filter(
                  (entry) => entry.answer === "ask" || entry.answer === "person action",
                ).length,
                nowOrAsk: commands.filter((entry) => entry.answer === "now or ask").length,
                samples: commands.slice(0, 3).map(({ title }) => title),
              },
            ]
          : [];
      }),
    };
  }

  /**
   * An older task tool's write, as the same command through the one door, whoever sends it
   * (rule 2, A3): admitted by admitCommand (the table's lineage and widening faces included),
   * put to the person by the door's own Request where the table says so, and run only by the
   * door, with the authority its write admits again in its own transaction. These writes are one
   * store transaction each: the Home's own refusal there wrote nothing.
   */
  async through<T>(
    caller: AgentCaller,
    command: HostApiCommand,
    act: (authority: CommandAuthority) => Promise<T>,
    observeEffect?: ObserveCommandEffect,
  ): Promise<T> {
    let ran: { readonly value: T } | undefined;
    const registry = {
      ...this.#registry,
      [command.type]: {
        accepts: "any",
        run: async (
          _actor: unknown,
          _command: unknown,
          on: { readonly authority: CommandAuthority | null },
        ) => {
          if (!on.authority)
            throw new OpensteerError({ code: "internal", message: "Not the person's door" });
          try {
            ran = { value: await act(on.authority) };
          } catch (error) {
            throw error instanceof OpensteerError ? raisedBeforeEffect(error) : error;
          }
          return { type: command.type };
        },
      },
    } as unknown as CommandRegistry;
    const door =
      caller.kind === "connection"
        ? this.#connectionDoor(caller, undefined, registry)
        : this.#door(caller, taskOrigin(caller), undefined, registry);
    let outcome: AgentCommandOutcome;
    try {
      outcome = await dispatchCommand(caller, command, {
        ...door,
        ...(observeEffect ? { observeEffect } : {}),
      });
    } catch (error) {
      const uncertain = uncertainCommandFailure(error);
      if (uncertain) throw uncertain;
      // A chat's message whose chat was paused meanwhile waits for it, as it always has: the one
      // standing read says whether the chat is paused or has ended.
      if (
        caller.kind === "connection" &&
        caller.chat &&
        error instanceof OpensteerError &&
        error.code === "not_found" &&
        (
          await readConnectionRowStanding(
            this.#database,
            caller.userId,
            caller.connectionId,
            false,
            // Only which refusal it gets: the call itself was already refused.
            { acting: false },
          )
        ).waiting
      )
        throw chatWaitingError();
      throw error;
    }
    if (outcome.status === "done" && ran) return ran.value;
    // Not run here: the tool says what became of it instead, and where a Request stands.
    if (outcome.status === "pending")
      throw new OpensteerError({
        code: "conflict",
        reason: "asks-person",
        message: "This waits for the person in Opensteer.",
        next: `${formatReferenceLink(outcome.requestId as RequestId, "Request")} is pending. opensteer_request_read with requestId ${outcome.requestId} shows its status.`,
        details: {
          requestId: outcome.requestId,
          waitingFor: outcome.waitingFor ?? "person-action",
        },
      });
    const settled = {
      done: "This needs the person in Opensteer.",
      ask: "This needs the person in Opensteer.",
      declined: "The person declined this recently. Nothing ran.",
      withdrawn: "Its Request was withdrawn. Nothing ran.",
      closed: "Its Request closed without approval. Nothing ran.",
      "person-says-done": "The person says they did this themselves. Check current state.",
      "done-by-person": "The person did this themselves. Check current state.",
      answered: "The person answered its Request. Check current state.",
    } satisfies Record<Exclude<AgentCommandOutcome["status"], "pending">, string>;
    throw new OpensteerError({
      code: "conflict",
      // Only a pending Request reads as waiting (`taskChangeReceipt`); a settled one says how it ended.
      reason:
        outcome.status === "declined"
          ? "person-declined"
          : outcome.status === "ask" || outcome.status === "done"
            ? "asks-person"
            : "request-settled",
      message: settled[outcome.status],
      ...("requestId" in outcome
        ? { details: { requestId: outcome.requestId, status: outcome.status } }
        : {}),
    });
  }

  async opensteer_command({
    caller,
    input,
    operationKey,
    signal,
    observeCommandEffect,
  }: ToolCall<"opensteer_command">) {
    const requests = this.#requests();
    if ((input.command === undefined) === (input.withdraw === undefined))
      throw new OpensteerError({
        code: "bad_request",
        message: "Send a command or withdraw a Request, one of them.",
      });
    if (input.withdraw) {
      if (!requests) throw notFound();
      const lineage =
        caller.kind === "connection"
          ? caller.connectionId
          : caller.agentConnection?.agentConnectionId;
      return requests.withdraw({
        ownerUserId: caller.userId,
        requestId: input.withdraw as RequestId,
        proposerKey: await proposerLineageKey(this.#database, caller),
        // Under a connection's grant, the caller's own reach now, in the withdraw's transaction.
        ...(lineage ? { caller: commandSubject(caller.key) } : {}),
      });
    }
    const command = {
      ...input.command,
      idempotencyKey: operationId(caller, operationKey, "opensteer_command"),
    } as unknown as HostApiCommand;
    if (!homeOffersCommand(command.type, requests)) throw unsupportedCommand();
    const door =
      caller.kind === "connection"
        ? this.#connectionDoor(caller, input.reason)
        : this.#door(caller, taskOrigin(caller), input.reason, this.#registry, input.onPending);
    const outcome = await dispatchCommand(caller, command, {
      ...door,
      agentReason: input.reason,
      observeEffect: observeCommandEffect,
      signal,
      refuseDirect: (type, holder) => directSendRefusal(type, holder),
    });
    return tooled(outcome, command.type);
  }

  /** A connection's door: what it asks comes from the agent itself, in no task. */
  #connectionDoor(
    caller: Extract<AgentCaller, { readonly kind: "connection" }>,
    reason: string | undefined,
    registry: CommandRegistry = this.#registry,
  ) {
    return this.#door(caller, { connectionId: caller.connectionId }, reason, registry);
  }

  /** The Agents directory, admitted like every other area and cut by who reads it (X13). */
  async #readConnections({ caller, input }: ToolCall<"opensteer_state">) {
    const holder = await this.#scope(caller);
    if (holder === "gone") throw notFound();
    const execution = holder.execution;
    const connectionId = execution?.agentConnection?.agentConnectionId;
    const visible =
      connectionDirectoryScope(execution) === "all" ? "all" : connectionId ? [connectionId] : [];
    return readConnectionDirectory(this.#database, caller.userId, visible, input);
  }

  async opensteer_state(call: ToolCall<"opensteer_state">) {
    const { caller, input } = call;
    if (input.area === "connections")
      return { area: input.area, view: await this.#readConnections(call) };
    // Admitted like a command: the live grant from the same read the door makes (AD2). An ended
    // connection reads nothing; a chat anyone may speak in counts as selected.
    const holder = await this.#scope(caller);
    if (holder === "gone") throw notFound();
    const { scope, grant, mode } = holder;
    const connectionId =
      caller.kind === "connection"
        ? caller.connectionId
        : caller.agentConnection?.agentConnectionId;
    // Areas are public names: a refusal states the caller's own limit instead of hiding the area.
    const refuseArea = () => areaRefusal(input.area, connectionId !== undefined);
    // Under a connection's grant only what its listing names, by the same function (rule 5).
    if (grant && !connectionStateAreas(grant).includes(input.area)) throw refuseArea();
    const reads = this.#reads();
    const read = async <T>(source: OwnerRead<T> | undefined) => {
      if (!source) throw notFound();
      return source(caller.userId);
    };
    switch (input.area) {
      case "view":
        if (scope === "selected" || holder.anyoneChat) throw refuseArea();
        if (!this.#screens) throw notFound();
        return {
          area: input.area,
          view: { screens: await this.#screens.look(caller, call.signal) },
        };
      case "ui":
        if (scope === "selected") throw refuseArea();
        return { area: input.area, view: await read(reads?.ui) };
      case "settings": {
        if (scope === "selected") throw refuseArea();
        // Part of the settings, as in the apps: a Home without a company says nothing of one.
        const company = this.#company();
        return {
          area: input.area,
          view: {
            ...(company ? { company } : {}),
            ...(await this.#administration.settingsView(caller)),
            skills: await new PluginSettingsStore(this.#database).skills(caller.userId),
          },
        };
      }
      case "sessions": {
        if (scope === "selected") throw refuseArea();
        const sessions =
          await this.#administration.service.dependencies.authenticator.identity.listUserSessions(
            caller.userId,
          );
        // There is no "current" personal session for a tool call.
        return {
          area: input.area,
          view: {
            sessions: sessions.map(
              ({ id, deviceId, deviceLabel, form, lastSeenAt, expiresAt }) => ({
                id,
                deviceId,
                deviceLabel,
                form,
                lastSeenAt,
                expiresAt,
              }),
            ),
          },
        };
      }
      case "browser-sources": {
        if (scope === "selected") throw refuseArea();
        const { sources } = await read(reads?.chrome);
        return {
          area: input.area,
          view: {
            sources: sources.map(
              ({ id, name, connected, lastSeenAt, reconnectReason, extensionVersion }) => ({
                id,
                name,
                connected,
                lastSeenAt,
                reconnectReason,
                extensionVersion,
              }),
            ),
          },
        };
      }
      case "remote-access": {
        if (scope === "selected") throw refuseArea();
        const { access, executorConnected, operation, reach, revision } = await read(
          reads?.remoteAccess,
        );
        return {
          area: input.area,
          view: {
            mode: access.mode,
            generation: access.generation,
            accountLink: access.accountLink?.state ?? null,
            executorConnected,
            reach,
            revision,
            operation: operation && {
              id: operation.id,
              action: operation.intent.action,
              state: operation.state,
              detail: operation.detail,
              ...(operation.intent.action === "configure"
                ? { requestedMode: operation.intent.mode }
                : {}),
            },
          },
        };
      }
      case "chats":
        // A chat account and its chats are other connections (X13).
        if (connectionId) throw refuseArea();
        return { area: input.area, view: await read(reads?.chats) };
      case "access":
        return { area: input.area, view: await accessView(this.#database, caller.userId, grant) };
      case "devices": {
        const { machines, browserExit } = await read(reads?.machines);
        // Whether a task can start there, as `computerId` naming it is answered.
        const takesTasks = await this.#administration.takesTasks(caller);
        if (scope !== "selected" || grant?.scope !== "selected")
          return {
            area: input.area,
            view: {
              ...(browserExit ? { browserExit } : {}),
              machines: machines.map((machine) => ({
                ...machine,
                canRunTasks: takesTasks(machine.selfRunnerId ?? machine.id),
              })),
            },
          };
        // A selected grant sees the devices of what the one rule lends it now, as its tools do:
        // a thing refused or on a removed device is no device of it. Of each, only what the things
        // it holds there need (lentMachineView).
        const lent = await lentNow(caller, (owner, lineageGrant) =>
          shownDeviceThings(this.#database, owner, lineageGrant),
        );
        const shown = lentDevice(lent);
        // A Mac named in a phone's screen is told only when it is itself one of these devices.
        const lentRunners = new Set(
          machines.flatMap(({ id, selfRunnerId }) =>
            selfRunnerId && shown(id) ? [selfRunnerId] : [],
          ),
        );
        return {
          area: input.area,
          view: {
            machines: machines
              .filter(({ id }) => shown(id))
              .map((machine) =>
                lentMachineView(
                  machine,
                  (lent?.things ?? []).filter(({ deviceId }) => deviceId === machine.id),
                  {
                    grant,
                    holdsDevice: agentGrantAllows(
                      grant,
                      { kind: "shell", deviceId: machine.id },
                      "read",
                    ),
                    canRunTasks: takesTasks(machine.selfRunnerId ?? machine.id),
                    lentRunner: (runnerId) => lentRunners.has(runnerId),
                  },
                ),
              ),
          },
        };
      }
      case "engines": {
        if (scope === "selected") throw refuseArea();
        const accounts = await read(reads?.harnesses);
        const { store, runners } = this.#administration.service.dependencies;
        const environments = await store.listEnvironmentsForUser(caller.userId);
        const ids = accounts.map(({ id }) => id as HarnessInstanceId);
        const catalogs = await store.listHarnessCatalogs(
          environments.map(({ id }) => id),
          ids,
        );
        // An endpoint can advertise thousands of models. Fetch a page only
        // for the account being configured, including unavailable entries.
        if (input.modelPage) {
          const { harnessInstanceId, offset = 0 } = input.modelPage;
          const account = accounts.find((item) => item.id === harnessInstanceId);
          if (!account) throw notFound();
          const catalog = catalogs.find(
            (item) =>
              item.harnessInstanceId === account.id &&
              item.environmentId === account.environmentId &&
              item.catalog.driverKind === account.driverKind,
          )?.catalog;
          const models = catalog?.models ?? [];
          const page = models
            .slice(offset, offset + 40)
            .map(
              ({
                modelId,
                nativeModelId,
                displayName,
                providerId,
                needsContextWindow,
                contextWindow,
                maxOutputTokens,
                unavailableReason,
              }) => ({
                modelId,
                nativeModelId: nativeModelId ?? modelId,
                displayName,
                providerId,
                needsContextWindow,
                contextWindow,
                maxOutputTokens,
                unavailableReason,
              }),
            );
          return {
            area: input.area,
            view: {
              harnessInstanceId,
              models: page,
              nextOffset: offset + page.length < models.length ? offset + page.length : null,
            },
          };
        }
        // Installation belongs to a driver on a computer. It is observable
        // before an account exists and independent of any account's sign-in.
        const drivers = environments.flatMap(({ id: environmentId }) =>
          (runners.identityForEnvironment(environmentId)?.modules.agents?.harnessDrivers ?? []).map(
            (driver) => ({
              environmentId,
              driverKind: driver.driverKind,
              readiness: driver.readiness,
              install: driver.install?.status ?? null,
              installation: driver.installation
                ? {
                    update: driver.installation.update,
                    version: driver.installation.version,
                    latestVersion: driver.installation.latestVersion,
                    scope: driver.installation.scope,
                    // The computer's one automatic-updates preference, which
                    // harness.automaticUpdates.set changes; absent where it doesn't apply.
                    ...(driver.installation.automaticUpdates !== undefined
                      ? { automaticUpdates: driver.installation.automaticUpdates }
                      : {}),
                  }
                : null,
              sources:
                driver.readiness === "unavailable"
                  ? []
                  : driver.sources.map(({ sourceId, kind, label, stateKinds, fields }) => ({
                      sourceId,
                      kind,
                      label,
                      stateKinds,
                      fields: fields.map(({ id, kind, label, options, required }) => ({
                        id,
                        kind,
                        label,
                        options,
                        required,
                      })),
                    })),
            }),
          ),
        );
        const harnesses = accounts.map(({ config: _config, wasSignedInAs: _was, ...harness }) => {
          const environment = environments.find(({ id }) => id === harness.environmentId);
          const record = catalogs.find(
            (item) =>
              item.harnessInstanceId === harness.id &&
              item.environmentId === harness.environmentId &&
              item.catalog.driverKind === harness.driverKind,
          );
          const catalog = record?.catalog;
          const status = harness.reportedSignedOut
            ? "authentication-required"
            : (catalog?.status ?? "unobserved");
          const account = [
            harness.environmentId as EnvironmentId,
            harness.id as HarnessInstanceId,
          ] as const;
          const signIn = this.#authentication?.activeMethod(...account) ?? null;
          const signInFailure =
            signIn || status === "ready" ? null : this.#authentication?.failure(...account);
          return {
            ...harness,
            connected: Boolean(
              environment?.runnerId && runners.isRunnerConnected(environment.runnerId),
            ),
            status,
            ...(harness.reportedSignedOut
              ? { catalogStatus: catalog?.status ?? "unobserved" }
              : {}),
            observedAt: record?.capturedAt ?? null,
            connections:
              catalog?.connections.map(
                ({ connectionSlot, label, status, accountLabel, authKind, logoutSupported }) => ({
                  connectionSlot,
                  label,
                  status,
                  accountLabel,
                  authKind,
                  logoutSupported,
                }),
              ) ?? [],
            setupMethods:
              catalog?.setupMethods.map(({ connectionSlot, methodId, label, kind }) => ({
                connectionSlot,
                methodId,
                label,
                kind,
              })) ?? [],
            signIn,
            ...(signInFailure ? { signInFailure } : {}),
          };
        });
        return { area: input.area, view: { harnesses, drivers } };
      }
      case "requests": {
        // Under a connection's grant (a connected agent, or a Run or automation in its lineage)
        // the caller reads a command Request only while it still reaches what it governs now.
        const grantBound = Boolean(connectionId);
        const subject = commandSubject(caller.key);
        // A command Request as an agent reads it: what it sent, the status and a confirmed
        // failure or import warnings of its own command. The card, notes and other successful
        // results can name things beyond its grant (rule 5).
        const project = async (item: AgentReadRequest) => {
          if (!item.request.command) return { request: agentRequest(item.request, "list") };
          return withDatabaseTransaction(this.#database, async (transaction) => {
            const row = await transaction
              .selectFrom("requests")
              .select(["id", "status", "command", "response", "cancellationReason"])
              .where("id", "=", item.request.id)
              .executeTakeFirst();
            if (!row?.command) return null;
            const part = CommandRequestPartSchema.parse(row.command);
            if (grantBound) {
              const command = storedProposal(part);
              if (!command || !(await stillReaches(transaction, caller.userId, subject, command)))
                return null;
            }
            const own = !grantBound || part.proposer.connectionId === connectionId;
            const status = commandAgentStatus({
              status: row.status,
              response: row.response as never,
              command: part,
            });
            const install =
              own && part.type === "plugins.install" && part.outcome?.status === "done"
                ? PluginCommandResultSchema.safeParse(part.outcome.result).data
                : undefined;
            const warnings =
              install?.type === "plugins.install" && install.result.status === "installed"
                ? install.result.warnings
                : undefined;
            return {
              request: {
                id: row.id,
                kind: "command",
                status,
                ...(row.status === "pending" ? { waitingFor: commandWaitingFor(part) } : {}),
                ...(row.cancellationReason ? { cancellationReason: row.cancellationReason } : {}),
                type: part.type,
                // What it sent: never what the Home added for the card.
                command: Object.fromEntries(
                  Object.entries(part.command).filter(([key]) => !part.homeAdded?.includes(key)),
                ),
                reason: part.agentReason,
                ...(own && status === "declined"
                  ? { next: "The person declined. Do not ask again unless something changes." }
                  : {}),
                ...(warnings?.length ? { warnings } : {}),
                ...(own
                  ? part.outcome?.status === "failed" && part.outcome.result !== undefined
                    ? { message: part.outcome.message }
                    : part.outcome?.status === "unknown" && part.outcome.progress
                      ? { progress: part.outcome.progress }
                      : {}
                  : {}),
              },
            };
          });
        };
        const personItems = await read(reads?.requests);
        // Your own agents at Full access see what the person sees; anyone else, its lineage's:
        // a connected agent's, a Run's whole lineage (`rootTask`, wherever its tasks are placed),
        // or an automation's anchor task and the tasks nested in it, taken as its own page
        // before any limit (K5).
        let items: readonly AgentReadRequest[] = personItems;
        if (connectionId || mode !== "full-access") {
          const mine = connectionId
            ? await withDatabaseTransaction(this.#database, async (transaction) =>
                (
                  await (
                    await connectionRequests(transaction, {
                      kind: "connection",
                      userId: caller.userId,
                      connectionId,
                      accessMode: mode,
                    })
                  )
                    .clearSelect()
                    .select("requests.id")
                    .execute()
                ).map(({ id }) => id as string),
              )
            : caller.kind === "run"
              ? await lineageRequests(
                  this.#database,
                  await rootTask(this.#database, caller.thread.id),
                )
              : await taskTreeRequests(
                  this.#database,
                  (caller as Extract<AgentCaller, { kind: "program" }>).anchor.id,
                );
          const page = mine.length
            ? await this.#database
                .selectFrom("requests")
                .select("id")
                .where("id", "in", mine as RequestId[])
                .where((eb) =>
                  eb.or([
                    eb("status", "=", "pending"),
                    eb.and([
                      eb("status", "in", ["fulfilled", "declined"]),
                      eb("command", "is not", null),
                      eb("resolvedAt", ">=", new Date(Date.now() - 86_400_000)),
                      ...(connectionId
                        ? [sql<boolean>`command->'proposer'->>'connectionId' = ${connectionId}`]
                        : []),
                    ]),
                  ]),
                )
                .orderBy(sql<boolean>`status = 'pending'`, "desc")
                .orderBy(sql<Date>`coalesce(resolved_at, created_at)`, "desc")
                .orderBy("id", "desc")
                .limit(stateRequestsLimit)
                .execute()
            : [];
          const byId = new Map(personItems.map((item) => [item.request.id, item]));
          const own: AgentReadRequest[] = [];
          for (const { id } of page) {
            const known = byId.get(id);
            if (known) {
              own.push(known);
              continue;
            }
            const row = await this.#database
              .selectFrom("requests")
              .selectAll()
              .where("id", "=", id)
              .executeTakeFirst();
            if (row) own.push({ request: requestFromRow(row) });
          }
          items = own;
        }
        const projected = [];
        for (const item of items) {
          const shown = await project(item);
          if (shown) projected.push(shown);
        }
        return { area: input.area, view: { requests: projected } };
      }
      case "activity": {
        const of = connectionId
          ? { connectionId }
          : {
              threadId:
                caller.kind === "run"
                  ? caller.thread.id
                  : (caller as Extract<AgentCaller, { kind: "program" }>).anchor.id,
            };
        const activity = { userId: caller.userId, ...of };
        // Direct operations are a connected agent's own: a task's work has none.
        const operations = connectionId
          ? await listAgentOperations(this.#database, {
              userId: caller.userId,
              connectionId: AgentConnectionIdSchema.parse(connectionId),
              limit: 50,
            })
          : { operations: [], nextBefore: null };
        // The door's commands as an agent reads them: no Home sentence or looked-up name, and,
        // under a connection's grant, only what it still reaches now, read in one transaction.
        const subject = commandSubject(caller.key);
        const commands = await reconcileCommandActivity(
          () =>
            withDatabaseTransaction(this.#database, (transaction) =>
              commandActivity(transaction, { name: async () => null }, activity, {
                reaches: async (command) =>
                  !connectionId ||
                  stillReaches(transaction, caller.userId, subject, command as HostApiCommand),
              }),
            ),
          this.#requests(),
        );
        return { area: input.area, view: { ...operations, commands: [...commands] } };
      }
      case "problems": {
        // Home-wide, like settings: an everything grant or the person's own agents only.
        if (scope === "selected") throw refuseArea();
        // The person's own read, its problems only: what this Home would send is not an
        // agent's to see or to shape, and nothing here sends it.
        return { area: input.area, view: { problems: await read(reads?.problems) } };
      }
      case "usage": {
        if (scope === "selected") throw refuseArea();
        return {
          area: input.area,
          view: { ...(await readTaskUsage(this.#database, readsListedTasksOnly(caller))) },
        };
      }
    }
  }

  #door(
    caller: AgentCaller,
    origin: CommandRequestOrigin,
    reason: string | undefined,
    registry: CommandRegistry = this.#registry,
    onPending?: "hold" | "notify" | "return",
  ) {
    const requests = this.#requests();
    return agentCommandDoor({
      database: this.#database,
      registry,
      secretDigestKey: this.#secretDigestKey,
      ...(this.#counted ? { counted: this.#counted } : {}),
      ...(requests
        ? {
            propose: async (agent, command, ask, face) =>
              requests.propose({
                ownerUserId: agent.userId,
                command,
                ask,
                face,
                proposer: await commandProposer(
                  this.#database,
                  caller,
                  "threadId" in origin ? origin.threadId : null,
                ),
                proposerCallerKey: agent.key,
                origin,
                callKey: (command as { idempotencyKey: string }).idempotencyKey,
                ...(agent.kind === "run" && onPending ? { onPending } : {}),
                ...(reason ? { reason } : {}),
              }),
          }
        : {}),
    });
  }
}

/**
 * How the listing marks one command for a caller: what dispatch will do, over its faces and over
 * a thing in and outside its own lineage. The rule alone decides; every `now` has its handler.
 */
export function commandMark(
  type: CommandType,
  caller: Pick<CommandHolder, "scope" | "mode" | "execution">,
  face?: number,
): { readonly answer: Answer } | undefined {
  const row = commandRow(type) as CommandRow;
  const connection = caller.scope ? { grant: caller.scope } : null;
  const answers = new Set<"now" | "ask">();
  row.faces.forEach((_, index) => {
    if (face !== undefined && index !== face) return;
    for (const own of [true, false]) {
      const rule = commandRule(row, index, {
        connection,
        mode: caller.mode,
        subject: caller.execution?.subject,
        reach: true,
        ownWork: own,
        // A Home-wide thing (an app) has no lineage to be in or out of: admission reads none, so
        // the rule takes the caller's own (your own agents' yes, a connection's no).
        ...(row.scope === "home" ? {} : { ownLineage: own }),
      });
      if (rule.answer !== "not_found") answers.add(rule.answer);
    }
  });
  if (!answers.size) return undefined;
  if (row.personProposal) return { answer: "person action" };
  // A connectionless caller can still narrow/remove or publish without a connection, but giving or
  // widening a plugin's connection asks the person; a connected agent delegates within its grant.
  if (
    (type === "plugins.publish" || type === "plugins.connection.set") &&
    connection === null &&
    answers.has("now") &&
    (face === undefined || row.faces[face]?.class !== "narrow")
  )
    answers.add("ask");
  return { answer: answers.size === 2 ? "now or ask" : answers.has("now") ? "now" : "ask" };
}

/** What the door's answer reads as to the tool's caller. */
function tooled(outcome: AgentCommandOutcome, type: CommandType) {
  switch (outcome.status) {
    case "done": {
      const next = commandRow(type).after?.(outcome.output);
      return { status: "done" as const, result: outcome.output, ...(next ? { next } : {}) };
    }
    case "pending":
      return {
        status: "pending" as const,
        requestId: outcome.requestId as RequestId,
        link: formatReferenceLink(outcome.requestId as RequestId, "Request"),
        waitingFor: outcome.waitingFor ?? ("person-action" as const),
        onPending: outcome.onPending ?? ("return" as const),
        next: `${
          commandRow(type).personProposal?.next ??
          (outcome.answers
            ? "This waits for the person in Opensteer."
            : "The person decides in Opensteer whether to approve this exact change or decline it.")
        } opensteer_request_read with requestId shows the status or waits for a decision.`,
      };
    case "ask":
      throw new OpensteerError({
        code: "conflict",
        reason: "asks-person",
        message: "This waits for the person in Opensteer.",
      });
    case "answered":
      return {
        status: "answered" as const,
        requestId: outcome.requestId as RequestId,
        outcome: outcome.outcome,
      };
    default:
      return { status: outcome.status, requestId: outcome.requestId as RequestId };
  }
}

/** The Requests raised in an automation's own task and the tasks nested in it. */
async function taskTreeRequests(
  database: Kysely<DatabaseSchema>,
  anchor: ThreadId,
): Promise<readonly string[]> {
  const { rows } = await sql<{ id: string }>`with recursive down as (
      select id, 0 as depth from threads where id = ${anchor}
      union all
      select child.id, down.depth + 1
      from threads child join down on child.parent_thread_id = down.id
      where down.depth < ${taskLineageMaxDepth}
    ) select requests.id from requests join down on requests.originating_thread_id = down.id`.execute(
    database,
  );
  return rows.map(({ id }) => id);
}

/** The Requests raised in a task tree: every task of `root`'s lineage (`rootTask`). */
async function lineageRequests(
  database: Kysely<DatabaseSchema>,
  root: ThreadId,
): Promise<readonly string[]> {
  const rows = await database
    .selectFrom("requests")
    .innerJoin("threads", "threads.id", "requests.originatingThreadId")
    .select("requests.id")
    .where("threads.lineageRootThreadId", "=", root)
    .execute();
  return rows.map(({ id }) => id);
}

type AgentReadRequest = {
  readonly request: Request;
};

/** The most Requests an agent reads in one look at its waiting ones. */
const stateRequestsLimit = 50;

/** Where a task's work asks from: its Run, or the automation running in it. */
export function taskOrigin(
  caller: Exclude<AgentCaller, { readonly kind: "connection" }>,
): CommandRequestOrigin {
  if (caller.kind === "run") return { runId: caller.claims.runId, threadId: caller.thread.id };
  return caller.program.kind === "watch"
    ? { watchActivationId: caller.program.activationId, threadId: caller.anchor.id }
    : { occurrenceId: caller.program.occurrenceId, threadId: caller.anchor.id };
}

/** Who asks, as the person knows them, and the root of its lineage. */
export async function commandProposer(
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
      ? {
          connectionId,
          grantRevision: connection.grantRevision,
          // A Run or automation under a connection: the card names whose it is.
          ...(caller.kind !== "connection"
            ? { connectionName: connection.label.slice(0, 200) }
            : {}),
        }
      : {}),
  };
}
