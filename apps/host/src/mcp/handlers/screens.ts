import {
  formatReferenceLink,
  formatTabReferenceLink,
  hiddenTarget,
  refused,
  taskLineageMaxDepth,
  type UserId,
} from "@opensteer/core";
import type { DatabaseSchema, OpensteerStore } from "@opensteer/database";
import type { OpenScreen, RealtimeHub } from "@opensteer/orchestration";
import type { WorkspaceSnapshot, WorkspaceTarget } from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { Kysely } from "kysely";
import type { AgentWorkService } from "../../agent-work/agent-work-service.js";
import { agentCommandScope } from "../../commands/dispatch.js";
import type { TabActor, TabServicePort } from "../../tabs/ports.js";
import { callerLineage, connectionAuthorityForLineage, type AgentCaller } from "../agent-caller.js";
import { operationId, runAdmission } from "../operations.js";
import { directResult, requireDirectWork } from "./direct.js";
import { agentActor, tabActor } from "./tabs.js";
import type { ToolCall } from "./types.js";

type ScreenHub = Pick<RealtimeHub, "screens" | "askScreen" | "tellOldApps">;

/**
 * The person's open screens, as agents read them and show things on them. A screen, a tab and a
 * task are separate: any agent may show what it may read, on whichever screen, whatever task is
 * there. When to is the agent's to judge and what to do about it the app's, which always answers.
 */
export class ScreenTools {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #realtime: ScreenHub;
  readonly #store: Pick<OpensteerStore, "admitRunToolCall" | "delegationAbove" | "readTask">;
  readonly #tabs: Pick<TabServicePort, "authorizeShow">;
  readonly #work: AgentWorkService | undefined;

  constructor(options: {
    readonly database: Kysely<DatabaseSchema>;
    readonly realtime: ScreenHub;
    readonly store: Pick<OpensteerStore, "admitRunToolCall" | "delegationAbove" | "readTask">;
    readonly tabs: Pick<TabServicePort, "authorizeShow">;
    readonly work?: AgentWorkService;
  }) {
    this.#database = options.database;
    this.#realtime = options.realtime;
    this.#store = options.store;
    this.#tabs = options.tabs;
    this.#work = options.work;
  }

