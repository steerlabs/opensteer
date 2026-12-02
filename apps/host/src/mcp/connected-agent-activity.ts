import {
  agentRecentActivityWindowMs,
  ThreadIdSchema,
  type ConnectedAgentActivity,
  type ConnectedAgentActivityAgent,
  type ConnectedAgentActivityDestination,
  type ConnectedAgentActivityItem,
  type Thread,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { createHash } from "node:crypto";
import type { ConnectionCaller } from "./agent-caller.js";

const maxItemsPerConnection = 12;
/** The longest item key a frame carries (`ConnectedAgentActivityItemSchema`). */
const maxFrameKeyLength = 200;
/** At most one activity frame per connection in this window: a burst of calls sends a bounded few. */
const defaultCoalesceMs = 250;
/** Ended connections remembered so a call admitted just before its Disconnect never revives it. */
const maxEndedConnections = 1_024;

interface TrackedItem {
  readonly key: string;
  tool: string;
  /** The words of the latest call that returned, or, before any has, of the one that runs. */
  summary: string;
  liveSummary: string | undefined;
  /** The calls running under this item now, each holding its own share. */
  readonly calls: Set<number>;
  lastActivityAt: number;
  destination: ConnectedAgentActivityDestination;
}

interface TrackedCall {
  /** The item that holds this call's share now. */
  key: string;
  readonly described: DescribedCall;
}

interface ConnectionRecord {
  readonly ownerUserId: UserId;
  agent: ConnectedAgentActivityAgent;
  readonly items: Map<string, TrackedItem>;
  readonly calls: Map<number, TrackedCall>;
  expireTimer: ReturnType<typeof setTimeout> | undefined;
  tellTimer: ReturnType<typeof setTimeout> | undefined;
  told: string | undefined;
  toldAt: number | undefined;
}

export interface ConnectedAgentActivityHandle {
  readonly connectionId: string;
  readonly callId: number;
  readonly tool: string;
  readonly input: Record<string, unknown>;
}

/** How a call ended, as the gateway saw it: it threw, or it returned this result. */
export type ConnectedAgentCallEnding =
  { readonly kind: "returned"; readonly result: unknown } | { readonly kind: "threw" };

/**
 * Witnessed MCP activity across all connected-agent tools, kept in this process's memory only and
 * published only to the Home's owner. It says only what the gateway saw: an item is in flight
 * exactly while one of its calls runs, and once they return its words are past tense, for what
 * the call came to (done, asked the person, or tried). Settled items dwell for `recentWindowMs`.
 */
export class ConnectedAgentActivityTracker {
  readonly #connections = new Map<string, ConnectionRecord>();
  /** Disconnected or expired connections: their ids are never issued again. */
  readonly #ended = new Set<string>();
  readonly #publish: (ownerUserId: UserId, notice: ConnectedAgentActivity) => void;
  readonly #now: () => number;
  readonly #recentWindowMs: number;
  readonly #coalesceMs: number;
  #nextCallId = 1;

  constructor(
    publish: (ownerUserId: UserId, notice: ConnectedAgentActivity) => void,
    options: {
      readonly now?: () => number;
      readonly recentWindowMs?: number;
      readonly coalesceMs?: number;
    } = {},
  ) {
    this.#publish = publish;
    this.#now = options.now ?? Date.now;
    this.#recentWindowMs = options.recentWindowMs ?? agentRecentActivityWindowMs;
    this.#coalesceMs = options.coalesceMs ?? defaultCoalesceMs;
  }

  begin(
    caller: ConnectionCaller,
    tool: string,
    input: unknown,
    targets: readonly Thread[] = [],
  ): ConnectedAgentActivityHandle {
    const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const callId = this.#nextCallId++;
    const handle = { connectionId: caller.connectionId, callId, tool, input: args };
    // A Disconnect that committed after this call's check: nothing of it is shown again.
    if (this.#ended.has(caller.connectionId)) return handle;
    const described = describeCall(caller.connectionId, tool, args, targets);
    const now = this.#now();
    const agent = agentFromCaller(caller);
    let record = this.#connections.get(caller.connectionId);
    if (!record || record.ownerUserId !== caller.userId) {
      if (record) this.#clearTimers(record);
      record = {
        ownerUserId: caller.userId,
        agent,
        items: new Map(),
        calls: new Map(),
        expireTimer: undefined,
        tellTimer: undefined,
        told: undefined,
        toldAt: undefined,
      };
      this.#connections.set(caller.connectionId, record);
    } else {
      record.agent = agent;
    }

    let item = record.items.get(described.key);
    if (!item) {
      item = {
        key: described.key,
        tool,
        summary: described.live,
        liveSummary: described.live,
        calls: new Set(),
        lastActivityAt: now,
        destination: described.destination,
      };
      record.items.set(described.key, item);
    } else {
      item.tool = tool;
      item.liveSummary = described.live;
      item.destination = described.destination;
      item.lastActivityAt = now;
    }
    item.calls.add(callId);
    record.calls.set(callId, { key: described.key, described });
    this.#trim(record);
    this.#scheduleExpiry(caller.connectionId, record);
    this.#tell(caller.connectionId, record);
    return handle;
  }

  /**
   * The call returned or threw: only its own share ends. Refined by what it returned (the task it
   * made or worked in), its share moves to that task's item, and no other call's share moves.
   */
  end(handle: ConnectedAgentActivityHandle, ending: ConnectedAgentCallEnding): void {
    const record = this.#connections.get(handle.connectionId);
    if (!record) return;
    const call = record.calls.get(handle.callId);
    if (!call) return;
    record.calls.delete(handle.callId);
    const now = this.#now();
    const held = record.items.get(call.key);
    held?.calls.delete(handle.callId);

    const result = ending.kind === "returned" ? ending.result : undefined;
    const refined =
      ending.kind === "returned"
        ? refineAfterResult(handle.connectionId, handle.tool, handle.input, result)
        : null;
    const described = refined ?? call.described;
    const outcome =
      ending.kind === "threw" ? "tried" : outcomeOf(handle.tool, call.described, result);
    const words =
      outcome === "done"
        ? described.done
        : outcome === "asked"
          ? `Asked to ${described.attempt}`
          : `Tried to ${described.attempt}`;

    let target = held;
    if (described.key !== call.key) {
      // The old item keeps whatever other calls still run under it; with none, this call was all
      // of it, and its words now live under the refined key.
      if (held && held.calls.size === 0) record.items.delete(call.key);
      target = record.items.get(described.key);
      if (!target) {
        target = {
          key: described.key,
          tool: handle.tool,
          summary: words,
          liveSummary: described.live,
          calls: new Set(),
          lastActivityAt: now,
          destination: described.destination,
        };
        record.items.set(described.key, target);
      }
    }
    if (target) {
      target.tool = handle.tool;
      target.summary = words;
      if (target.calls.size === 0) target.liveSummary = described.live;
      target.destination = described.destination;
      target.lastActivityAt = now;
    }

    this.#trim(record);
    this.#scheduleExpiry(handle.connectionId, record);
    this.#tell(handle.connectionId, record);
  }

  /** Connection was revoked, disconnected, or expired: remove it from every owner's sidebar at once. */
  clearConnection(connectionId: string): void {
    this.#ended.add(connectionId);
    if (this.#ended.size > maxEndedConnections) {
      const oldest = this.#ended.values().next().value;
      if (oldest !== undefined) this.#ended.delete(oldest);
    }
    const record = this.#connections.get(connectionId);
    if (!record) return;
    this.#clearTimers(record);
    this.#connections.delete(connectionId);
    this.#publish(record.ownerUserId, {
      connectionId,
      agent: record.agent,
      items: [],
      cleared: true,
    });
  }

  /** Current witnessed activity for the owner, sent as their socket attaches. */
  current(ownerUserId: UserId): readonly ConnectedAgentActivity[] {
    const now = this.#now();
    const out: ConnectedAgentActivity[] = [];
    for (const [connectionId, record] of this.#connections) {
      if (record.ownerUserId !== ownerUserId) continue;
      this.#pruneExpiredItems(record, now);
      if (!record.items.size) continue;
      out.push(this.#notice(connectionId, record));
    }
    return out;
  }

  clear(): void {
    for (const record of this.#connections.values()) this.#clearTimers(record);
    this.#connections.clear();
  }

  #scheduleExpiry(connectionId: string, record: ConnectionRecord): void {
    if (record.expireTimer) clearTimeout(record.expireTimer);
    record.expireTimer = setTimeout(() => {
      record.expireTimer = undefined;
      if (this.#connections.get(connectionId) !== record) return;
      const now = this.#now();
      this.#pruneExpiredItems(record, now);
      if (record.items.size === 0) {
        this.#clearTimers(record);
        this.#connections.delete(connectionId);
        this.#publish(record.ownerUserId, {
          connectionId,
          agent: record.agent,
          items: [],
          cleared: true,
        });
        return;
      }
      this.#tell(connectionId, record);
      this.#scheduleExpiry(connectionId, record);
    }, this.#recentWindowMs);
    record.expireTimer.unref?.();
  }

  #pruneExpiredItems(record: ConnectionRecord, now: number): void {
    for (const [key, item] of record.items) {
      if (item.calls.size === 0 && now - item.lastActivityAt >= this.#recentWindowMs)
        record.items.delete(key);
    }
  }

  /** Oldest settled items go first; an item a call runs under stays until that call returns. */
  #trim(record: ConnectionRecord): void {
    if (record.items.size <= maxItemsPerConnection) return;
    const settled = [...record.items.values()]
      .filter(({ calls }) => calls.size === 0)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    for (const item of settled) {
      if (record.items.size <= maxItemsPerConnection) break;
      record.items.delete(item.key);
    }
  }

  #clearTimers(record: ConnectionRecord): void {
    if (record.expireTimer) {
      clearTimeout(record.expireTimer);
      record.expireTimer = undefined;
    }
    if (record.tellTimer) {
      clearTimeout(record.tellTimer);
      record.tellTimer = undefined;
    }
  }

  /** At once when the last frame is older than the window, else once, at the window's end. */
  #tell(connectionId: string, record: ConnectionRecord): void {
    if (record.tellTimer) return;
    const wait = record.toldAt === undefined ? 0 : record.toldAt + this.#coalesceMs - this.#now();
    if (wait <= 0) {
      this.#send(connectionId, record);
      return;
    }
    record.tellTimer = setTimeout(() => {
      record.tellTimer = undefined;
      if (this.#connections.get(connectionId) !== record) return;
      this.#send(connectionId, record);
    }, wait);
    record.tellTimer.unref?.();
  }

  #send(connectionId: string, record: ConnectionRecord): void {
    const notice = this.#notice(connectionId, record);
    const serialized = canonicalJson(notice);
    if (serialized === record.told) return;
    record.told = serialized;
    record.toldAt = this.#now();
    this.#publish(record.ownerUserId, notice);
  }

  #notice(connectionId: string, record: ConnectionRecord): ConnectedAgentActivity {
    const items: ConnectedAgentActivityItem[] = [...record.items.values()]
      .sort(
        (a, b) =>
          Number(b.calls.size > 0) - Number(a.calls.size > 0) ||
          b.lastActivityAt - a.lastActivityAt,
      )
      .slice(0, maxItemsPerConnection)
      .map((item) => ({
        key: item.key,
        tool: item.tool,
        summary: item.summary,
        ...(item.liveSummary ? { liveSummary: item.liveSummary } : {}),
        inFlight: item.calls.size > 0,
        lastActivityAt: new Date(item.lastActivityAt).toISOString(),
        destination: item.destination,
      }));
    return {
      connectionId,
      agent: record.agent,
      items,
    };
  }
}

