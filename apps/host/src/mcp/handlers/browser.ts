import {
  hiddenTarget,
  OpensteerError,
  TabIdSchema,
  agentGrantAccess,
  refused,
  requestOperationCallsMaxLength,
  sameOwner,
  tabWorkOwner,
  type AgentOperationTarget,
  type BrowserProfileId,
  type DeviceId,
  type RunnerId,
  type TabId,
  type UserId,
} from "@opensteer/core";
import type { StandardCdpMode } from "@opensteer/protocol/standard-cdp";
import {
  OperationOutcomeUnknown,
  type AgentWorkService,
  type DirectOperationContext,
  type DirectOperationResult,
} from "../../agent-work/agent-work-service.js";
import type { BrowserScriptService } from "../../browser-use/browser-script-service.js";
import { BrowserCdpConnectionEnded, type BrowserService } from "../../browser/browser-service.js";
import type { CdpAuthority } from "../../browser/standard-cdp-tickets.js";
import type { BrowserBindingTabActor, TabServicePort } from "../../tabs/ports.js";
import type { TabService } from "../../tabs/tab-service.js";
import { taskScriptReview, type ScriptReviewPorts } from "../../agent-work/task-script-review.js";
import { callerThread, type AgentCaller, type ConnectionCaller } from "../agent-caller.js";
import { browserEffect, endedScriptOutput, requireDirectWork, scriptFailure } from "./direct.js";
import type { ToolCall } from "./types.js";

/** How long one reviewed attachment may hold full control of a profile. */
/** V4: what an agent is told of a tab that was opened again at its address after it slept. */
const reopenedNote =
  "The tab reopened at its URL. Typed text, scroll position and page state were lost.";

export const browserConnectIntervalMs = 10 * 60_000;
export const browserConnectCompletedNext =
  "This connection was already handed out. For a new connection, browser_connect accepts the same tabId with a fresh operationKey and no operationId.";
const intervalWords = "10 minutes";

type ScriptTabs = Pick<TabService, "browserScriptPages" | "bindBrowserScript" | "open">;
type ScriptResult = Awaited<ReturnType<BrowserScriptService["runBrowserScript"]>>;

const tabNotFound = () => hiddenTarget("Tab not found.", "not_found");
const notShared = () =>
  hiddenTarget("That browser profile is not shared with this connected agent.", "forbidden");
/** No profile was named and none is usable: the caller's own grant, so said plainly. */
const noneShared = () =>
  refused(
    "forbidden",
    "No browser profile is shared with this connected agent.",
    "The person can share one in Connected agents.",
  );

/**
 * Keeps a connected agent's script inside the one profile its operation was reviewed for. The
 * script service reaches every profile the agent's grant holds; this narrows each script to the
 * profile the person saw, so an approval of one profile never runs in another.
 */
export class BrowserScriptConfinement {
  readonly #running = new Map<string, { profileId: BrowserProfileId; scripts: number }>();