  /** Every open screen with what is on it, the one the person is most likely on first. */
  async look(caller: AgentCaller, signal?: AbortSignal) {
    const { callId, screens } = await this.#screens(caller);
    return Promise.all(
      screens.map(async (screen) => {
        const { status, view } = await this.#ask(caller, screen, { callId }, signal);
        return {
          ...screen,
          ...(view ? await this.#readable(caller, tabActor(caller), view) : { status }),
        };
      }),
    );
  }

  async show(call: ToolCall<"show_to_person">) {
    const { caller, input, operationKey } = call;
    if (caller.kind === "connection") {
      const outcome = await requireDirectWork(this.#work).run({
        ownerUserId: caller.userId,
        agentConnectionId: caller.connectionId,
        reason: input.reason,
        operationKey,
        tool: "show_to_person",
        input: { target: input.target, screenId: input.screenId },
        target: null,
        targetName: "Your screen",
        // It changes what the person looks at and nothing they have.
        effect: "read",
        calls: `show_to_person ${canonicalJson(input.target)}`,
        execute: (context) => this.#show(call, agentActor(context)),
        summarize: ({ status }) => ({ status }),
      });
      return {
        ...directResult(outcome),
        // The call completing says nothing of the screen: what the app answered does.
        ...(outcome.status === "completed" ? outcome.result : {}),
      };
    }
    if (caller.kind !== "run") throw refused("forbidden", "Only an agent can show the person.");
    const admission = await this.#store.admitRunToolCall(
      runAdmission(
        caller,
        "show_to_person",
        input,
        operationId(caller, operationKey, "show_to_person"),
      ),
    );
    if (admission.wasDuplicate) return { status: "already-requested" as const };
    return this.#show(call, tabActor(caller));
  }

  /** Whether this caller may show this target, and the link that opens it. */
  async authorize(
    { caller, input: { target } }: Pick<ToolCall<"show_to_person">, "caller" | "input">,
    actor: TabActor = tabActor(caller),
  ): Promise<{ readonly link?: string }> {
    const holder = await agentCommandScope(this.#database)(caller);
    if (holder === "gone") throw refused("forbidden", "This access has ended.");
    if (holder.anyoneChat)
      throw refused("forbidden", "Work for a chat others can write in cannot use the screen.");
    if ("tabId" in target) {
      const tab = await this.#tabs.authorizeShow(actor, target.tabId);
      return { link: formatTabReferenceLink(tab.tabId, tab.title) };
    }
    if ("taskId" in target) {
      const connectionAuthority = connectionAuthorityForLineage(caller);
      const task = await this.#store.readTask(
        target.taskId,
        caller.userId as UserId,
        connectionAuthority ? { connectionAuthority } : undefined,
      );
      if (!task) throw hiddenTarget("Task not found.", "not_found");
      return { link: formatReferenceLink(task.id, task.title) };
    }
    // The app resolves these as the person, so only the person's own agents may ask.
    if (callerLineage(caller))
      throw refused("forbidden", "A connected agent can show only a tab or a task.");
    return {};
  }

  /** What this caller may know of a screen: a connected agent, only a tab or task it may read. */
  async #readable(
    caller: AgentCaller,
    actor: TabActor,
    view: WorkspaceSnapshot,
  ): Promise<WorkspaceSnapshot> {
    if (!callerLineage(caller)) return view;
    const may = (target: WorkspaceTarget) =>
      this.authorize({ caller, input: { target } }, actor).then(
        () => true,
        () => false,
      );
    const { revision, tabId, taskId } = view;
    return {
      revision,
      tabId: tabId && (await may({ tabId })) ? tabId : null,
      taskId: taskId && (await may({ taskId })) ? taskId : null,
      actions: [],
    };
  }

  async #show(call: ToolCall<"show_to_person">, actor: TabActor) {
    const { caller, input, signal } = call;
    const { link } = await this.authorize(call, actor);
    const { callId, screens } = await this.#screens(caller);
    const screen = input.screenId
      ? screens.find(({ screenId }) => screenId === input.screenId)
      : screens[0];
    if (input.screenId && !screen)
      throw refused(
        "not_found",
        "That screen has closed. opensteer_state area view lists the open ones.",
      );
    // One the person cannot see may not be where they are: an app from before screens may be.
    const told =
      screen?.foreground || input.screenId ? 0 : await this.#tellOldApps(caller, input.target);
    const { status, view } = screen
      ? await this.#ask(caller, screen, { callId, target: input.target }, signal)
      : { status: told > 0 ? "sent-unconfirmed" : "no-screen-open", view: undefined };
    // As it is now: the person can have moved on while the app answered.
    const foreground =
      screen &&
      this.#realtime
        .screens(caller.userId as UserId, callId)
        .find(({ screenId }) => screenId === screen.screenId)?.foreground;
    const seen = foreground && (status === "changed" || status === "already-visible");
    const next =
      caller.kind === "connection" && status === "no-screen-open" && "taskId" in input.target
        ? "Ask them to open Opensteer and choose the task by name. The opensteer: link only works inside Opensteer, not in external chat."
        : "They may not have it in view. Put the link in your reply.";
    return {
      status,
      ...(screen ? { screenId: screen.screenId, foreground } : {}),
      ...(view ? { view: await this.#readable(caller, actor, view) } : {}),
      ...(link && !seen ? { link, next } : {}),
    };
  }

  /** How many apps from before screens were told. One acts if it shows this Run's work. */
  async #tellOldApps(caller: AgentCaller, target: WorkspaceTarget): Promise<number> {
    if (caller.kind !== "run" || caller.thread.purpose === "voice") return 0;
    if (!("tabId" in target || "taskId" in target)) return 0;
    const { requestedBy, runId, threadId } = caller.claims;
    // Work done for the task on screen is its work too. The frame holds the nearest ones.
    const above = await this.#store.delegationAbove(threadId);
    const aboveThreadIds = above.threadIds.slice(0, taskLineageMaxDepth);
    const aboveRunIds = above.runIds.slice(0, taskLineageMaxDepth);
    return this.#realtime.tellOldApps(requestedBy, {
      type: "host.show",
      runId,
      threadId,
      ...(aboveThreadIds.length ? { aboveThreadIds } : {}),
      ...(aboveRunIds.length ? { aboveRunIds } : {}),
      target,
    });
  }

  /** A live call's agent has the app the call is on and no other; every other agent, all of them. */
  async #screens(
    caller: AgentCaller,
  ): Promise<{ readonly callId?: string; readonly screens: OpenScreen[] }> {
    if (caller.kind !== "run" || caller.thread.purpose !== "voice")
      return { screens: this.#realtime.screens(caller.userId as UserId) };
    const { requestedBy, runId, threadId } = caller.claims;
    const run = await this.#database
      .selectFrom("runs")
      .select("voiceSessionId")
      .where("id", "=", runId)
      .where("threadId", "=", threadId)
      .where("requestedBy", "=", requestedBy)
      .where("status", "in", ["running", "waiting"])
      .executeTakeFirst();
    const callId = run?.voiceSessionId;
    return callId
      ? { callId, screens: this.#realtime.screens(requestedBy, callId) }
      : { screens: [] };
  }

  #ask(
    caller: AgentCaller,
    { screenId }: OpenScreen,
    { callId, target }: { readonly callId?: string | undefined; readonly target?: WorkspaceTarget },
    signal?: AbortSignal,
  ) {
    const asking =
      caller.kind === "run" ? { threadId: caller.claims.threadId, runId: caller.claims.runId } : {};
    return this.#realtime.askScreen(
      caller.userId as UserId,
      screenId,
      { ...asking, ...(callId ? { callId } : {}), ...(target ? { target } : {}) },
      signal,
    );
  }
}