function agentFromCaller(caller: ConnectionCaller): ConnectedAgentActivityAgent {
  const label = (caller.label ?? caller.clientName ?? "Connected agent").slice(0, 200);
  const clientName = (caller.clientName ?? label).slice(0, 200);
  return {
    id: caller.connectionId,
    label,
    clientName,
    ...(caller.verificationStatus ? { verificationStatus: caller.verificationStatus } : {}),
    ...(caller.verifiedProviderId !== undefined
      ? { verifiedProviderId: caller.verifiedProviderId }
      : {}),
  };
}

function quote(value: string): string {
  const trimmed = value.trim().replace(/\s+/gu, " ");
  const clipped = trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed;
  return `“${clipped}”`;
}

/** A task by the title the Home stored for it; an id the agent sent names no title. */
function taskTarget(
  input: Record<string, unknown>,
  targets: readonly Thread[],
): { readonly threadId: ThreadId; readonly title: string | null } | null {
  if (targets[0]) return { threadId: targets[0].id, title: targets[0].title || null };
  const parsed = ThreadIdSchema.safeParse(input.taskId);
  if (parsed.success) return { threadId: parsed.data, title: null };
  return null;
}

interface DescribedCall {
  readonly key: string;
  /** Past tense, once it returned and did what it set out to. */
  readonly done: string;
  /** Present tense, while it runs. */
  readonly live: string;
  /** What it set out to do, after "Tried to" or "Asked to". */
  readonly attempt: string;
  /** A status that otherwise reads as not done is this call's success (a withdrawal). */
  readonly doneWhenSettled?: true;
  readonly destination: ConnectedAgentActivityDestination;
}

