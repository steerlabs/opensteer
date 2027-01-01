import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  hiddenTarget,
  AgentOperationIdSchema,
  agentOperationHoldMs,
  OpensteerError,
  requestTextMaxLength,
  threadAccessModeAtMost,
  type AgentOperationId,
  type DeviceId,
  type RequestId,
  type RequestPresentation,
  type RequestResponse,
  type RunId,
  type UserId,
} from "@opensteer/core";
import {
  assertPluginAllowed,
  PluginAgentStore,
  PluginStore,
  type PluginRecord,
  agentOperationGrantTarget,
  executionGrantAccess,
  findPersonalSettings,
  settleAgentOperation,
  type AgentOperationRow,
  type OpensteerStore,
  type DatabaseSchema,
  type PluginExecutionRecord,
  agentWorkBinding,
  liveConnection,
  parseAgentWorkBinding,
  type AgentWorkBinding,
  type RequestOriginInput,
} from "@opensteer/database";
import {
  commitPersonalMutation,
  type PersonalCommitReaction,
} from "@opensteer/database/personal-mutation";
import {
  callerLineage,
  type AgentCaller,
  type ConnectionCaller,
  type RunCaller,
} from "../mcp/agent-caller.js";
import {
  pluginCaller,
  type OwnCall,
  type PluginAuthority,
  type PluginInvocationAuthority,
} from "./plugin-authority.js";
import {
  PluginWriteReviewSchema,
  pluginCallerSubject,
  pluginOwnerId,
  type PluginJson,
  type PluginCaller,
  type PluginExecution,
  PluginServiceError,
  PluginExecutionRefused,
  pluginComputerStoppedReason,
  operations,
} from "./engine-protocol.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import type { EngineProcess } from "./engine-process.js";
import { pluginRunsOpen } from "./engine-storage.js";
import type { PluginService } from "./plugin-service.js";
import { isLocalProviderId, localToolPath, pluginNamespace } from "./provider-names.js";
import { workspaceMcpServers } from "apps/contracts";
import { sql, type Transaction } from "kysely";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { answeredMcpError } from "./parts/server-mcp.js";
import { serverInstallation } from "./server-provider.js";
import { KeptSuggestions } from "./kept-suggestions.js";
import { pluginCallAnswer, pluginCallReceipt } from "./plugin-call-result.js";
import type { PluginCallResult } from "@opensteer/protocol";

export const pluginInterruptedReason =
  "Plugin program interrupted. Earlier calls may have taken effect. Check current state with a safe read; never rerun the program blindly.";
const terminal = new Set(["completed", "cancelled", "expired", "interrupted", "failed"]);
const interactionEnded = new Error("Plugin execution changed before attaching its Request");
const object = z.record(z.string(), z.json());
const hourMs = 60 * 60 * 1_000;
const dayMs = 24 * hourMs;
const workspaceHosts = Object.keys(workspaceMcpServers);

export function pluginInputNext(executionId: string) {
  return `Waiting for the person's input in the task. Call plugin_resume(${JSON.stringify({ executionId })}) to wait up to ${agentOperationHoldMs / 1_000} seconds. Avoid polling in a tight loop.`;
}

/** Whether an agent reads the answer. A program or a plugin computes with it, and needs it whole. */
export const readsAnswers = (caller: AgentCaller) =>
  caller.kind === "run" ||
  (caller.kind === "connection" && caller.agentConnection?.principalKind !== "plugin");
/** A connected agent's direct plugin run: its scoped caller key ends with its operation's id. */
export function directPluginOperation(caller: string): AgentOperationId | undefined {
  return AgentOperationIdSchema.safeParse(caller.slice(caller.lastIndexOf(":") + 1)).data;
}

/** Who a run's Request comes from: its Run, its automation, or the connected agent itself. */
function pluginRequestOrigin(row: PluginExecutionRecord): RequestOriginInput | null {
  if (row.originatingConnectionId)
    return { originatingConnectionId: row.originatingConnectionId, originatingThreadId: null };
  if (!row.threadId) return null;
  if (row.runId) return { originatingRunId: row.runId, originatingThreadId: row.threadId };
  if (row.occurrenceId)
    return { originatingOccurrenceId: row.occurrenceId, originatingThreadId: row.threadId };
  if (row.watchActivationId)
    return {
      originatingWatchActivationId: row.watchActivationId,
      originatingThreadId: row.threadId,
    };
  return null;
}

const formResponse = z
  .object({
    action: z.enum(["accept", "decline", "cancel"]),
    content: object.optional(),
  })
  .transform((response) => (response.action === "accept" ? response : { action: response.action }));
const upstreamContext = z.object({
  server: z.string().min(1).max(120),
  hostname: z.string().min(1).max(253),
  tool: z.string().min(1).max(120),
  arguments: object.optional(),
});

// A waiting engine program is memory-only. Keep just the resolved, unsent write, never
// program source or earlier calls. The Request remains the sole record of the decision.
function pendingWrite(row: PluginExecutionRecord) {
  if (
    row.mode !== "ask" ||
    !row.threadId ||
    !row.requestId ||
    (row.state !== "waiting" && row.state !== "answered") ||
    row.result?.interactionId !== row.interactionId
  )
    return;
  return PluginWriteReviewSchema.safeParse(row.result.review).data;
}

