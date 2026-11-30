import {
  agentActingWindowMs,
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
import type { ConnectionCaller } from "./agent-caller.js";

const maxItemsPerConnection = 12;

interface TrackedItem {
  readonly key: string;
  tool: string;
  summary: string;
  liveSummary: string | undefined;
  activeCount: number;
  inFlight: boolean;
  lastActivityAt: number;
  destination: ConnectedAgentActivityDestination;
  settleTimer: ReturnType<typeof setTimeout> | undefined;
}

interface ConnectionRecord {
  readonly ownerUserId: UserId;
  agent: ConnectedAgentActivityAgent;
  readonly items: Map<string, TrackedItem>;
  expireTimer: ReturnType<typeof setTimeout> | undefined;
  told: string | undefined;
}

export interface ConnectedAgentActivityHandle {
  readonly connectionId: string;
  readonly key: string;
  readonly tool: string;
  readonly input: Record<string, unknown>;
}

/**
 * Witnessed MCP activity across all connected-agent tools, kept in this process's memory only and
 * published only to the Home's owner. Every tool call updates live state at the gateway, stays
 * live for `actingWindowMs` after finishing (preventing rapid-call flicker), and dwells calmly in
 * the sidebar for `recentWindowMs` before expiring.
 */
export class ConnectedAgentActivityTracker {
  readonly #connections = new Map<string, ConnectionRecord>();
  readonly #publish: (ownerUserId: UserId, notice: ConnectedAgentActivity) => void;
  readonly #now: () => number;
  readonly #actingWindowMs: number;
  readonly #recentWindowMs: number;

  constructor(
    publish: (ownerUserId: UserId, notice: ConnectedAgentActivity) => void,
    options: {
      readonly now?: () => number;
      readonly actingWindowMs?: number;
      readonly recentWindowMs?: number;
    } = {},
  ) {
    this.#publish = publish;
    this.#now = options.now ?? Date.now;
    this.#actingWindowMs = options.actingWindowMs ?? agentActingWindowMs;
    this.#recentWindowMs = options.recentWindowMs ?? agentRecentActivityWindowMs;
  }

  begin(
    caller: ConnectionCaller,
    tool: string,
    input: unknown,
    targets: readonly Thread[] = [],
  ): ConnectedAgentActivityHandle {
    const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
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
        expireTimer: undefined,
        told: undefined,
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
        summary: described.summary,
        liveSummary: described.liveSummary,
        activeCount: 0,
        inFlight: true,
        lastActivityAt: now,
        destination: described.destination,
        settleTimer: undefined,
      };
      record.items.set(described.key, item);
    } else {
      if (item.settleTimer) {
        clearTimeout(item.settleTimer);
        item.settleTimer = undefined;
      }
      item.tool = tool;
      item.summary = described.summary;
      item.liveSummary = described.liveSummary;
      item.destination = described.destination;
      item.inFlight = true;
      item.lastActivityAt = now;
    }
    item.activeCount += 1;
    this.#trim(record);
    this.#scheduleExpiry(caller.connectionId, record);
    this.#tell(caller.connectionId, record);
    return { connectionId: caller.connectionId, key: described.key, tool, input: args };
  }

  end(handle: ConnectedAgentActivityHandle, result?: unknown): void {
    const record = this.#connections.get(handle.connectionId);
    if (!record) return;
    let item = record.items.get(handle.key);
    if (!item) return;

    const now = this.#now();
    item.activeCount = Math.max(0, item.activeCount - 1);
    item.lastActivityAt = now;

    // Enrich newly created tasks or direct-work calls once their taskId is known.
    const refined = refineAfterResult(handle.connectionId, handle.tool, handle.input, result);
    if (refined) {
      if (refined.key !== item.key) {
        record.items.delete(item.key);
        const existing = record.items.get(refined.key);
        if (existing) {
          if (existing.settleTimer) clearTimeout(existing.settleTimer);
          existing.tool = item.tool;
          existing.summary = refined.summary;
          existing.liveSummary = refined.liveSummary;
          existing.destination = refined.destination;
          existing.activeCount += item.activeCount;
          existing.inFlight = true;
          existing.lastActivityAt = now;
          item = existing;
        } else {
          item = {
            ...item,
            key: refined.key,
            summary: refined.summary,
            liveSummary: refined.liveSummary,
            destination: refined.destination,
          };
          record.items.set(refined.key, item);
        }
      } else {
        item.summary = refined.summary;
        item.liveSummary = refined.liveSummary;
        item.destination = refined.destination;
      }
    }

    const tracked = item;
    if (tracked.activeCount === 0) {
      if (tracked.settleTimer) clearTimeout(tracked.settleTimer);
      tracked.settleTimer = setTimeout(() => {
        tracked.settleTimer = undefined;
        if (this.#connections.get(handle.connectionId) !== record) return;
        if (tracked.activeCount > 0) return;
        tracked.inFlight = false;
        this.#tell(handle.connectionId, record);
      }, this.#actingWindowMs);
      tracked.settleTimer.unref?.();
    }

    this.#trim(record);
    this.#scheduleExpiry(handle.connectionId, record);
    this.#tell(handle.connectionId, record);
  }

  /** Connection was revoked, disconnected, or expired: remove it from every owner's sidebar at once. */
  clearConnection(connectionId: string): void {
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
      if (item.activeCount === 0 && now - item.lastActivityAt >= this.#recentWindowMs) {
        if (item.settleTimer) clearTimeout(item.settleTimer);
        record.items.delete(key);
      }
    }
  }

  #trim(record: ConnectionRecord): void {
    if (record.items.size <= maxItemsPerConnection) return;
    const sorted = [...record.items.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const keep = new Set(sorted.slice(0, maxItemsPerConnection).map((entry) => entry.key));
    for (const [key, item] of record.items) {
      if (keep.has(key)) continue;
      if (item.settleTimer) clearTimeout(item.settleTimer);
      record.items.delete(key);
    }
  }

  #clearTimers(record: ConnectionRecord): void {
    if (record.expireTimer) {
      clearTimeout(record.expireTimer);
      record.expireTimer = undefined;
    }
    for (const item of record.items.values()) {
      if (item.settleTimer) {
        clearTimeout(item.settleTimer);
        item.settleTimer = undefined;
      }
    }
  }

  #tell(connectionId: string, record: ConnectionRecord): void {
    const notice = this.#notice(connectionId, record);
    const serialized = canonicalJson(notice);
    if (serialized === record.told) return;
    record.told = serialized;
    this.#publish(record.ownerUserId, notice);
  }

  #notice(connectionId: string, record: ConnectionRecord): ConnectedAgentActivity {
    const items: ConnectedAgentActivityItem[] = [...record.items.values()]
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, maxItemsPerConnection)
      .map((item) => ({
        key: item.key,
        tool: item.tool,
        summary: item.summary,
        ...(item.liveSummary ? { liveSummary: item.liveSummary } : {}),
        inFlight: item.inFlight,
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
  readonly summary: string;
  readonly liveSummary: string | undefined;
  readonly destination: ConnectedAgentActivityDestination;
}

function describeCall(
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
    case "opensteer_task_create": {
      const title =
        typeof input.title === "string" && input.title.trim() ? quote(input.title) : "a new task";
      return {
        key: task ? `task:${task.threadId}` : "task:create",
        summary: `Started ${title}`,
        liveSummary: `Starting ${title}`,
        destination: taskDest,
      };
    }
    case "opensteer_task_send": {
      const delivery = input.delivery;
      const past = delivery === "steer" ? "Steered" : delivery === "report" ? "Reported to" : "Messaged";
      const live = delivery === "steer" ? "Steering" : delivery === "report" ? "Reporting to" : "Messaging";
      return {
        key: task ? `task:${task.threadId}` : "task:send",
        summary: `${past} ${taskLabel}`,
        liveSummary: `${live} ${taskLabel}`,
        destination: taskDest,
      };
    }
    case "opensteer_task_interrupt":
      return {
        key: task ? `task:${task.threadId}` : "task:interrupt",
        summary: `Paused ${taskLabel}`,
        liveSummary: `Pausing ${taskLabel}`,
        destination: taskDest,
      };
    case "opensteer_task_wait":
      return {
        key: task ? `task:${task.threadId}` : "task:wait",
        summary: `Checked ${taskLabel}`,
        liveSummary: `Waiting on ${taskLabel}`,
        destination: taskDest,
      };
    case "opensteer_task_read":
      return {
        key: task ? `task:${task.threadId}` : "task:read",
        summary: `Read ${taskLabel}`,
        liveSummary: `Reading ${taskLabel}`,
        destination: taskDest,
      };
    case "opensteer_command": {
      if (typeof input.withdraw === "string") {
        return {
          key: "home:command:withdraw",
          summary: "Withdrew a request",
          liveSummary: "Withdrawing a request",
          destination: agentDest,
        };
      }
      const command =
        input.command && typeof input.command === "object"
          ? (input.command as Record<string, unknown>)
          : undefined;
      const type = typeof command?.type === "string" ? command.type : "";
      const { key, past, live } = describeHomeCommand(type, command);
      return {
        key: task ? `task:${task.threadId}` : key,
        summary: past,
        liveSummary: live,
        destination: taskDest,
      };
    }
    case "opensteer_state": {
      const area = typeof input.area === "string" ? input.area : "Opensteer";
      return {
        key: "home:inspect",
        summary: `Read ${area}`,
        liveSummary: `Reading ${area}`,
        destination: agentDest,
      };
    }
    case "discover":
    case "opensteer_commands":
      return {
        key: "home:inspect",
        summary: "Checked shared resources",
        liveSummary: "Checking shared resources",
        destination: agentDest,
      };
    case "browser_use":
      return {
        key: task ? `direct:${task.threadId}` : "direct:browser",
        summary: "Used browser",
        liveSummary: "Using browser",
        destination: taskDest,
      };
    case "browser_connect":
      return {
        key: task ? `direct:${task.threadId}` : "direct:browser",
        summary: "Controlled browser",
        liveSummary: "Controlling browser",
        destination: taskDest,
      };
    case "computer_use": {
      const app =
        typeof input.app === "string" && input.app.trim() ? quote(input.app) : "device";
      return {
        key: task ? `direct:${task.threadId}` : `direct:computer:${app}`,
        summary: `Used ${app}`,
        liveSummary: `Using ${app}`,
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
        summary: `Used ${ns}`,
        liveSummary: `Running ${ns}`,
        destination: taskDest,
      };
    }
    case "saved_login_request":
      return {
        key: task ? `direct:${task.threadId}` : "direct:saved-login",
        summary: "Requested a saved login",
        liveSummary: "Requesting a saved login",
        destination: taskDest,
      };
    case "card_request":
      return {
        key: task ? `direct:${task.threadId}` : "direct:card",
        summary: "Requested a saved card",
        liveSummary: "Requesting a saved card",
        destination: taskDest,
      };
    case "ask_person":
      return {
        key: task ? `direct:${task.threadId}` : "direct:ask",
        summary: "Asked you a question",
        liveSummary: "Asking you a question",
        destination: taskDest,
      };
    default:
      return {
        key: `tool:${tool}`,
        summary: `Ran ${tool}`,
        liveSummary: `Running ${tool}`,
        destination: taskDest,
      };
  }
}

function describeHomeCommand(
  type: string,
  command?: Record<string, unknown>,
): { readonly key: string; readonly past: string; readonly live: string } {
  const name =
    typeof command?.name === "string" && command.name.trim()
      ? quote(command.name)
      : typeof command?.title === "string" && command.title.trim()
        ? quote(command.title)
        : null;
  if (type.startsWith("trigger.") || type.startsWith("automation.")) {
    const action = type.endsWith(".create") ? ["Created", "Creating"] : ["Updated", "Updating"];
    return {
      key: `home:automation:${name ?? type}`,
      past: name ? `${action[0]} automation ${name}` : `${action[0]} an automation`,
      live: name ? `${action[1]} automation ${name}` : `${action[1]} an automation`,
    };
  }
  if (type.startsWith("tab.")) {
    return {
      key: "home:tabs",
      past: "Updated browser tabs",
      live: "Updating browser tabs",
    };
  }
  if (type.startsWith("thread.") || type.startsWith("task.")) {
    return {
      key: "home:tasks",
      past: name ? `Updated ${name}` : "Updated a task",
      live: name ? `Updating ${name}` : "Updating a task",
    };
  }
  if (type.startsWith("app.")) {
    return {
      key: "home:apps",
      past: name ? `Updated app ${name}` : "Updated an app",
      live: name ? `Updating app ${name}` : "Updating an app",
    };
  }
  return {
    key: `home:command:${type || "other"}`,
    past: "Changed Opensteer",
    live: "Changing Opensteer",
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
    const title =
      typeof record.title === "string" && record.title.trim()
        ? quote(record.title)
        : typeof input.title === "string" && input.title.trim()
          ? quote(input.title)
          : "a task";
    return {
      key: `task:${threadId}`,
      summary: `Started ${title}`,
      liveSummary: `Starting ${title}`,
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