type CallOutcome = "done" | "asked" | "tried";

/** Statuses a tool returns when what the call set out to do did not happen, or may not have. */
const notDone = new Set([
  "failed",
  "unknown",
  "declined",
  "withdrawn",
  "closed",
  "person-says-done",
  "done-by-person",
  "cancelled",
  "expired",
  "interrupted",
  "no-device-connected",
]);
/** Tools whose work is to ask the person: their pending is what they set out to do. */
const asksThePerson = new Set(["ask_person", "saved_login_request", "card_request"]);

/** What a returned call came to, by the result the Home gave it, never by what it was asked. */
function outcomeOf(tool: string, described: DescribedCall, result: unknown): CallOutcome {
  if (!result || typeof result !== "object") return "done";
  const record = result as Record<string, unknown>;
  if (record.isError === true) return "tried";
  const structured =
    record.structuredContent && typeof record.structuredContent === "object"
      ? (record.structuredContent as Record<string, unknown>)
      : undefined;
  const status =
    typeof record.status === "string"
      ? record.status
      : typeof structured?.status === "string"
        ? structured.status
        : undefined;
  if (status === undefined) return "done";
  if (described.doneWhenSettled) return "done";
  if (status === "pending") return asksThePerson.has(tool) ? "done" : "asked";
  if (status === "answered") {
    const answered = record.outcome as { readonly status?: unknown } | undefined;
    return answered?.status === "done" ? "done" : "tried";
  }
  return notDone.has(status) ? "tried" : "done";
}