  async run<Result>(
    bindingId: string,
    profileId: BrowserProfileId,
    work: () => Promise<Result>,
  ): Promise<Result> {
    const current = this.#running.get(bindingId);
    if (current && current.profileId !== profileId)
      throw refused(
        "conflict",
        "Another script of this task is running in a different browser profile.",
        "Wait for it to finish, then call again.",
      );
    const entry = current ?? { profileId, scripts: 0 };
    entry.scripts++;
    this.#running.set(bindingId, entry);
    try {
      return await work();
    } finally {
      if (--entry.scripts === 0 && this.#running.get(bindingId) === entry)
        this.#running.delete(bindingId);
    }
  }

  /** The tab access a script service is built over, narrowed to the running script's profile. */
  tabs(tabs: ScriptTabs & Pick<TabService, "get">): ScriptTabs {
    const profileOf = (actor: BrowserBindingTabActor) => {
      const entry = this.#running.get(actor.authority.agentBindingId);
      if (!entry) throw refused("forbidden", "This browser task has ended.");
      return entry.profileId;
    };
    return {
      browserScriptPages: async function* (actor) {
        const profileId = profileOf(actor);
        for await (const row of tabs.browserScriptPages(actor))
          if (row.profileId === profileId) yield row;
      },
      bindBrowserScript: async (actor, tabId, options) => {
        const profileId = profileOf(actor);
        const tab = await tabs.get(actor.authority.ownerId, tabId).catch(() => null);
        if (tab?.kind !== "page" || tab.profile?.profileId !== profileId) throw tabNotFound();
        return tabs.bindBrowserScript(actor, tabId, options);
      },
      open: async (actor, target, key, ...rest) => {
        if (actor.kind !== "browser-binding")
          throw refused("forbidden", "This browser task has ended.");
        const profileId = profileOf(actor);
        if (target.kind !== "page" || !("profileId" in target) || target.profileId !== profileId)
          throw refused(
            "forbidden",
            "This script is limited to its selected profile.",
            "Other profiles require separate access.",
          );
        return tabs.open(actor, target, key, ...rest);
      },
    };
  }
}

interface BrowserToolProfile {
  readonly id: BrowserProfileId;
  readonly name: string;
  readonly home: { readonly runnerId: RunnerId; readonly name: string } | null;
}

export interface BrowserToolPorts {
  readonly review?: ScriptReviewPorts;
  readonly agentWork: AgentWorkService | undefined;
  readonly tabs: Pick<TabServicePort, "list" | "open" | "connectionTab"> &
    Pick<TabService, "bindBrowserScript">;
  readonly scripts: Pick<BrowserScriptService, "runBrowserScript">;
  readonly confinement: BrowserScriptConfinement;
  readonly profiles: (ownerId: UserId) => Promise<readonly BrowserToolProfile[]>;
  /** Refuses as the browser does for an agent: Device stopped, asleep, offline or switched off. */
  readonly requireDevice: (runnerId: RunnerId) => Promise<DeviceId>;
  readonly issueTicket: BrowserService["issueStandardCdpTicket"];
  readonly pooledBrowser?: BrowserService["pooledDirectBrowser"];
  readonly pooledTab?: TabService["connectionTab"];
  /** The Home's own origin, the one connected agents already reach it at. */
  readonly origin: URL;
}

type BrowserTarget = {
  readonly operation: AgentOperationTarget;
  readonly profileId: BrowserProfileId;
  readonly tabId: TabId | null;
  readonly generation: number | null;
  readonly runnerId: RunnerId;
};

/** The agent acting in its open work: what it opens there is its own. */
function agentActor(context: DirectOperationContext): BrowserBindingTabActor {
  return {
    kind: "browser-binding",
    authority: { agentBindingId: context.bindingId, ownerId: context.ownerUserId },
    owner: { kind: "agent", connectionId: context.connectionId },
    signal: context.signal,
  };
}

/** A stop or disconnect mid-script: the outcome is unknown, and the agent learns why. */
function interrupted(context: DirectOperationContext): OperationOutcomeUnknown {
  const reason = context.signal.reason;
  return new OperationOutcomeUnknown(
    reason instanceof OpensteerError ? reason.message : "This work ended before it finished.",
  );
}

function scriptOutput(
  outcome: DirectOperationResult<ScriptResult>,
  profileId: BrowserProfileId | null,
): {
  readonly content: ScriptResult["content"];
  readonly isError?: true;
  readonly structuredContent: Readonly<Record<string, unknown>>;
} {
  const { status, operationId } = outcome;
  if ((outcome.status === "failed" || outcome.status === "unknown") && outcome.scriptError)
    return endedScriptOutput(
      {
        status: outcome.status,
        operationId,
        ...(profileId ? { profileId } : {}),
        next: outcome.next,
      },
      outcome.scriptError,
      outcome.result?.content,
    );
  const receipt = {
    status,
    operationId,
    ...(profileId ? { profileId } : {}),
    ...(outcome.status === "completed" ? { summary: outcome.summary } : {}),
  };
  if (outcome.status === "completed")
    return outcome.result
      ? {
          ...outcome.result,
          structuredContent: { ...outcome.result.structuredContent, ...receipt },
        }
      : {
          content: [{ type: "text", text: "This script already ran." }],
          structuredContent: receipt,
        };
  const extra = outcome.status === "pending" ? { requestId: outcome.requestId } : {};
  return {
    content: [
      ...(outcome.status === "unknown" ? (outcome.result?.content ?? []) : []),
      { type: "text", text: outcome.next },
    ],
    structuredContent: { ...receipt, ...extra, next: outcome.next },
  };
}

/** The command, as an agent sends it, that makes the Home's first browser profile. */
export const createProfileCommand = JSON.stringify({
  command: { type: "browser.profile.create", input: { name: "<a name>" } },
});

export class BrowserToolHandlers {
  readonly #ports: BrowserToolPorts;
  constructor(ports: BrowserToolPorts) {
    this.#ports = ports;
  }

