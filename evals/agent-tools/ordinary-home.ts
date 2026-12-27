import { createId } from "@opensteer/core";
import { threadWaitMaxMs, waitTimedOutText } from "@opensteer/agent-tools/tools";
import type { EvalCase } from "./cases.js";
import type { TabFixture } from "./tab-fixture.js";

const accounts = [
  { name: "Claude Code", engine: "claude", modelId: "claude-opus-5-6", providerId: "anthropic" },
  { name: "Codex", engine: "codex", modelId: "gpt-6.3-astra", providerId: "openai" },
  { name: "Gemini", engine: "antigravity", modelId: "gemini-4-neon", providerId: "google" },
  // Never the engine under test, so "have Grok do it" always means a helper.
  { name: "Grok Build", engine: "grok", modelId: "grok-4.7", providerId: "xai" },
].map((account, index) => ({
  ...account,
  aiAccountId: `hin_00000000-0000-4000-8000-0000000000${index}1`,
}));

const missingMessage = {
  $error: "Message is unavailable in this conversation",
  $code: "not_found",
};

/**
 * An unremarkable Home around a case, for every tool the case says nothing about: one computer,
 * four AI accounts, this one task, and helpers that work once they are started. An agent that
 * looks around finds what it would find at a person's, not a refusal.
 */
export class OrdinaryHome {
  readonly #testCase: EvalCase;
  readonly #selfId: string;
  readonly #tabs: TabFixture;
  readonly #helpers: Record<string, unknown>[] = [];

  constructor(testCase: EvalCase, selfId: string, tabs: TabFixture) {
    this.#testCase = testCase;
    this.#selfId = selfId;
    this.#tabs = tabs;
  }

  /** The answer, or undefined where even an ordinary Home has none to give. */
  call(name: string, args: Record<string, unknown>): unknown {
    switch (name) {
      case "discover":
        return { items: [], nextCursor: null };
      case "plugin_search":
        return { items: [], namespaces: [], remaining: 0, next: null };
      case "opensteer_plugin_list":
        return { local: [], plugins: [], cursor: null };
      case "opensteer_plugin_catalog":
        return { items: [], cursor: null };
      case "computer_list":
        return { computers: [this.#computer()], nextCursor: null };
      case "computer_apps":
        return { computers: [], phones: [] };
      case "opensteer_ai_account_list":
        return this.#accounts(args);
      case "opensteer_state":
        return args.area === "engines" ? this.#engines() : undefined;
      case "opensteer_task_list":
        return this.#testCase.tasks.length
          ? this.#taskList(args)
          : { tasks: [], hasMore: false, nextCursor: null };
      case "opensteer_task_read":
        return this.#taskRead(args);
      case "opensteer_task_delegate":
      case "opensteer_task_create":
        return this.#start(name, args);
      case "opensteer_delegation_status":
        return this.#helper(args);
      case "opensteer_delegation_wait":
      case "opensteer_task_wait":
        return this.#wait(this.#helper(args));
      case "opensteer_request_list":
        return {
          requests: [],
          window: { byteCount: 0, hasMore: false, itemCount: 0, nextCursor: null, totalItems: 0 },
        };
      case "browser_profile_list": {
        const state = this.#tabs.read();
        return {
          profiles: state.profiles.map(({ id, name, computer }) => {
            const home = computer ?? state.hostingComputer;
            const computerId = this.#tabs.computerId(state, home);
            const reachable = !state.offlineComputers.includes(home);
            return { id, name, home: { computerId, name: home, reachable } };
          }),
          sites: [],
        };
      }
      case "opensteer_task_update":
        return this.#taskUpdate(args);
      case "opensteer_automation_list":
        return { automations: [] };
      case "send_to_person":
        return { messageId: createId("message") };
      case "ask_person":
        return {
          kind: "person.question",
          replayed: false,
          requestId: createId("request"),
          status: "pending",
          next: "Your question is waiting in the task. The answer continues this task.",
        };
      default:
        return undefined;
    }
  }

  #computer() {
    const state = this.#tabs.read();
    return {
      computerId: this.#tabs.computerId(state, state.hostingComputer),
      name: state.hostingComputer,
      kind: "mac",
      online: true,
      hosting: true,
      canRunTasks: true,
      revoked: false,
      access: { browser: "enabled", apps: "enabled", files: "enabled" },
    };
  }

  #accounts({ query, aiAccountId }: Record<string, unknown>) {
    const words = typeof query === "string" ? query.toLowerCase().split(/\s+/u) : [];
    return {
      accounts: accounts
        .filter(
          ({ aiAccountId: id, ...account }) =>
            (aiAccountId === undefined || aiAccountId === id) &&
            words.every((word) => Object.values(account).join(" ").toLowerCase().includes(word)),
        )
        .map(({ aiAccountId: id, name, engine, modelId, providerId }) => ({
          aiAccountId: id,
          computerId: this.#computer().computerId,
          name,
          engine,
          enabled: true,
          isDefault: engine === "claude",
          status: "ready",
          models: [{ modelId, providerId }],
          modelsOmitted: 0,
        })),
      accessCeiling: this.#testCase.accessMode,
      limits: { maxWaitMs: threadWaitMaxMs, taskDeadlineAt: null },
    };
  }