/**
 * What a call is, with a key the frame always carries whole: a longer key (a plugin namespace or a
 * command type the agent sent) is cut and ends with a digest of all of it, so two keys stay two and
 * the person's apps never drop the frame.
 */
function describeCall(
  connectionId: string,
  tool: string,
  input: Record<string, unknown>,
  targets: readonly Thread[],
): DescribedCall {
  const described = describeTool(connectionId, tool, input, targets);
  return { ...described, key: frameKey(described.key) };
}
function frameKey(key: string): string {
  if (key.length <= maxFrameKeyLength) return key;
  const digest = createHash("sha256").update(key).digest("base64url");
  return `${key.slice(0, maxFrameKeyLength - digest.length - 1)}#${digest}`;
}
function describeTool(
  connectionId: string,
  tool: string,
  input: Record<string, unknown>,
  targets: readonly Thread[],
): DescribedCall {
  const agentDest: ConnectedAgentActivityDestination = { kind: "agent", connectionId };
  const task = taskTarget(input, targets);
  const taskDest: ConnectedAgentActivityDestination = task
    ? { kind: "task", threadId: task.threadId }
    : agentDest;
  const taskLabel = task?.title ? quote(task.title) : "a task";

  switch (tool) {
    case "opensteer_task_create":
      // The agent's title is its proposal; the row names a task by the title the Home stored,
      // which only the result carries (`refineAfterResult`).
      return {
        key: task ? `task:${task.threadId}` : "task:create",
        done: "Started a new task",
        live: "Starting a new task",
        attempt: "start a new task",
        destination: taskDest,
      };
    case "opensteer_task_send": {
      const delivery = input.delivery;
      const [past, live, attempt] =
        delivery === "steer"
          ? ["Steered", "Steering", "steer"]
          : delivery === "report"
            ? ["Reported to", "Reporting to", "report to"]
            : ["Messaged", "Messaging", "message"];
      return {
        key: task ? `task:${task.threadId}` : "task:send",
        done: `${past} ${taskLabel}`,
        live: `${live} ${taskLabel}`,
        attempt: `${attempt} ${taskLabel}`,
        destination: taskDest,
      };
    }
    case "opensteer_task_interrupt":
      return {
        key: task ? `task:${task.threadId}` : "task:interrupt",
        done: `Paused ${taskLabel}`,
        live: `Pausing ${taskLabel}`,
        attempt: `pause ${taskLabel}`,
        destination: taskDest,
      };
    case "opensteer_task_wait":
      return {
        key: task ? `task:${task.threadId}` : "task:wait",
        done: `Checked ${taskLabel}`,
        live: `Waiting on ${taskLabel}`,
        attempt: `check ${taskLabel}`,
        destination: taskDest,
      };
    case "opensteer_task_read":
      return {
        key: task ? `task:${task.threadId}` : "task:read",
        done: `Read ${taskLabel}`,
        live: `Reading ${taskLabel}`,
        attempt: `read ${taskLabel}`,
        destination: taskDest,
      };
    case "opensteer_command": {
      if (typeof input.withdraw === "string") {
        return {
          key: "home:command:withdraw",
          done: "Withdrew a request",
          live: "Withdrawing a request",
          attempt: "withdraw a request",
          doneWhenSettled: true,
          destination: agentDest,
        };
      }
      const command =
        input.command && typeof input.command === "object"
          ? (input.command as Record<string, unknown>)
          : undefined;
      const type = typeof command?.type === "string" ? command.type : "";
      const { key, done, live, attempt } = describeHomeCommand(type, taskLabel, command);
      return {
        key: task ? `task:${task.threadId}` : key,
        done,
        live,
        attempt,
        destination: taskDest,
      };
    }
    case "opensteer_state": {
      const area = typeof input.area === "string" ? input.area : "Opensteer";
      return {
        key: "home:inspect",
        done: `Read ${area}`,
        live: `Reading ${area}`,
        attempt: `read ${area}`,
        destination: agentDest,
      };
    }
    case "discover":
    case "opensteer_commands":
      return {
        key: "home:inspect",
        done: "Checked shared resources",
        live: "Checking shared resources",
        attempt: "check shared resources",
        destination: agentDest,
      };
    case "browser_use":
      return {
        key: task ? `direct:${task.threadId}` : "direct:browser",
        done: "Used browser",
        live: "Using browser",
        attempt: "use browser",
        destination: taskDest,
      };
    case "browser_connect":
      return {
        key: task ? `direct:${task.threadId}` : "direct:browser",
        done: "Controlled browser",
        live: "Controlling browser",
        attempt: "control browser",
        destination: taskDest,
      };
    case "computer_use": {
      const app = typeof input.app === "string" && input.app.trim() ? quote(input.app) : "device";
      return {
        key: task ? `direct:${task.threadId}` : `direct:computer:${app}`,
        done: `Used ${app}`,
        live: `Using ${app}`,
        attempt: `use ${app}`,
        destination: taskDest,
      };
    }
    case "plugin_call":
    case "plugin_execute":
    case "plugin_resume": {
      const ns =
        typeof input.namespace === "string" && input.namespace.trim()
          ? `${input.namespace.trim()} plugin`
          : "a plugin";
      return {
        key: task ? `direct:${task.threadId}` : `direct:plugin:${ns}`,
        done: `Used ${ns}`,
        live: `Running ${ns}`,
        attempt: `use ${ns}`,
        destination: taskDest,
      };
    }
    case "saved_login_request":
      return {
        key: task ? `direct:${task.threadId}` : "direct:saved-login",
        done: "Requested a saved login",
        live: "Requesting a saved login",
        attempt: "request a saved login",
        destination: taskDest,
      };
    case "card_request":
      return {
        key: task ? `direct:${task.threadId}` : "direct:card",
        done: "Requested a saved card",
        live: "Requesting a saved card",
        attempt: "request a saved card",
        destination: taskDest,
      };
    case "ask_person":
      return {
        key: task ? `direct:${task.threadId}` : "direct:ask",
        done: "Asked you a question",
        live: "Asking you a question",
        attempt: "ask you a question",
        destination: taskDest,
      };
    default:
      return {
        key: `tool:${tool}`,
        done: `Ran ${tool}`,
        live: `Running ${tool}`,
        attempt: `run ${tool}`,
        destination: taskDest,
      };
  }
}