export class PluginExecutions {
  readonly #changes = new EventEmitter();
  readonly #drivers = new Set<string>();
  readonly #answers = new Set<string>();
  readonly #submissions = new Map<string, AbortController>();
  #reports: Promise<void> = Promise.resolve();
  #retentionTimer?: ReturnType<typeof setInterval>;
  #retention: Promise<void> | undefined;
  readonly #suggestions = new KeptSuggestions();
  readonly options: {
    service: PluginService;
    store: OpensteerStore;
    records: PluginAgentStore;
    authority: PluginAuthority;
    onError: (error: unknown) => void;
    localName?: (context: PluginCaller, plugin: string) => Promise<string | undefined>;
    localServerTool?: import("./host-providers.js").HostProviders["ownerServerTool"];
  };
  constructor(options: PluginExecutions["options"]) {
    this.options = options;
    this.#changes.setMaxListeners(0);
  }
  report(execution: PluginExecution) {
    // An owner call settles from its validated reply. Engine reports can arrive before
    // the reply is encoded or reveal only that a cancelled scope finished draining.
    if (execution.id.startsWith("owner:")) return;
    this.options.authority.execution(execution.id, execution.caller, true);
    this.#reports = this.#reports
      .then(() => this.#record(execution))
      .catch(this.options.onError)
      .finally(() => {
        if (terminal.has(execution.state)) {
          this.options.authority.execution(execution.id, execution.caller, false);
        }
      });
  }
  settled(): Promise<void> {
    return this.#reports;
  }

  /** A plugin said its data changed, or a call that may change it starts. */
  dataMayChange(pluginId: string) {
    this.#suggestions.changed(pluginId);
  }

  async callOwner(
    userId: UserId,
    input: {
      readonly pluginId: string;
      readonly version?: number | undefined;
      /** The computer whose installation answers; needed where the plugin is on several. */
      readonly deviceId?: DeviceId | undefined;
      readonly tool: string;
      readonly input: Record<string, PluginJson>;
      readonly idempotencyKey: string;
      /**
       * A surface reads by itself, such as a phone layout's sidebar: nobody acts, so the plugin's
       * limits hold as they do for a schedule, and nothing it runs, at any depth, may write.
       */
      readonly readOnly?: true | undefined;
    },
    signal?: AbortSignal,
    activationGeneration?: number,
    invocation?: Parameters<PluginAuthority["invocation"]>[2],
  ): Promise<{ readonly version: number; readonly result: PluginCallResult }> {
    const { database } = this.options.store;
    const missing = () => hiddenTarget("That item is unavailable.", "not_found");
    const digest = (version: number) =>
      createHash("sha256")
        .update(
          canonicalJson([
            input.pluginId,
            version,
            input.tool,
            input.input,
            ...(input.deviceId ? [input.deviceId] : []),
          ]),
        )
        .digest("hex");
    const principal =
      invocation && (await this.options.authority.invocation(userId, input.pluginId, invocation));
    const own: OwnCall = principal
      ? { unattended: false, readOnly: false }
      : invocation
        ? this.options.authority.ownCall(invocation)
        : { unattended: input.readOnly === true, readOnly: input.readOnly === true };
    const context = principal?.context ?? { caller: pluginOwnerId, mode: "automatic" as const };
    const principalKey = principal
      ? [principal.connectionId, principal.grantRevision, principal.threadId, principal.accessMode]
      : [];
    const id = `owner:${createHash("sha256")
      .update(canonicalJson([userId, input.idempotencyKey, ...principalKey]))
      .digest("hex")}`;
    const receipt = (row: PluginExecutionRecord) => {
      const version = row.ownerCallVersion;
      if (
        version === null ||
        (input.version !== undefined && input.version !== version) ||
        row.ownerCallDigest !== digest(version)
      )
        throw new OpensteerError({
          code: "conflict",
          message: "This call key was used with different inputs.",
        });
      return { version, result: pluginCallReceipt(row) };
    };
    const activeVersion = () => new PluginStore(database).get(userId, input.pluginId);
    const active = activationGeneration === undefined ? undefined : await activeVersion();
    if (activationGeneration !== undefined && active?.activationGeneration !== activationGeneration)
      throw missing();
    if (!principal) {
      const replay = await this.options.records.execution(id);
      if (replay) return receipt(replay);
    }
    const target = active ?? (await activeVersion());
    if (!target?.activeVersion) throw missing();
    // A sandbox runs in the Home. Otherwise an installation answers, at the version it is on.
    const placed =
      target.version?.server && !target.version.sandbox && target.installations.length
        ? serverInstallation(target.installations, input.deviceId)
        : undefined;
    const version = placed?.version ?? target.activeVersion;
    if (input.version !== undefined && input.version !== version) throw missing();
    const refused = (code: string, reason: string) => ({
      version,
      result: { status: "refused" as const, code, reason },
    });
    const pluginOff = () =>
      refused(
        "plugin_off",
        "This plugin isn’t set to Allow, so its tool was not called. Change it in Plugins.",
      );
    if (target.company.refused !== null)
      return refused("company_not_allowed", target.company.refused);
    // A surface reads only a plugin that is on: an Off one says so, and nothing runs.
    if (input.readOnly && target.access === "off") return pluginOff();
    const readmit = async (tx: typeof database): Promise<void> => {
      const readOnly = tool?.readOnly === true;
      await assertPluginAllowed(tx, input.pluginId);
      const current = await new PluginStore(tx).get(userId, input.pluginId);
      const at = tool?.installationId;
      const installation = at
        ? current?.installations.find(({ installationId }) => installationId === at)
        : undefined;
      if (at && !installation) throw missing();
      if (principal)
        await this.options.authority.admitOwnTool(
          userId,
          input.pluginId,
          principal,
          !readOnly,
          tx,
          signal,
          input.tool,
          installation,
        );
      else if (own.unattended || (invocation && installation)) {
        if (own.unattended && !readOnly) this.options.authority.assertCallComputerRunning();
        const { answer } = await this.options.authority.unattendedTool(
          userId,
          input.pluginId,
          { name: input.tool, readOnly },
          installation,
          undefined,
          tx,
        );
        if (answer !== "allow") throw missing();
      } else if (invocation && current?.access === "off") throw missing();
      const stands = placed
        ? installation?.version === version
        : current?.activeVersion === version &&
          current.activationGeneration === target.activationGeneration;
      if (!stands) throw missing();
      signal?.throwIfAborted();
    };
    const suggestions = invocation ? undefined : this.#suggestions.read(userId, target, input);
    // Such as a dismissal, which the engine may have to start for.
    if (!suggestions) this.dataMayChange(input.pluginId);
    if (suggestions?.answer) {
      const { answer } = await this.options.authority.unattendedTool(userId, input.pluginId, {
        name: input.tool,
        readOnly: true,
      });
      // Only where the plugin could answer even a call nobody watches; the engine decides any other.
      if (answer === "allow") return { version, result: suggestions.answer };
    }
    const tool = await this.#resolveOwnerTool(
      userId,
      input,
      target,
      context,
      readmit,
      principal,
      own,
      signal,
    );
    if (!tool) throw missing();
    if (own.readOnly && !tool.readOnly)
      return refused(
        "not_read_only",
        `${input.tool} is not a read tool, so it was not called. Mark it read-only (readOnly, or readOnlyHint for an MCP tool) if it only reads.`,
      );
    // The person sees this surface, so it says which of their limits kept its tool.
    if (input.readOnly) {
      const { answer, because } = await this.options.authority.unattendedTool(
        userId,
        input.pluginId,
        { name: input.tool, readOnly: true },
        target.installations.find(({ installationId }) => installationId === tool.installationId),
      );
      if (answer !== "allow")
        return because === "tools"
          ? refused(
              "tool_off",
              "This tool isn’t one of the tools allowed for this plugin, so it was not called. Change it in Plugins.",
            )
          : pluginOff();
    }
    if (tool.readOnly) {
      const transientId = `owner:${randomUUID()}`;
      try {
        const reply = await tool.call(
          transientId,
          undefined,
          signal ?? new AbortController().signal,
        );
        if (reply.kind === "mcp") return { version, result: pluginCallAnswer(reply.result) };
        const engine = reply.execution;
        // A read takes no effect: one that did not complete failed.
        if (engine.state !== "completed" || !engine.result)
          return {
            version,
            result: {
              status: "failed",
              reason: (engine.reason ?? "The plugin read ended.").slice(0, 4_000),
            },
          };
        const result = pluginCallAnswer(engine.result);
        suggestions?.keep(result);
        return { version, result };
      } finally {
        this.options.authority.endOwnerCall(transientId);
      }
    }
    const submission = new AbortController();
    const lifetime = signal ? AbortSignal.any([submission.signal, signal]) : submission.signal;
    const reserved = await commitPersonalMutation(database, async (tx) => {
      await readmit(tx);
      const records = new PluginAgentStore(tx);
      const inserted = await records.insert({
        id,
        ownerUserId: userId,
        threadId: principal?.threadId ?? null,
        runId: null,
        occurrenceId: null,
        watchActivationId: null,
        ownerCallDigest: digest(version),
        ownerCallVersion: version,
        caller: context.caller,
        mode: context.mode,
        connectionId: principal?.connectionId ?? null,
        admittedGrantRevision: principal?.grantRevision ?? null,
        admittedAccessMode: principal?.accessMode ?? null,
        engineUnsent: true,
        state: "running",
        requestId: null,
        interactionId: null,
        handoff: false,
        result: null,
        reason: null,
      });
      if (inserted) return undefined;
      const existing = await records.execution(id);
      if (!existing) throw missing();
      return existing;
    });
    if (reserved) return receipt(reserved);
    this.#submissions.set(id, submission);
    const recordSend = async (tx: typeof database, engineProcess: EngineProcess | null) => {
      await readmit(tx);
      lifetime.throwIfAborted();
      const updated = await tx
        .updateTable("pluginExecutions")
        .set({ engineProcess, engineUnsent: null })
        .where("id", "=", id)
        .where("state", "=", "running")
        .where("engineUnsent", "=", true)
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst();
      if (!updated.numUpdatedRows) throw missing();
    };
    try {
      const reply = await tool.call(id, recordSend, lifetime);
      if (reply.kind === "engine") {
        await this.#record(reply.execution);
      } else {
        const { result } = reply;
        const settled = await this.options.records.updateLive(id, {
          state: result.isError === true ? "failed" : "completed",
          result: object.parse({ data: result }),
          reason: null,
          terminalEvidenceAt: new Date(),
        });
        if (!settled)
          await database
            .updateTable("pluginExecutions")
            .set({ terminalEvidenceAt: new Date() })
            .where("id", "=", id)
            .where("terminalEvidenceAt", "is", null)
            .execute();
      }
      return receipt((await this.options.records.execution(id))!);
    } catch (error) {
      const row = await this.options.records.execution(id);
      if (row?.terminalEvidenceAt && terminal.has(row.state)) return receipt(row);
      // A reply-path error after a handoff needs positive evidence of refusal or failure.
      const lost =
        row?.engineUnsent === null &&
        !(error instanceof PluginExecutionRefused) &&
        !answeredMcpError(error);
      const now = new Date();
      const settled = await this.options.records.updateLive(id, {
        state: lost ? "interrupted" : "failed",
        result: null,
        reason: lost ? pluginInterruptedReason : "The plugin call failed.",
        terminalEvidenceAt: now,
        contactLostAt: lost ? now : null,
      });
      if (!settled)
        await database
          .updateTable("pluginExecutions")
          .set({ terminalEvidenceAt: now, contactLostAt: lost ? now : null })
          .where("id", "=", id)
          .where("terminalEvidenceAt", "is", null)
          .execute();
      if (lost) return receipt((await this.options.records.execution(id))!);
      throw error;
    } finally {
      this.options.authority.endOwnerCall(id);
      this.#submissions.delete(id);
    }
  }
  async #resolveOwnerTool(
    owner: UserId,
    input: Pick<
      Parameters<PluginExecutions["callOwner"]>[1],
      "deviceId" | "input" | "pluginId" | "tool"
    >,
    target: PluginRecord,
    context: PluginCaller,
    authorize: (database: OpensteerStore["database"]) => Promise<void>,
    principal: PluginInvocationAuthority | undefined,
    own: OwnCall,
    signal?: AbortSignal,
  ) {
    type BeforeSend = (
      tx: Transaction<DatabaseSchema>,
      engineProcess: EngineProcess | null,
    ) => Promise<void>;
    const { database } = this.options.store;
    const sandbox = target.version?.sandbox;
    if (sandbox && target.namespace) {
      const path = localToolPath(pluginNamespace(target.namespace), input.tool);
      const [tool] = await this.options.service.resolveTools(
        { paths: [path] },
        { caller: pluginOwnerId, mode: "automatic" },
        signal,
      );
      if (tool?.plugin === input.pluginId && tool.version === sandbox.deploymentId) {
        return {
          installationId: undefined,
          readOnly: tool.readOnly === true,
          call: async (id: string, beforeSend: BeforeSend | undefined, signal: AbortSignal) => {
            this.options.authority.pinOwnerCall(
              id,
              owner,
              input.pluginId,
              tool.version,
              principal && { ...principal, write: !tool.readOnly },
              own,
            );
            const execution = await this.options.service.call(
              { calls: { path, input: input.input }, executionId: id },
              context,
              signal,
              (process) =>
                beforeSend
                  ? commitPersonalMutation(database, (tx) => beforeSend(tx, process))
                  : authorize(database),
            );
            return { kind: "engine" as const, execution };
          },
        };
      }
    }
    if (!target.version?.server || !target.installations.length) return undefined;
    const { installationId, version } = serverInstallation(target.installations, input.deviceId);
    if (version === null) return undefined;
    const tool = await this.options.localServerTool?.(
      owner,
      installationId,
      version,
      input.tool,
      principal?.subject,
    );
    if (!tool) return undefined;
    return {
      installationId,
      readOnly: tool.readOnly,
      call: async (_id: string, beforeSend: BeforeSend | undefined, signal: AbortSignal) => ({
        kind: "mcp" as const,
        result: await tool.call(
          input.input,
          beforeSend && ((tx) => beforeSend(tx, null)),
          signal,
          authorize,
        ),
      }),
    };
  }

  startWorkspacePayloadRetention(days = 30, startupOwner?: UserId | null): Promise<void> {
    const run = (owner?: UserId) =>
      (this.#retention ??= this.#retainWorkspacePayloads(days, owner)
        .catch(() =>
          this.options.onError(new Error("Workspace plugin payload retention sweep failed")),
        )
        .finally(() => {
          this.#retention = undefined;
        }));
    this.#retentionTimer ??= setInterval(() => void run(), hourMs).unref();
    return startupOwner === null ? Promise.resolve() : run(startupOwner);
  }
  async #retainWorkspacePayloads(days: number, owner?: UserId) {
    owner ??= (await findPersonalSettings(this.options.records.database))?.ownerId;
    if (!owner) return;
    // Sweep up to one interval early so a healthy running Host stays inside the ceiling.
    const cutoff = new Date(Date.now() - days * dayMs + hourMs);
    await this.#scrubWorkspacePayloads(owner, cutoff);
  }
  async scrubRemovedWorkspacePlugin(plugin: string) {
    await this.#reports;
    const settings = await findPersonalSettings(this.options.records.database);
    if (settings) await this.#scrubWorkspacePayloads(settings.ownerId, undefined, plugin);
  }
  /**
   * A plugin on its way out: its work ends, then what its Workspace data left in Requests and
   * results is scrubbed. Called before the registry forgets the plugin, which is the last moment
   * its versions still say which engine deployments were its own.
   */
  async forgetPlugin(owner: UserId, plugin: string) {
    await this.cancelPlugin(owner, plugin);
    await this.scrubRemovedWorkspacePlugin(plugin);
  }
  async #scrubWorkspacePayloads(owner: UserId, cutoff?: Date, plugin?: string) {
    const { records } = this.options;
    const database = records.database;
    const {
      rows: [schema],
    } = await sql<{ installed: boolean }>`
      select to_regclass('plugin_engine.plugin_engine_deployments') is not null
        and to_regclass('plugin_engine.plugin_engine_apps') is not null as installed
    `.execute(database);
    if (!schema?.installed && !cutoff) return;
    // The version's recorded credential hosts survive redeploys. A multi-plugin result is
    // treated as Workspace data when any of its recorded targets is a Workspace version. Once
    // the engine's app has gone, the registry names the plugin a deployment was a version of
    // until its row goes too; a plugin removed before versions had numbers is named by the
    // deployments its author map still lists.
    const rows = schema?.installed
      ? (
          await sql<{ version: string; id: string | null; slug: string | null }>`
      select deployments.id as version,
        coalesce(apps.id, registry.plugin_id, settings.plugin_id) as id, apps.slug
      from plugin_engine.plugin_engine_deployments deployments
      left join plugin_engine.plugin_engine_apps apps
        on apps.code = deployments.code and apps.owner = deployments.owner
      left join plugin_versions registry
        on apps.id is null and registry.sandbox->>'deploymentId' = deployments.id
      left join plugin_agent_settings settings
        on apps.id is null and registry.plugin_id is null and settings.owner_user_id = ${owner}
        and settings.version_authors ? deployments.id
      where deployments.owner = 'personal'
        ${plugin === undefined ? sql`` : sql`and coalesce(apps.id, registry.plugin_id) = ${plugin}`}
        and exists (
        select 1
        from jsonb_each(deployments.requirements::jsonb -> 'accounts') as account
        where (account.value #> '{definition,hosts}') ?| ${workspaceHosts}::text[]
      )
    `.execute(database)
        ).rows
      : [];
    const namespaces = new Set(rows.flatMap(({ slug }) => (slug ? [pluginNamespace(slug)] : [])));
    await records.scrubWorkspacePayloads(
      owner,
      {
        versions: [...new Set(rows.map(({ version }) => version))],
        // Version authors preserve the plugin ID when a removed app no longer has a namespace.
        pluginIds: [...new Set(rows.flatMap(({ id }) => (id ? [id] : [])))],
        namespaces: [...namespaces].map((namespace) => ({
          namespace,
          path: localToolPath(namespace),
        })),
        // Consent records the credential hosts even after the plugin row has gone.
        accountSites: cutoff ? workspaceHosts : [],
      },
      cutoff,
    );
  }
  async #record(execution: PluginExecution, contactLost = false) {
    const row = await this.options.records.execution(execution.id);
    if (!row || row.caller !== execution.caller) return;
    if (execution.state === "interrupted" && !contactLost && pendingWrite(row)) {
      await this.options.records.updateLive(row.id, { handoff: true });
      this.#changes.emit(row.id);
      return;
    }
    const answer = execution.result?.execution;
    const ownerCall = row.ownerCallDigest !== null;
    const ownerResult = ownerCall && execution.state === "completed";
    const unconfirmed =
      contactLost ||
      (ownerCall && row.engineUnsent === null && terminal.has(execution.state) && !ownerResult) ||
      (ownerResult && answer?.toolCalls.some(({ outcome }) => outcome === "interrupted"));
    const failed =
      ownerResult &&
      (answer?.ok === false || answer?.toolCalls.some(({ outcome }) => outcome === "failure"));
    const state = unconfirmed && ownerCall ? "interrupted" : failed ? "failed" : execution.state;
    const now = new Date();
    const evidence =
      (execution.drained || contactLost || (ownerCall && terminal.has(execution.state))) &&
      !row.terminalEvidenceAt
        ? { terminalEvidenceAt: now, contactLostAt: unconfirmed ? now : null }
        : undefined;
    const result =
      execution.review && execution.interaction && (state === "waiting" || state === "answered")
        ? object.parse({ review: execution.review, interactionId: execution.interaction.requestId })
        : execution.state === "completed" && execution.result && !unconfirmed
          ? object.parse({
              data: execution.result,
              ...(execution.targets ? { targets: execution.targets } : {}),
            })
          : null;
    const updated = terminal.has(row.state)
      ? undefined
      : await this.options.records.updateLive(execution.id, {
          state,
          result,
          reason: unconfirmed && ownerCall ? pluginInterruptedReason : (execution.reason ?? null),
          ...evidence,
        });
    if (!updated && evidence)
      await this.options.store.database
        .updateTable("pluginExecutions")
        .set(evidence)
        .where("id", "=", row.id)
        .where("terminalEvidenceAt", "is", null)
        .execute();
    if (!updated) return;
    if (
      ["interrupted", "expired", "cancelled", "failed"].includes(execution.state) &&
      updated.requestId
    ) {
      await this.options.store.requests.endPluginExecutionRequest(
        updated.requestId,
        execution.state === "expired"
          ? "plugin-expired"
          : execution.state === "interrupted"
            ? "plugin-interrupted"
            : "run-ended",
      );
    }
    this.#changes.emit(execution.id);
  }
  async recover() {
    await this.#reports;
    const database = this.options.store.database;
    const unsent = await database
      .selectFrom("pluginExecutions")
      .select(["id", "caller", "originatingConnectionId", "scheduledRunId"])
      .where("engineUnsent", "=", true)
      .where("terminalEvidenceAt", "is", null)
      .execute();
    for (const row of unsent) {
      if (this.#submissions.has(row.id) || row.scheduledRunId) continue;
      // A personal mutation: ending its operation publishes that operation's task again.
      const ended = await commitPersonalMutation(database, async (tx) => {
        const operationId = directPluginOperation(row.caller);
        // Settling a direct operation updates its agent's work activity time: in the Home's lock
        // order, agent work -> operation -> plugin execution, so each row is taken in that order.
        const connectionId = row.originatingConnectionId;
        if (connectionId && operationId)
          await tx
            .selectFrom("agentWork")
            .select("connectionId")
            .where("connectionId", "=", connectionId)
            .forNoKeyUpdate()
            .executeTakeFirst();
        const operation =
          connectionId && operationId
            ? await tx
                .selectFrom("agentOperations")
                .select("id")
                .where("id", "=", operationId)
                .where("connectionId", "=", connectionId)
                .where("tool", "in", ["plugin_call", "plugin_execute"])
                .where("state", "=", "handed-off")
                .forNoKeyUpdate()
                .executeTakeFirst()
            : undefined;
        const now = new Date();
        const reason = "The plugin call never left the Home.";
        const settled = await tx
          .updateTable("pluginExecutions")
          .set({
            state: "cancelled",
            reason,
            result: null,
            terminalEvidenceAt: now,
            contactLostAt: null,
            updatedAt: now,
          })
          .where("id", "=", row.id)
          .where("engineUnsent", "=", true)
          .where("terminalEvidenceAt", "is", null)
          .executeTakeFirst();
        if (settled.numUpdatedRows !== 1n) return false;
        if (operation)
          await settleAgentOperation(tx, operation.id, "failed", { reason }, null, {
            homeWords: true,
          });
        return true;
      });
      if (ended) this.#changes.emit(row.id);
    }
    // Recovery also runs when only the sandbox restarts. Device calls and their
    // pending questions still belong to this Home.
    const devices = this.options.service.deviceExecutions().map(({ id }) => id);
    await database.transaction().execute(async (tx) => {
      const lost = await tx
        .selectFrom("pluginExecutions")
        .select("id")
        .$if(devices.length > 0, (q) => q.where("id", "not in", devices))
        .where((eb) =>
          eb.or([
            eb("connectionId", "is not", null),
            eb("ownerCallDigest", "is not", null),
            eb("scheduledRunId", "is not", null),
          ]),
        )
        .where("engineUnsent", "is distinct from", true)
        .where("terminalEvidenceAt", "is", null)
        .where("contactLostAt", "is", null)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      if (lost.length > 0)
        await tx
          .updateTable("pluginExecutions")
          .set({ contactLostAt: new Date() })
          .where(sql<boolean>`id = any(${lost.map(({ id }) => id)}::text[])`)
          .execute();
    });
    for (const row of await this.options.records.unfinished()) {
      if (this.#submissions.has(row.id) || row.scheduledRunId || devices.includes(row.id)) continue;
      if (pendingWrite(row)) {
        const request = await this.options.store.requests.get(row.requestId!);
        if (request && ["pending", "fulfilled", "declined"].includes(request.status)) {
          await this.options.records.updateLive(row.id, {
            handoff: true,
            state: request.status === "pending" ? "waiting" : "answered",
          });
          continue;
        }
      }
      const updated = await this.options.records.updateLive(row.id, {
        state: "interrupted",
        reason: pluginInterruptedReason,
        result: null,
      });
      if (updated?.requestId) {
        await this.options.store.requests.endPluginExecutionRequest(
          updated.requestId,
          "plugin-interrupted",
        );
      }
      this.#changes.emit(row.id);
    }
  }
  async execute(
    caller: AgentCaller,
    operation: "call" | "execute",
    input: unknown,
    signal?: AbortSignal,
  ) {
    const context = this.options.authority.admit(caller);
    await this.options.authority.assert(context, operation);
    const id = randomUUID();
    const args = z
      .object({ calls: z.unknown().optional(), code: z.unknown().optional() })
      .parse(input);
    const call =
      operation === "call"
        ? operations.call.input.parse({
            calls: args.calls,
            executionId: id,
            ...(readsAnswers(caller) ? { preview: true } : {}),
          })
        : undefined;
    const program =
      operation === "execute"
        ? operations.execute.input.parse({ code: args.code, executionId: id })
        : undefined;
    const lineage = callerLineage(caller);
    const direct = this.options.authority.direct(context.caller);
    if (caller.kind === "connection" && !direct)
      throw new OpensteerError({
        code: "forbidden",
        message: "Plugin authority ended before execution.",
      });
    const mode = direct?.operation.mode ?? caller.accessMode;
    const assertConnection = async (database: OpensteerStore["database"], lock: boolean) => {
      if (!lineage) return;
      const connection = await database
        .selectFrom("agentConnections")
        .select(["grantRevision", "accessMode"])
        .where("id", "=", lineage.agentConnectionId)
        .where("userId", "=", caller.userId)
        .where(liveConnection(database))
        .$if(lock, (query) => query.forShare())
        .executeTakeFirst();
      if (
        !connection ||
        connection.grantRevision !== lineage.revision ||
        !threadAccessModeAtMost(mode, connection.accessMode)
      )
        throw new OpensteerError({
          code: "forbidden",
          message: "Plugin authority ended before execution.",
        });
    };
    this.options.authority.assertCallComputerRunning();
    const submission = new AbortController();
    this.#submissions.set(id, submission);
    try {
      await commitPersonalMutation(this.options.store.database, async (tx) => {
        await assertConnection(tx, true);
        await new PluginAgentStore(tx).insert({
          id,
          ownerUserId: caller.userId,
          // A connected agent's own run has no task: it is its direct work.
          threadId:
            caller.kind === "run"
              ? caller.thread.id
              : caller.kind === "program"
                ? caller.anchor.id
                : null,
          originatingConnectionId: caller.kind === "connection" ? caller.connectionId : null,
          runId: caller.kind === "run" ? caller.claims.runId : null,
          occurrenceId:
            caller.kind === "program" && caller.program.kind === "trigger"
              ? caller.program.occurrenceId
              : null,
          watchActivationId:
            caller.kind === "program" && caller.program.kind === "watch"
              ? caller.program.activationId
              : null,
          connectionId: lineage?.agentConnectionId ?? null,
          admittedGrantRevision: lineage?.revision ?? null,
          admittedAccessMode: mode,
          caller: context.caller,
          mode: context.mode,
          state: "running",
          requestId: null,
          interactionId: null,
          handoff: false,
          engineUnsent: true,
          result: null,
          reason: null,
        });
      });
      const lifetime = signal ? AbortSignal.any([submission.signal, signal]) : submission.signal;
      const beforeSend = async (engineProcess: EngineProcess | null) => {
        const database = this.options.store.database;
        const reserved = await database
          .updateTable("pluginExecutions")
          .set({ engineProcess, engineUnsent: null })
          .where("id", "=", id)
          .where("state", "=", "running")
          .where("engineUnsent", "=", true)
          .where("terminalEvidenceAt", "is", null)
          .executeTakeFirst();
        if (reserved.numUpdatedRows !== 1n)
          throw new OpensteerError({
            code: "forbidden",
            message: "Plugin authority ended before execution.",
          });
        await assertConnection(database, false);
      };
      try {
        return await this.#invoke(caller, id, () =>
          call
            ? this.options.service.call(call, context, lifetime, beforeSend)
            : this.options.service.execute(program!, context, lifetime, beforeSend),
        );
      } catch (error) {
        if (!this.options.service.executionWasSent(id))
          await this.#record({
            id,
            caller: context.caller,
            state: "cancelled",
            interaction: null,
            drained: true,
          });
        throw error;
      }
    } finally {
      this.#submissions.delete(id);
    }
  }
  async #invoke(caller: AgentCaller, id: string, work: () => Promise<PluginExecution>) {
    let execution: PluginExecution;
    try {
      execution = await work();
    } catch (error) {
      const stop = this.#submissions.get(id)?.signal.reason;
      if (
        caller.kind === "connection" &&
        stop instanceof OperationOutcomeUnknown &&
        this.options.service.executionWasSent(id)
      )
        throw stop;
      if (error instanceof PluginServiceError && error.tag === pluginComputerStoppedReason)
        throw new OpensteerError({
          code: "conflict",
          message: error.message,
          reason: "computer-stopped",
          retryable: true,
        });
      await this.#reports;
      const row = await this.options.records.execution(id);
      const lost = error instanceof PluginServiceError && error.code === "interrupted";
      if (
        row &&
        (row.state === "interrupted" || (lost && this.options.service.executionWasSent(id)))
      ) {
        await this.#record({
          id,
          caller: row.caller,
          state: "interrupted",
          interaction: null,
          reason: pluginInterruptedReason,
        });
        if (caller.kind === "connection") throw new OperationOutcomeUnknown();
        return this.result((await this.options.records.execution(id))!);
      }
      throw error;
    }
    await this.#reports;
    const result = await this.#consume(caller, execution);
    if (result.status !== "interrupted") return result;
    // A direct call that lost a server or device tool's answer: the row is interrupted and keeps
    // no result. Its reason names the call; the task's own agent also reads the rest in order.
    if (caller.kind === "connection") throw new OperationOutcomeUnknown(result.reason);
    return execution.result ? { ...result, result: execution.result } : result;
  }
  async #consume(caller: AgentCaller, execution: PluginExecution) {
    await this.#record(execution);
    let row = await this.#owned(caller, execution.id);
    if (
      execution.state === "waiting" &&
      execution.interaction &&
      row.interactionId !== execution.interaction.requestId
    ) {
      const interaction = execution.interaction;
      const invocation = object.parse(interaction.invocation ?? interaction.tool);
      const pluginId = z.string().parse(invocation.app);
      const tool = z.string().parse(invocation.tool);
      // A local provider (device app or local server) is not an engine plugin; the Host names it.
      const name = isLocalProviderId(pluginId)
        ? ((await this.options.localName?.(this.#context(row), pluginId)) ?? "Local tool")
        : ((
            await this.options.service.list(
              {},
              {
                caller: "personal",
                mode: "automatic",
              },
            )
          ).find(({ id }) => id === pluginId)?.name ?? "Plugin");
      const version = String(invocation.version);
      const [settings, authors] = await Promise.all([
        this.options.records.settings(caller.userId),
        this.options.records.versionAuthors(caller.userId, [{ pluginId, version }]),
      ]);
      const plugin = {
        id: pluginId,
        name: name.slice(0, 240),
        author:
          authors.get(`${pluginId}\u0000${version}`) ??
          settings.find((s) => s.pluginId === pluginId)?.author ??
          ("agent" as const),
      };
      if (!(await this.#authorizeExecution(row, "answer", pluginId)))
        return this.result((await this.options.records.execution(row.id))!);
      const kind = interaction.status === "approval-required" ? "plugin.approval" : "plugin.input";
      const meta = kind === "plugin.input" ? object.safeParse(interaction.elicitation._meta) : null;
      const upstream = upstreamContext.safeParse(meta?.data?.["opensteer/mcp"]).data;
      const message =
        kind === "plugin.input"
          ? String(interaction.elicitation.message ?? "This plugin needs your input.")
          : "Review the exact arguments below. Earlier code in this tool or program may already have run.";
      const decision =
        kind === "plugin.approval"
          ? {
              kind: "approval" as const,
              executionId: execution.id,
              tool,
              arguments: invocation.input ?? null,
            }
          : {
              kind: "input" as const,
              executionId: execution.id,
              tool: upstream?.tool ?? tool,
              schema: object.parse(interaction.elicitation.requestedSchema),
              ...(upstream?.arguments === undefined ? {} : { arguments: upstream.arguments }),
            };
      if (message.length > requestTextMaxLength || JSON.stringify(decision).length > 60_000) {
        const mayHaveWritten =
          caller.kind === "connection" &&
          this.options.authority.direct(row.caller)?.write !== false;
        const cancel = this.options.service.cancel({ execution: execution.id }, this.#context(row));
        if (mayHaveWritten) {
          await cancel.catch(this.options.onError);
          throw new OperationOutcomeUnknown(
            "The plugin's follow-up question was too large to show. Earlier calls may have taken effect.",
          );
        }
        await cancel;
        throw new OpensteerError({
          code: "bad_request",
          message: "Plugin interaction is too large to present exactly in the task.",
          next: "Reduce the call's arguments or input form. Earlier calls may have taken effect; check current state before starting new work.",
        });
      }
      const presentation: RequestPresentation = {
        kind: kind === "plugin.approval" ? "choice" : "external",
        title: (upstream
          ? `${upstream.server}: ${upstream.tool}`
          : row.originatingConnectionId
            ? `${name} needs your input`
            : `${name}: ${tool}`
        ).slice(0, 240),
        detail: message,
        plugin: { plugin, decision },
        ...(kind === "plugin.approval"
          ? {
              options: [
                { id: "accept", label: "Allow once", hint: "allow-once" as const },
                { id: "decline", label: "Decline", hint: "reject-once" as const },
              ],
            }
          : { subject: { kind: "plugin.input", id: execution.id } }),
      } as RequestPresentation;
      const origin = pluginRequestOrigin(row);
      if (!origin)
        throw new OpensteerError({ code: "conflict", message: "This plugin call needs input." });
      const previous = row;
      try {
        // The Request exists only if the execution is still waiting for this interaction.
        row = await commitPersonalMutation(this.options.store.database, async (transaction) => {
          const created = await this.options.store.requests.create(
            {
              callId: `plugin:${execution.id}:${interaction.requestId}`,
              kind,
              mode: "durable",
              requestedBy: previous.ownerUserId,
              requiredActor: "owner",
              ...origin,
              payload: { kind, executionId: execution.id, interactionId: interaction.requestId },
              presentation,
            },
            transaction,
          );
          const attached = await this.options.records.attachInteraction(
            transaction,
            previous,
            created.request.id,
            interaction.requestId,
          );
          if (!attached) throw interactionEnded;
          return attached;
        });
      } catch (error) {
        if (error !== interactionEnded) throw error;
        row = await this.#owned(caller, execution.id);
      }
    }
    return this.result(row, true);
  }
  #context(row: Pick<PluginExecutionRecord, "caller" | "mode">): PluginCaller {
    return { caller: row.caller, mode: row.mode };
  }
  async #authorizeExecution(row: PluginExecutionRecord, operation: string, plugin?: string) {
    if (
      !terminal.has(row.state) &&
      !(await this.options.authority.modeStillAllows(row.caller, row.admittedAccessMode))
    ) {
      await this.#end(
        row,
        "plugin-interrupted",
        `Plugin authority changed. ${pluginInterruptedReason}`,
      );
      return false;
    }
    const request = row.requestId ? await this.options.store.requests.get(row.requestId) : null;
    await this.options.authority.assert(
      this.#context(row),
      operation,
      plugin ?? request?.presentation.plugin?.plugin.id,
      row.id,
    );
    return true;
  }
  async #owned(caller: AgentCaller, id: string) {
    const row = await this.options.records.execution(id);
    const context = pluginCaller(caller);
    // Missing and another person's read alike; the person's own, started by other work, is
    // refused by rule (and still reads as missing under a grant).
    if (!row || row.ownerUserId !== caller.userId)
      throw hiddenTarget("Plugin execution is unavailable to this caller.");
    if (pluginCallerSubject(row.caller) !== context.caller)
      throw hiddenTarget("Plugin execution is unavailable to this caller.", "forbidden");
    return row;
  }
  result(row: PluginExecutionRecord, includeData = false) {
    const data = includeData && row.state === "completed" ? row.result?.data : undefined;
    const batch = z
      .object({ successCount: z.number(), failureCount: z.number() })
      .safeParse(data).data;
    const phase =
      row.state === "waiting"
        ? pendingWrite(row)
          ? "approval"
          : "input"
        : row.state === "answered" || row.state === "running"
          ? row.state
          : undefined;

    return {
      executionId: row.id,
      status:
        row.state === "waiting" || row.state === "answered" || row.state === "running"
          ? "pending"
          : row.state,
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(data === undefined ? {} : { result: data }),
      ...(phase ? { phase } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
      next:
        row.state === "completed"
          ? data === undefined
            ? "The result is unavailable. Check the current state before continuing."
            : batch
              ? `${batch.successCount} of ${batch.successCount + batch.failureCount} calls succeeded.${
                  batch.failureCount ? " Each failed entry has its error." : ""
                }`
              : "Execution completed. The result contains the outcome."
          : terminal.has(row.state)
            ? (row.reason ?? "Plugin execution ended.") +
              " Earlier calls may have taken effect. Check current state before starting new work; never rerun blindly."
            : phase === "running"
              ? "The execution is running. No answer is needed."
              : phase === "answered"
                ? "The answer was received. Continue with plugin_resume and this executionId."
                : "Waiting for the person in the task. After the answer, plugin_resume accepts this executionId.",
    };
  }
  #savedResult(row: PluginExecutionRecord) {
    return row.state === "completed"
      ? z
          .object({ data: object, targets: operations.resultAccess.input.shape.targets })
          .safeParse(row.result).data
      : undefined;
  }
  async terminalResult(caller: AgentCaller, row: PluginExecutionRecord, signal?: AbortSignal) {
    const saved = this.#savedResult(row);
    const mode = row.admittedAccessMode;
    if (!saved || !mode) return this.result(row);
    const includeData = await this.options.authority.scoped(caller, async () => {
      const context = { ...this.options.authority.admit(caller), mode: "ask" as const };
      if (!(await this.options.authority.canReadResult(context, mode))) return false;
      const allowed = await this.options.service
        .request("resultAccess", { targets: saved.targets }, context, signal)
        .catch((error: unknown) => {
          signal?.throwIfAborted();
          if (error instanceof PluginServiceError) return false;
          throw error;
        });
      return allowed && this.options.authority.canReadResult(context, mode);
    });
    return this.result(row, includeData);
  }
  /** A finished plugin operation's run, read again while the work it ran in is still open. */
  async replayOperation(
    caller: ConnectionCaller,
    operation: AgentOperationRow,
    signal?: AbortSignal,
  ) {
    const executionId = operation.resultSummary?.executionId;
    const target = agentOperationGrantTarget(operation.target);
    if (
      typeof executionId !== "string" ||
      operation.grantRevision !== caller.grantRevision ||
      target.kind !== "plugin"
    )
      return;
    // Its work closed: the binding no longer admits, and the run reads as finished elsewhere.
    const live = await this.options.store
      .admitExecution({
        ownerUserId: caller.userId,
        subject: {
          kind: "binding",
          bindingId: agentWorkBinding(operation.connectionId, operation.generation),
        },
        allowWhileHomeHeld: true,
      })
      .catch(() => null);
    const grant = live?.agentConnection?.grant;
    if (
      !live ||
      !grant ||
      live.agentConnection?.grantRevision !== operation.grantRevision ||
      !threadAccessModeAtMost(operation.mode, live.mode) ||
      !executionGrantAccess(grant, target)
    )
      return;
    const row = await this.agentExecution(caller, executionId);
    // The run is this operation's own (its plugin_call), or one it resumed: started in this same
    // work, since closing work stops every run it started.
    const origin = directPluginOperation(row.caller);
    if (
      !origin ||
      (origin !== operation.id &&
        !(await this.options.store.database
          .selectFrom("agentOperations")
          .select("id")
          .where("id", "=", origin)
          .where("connectionId", "=", operation.connectionId)
          .where("generation", "=", operation.generation)
          .executeTakeFirst()))
    )
      return;
    const result = await this.terminalResult(caller, row, signal);
    return result.status === "pending" && result.phase === "input"
      ? { ...result, next: pluginInputNext(row.id) }
      : result;
  }
  /** A run of the calling agent's own direct work; any other reads as absent. */
  async agentExecution(caller: ConnectionCaller, id: string) {
    const row = await this.#owned(caller, id);
    const connectionId = row.originatingConnectionId;
    if (connectionId !== caller.connectionId)
      throw hiddenTarget("Plugin execution is unavailable to this caller.", "not_found");
    return { ...row, originatingConnectionId: connectionId };
  }
  /**
   * The agent's call resumes its own waiting run: a connection's Request has no task to continue
   * it, so its answer reaches the run only through this call.
   */
  async resumeAgentExecution(caller: ConnectionCaller, id: string, signal: AbortSignal) {
    return this.#drive(id, async () => {
      const row = await this.agentExecution(caller, id);
      if (terminal.has(row.state)) return this.terminalResult(caller, row, signal);
      const direct = this.options.authority.direct(row.caller);
      if (!direct) throw new OperationOutcomeUnknown();
      direct.signal = signal;
      try {
        return await this.#resume(caller, row, signal);
      } finally {
        delete direct.signal;
      }
    });
  }
  /**
   * One generation of an agent's work closed (Stop, Disconnect, narrowing or quiet release): every
   * plugin run it started stops. A run of the next generation is never touched: each run is matched
   * to the generation of the operation that started it.
   */
  async stopForBinding(bindingId: AgentWorkBinding) {
    const work = parseAgentWorkBinding(bindingId);
    if (!work) return;
    const database = this.options.store.database;
    const rows = await database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("originatingConnectionId", "=", work.connectionId)
      .where("state", "in", ["running", "waiting", "answered"])
      .where("terminalEvidenceAt", "is", null)
      .execute();
    const started = new Map(
      rows.flatMap((row) => {
        const operationId = directPluginOperation(row.caller);
        return operationId ? [[row.id, operationId] as const] : [];
      }),
    );
    const inWork = started.size
      ? new Set(
          (
            await database
              .selectFrom("agentOperations")
              .select("id")
              .where("id", "in", [...new Set(started.values())])
              .where("connectionId", "=", work.connectionId)
              .where("generation", "=", work.generation)
              .execute()
          ).map(({ id }) => id),
        )
      : new Set<AgentOperationId>();
    await Promise.all(
      rows
        .filter((row) => inWork.has(started.get(row.id)!))
        .map(async (row) => {
          const result = await this.#stopExecution(row);
          if (result) await this.#record(result);
        }),
    );
  }
  async resume(caller: AgentCaller, id: string, signal?: AbortSignal) {
    return this.#drive(id, async () => {
      let row = await this.#owned(caller, id);
      if (terminal.has(row.state)) {
        await this.options.authority.scoped(caller, () =>
          this.options.authority.assert(
            { ...this.options.authority.admit(caller), mode: "ask" },
            "resume",
          ),
        );
        return this.terminalResult(caller, row, signal);
      }
      const detached = pendingWrite(row) && !this.#liveReview(row);
      if (!detached && !(await this.#authorizeExecution(row, "resume")))
        return this.result((await this.options.records.execution(id))!);
      if (caller.kind === "run" && (await this.#answerReady(row))) {
        await this.options.store.assertActiveGrant(caller.claims);
        const taken = await this.options.records.takeForRun(row, caller.claims.runId);
        if (!taken) return this.result(await this.#owned(caller, id));
        row = taken;
        this.options.authority.transfer(row.caller, caller);
      }
      return this.#resume(caller, row, signal);
    });
  }
  #liveReview(row: PluginExecutionRecord) {
    return this.options.service
      .listExecutions()
      .some(
        (execution) =>
          execution.id === row.id && execution.interaction?.requestId === row.interactionId,
      );
  }
  async #resume(caller: AgentCaller, row: PluginExecutionRecord, signal?: AbortSignal) {
    if (terminal.has(row.state)) return this.terminalResult(caller, row, signal);
    const reviewed = pendingWrite(row);
    if (reviewed && !this.#liveReview(row)) {
      if (!(await this.#answerReady(row))) return this.result(row);
      this.options.authority.restore(row, caller);
    }
    if (!(await this.#authorizeExecution(row, "resume")))
      return this.result((await this.options.records.execution(row.id))!);
    if (!(await this.#answerReady(row))) return this.result(row);
    if (reviewed) {
      // Consume before either transport can send. Recovery never retries after this boundary.
      const claimed = await this.options.store.database
        .updateTable("pluginExecutions")
        .set({ state: "running", result: null, updatedAt: new Date() })
        .where("id", "=", row.id)
        .where("state", "=", "answered")
        .where("requestId", "=", row.requestId!)
        .where("result", "is not", null)
        .executeTakeFirst();
      if (claimed.numUpdatedRows !== 1n) return this.result(await this.#owned(caller, row.id));
      if (!this.#liveReview(row)) {
        const request = await this.options.store.requests.get(row.requestId!);
        if (request?.status !== "fulfilled") {
          this.options.authority.execution(row.id, row.caller, false);
          return this.result(
            await this.options.records.update(row.id, {
              state: "cancelled",
              reason: "The person declined the change. The call did not run.",
            }),
          );
        }
        const result = await this.#invoke(caller, row.id, () =>
          this.options.service.call(
            {
              calls: { path: reviewed.path, input: reviewed.input },
              reviewed,
              executionId: row.id,
              ...(readsAnswers(caller) ? { preview: true } : {}),
            },
            this.#context(row),
            signal,
          ),
        );
        return {
          ...result,
          next: "After restart only the reviewed call was resumed. Check its result before continuing the task.",
        };
      }
    }
    return this.#invoke(caller, row.id, () =>
      this.options.service.resume({ execution: row.id }, this.#context(row), signal),
    );
  }
  async #answerReady(row: PluginExecutionRecord) {
    if (row.state !== "answered" || !row.requestId) return false;
    const request = await this.options.store.requests.get(row.requestId);
    return request?.status === "fulfilled" || request?.status === "declined";
  }
  async #drive<T>(id: string, work: () => Promise<T>) {
    if (this.#drivers.has(id))
      throw new OpensteerError({
        code: "conflict",
        message: "Plugin execution already has a driver.",
        next: "Wait for the existing plugin call to return; do not submit it again.",
      });
    this.#drivers.add(id);
    try {
      return await work();
    } finally {
      this.#drivers.delete(id);
    }
  }
  async respond(input: {
    requestId: RequestId;
    expectedRevision: string;
    resolvedBy: UserId;
    settlementSessionId?: string;
    response: RequestResponse;
  }) {
    const request = await this.options.store.requests.get(input.requestId);
    // A late answer reports what interrupted the execution, including engine loss.
    if (
      request?.requestedBy === input.resolvedBy &&
      request.status === "cancelled" &&
      request.cancellationReason === "plugin-interrupted"
    ) {
      const { payload } = request;
      const reason =
        payload.kind === "plugin.approval" || payload.kind === "plugin.input"
          ? ((await this.options.records.execution(payload.executionId))?.reason ??
            pluginInterruptedReason)
          : "Plugin authority changed.";
      throw new OpensteerError({
        code: "conflict",
        message: reason,
      });
    }
    if (!request || request.requestedBy !== input.resolvedBy || request.status !== "pending")
      throw new OpensteerError({ code: "forbidden", message: "Plugin Request is unavailable." });
    if ((await this.options.store.requests.revision(request.id)) !== input.expectedRevision)
      throw new OpensteerError({
        code: "conflict",
        reason: "request-changed",
        message: "Request changed; read it again before answering",
      });
    if (request.payload.kind === "plugin.account") {
      const declined =
        input.response.kind === "external" && input.response.value?.decision === "declined";
      if (!declined)
        throw new OpensteerError({
          code: "bad_request",
          message: "Connect an account to finish this request.",
          next: "Use the plugin account linking flow, or dismiss the Request.",
        });
      return this.#settle(input, "declined");
    }
    if (request.payload.kind !== "plugin.approval" && request.payload.kind !== "plugin.input")
      throw new OpensteerError({ code: "bad_request", message: "This is not a plugin Request." });
    const id = request.payload.executionId;
    if (this.#answers.has(id))
      throw new OpensteerError({
        code: "conflict",
        message: "This plugin answer is already being delivered.",
      });
    this.#answers.add(id);
    try {
      const row = await this.options.records.execution(id);
      if (!row || terminal.has(row.state) || row.interactionId !== request.payload.interactionId)
        throw new OpensteerError({ code: "conflict", message: "Plugin interaction has ended." });
      if (pendingWrite(row) && !this.#liveReview(row)) {
        const settled = await this.#settle(
          input,
          input.response.kind === "choice" && input.response.optionId === "accept"
            ? "fulfilled"
            : "declined",
        );
        await this.options.records.updateLive(id, { state: "answered", handoff: true });
        this.#changes.emit(id);
        return settled;
      }
      if (row.scheduledRunId)
        return this.#settle(
          input,
          input.response.kind === "choice" && input.response.optionId === "accept"
            ? "fulfilled"
            : "declined",
        );
      if (!(await this.#authorizeExecution(row, "answer")))
        throw new OpensteerError({
          code: "conflict",
          message: `Plugin authority changed. ${pluginInterruptedReason}`,
        });
      const response =
        request.payload.kind === "plugin.approval"
          ? {
              action:
                input.response.kind === "choice" && input.response.optionId === "accept"
                  ? ("accept" as const)
                  : ("decline" as const),
            }
          : formResponse.parse(
              input.response.kind === "external" ? input.response.value : undefined,
            );
      const execution = await this.options.service.answer(
        { execution: id, response },
        this.#context(row),
      );
      await this.#reports;
      if (execution.state !== "answered")
        throw new OpensteerError({
          code: "conflict",
          message: "Plugin interaction expired before the answer arrived.",
        });
      const settled = await this.#settle(
        input,
        response.action === "accept" && response.content?.approval_choice !== "DENY_ONCE"
          ? "fulfilled"
          : "declined",
      );
      this.#changes.emit(id);
      return settled;
    } finally {
      this.#answers.delete(id);
    }
  }
  async #settle(
    input: {
      requestId: RequestId;
      expectedRevision: string;
      resolvedBy: UserId;
      settlementSessionId?: string;
    },
    decision: "fulfilled" | "declined",
  ) {
    const result = await this.options.store.requests.settlePluginRequest({ ...input, decision });
    return result;
  }
  async hold(input: {
    caller: RunCaller;
    record: Record<string, unknown>;
    limitMs: number;
    signal: AbortSignal;
    steersAtAdmission: number;
    admittedAt: number;
  }) {
    const id = z.string().parse(input.record.executionId);
    return this.#drive(id, async () => {
      const deadline = input.admittedAt + input.limitMs;
      for (;;) {
        const changed = Promise.withResolvers<void>();
        const wake = () => changed.resolve();
        this.#changes.once(id, wake);
        this.#changes.once("run", wake);
        input.signal.addEventListener("abort", wake, { once: true });
        const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
        try {
          let row = await this.#owned(input.caller, id);
          if (terminal.has(row.state)) return this.terminalResult(input.caller, row, input.signal);
          if (await this.#answerReady(row)) {
            if (row.requestId) {
              const delivered = await this.options.store.requests.markToolDelivered(
                row.requestId,
                input.caller.claims,
              );
              if (delivered === "refused")
                return this.result(await this.options.records.update(id, { handoff: true }));
            }
            const result = await this.#resume(input.caller, row, input.signal);
            if (result.status !== "pending") return result;
            continue;
          }
          const snapshot = row.requestId
            ? await this.options.store.requests.holdSnapshot(
                row.requestId,
                input.caller.claims.runId,
                input.steersAtAdmission,
              )
            : null;
          if (
            input.signal.aborted ||
            !snapshot ||
            snapshot.run.phase !== "turn" ||
            snapshot.run.voiceSessionId !== null ||
            Date.now() >= deadline ||
            snapshot.queued ||
            snapshot.steered
          ) {
            row = await this.options.records.update(id, { handoff: true });
            if (!input.signal.aborted && snapshot && (snapshot.queued || Date.now() >= deadline)) {
              await this.options.store.stopHeldRun(
                input.caller.claims,
                snapshot.queued ? "queued-input" : "limit",
              );
            }
            return this.result(row);
          }
          await changed.promise;
        } finally {
          clearTimeout(timer);
          this.#changes.off(id, wake);
          this.#changes.off("run", wake);
          input.signal.removeEventListener("abort", wake);
        }
      }
    });
  }
  observe(
    reaction: Extract<
      PersonalCommitReaction,
      {
        type: "runChanged" | "runFinished" | "requestChanged";
      }
    >,
  ) {
    this.#changes.emit("run");
    if (
      reaction.type === "runFinished" &&
      !reaction.attemptOnly &&
      reaction.outcome === "interrupted"
    )
      void this.stopRun(reaction.runId).catch(this.options.onError);
    if (
      reaction.type === "requestChanged" &&
      (reaction.kind === "plugin.approval" || reaction.kind === "plugin.input") &&
      (reaction.status === "cancelled" || reaction.status === "withdrawn")
    )
      void this.#cancelSettled(reaction.requestId).catch(this.options.onError);
  }
  async #cancelSettled(requestId: RequestId) {
    const row = await this.options.records.unfinishedRequest(requestId);
    if (row) await this.#cancel(row);
  }
  async stopRun(runId: RunId) {
    const stops = await this.options.store.database
      .selectFrom("commands")
      .select("authoritySource")
      .where("runId", "=", runId)
      .where("type", "=", "run.interrupt")
      .execute();
    const stopped = stops.some((command) => command.authoritySource.kind !== "request-hold");
    for (const row of await this.options.records.unfinished()) {
      if (row.runId !== runId || (row.handoff && !stopped)) continue;
      await this.#cancel(row);
    }
  }
  async cancelPlugin(
    owner: UserId,
    plugin: string,
    reason: "removed" | "off" | "account" = "removed",
  ) {
    await this.#reports;
    const ids = new Set(this.options.authority.executionsFor(plugin));
    const requests =
      reason === "account" ? [] : await this.options.records.pendingAccountLinks(owner, plugin);
    if (requests.length)
      await this.options.store.requests.cancelPluginRequests(
        requests.map(({ id }) => id),
        "plugin-interrupted",
      );
    if (ids.size)
      for (const row of await this.options.records.unfinished())
        if (row.ownerUserId === owner && ids.has(row.id))
          await this.#end(
            row,
            "plugin-interrupted",
            `Plugin authority changed. ${pluginInterruptedReason}`,
          );
    await this.#reports;
  }
  /** Whether a call, question, approval, workflow or scheduled run of this plugin is open. */
  async working(plugin: string): Promise<boolean> {
    await this.#reports;
    const ids = new Set(this.options.authority.executionsFor(plugin));
    if (ids.size && (await this.options.records.unfinished()).some(({ id }) => ids.has(id)))
      return true;
    return pluginRunsOpen(this.options.store.database, plugin);
  }
  async stopAgentWork(): Promise<boolean> {
    // A submission still in its database handoff must not send to the engine.
    for (const submission of this.#submissions.values())
      submission.abort(new OperationOutcomeUnknown());
    await this.#reports;
    const rows = await this.options.store.database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("terminalEvidenceAt", "is", null)
      .where((query) =>
        query.or([
          query("engineProcess", "is not", null),
          query("engineUnsent", "=", true),
          query("state", "in", ["running", "waiting", "answered"]),
        ]),
      )
      .execute();
    const stopped = await Promise.allSettled(
      rows.map(async (row) => {
        const proof = await this.#stopExecution(row);
        if (proof) {
          await this.#record(proof);
          return true;
        }
        const gone =
          row.engineProcess !== null &&
          (await this.options.service.executionContactLost(row.id, row.engineProcess));
        if (!row.engineUnsent && !gone) return false;
        await this.#record(
          {
            id: row.id,
            caller: row.caller,
            interaction: null,
            ...(gone
              ? { state: "interrupted", reason: pluginInterruptedReason }
              : { state: "cancelled", drained: true }),
          },
          gone,
        );
        return true;
      }),
    );
    return stopped.every((result) => result.status === "fulfilled" && result.value);
  }

  async stopConnectionExecution(
    id: string,
    connectionId: string,
  ): Promise<void | "ended" | "contact-lost"> {
    const row = await this.options.records.execution(id);
    if (
      !row ||
      (row.connectionId !== null && row.connectionId !== connectionId) ||
      row.terminalEvidenceAt
    )
      return;
    if (row.scheduledRunId && row.engineUnsent === true) {
      if (row.requestId)
        await this.options.store.requests.cancelPluginRequests(
          [row.requestId],
          "authority-revoked",
        );
      return "ended";
    }
    if (await this.#stopExecution(row))
      return row.scheduledRunId && row.handoff ? "contact-lost" : "ended";
    if (
      row.engineProcess
        ? await this.options.service.executionContactLost(row.id, row.engineProcess)
        : row.ownerCallDigest !== null && row.contactLostAt !== null && !this.#submissions.has(id)
    )
      return "contact-lost";
  }
  #stopExecution(row: PluginExecutionRecord) {
    const submission = this.#submissions.get(row.id);
    submission?.abort();
    // A direct server call can leave the Home without ever entering the engine. Its own
    // transport must settle the call after an abort, even when the engine has nothing to stop.
    if (row.ownerCallDigest !== null && row.engineUnsent === null && row.engineProcess === null)
      return Promise.resolve(undefined);
    return this.options.service.stopExecution(
      row.id,
      this.#context(row),
      Boolean(submission),
      row.scheduledRunId ? (row.engineProcess ?? undefined) : undefined,
    );
  }
  async purgeAccountData(owner: UserId, plugins: readonly { id: string; namespace: string }[]) {
    await this.#reports;
    const active = plugins.flatMap(({ id }) => this.options.authority.executionsFor(id));
    const ended = await this.options.records.purgeAccountData(
      owner,
      plugins.map((plugin) => ({ ...plugin, path: localToolPath(plugin.namespace) })),
      active,
    );
    for (const row of ended) {
      void this.options.service
        .cancel({ execution: row.id }, this.#context(row))
        .catch(() => undefined);
      this.#changes.emit(row.id);
    }
    this.#changes.emit("run");
  }
  async #cancel(row: PluginExecutionRecord) {
    await this.#end(
      row,
      "run-ended",
      "The Run stopped. Earlier calls may have taken effect; check current state before repeating work.",
    );
  }
  async #end(
    row: PluginExecutionRecord,
    cause: "plugin-interrupted" | "run-ended",
    reason: string,
  ) {
    const ended = await this.options.records.updateLive(
      row.id,
      { state: cause === "run-ended" ? "cancelled" : "interrupted", reason, result: null },
      cause === "run-ended" ? row.runId : undefined,
    );
    if (!ended) return;
    void this.#stopExecution(row)
      .then((proof) => proof && this.#record(proof))
      .catch(this.options.onError);
    if (ended.requestId)
      await this.options.store.requests.endPluginExecutionRequest(ended.requestId, cause);
    this.#changes.emit(row.id);
  }
  async close() {
    clearInterval(this.#retentionTimer);
    await this.#retention;
    await this.#reports;
    this.#changes.removeAllListeners();
  }
}