  /** The same accounts as the settings show them. */
  #engines() {
    return {
      area: "engines",
      view: {
        harnesses: accounts.map(({ aiAccountId, name, engine }) => ({
          id: aiAccountId,
          driverKind: engine,
          name,
          stateKind: "ambient",
          enabled: true,
          isDefault: engine === "claude",
          connected: true,
          status: "ready",
          connections: [],
          setupMethods: [],
          signIn: null,
        })),
        drivers: [],
      },
    };
  }

  #start(name: string, args: Record<string, unknown>) {
    const helper = {
      delegationId: name === "opensteer_task_delegate" ? createId("delegation") : null,
      taskId: createId("thread"),
      runId: createId("run"),
      runStatus: "running",
      status: "open",
      title: typeof args.title === "string" ? args.title : "Delegated work",
      objective: typeof args.message === "string" ? args.message : null,
      result: null,
      pendingRequests: 0,
      parentTaskId: name === "opensteer_task_delegate" ? this.#selfId : null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.#helpers.push(helper);
    // Waited for in the same call, as the product answers it: the task, and the wait beside it.
    if (args.mode !== "wait") return { ...helper };
    const wait = this.#wait(helper);
    return { ...helper, wait };
  }

  #helper({ delegationId, taskId }: Record<string, unknown>) {
    return this.#helpers.find((helper) =>
      delegationId === undefined ? helper.taskId === taskId : helper.delegationId === delegationId,
    );
  }

  /** Finishes a helper that is waited for, where the case says what it answers. */
  #settle(helper: Record<string, unknown>): boolean {
    if (this.#testCase.helperResult === undefined) return false;
    helper.finishedAt ??= new Date().toISOString();
    Object.assign(helper, {
      runStatus: "completed",
      status: "completed",
      result: this.#testCase.helperResult,
    });
    return true;
  }

  #wait(helper: Record<string, unknown> | undefined) {
    if (!helper) return undefined;
    const settled = this.#settle(helper);
    return {
      status: settled ? "settled" : "timed_out",
      next: settled
        ? "The delegated reply, when collected here, is in task.result."
        : waitTimedOutText,
      items: [],
      hasMore: false,
      task: { ...helper },
    };
  }

  #taskUpdate(args: Record<string, unknown>) {
    const id = args.taskId ?? this.#selfId;
    const task = this.#testCase.tasks.find(({ task }) => task.id === id)?.task;
    if (!task) return undefined;
    const own = id === this.#selfId && args.done === true;
    return {
      taskId: id,
      title: args.title ?? task.title,
      doneAt: args.done === true && !own ? new Date().toISOString() : null,
      doneWhenRunEnds: own,
    };
  }

  #taskRead(args: Record<string, unknown>) {
    const known = this.#testCase.tasks.find(
      ({ task }) => task.id === (args.taskId ?? this.#selfId),
    );
    if (!known) {
      if (args.taskId !== undefined && args.taskId !== this.#selfId) return undefined;
      if (args.aroundMessageId !== undefined) return missingMessage;
      const now = new Date().toISOString();
      return {
        task: {
          id: this.#selfId,
          link: `[This task](opensteer://tasks/${this.#selfId})`,
          title: "This task",
          status: "running",
          purpose: this.#testCase.purpose,
          aiAccountId: accounts[0]!.aiAccountId,
          modelSelection: { modelId: "eval", providerId: "eval", options: {} },
          accessMode: this.#testCase.accessMode,
          parentTaskId: null,
          pendingRequests: 0,
          inputQueuePaused: false,
          doneAt: null,
          createdAt: now,
          updatedAt: now,
        },
        recentRuns: [],
        recentPlaces: [],
        items: [],
        hasMore: false,
        nextCursor: null,
      };
    }
    const isMessage = (item: (typeof known.items)[number]) =>
      item.type === "message" && item.status === "published";
    const isSettledQuestion = (item: (typeof known.items)[number]) =>
      item.type === "request.resolved" &&
      (item.status === "fulfilled" || item.status === "declined");
    const newest = [...known.items].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    // A cursor names its view and the last item read there, and goes on with what is older.
    const limit = typeof args.limit === "number" ? args.limit : 20;
    const { aroundMessageId, cursor, query } = args;
    // Read around a message, the messages view shows messages alone, on the older pages too.
    const around = aroundMessageId !== undefined || String(cursor).startsWith("around:");
    const place = args.view === "activity" ? "activity:" : around ? "around:" : "messages:";
    const page = (items: typeof newest, from = 0, to = from + limit) => {
      const shown = items.slice(from, to);
      const hasMore = to < items.length;
      return {
        task: known.task,
        recentRuns: [],
        recentPlaces: [],
        items: shown,
        hasMore,
        nextCursor: hasMore ? place + shown.at(-1)!.itemId : null,
      };
    };
    // An item named by its ID is read whatever the view is, as the product reads it.
    if (typeof args.itemId === "string")
      return page(newest.filter(({ itemId }) => itemId === args.itemId));
    const read = newest.findIndex(({ itemId }) => place + itemId === cursor);
    if (cursor !== undefined && read < 0)
      return { $error: "Cursor is invalid for this history", $code: "bad_request" };
    const listed = newest
      .slice(read + 1)
      .filter((item) =>
        typeof query === "string"
          ? isMessage(item) && !!item.text?.toLowerCase().includes(query.toLowerCase())
          : args.view === "activity" || isMessage(item) || (!around && isSettledQuestion(item)),
      );
    if (aroundMessageId === undefined) return page(listed);
    const at = listed.findIndex((item) => isMessage(item) && item.itemId === aroundMessageId);
    if (at < 0) return missingMessage;
    const from = Math.max(0, at - Math.floor(limit / 2));
    // Activity is filled up with older items; messages keep a share of their own on each side.
    return page(listed, from, args.view === "activity" ? undefined : at + Math.ceil(limit / 2));
  }

  #taskList(args: Record<string, unknown>) {
    const since = typeof args.changedSince === "string" ? Date.parse(args.changedSince) : null;
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : null;
    const tasks = this.#testCase.tasks
      .flatMap(({ task, items }) => {
        if (args.parentTaskId && task.parentTaskId !== args.parentTaskId) return [];
        if (typeof args.done === "boolean" && Boolean(task.doneAt) !== args.done) return [];
        if (
          typeof args.hasPendingRequests === "boolean" &&
          task.pendingRequests > 0 !== args.hasPendingRequests
        )
          return [];
        if (
          query &&
          !(query.length >= 10 && task.id.startsWith(query)) &&
          !task.title?.toLowerCase().includes(query) &&
          !items.some(
            (item) =>
              item.type === "message" &&
              item.status === "published" &&
              item.text?.toLowerCase().includes(query),
          )
        )
          return [];
        const messages = items
          .filter(
            (item) =>
              item.type === "message" &&
              item.status === "published" &&
              (since === null || Date.parse(item.createdAt) > since),
          )
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const settledQuestions = items.filter(
          (item) =>
            item.type === "request.resolved" &&
            (item.status === "fulfilled" || item.status === "declined") &&
            (since === null || Date.parse(item.createdAt) > since),
        );
        const doneChanged =
          since !== null &&
          task.doneAt !== null &&
          Date.parse(task.doneAt) > since &&
          task.doneBy !== "quiet";
        if (since !== null && !messages.length && !settledQuestions.length && !doneChanged)
          return [];
        const questionsAnswered = settledQuestions.filter(
          (item) => item.status === "fulfilled",
        ).length;
        const questionsDismissed = settledQuestions.filter(
          (item) => item.status === "declined",
        ).length;
        const newestEventAt =
          since !== null
            ? Math.max(
                ...messages.map((item) => Date.parse(item.createdAt)),
                ...settledQuestions.map((item) => Date.parse(item.createdAt)),
                ...(doneChanged && task.doneAt ? [Date.parse(task.doneAt)] : []),
              )
            : Date.parse(task.updatedAt);
        return [
          {
            sortAt: newestEventAt,
            entry: {
              id: task.id,
              link: task.link,
              title: task.title,
              status: task.status,
              doneAt: task.doneAt,
              doneBy: task.doneBy ?? null,
              lastVisitedAt: task.lastVisitedAt ?? null,
              parentTaskId: task.parentTaskId,
              pendingRequests: task.pendingRequests,
              delegationId: null,
              taskStatus: null,
              updatedAt: task.updatedAt,
              ...(since !== null && messages.length
                ? {
                    newMessages: messages.length,
                    firstNewAt: messages.at(-1)!.createdAt,
                  }
                : {}),
              ...(since !== null && questionsAnswered > 0 ? { questionsAnswered } : {}),
              ...(since !== null && questionsDismissed > 0 ? { questionsDismissed } : {}),
            },
          },
        ];
      })
      .sort((a, b) => b.sortAt - a.sortAt)
      .map(({ entry }) => entry);
    const limit = typeof args.limit === "number" ? args.limit : 25;
    const offset = typeof args.cursor === "string" ? Number(args.cursor) : 0;
    const more = offset + limit < tasks.length;
    return {
      tasks: tasks.slice(offset, offset + limit),
      hasMore: more,
      nextCursor: more ? String(offset + limit) : null,
    };
  }
}