function describeHomeCommand(
  type: string,
  taskLabel: string,
  command?: Record<string, unknown>,
): {
  readonly key: string;
  readonly done: string;
  readonly live: string;
  readonly attempt: string;
} {
  const name =
    typeof command?.name === "string" && command.name.trim()
      ? quote(command.name)
      : typeof command?.title === "string" && command.title.trim()
        ? quote(command.title)
        : null;
  if (type.startsWith("trigger.") || type.startsWith("automation.")) {
    const [done, live, attempt] = type.endsWith(".create")
      ? ["Created", "Creating", "create"]
      : ["Updated", "Updating", "update"];
    const what = name ? `automation ${name}` : "an automation";
    return {
      key: `home:automation:${name ?? type}`,
      done: `${done} ${what}`,
      live: `${live} ${what}`,
      attempt: `${attempt} ${what}`,
    };
  }
  if (type.startsWith("tab.")) {
    return {
      key: "home:tabs",
      done: "Updated browser tabs",
      live: "Updating browser tabs",
      attempt: "update browser tabs",
    };
  }
  if (type.startsWith("thread.") || type.startsWith("task.")) {
    // A task by its stored title, never by a title the command proposes.
    return {
      key: "home:tasks",
      done: `Updated ${taskLabel}`,
      live: `Updating ${taskLabel}`,
      attempt: `update ${taskLabel}`,
    };
  }
  if (type.startsWith("app.")) {
    const what = name ? `app ${name}` : "an app";
    return {
      key: "home:apps",
      done: `Updated ${what}`,
      live: `Updating ${what}`,
      attempt: `update ${what}`,
    };
  }
  return {
    key: `home:command:${type || "other"}`,
    done: "Changed Opensteer",
    live: "Changing Opensteer",
    attempt: "change Opensteer",
  };
}