  async browser_use(call: ToolCall<"browser_use">) {
    const { caller, input, operationKey, hold } = call;
    const { code, tabId, profileId, reason } = input;
    if (code.length > requestOperationCallsMaxLength)
      throw refused(
        "bad_request",
        `Browser scripts can contain at most ${requestOperationCallsMaxLength.toLocaleString("en-US")} characters.`,
      );
    if (caller.kind !== "connection" && !this.#ports.review)
      throw refused("forbidden", "The person cannot review a script here. Nothing ran.");
    const target = await this.#target(caller, { tabId, profileId }, "browser_use");
    if (caller.kind !== "connection") {
      const script = taskScriptReview(this.#ports.review!, "browser_use", call, code);
      const check = async () => {
        const fresh = await this.#target(
          caller,
          { tabId, profileId: target.profileId },
          "browser_use",
        );
        if (
          fresh.runnerId !== target.runnerId ||
          fresh.generation !== target.generation ||
          fresh.operation.device?.id !== target.operation.device?.id
        )
          throw tabNotFound();
        await script.authorize(
          fresh.operation,
          JSON.stringify([fresh.runnerId, fresh.tabId, fresh.generation]),
          true,
        );
      };
      try {
        await check();
      } catch (error) {
        const result = await script.result();
        if (result) return result;
        throw error;
      }
      await check();
      return this.#ports.confinement.run(caller.key, target.profileId, () =>
        browserEffect(() =>
          this.#ports.scripts.runBrowserScript({
            authority: {
              agentBindingId: caller.key,
              ownerId: caller.userId,
              script: { profileId: target.profileId, ...script.scope },
            },
            contextKey: target.profileId,
            code,
            ...(call.signal ? { signal: call.signal } : {}),
            recheck: check,
          }),
        ),
      );
    }
    const connection = caller;
    const pooled = await this.#pooledTarget(connection, target);
    const outcome = await requireDirectWork(this.#ports.agentWork).run({
      ownerUserId: connection.userId,
      agentConnectionId: connection.connectionId,
      reason,
      operationKey,
      ...(hold === false ? { hold } : {}),
      tool: "browser_use",
      input,
      target: target.operation,
      targetGeneration:
        pooled?.generation ?? (target.generation === null ? null : String(target.generation)),
      ...(pooled ? { pooledBrowser: pooled } : {}),
      effect: "write",
      calls: code,
      execute: async (context) => {
        await context.recheck();
        await this.#checkTab(connection, target);
        const runScript = () =>
          browserEffect(() =>
            this.#ports.scripts.runBrowserScript({
              authority: { agentBindingId: context.bindingId, ownerId: context.ownerUserId },
              contextKey: target.profileId,
              code,
              signal: context.signal,
              recheck: context.recheck,
              ...(context.browserSend ? { browserSend: context.browserSend } : {}),
            }),
          );
        const result = await this.#ports.confinement.run(
          context.bindingId,
          target.profileId,
          runScript,
        );
        if (context.signal.aborted && context.signal.reason instanceof OpensteerError)
          throw interrupted(context);
        return result;
      },
      scriptFailure,
      summarize: (result) => ({
        texts: result.content.filter(({ type }) => type === "text").length,
        images: result.content.filter(({ type }) => type === "image").length,
        ...(result.structuredContent?.error ? { error: result.structuredContent.error.code } : {}),
      }),
    });
    return scriptOutput(outcome, target.profileId);
  }

  async browser_connect({ caller, input, operationKey, hold }: ToolCall<"browser_connect">) {
    const connection = requireConnection(caller);
    const { tabId, profileId, reason } = input;
    const target = await this.#target(connection, { tabId, profileId }, "browser_connect");
    const pooled = await this.#pooledTarget(connection, target);
    const where = target.operation.device ? ` on ${target.operation.device.name}` : "";
    const outcome = await requireDirectWork(this.#ports.agentWork).run({
      ownerUserId: connection.userId,
      agentConnectionId: connection.connectionId,
      reason,
      operationKey,
      ...(hold === false ? { hold } : {}),
      tool: "browser_connect",
      input,
      target: target.operation,
      targetGeneration:
        pooled?.generation ?? (target.generation === null ? null : String(target.generation)),
      ...(pooled ? { pooledBrowser: pooled } : {}),
      effect: "write",
      calls: `Control of the agent's own pages in the browser profile "${target.operation.name}"${where} for up to ${intervalWords}, through a raw browser connection (CDP), with access to every cookie and signed-in site in that profile. It ends when the time runs out, when you stop the agent, or when you disconnect it.`,
      execute: async (context) => {
        await context.recheck();
        await this.#checkTab(connection, target);
        const issued = await browserEffect(() =>
          this.#attach(context, target, pooled?.recheckTarget),
        );
        // As every reply: work the person stopped meanwhile ends with its receipt, no endpoint.
        if (context.signal.aborted && context.signal.reason instanceof OpensteerError)
          throw interrupted(context);
        return issued;
      },
      summarize: (result) => ({ tabId: result.tabId, mode: result.mode }),
    });
    const { status, operationId } = outcome;
    return {
      ...(outcome.status === "completed" && outcome.result ? outcome.result : {}),
      status,
      operationId,
      ...(outcome.status === "pending" ? { requestId: outcome.requestId } : {}),
      ...(outcome.status === "completed"
        ? outcome.result
          ? {}
          : { next: browserConnectCompletedNext }
        : { next: outcome.next }),
    };
  }

  async #checkTab(caller: ConnectionCaller, target: BrowserTarget) {
    if (!target.tabId) return;
    const { generation } = await this.#ports.tabs.connectionTab(
      { kind: "connection", caller },
      target.tabId,
    );
    if (generation !== target.generation) throw tabNotFound();
  }

  async #pooledTarget(caller: ConnectionCaller, target: BrowserTarget) {
    const { profileId } = target;
    const pool = this.#ports.pooledBrowser?.(target.runnerId);
    if (!pool) return;
    const actor = { kind: "connection", caller } as const;
    const witness = async (tabId: TabId) => {
      const row = await this.#ports.pooledTab?.(actor, tabId);
      if (
        !row ||
        row.generation !== target.generation ||
        row.profileId !== target.profileId ||
        row.computerId !== target.operation.device?.id ||
        row.pageBinding?.surfaceId !== tabId
      )
        throw tabNotFound();
      const { sessionId, lineageId } = row.pageBinding;
      // Null: its session is being reattached and its document is not known yet.
      const document = pool.pageDocument(sessionId, tabId);
      if (document === undefined) throw tabNotFound();
      return { tab: JSON.stringify([row.generation, sessionId, lineageId]), document, sessionId };
    };
    const seen = target.tabId ? await witness(target.tabId) : null;
    // A document not known when the call began is bound at the first check that knows it, once
    // the session is back; from then on, and at every send, it is compared as always.
    let document = seen?.document ?? null;
    return {
      ...pool,
      reserve: (signal: AbortSignal) =>
        pool.reserve(
          signal,
          seen ? { sessionId: seen.sessionId } : { ownerId: caller.userId, profileId },
        ),
      generation: seen
        ? JSON.stringify([...(JSON.parse(seen.tab) as unknown[]), seen.document])
        : null,
      recheckTarget: async (afterSubmit = false) => {
        const profile = (await this.#ports.profiles(caller.userId)).find(
          ({ id }) => id === target.profileId,
        );
        if (
          profile?.home?.runnerId !== target.runnerId ||
          (await this.#ports.requireDevice(target.runnerId)) !== target.operation.device?.id
        )
          throw tabNotFound();
        if (!target.tabId || !seen) return;
        const now = await witness(target.tabId);
        if (
          now.tab !== seen.tab ||
          (!afterSubmit && document !== null && now.document !== document)
        )
          throw tabNotFound();
        document ??= now.document;
      },
    };
  }

  async #attach(
    context: DirectOperationContext,
    target: BrowserTarget,
    recheckPooledTarget?: () => Promise<void>,
  ) {
    const actor = agentActor(context);
    const tabId =
      target.tabId ??
      (
        await this.#ports.tabs.open(
          context.browserSend ? { ...actor, browserSend: context.browserSend } : actor,
          { kind: "page", profileId: target.profileId, url: "about:blank" },
          `operation:${context.operationId}`,
        )
      ).tab.tabId;
    const expiresAt = Date.now() + browserConnectIntervalMs;
    const authority: CdpAuthority = {
      agentBindingId: context.bindingId,
      ownerId: context.ownerUserId,
      expiresAt,
    };
    let issued: { readonly path: string; readonly mode: StandardCdpMode };
    let reopened = false;
    try {
      if (target.tabId) {
        const tab = await this.#ports.tabs.connectionTab(actor, tabId);
        if (tab.openedBy === "person" || !sameOwner(tabWorkOwner(tab.openedBy), actor.owner))
          throw tabNotFound();
      }
      const page = await this.#ports.tabs.bindBrowserScript(actor, tabId, {
        savedProfileOnly: true,
        ...(target.generation !== null ? { expectedGeneration: target.generation } : {}),
      });
      reopened = page.reopened === true;
      await context.recheck();
      issued = await this.#ports.issueTicket({
        authority,
        browserSessionId: page.sessionId,
        seedTabId: page.tabId,
        mode: "whole-context",
        operationWitness: {
          grantRevision: context.grantRevision,
          mode: context.mode,
          targetGeneration: target.generation,
        },
        ...(recheckPooledTarget
          ? {
              recheckPooledTarget: async () => {
                await context.recheck();
                await recheckPooledTarget();
                context.signal.throwIfAborted();
              },
            }
          : {}),
      });
    } catch (error) {
      // A refused attachment, including a browser with no root that keeps a raw client inside
      // this profile: never a narrower connection in its place. Its message is written for agents.
      if (error instanceof BrowserCdpConnectionEnded) throw refused("conflict", error.message);
      throw error;
    }
    const origin = new URL(this.#ports.origin);
    origin.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
    return {
      endpoint: new URL(issued.path, origin).href,
      mode: issued.mode,
      connect:
        issued.mode === "whole-context"
          ? "chromium.connectOverCDP(endpoint)"
          : "chromium.connectOverCDP(endpoint, { noDefaults: true })",
      tabId,
      expiresAt: new Date(expiresAt).toISOString(),
      // V4: a tab that slept by closing comes back at its address, not as itself.
      ...(reopened ? { reopened: true, note: reopenedNote } : {}),
    };
  }

  /**
   * The one granted, saved profile this call acts in, named for the person. A tab or profile the
   * grant does not reach reads exactly like one that does not exist.
   */
  async #target(
    caller: AgentCaller,
    place: { readonly tabId?: string | undefined; readonly profileId?: string | undefined },
    tool: "browser_use" | "browser_connect",
  ): Promise<BrowserTarget> {
    const grant =
      caller.kind === "connection"
        ? caller.grant
        : (caller.agentConnection?.grant ?? { scope: "everything" as const });
    const granted = (profileId: string) =>
      agentGrantAccess(grant, { kind: "browser-profile", profileId }) === "read-write";
    if (place.profileId !== undefined && !granted(place.profileId)) throw notShared();
    if (
      grant.scope === "selected" &&
      !grant.resources.some((item) => item.kind === "browser-profile")
    )
      throw noneShared();
    const profiles = (await this.#ports.profiles(caller.userId)).filter(({ id }) => granted(id));
    let tabId: TabId | null = null;
    let generation: number | null = null;
    let profile: BrowserToolProfile | undefined;
    if (place.tabId !== undefined) {
      tabId = TabIdSchema.parse(place.tabId);
      const actor =
        caller.kind === "connection"
          ? { kind: "connection" as const, caller }
          : {
              kind: "browser-binding" as const,
              authority: { ownerId: caller.userId, agentBindingId: caller.key },
              owner: { kind: "task" as const, threadId: callerThread(caller).id },
            };
      const visible = await this.#ports.tabs.list(actor, {});
      const tab = visible.tabs.find((entry) => entry.tabId === tabId);
      if (!tab) throw tabNotFound();
      const row = await this.#ports.tabs.connectionTab(actor, tabId);
      generation = row.generation;
      const owned = row.kind === "page" ? row.profileId : undefined;
      if (!owned) throw hiddenTarget("A connected agent cannot use a Guest tab.", "forbidden");
      profile = profiles.find(({ id }) => id === owned);
      if (!profile) throw tabNotFound();
      if (place.profileId !== undefined && place.profileId !== profile.id)
        throw refused("bad_request", "That tab is in a different browser profile.");
    } else if (place.profileId !== undefined) {
      profile = profiles.find(({ id }) => id === place.profileId);
      if (!profile) throw notShared();
    } else if (profiles.length === 1) {
      profile = profiles[0];
    } else if (profiles.length === 0) {
      // Shared everything, and there is none: the Home has no profile yet, and the agent can make
      // one through the Home's door (the person is asked as for any change to the Home). A
      // selected grant that names none is answered as before.
      if (grant.scope === "everything")
        throw refused(
          "conflict",
          "This Home has no browser profile yet.",
          `Create one with opensteer_command ${createProfileCommand}, then call ${tool} again.`,
        );
      throw noneShared();
    } else {
      throw refused(
        "bad_request",
        "Several browser profiles are shared with you.",
        "Pass the profileId or a tabId of the one to use.",
      );
    }
    if (!profile) throw notShared();
    if (!profile.home)
      throw refused(
        "conflict",
        `The device that holds the browser profile "${profile.name}" is not available.`,
        "A profile opens only on its own device.",
      );
    const deviceId = await this.#ports.requireDevice(profile.home.runnerId);
    return {
      profileId: profile.id,
      tabId,
      generation,
      runnerId: profile.home.runnerId,
      operation: {
        grant: { kind: "browser-profile", profileId: profile.id },
        name: profile.name,
        device: { id: deviceId, name: profile.home.name },
      },
    };
  }
}

function requireConnection(caller: ToolCall<"browser_use">["caller"]): ConnectionCaller {
  if (caller.kind !== "connection")
    throw new OpensteerError({
      code: "forbidden",
      message: "This tool is for connected agents.",
    });
  return caller;
}