function refineAfterResult(
  connectionId: string,
  tool: string,
  input: Record<string, unknown>,
  result: unknown,
): DescribedCall | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  const structured =
    record.structuredContent && typeof record.structuredContent === "object"
      ? (record.structuredContent as Record<string, unknown>)
      : undefined;
  const returnedId = ThreadIdSchema.safeParse(
    record.taskId ?? record.id ?? structured?.taskId ?? structured?.id,
  );
  if (!returnedId.success) return null;
  const threadId = returnedId.data;
  const destination: ConnectedAgentActivityDestination = { kind: "task", threadId };

  if (tool === "opensteer_task_create") {
    // The title the Home stored for the task it made; none yet reads as a new task.
    const title =
      typeof record.title === "string" && record.title.trim() ? quote(record.title) : null;
    return {
      key: `task:${threadId}`,
      done: title ? `Started ${title}` : "Started a new task",
      live: title ? `Starting ${title}` : "Starting a new task",
      attempt: title ? `start ${title}` : "start a new task",
      destination,
    };
  }
  if (
    tool === "browser_use" ||
    tool === "browser_connect" ||
    tool === "computer_use" ||
    tool === "plugin_call" ||
    tool === "plugin_execute" ||
    tool === "plugin_resume" ||
    tool === "ask_person" ||
    tool === "saved_login_request" ||
    tool === "card_request"
  ) {
    const base = describeCall(connectionId, tool, input, []);
    return {
      ...base,
      key: `direct:${threadId}`,
      destination,
    };
  }
  return null;
}
