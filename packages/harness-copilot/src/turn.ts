// When a turn has really ended, and which problems Copilot recovers from, follow T3 Code's
// Copilot provider.
import type { SessionEvent } from "@microsoft/copilot-sdk";
import {
  createId,
  harnessUsageLimitFailureCode,
  type ExecutionNodeId,
  type OpensteerError,
  type RunUsage,
  type ToolIdentity,
} from "@opensteer/core";
import {
  contextMeasurement,
  Deferred,
  opensteerToolIdentity,
  ProviderRetryTracker,
  SubagentNodes,
  toolOutputWithImages,
  type HarnessEvent,
  type HarnessRunInput,
  type ToolImageStore,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { randomUUID } from "node:crypto";

export type CopilotEventOf<Type extends SessionEvent["type"]> = Extract<
  SessionEvent,
  { readonly type: Type }
>;

export interface CopilotFailure {
  readonly code: string;
  readonly message: string;
  readonly providerCode?: string | undefined;
  readonly retryable: boolean;
  readonly usageLimitResetAt?: string | undefined;
}

/** Root events that mean Copilot is working. */
const workEvents: ReadonlySet<string> = new Set([
  "assistant.turn_start",
  "assistant.message",
  "assistant.message_delta",
  "assistant.reasoning_delta",
  "tool.execution_start",
]);
export const startsCopilotWork = ({ agentId, type }: SessionEvent) =>
  agentId === undefined && workEvents.has(type);

/** The person sees these as a question or as the turn itself. */
const hiddenTools: ReadonlySet<string> = new Set([
  "ask_user",
  "exit_plan_mode",
  "report_intent",
  "task_complete",
]);

const remediation: Readonly<Record<string, string>> = {
  rewind_conversation: "Start a new task to continue.",
  sign_in: "Sign in to GitHub Copilot in AI settings.",
  switch_account: "Sign in with another GitHub account in AI settings.",
};

/** Copilot leaves the page to open and the step to take out of the message itself. */
export function withGuidance(data: {
  readonly message: string;
  readonly remediation?: string | undefined;
  readonly url?: string | undefined;
}): string {
  return [
    data.message,
    data.remediation === undefined ? undefined : remediation[data.remediation],
    data.url === undefined || data.message.includes(data.url) ? undefined : data.url,
  ]
    .filter(Boolean)
    .join("\n");
}

export function copilotFailure(data: CopilotEventOf<"session.error">["data"]): CopilotFailure {
  const message = withGuidance(data);
  if (
    data.errorType === "authentication" ||
    data.errorCode === "no_account" ||
    // A missing login reaches the first prompt as a generic model error.
    /Session was not created with authentication info/iu.test(data.message)
  ) {
    return {
      code: "authentication_required",
      message: "Sign in to GitHub Copilot in AI settings.",
      providerCode: data.errorCode,
      retryable: false,
    };
  }
  // Copilot names the allowance that ran out; a bare rate limit is a busy moment that passes.
  const allowance =
    data.errorType === "quota" ||
    (data.errorType === "rate_limit" && data.errorCode?.startsWith("user_") === true);
  return {
    code: allowance ? harnessUsageLimitFailureCode : "copilot_harness_error",
    message,
    providerCode: data.errorCode ?? data.errorType,
    retryable: data.errorType === "rate_limit" && !allowance,
    ...(data.retryAfterSeconds === undefined
      ? {}
      : { usageLimitResetAt: new Date(Date.now() + data.retryAfterSeconds * 1_000).toISOString() }),
  };
}

/** The shell a command goes on running in after its call has returned. */
export function backgroundShellId(
  data: CopilotEventOf<"tool.execution_complete">["data"],
): string | undefined {
  const structured = data.result?.structuredContent;
  return data.success &&
    data.shellExecution === undefined &&
    isRecord(structured) &&
    typeof structured.shellId === "string"
    ? structured.shellId
    : undefined;
}

/** Fusion can still discard a draft; the one it picks arrives whole. Its tools ran either way. */
function isFusionDraft(event: SessionEvent): boolean {
  const { fusion } = event.data as { readonly fusion?: { readonly commitId?: string | null } };
  return event.ephemeral === true && fusion !== undefined && fusion.commitId == null;
}

/** Drops the shell bookkeeping Copilot appends for the model. */
const withoutShellMarkers = (output: string) =>
  output.replace(
    /\n?<(?:shellId: \S+ completed with exit code -?\d+|command (?:with|started) [^>]*)>\s*$/u,
    "",
  );

export interface CopilotTurnOptions {
  readonly imageStore: ToolImageStore | undefined;
  readonly publish: (event: HarnessEvent) => void;
  readonly retryExhausted: (message: string) => void;
  readonly run: Pick<HarnessRunInput, "requestedBy" | "runId">;
}

/**
 * One Run's view of the native conversation: what Copilot says and does, in
 * the events the Host records. Deciding when the Run ends is the session's.
 */
export class CopilotTurn {
  /** Copilot echoes this on the prompt once it reads it; earlier output is not this Run's answer. */
  readonly promptId = randomUUID();
  readonly done = new Deferred<void>();
  readonly nodes: SubagentNodes;
  readonly requestedBy: HarnessRunInput["requestedBy"];
  readonly retry: ProviderRetryTracker;
  readonly runId: HarnessRunInput["runId"];
  /** Messages steered in that Copilot has not read yet, by the id it echoes. */
  readonly steers = new Map<string, Deferred<OpensteerError | undefined>>();
  /** Copilot's own id for each message sent, the only one it gives for one it refuses. */
  readonly sent = new Map<string, string>();
  compacting = false;
  failure: CopilotFailure | undefined;
  interrupted = false;
  phase: "background" | "turn" = "turn";
  prompted = false;
  terminal = false;
  readonly #options: CopilotTurnOptions;
  readonly #agents = new Map<string, { readonly call: string; readonly title: string }>();
  readonly #hiddenCalls = new Set<string>();
  readonly #taskPrompts = new Map<string, string>();
  readonly #toolOwners = new Map<string, string>();
  #usage: RunUsage | undefined;

  constructor(options: CopilotTurnOptions) {
    this.#options = options;
    this.runId = options.run.runId;
    this.requestedBy = options.run.requestedBy;
    this.nodes = new SubagentNodes(options.publish);
    this.retry = new ProviderRetryTracker({
      onBudgetExceeded: ({ message }) => options.retryExhausted(message),
      publish: options.publish,
    });
  }

  /** The subagent that made a tool call, for a question about it. */
  nodeForCall(callId: string | undefined): ExecutionNodeId | undefined {
    const agent = callId === undefined ? undefined : this.#toolOwners.get(callId);
    return agent === undefined ? undefined : this.nodes.nodeId(agent);
  }

  /** Publishes what Copilot consumed; call once, before the terminal event. */
  finish(): void {
    this.retry.dispose();
    if (this.#usage) this.#options.publish({ data: this.#usage, type: "run.usage" });
  }

  observe(event: SessionEvent): void {
    if (event.type === "assistant.usage") this.#countUsage(event.data);
    if (event.agentId !== undefined) {
      this.#observeAgent(event.agentId, event);
      return;
    }
    if (event.type === "session.usage_info") {
      this.#options.publish(contextMeasurement(event.data.currentTokens, event.data.tokenLimit));
      return;
    }
    this.#observeOutput(event);
  }

  #observeOutput(event: SessionEvent, agent?: string): void {
    const nodeId = agent === undefined ? undefined : this.nodes.nodeId(agent);
    const node = nodeId ? { nodeId } : {};
    const { publish } = this.#options;
    switch (event.type) {
      case "assistant.message_delta":
        if (agent === undefined && event.data.deltaContent && !isFusionDraft(event))
          publish({ data: { text: event.data.deltaContent }, type: "assistant.delta" });
        return;
      case "assistant.message": {
        const text = event.data.content;
        if (!text.trim() || isFusionDraft(event)) return;
        const working = (event.data.toolRequests?.length ?? 0) > 0;
        if (agent !== undefined) this.nodes.message(agent, text, working ? "commentary" : "answer");
        else
          publish({
            data: { content: [{ text, type: "text" }], messageId: createId("message") },
            type: "assistant.message",
          });
        return;
      }
      case "assistant.reasoning_delta":
        if (agent === undefined && event.data.deltaContent && !isFusionDraft(event))
          publish({
            data: { blockId: event.data.reasoningId, text: event.data.deltaContent },
            type: "reasoning.delta",
          });
        return;
      case "assistant.reasoning": {
        const { content: text, reasoningId: blockId } = event.data;
        if (!text.trim() || isFusionDraft(event)) return;
        if (agent !== undefined) this.nodes.reasoning(agent, blockId, text);
        else publish({ data: { blockId, text }, type: "reasoning.completed" });
        return;
      }
      case "tool.execution_start": {
        const { data } = event;
        if (agent !== undefined) this.#toolOwners.set(data.toolCallId, agent);
        if (data.toolName === "task" && isRecord(data.arguments)) {
          const { prompt } = data.arguments;
          if (typeof prompt === "string") this.#taskPrompts.set(data.toolCallId, prompt);
        }
        if (isHiddenCall(data)) {
          this.#hiddenCalls.add(data.toolCallId);
          return;
        }
        publish({
          data: {
            arguments: data.arguments ?? {},
            callId: data.toolCallId,
            tool: toolIdentity(data),
            ...node,
          },
          type: "tool.started",
        });
        if (agent !== undefined) this.nodes.progress(agent, data.toolTitle ?? data.toolName);
        return;
      }
      case "tool.shell_output":
        if (agent === undefined && !this.#hiddenCalls.has(event.data.toolCallId))
          publish({
            data: { callId: event.data.toolCallId, text: event.data.text },
            type: "tool.delta",
          });
        return;
      case "tool.execution_complete": {
        const { data } = event;
        this.#toolOwners.delete(data.toolCallId);
        if (this.#hiddenCalls.delete(data.toolCallId)) return;
        const exitCode = data.shellExecution?.exitCode;
        const text = data.result?.content?.trim() ? data.result.content : data.error?.message;
        const blocks = data.result?.contents?.some(({ type }) => type === "image")
          ? data.result.contents
          : withoutShellMarkers(text ?? "");
        publish({
          data: {
            callId: data.toolCallId,
            isError: !data.success || (exitCode !== undefined && exitCode !== 0),
            output: {
              ...toolOutputWithImages(blocks, this.#options.imageStore),
              ...(Number.isSafeInteger(exitCode) ? { exitCode: exitCode! } : {}),
            },
            ...(data.error?.code === "rejected" || data.error?.code === "denied"
              ? { outcome: "declined" as const }
              : {}),
            ...node,
          },
          type: "tool.completed",
        });
        return;
      }
      default:
        return;
    }
  }

  #observeAgent(agentId: string, event: SessionEvent): void {
    switch (event.type) {
      case "subagent.started": {
        const { data } = event;
        const title = data.agentDisplayName || data.agentName;
        this.#agents.set(agentId, { call: data.toolCallId, title });
        this.nodes.open(agentId, {
          model: data.model ?? null,
          nativeRef: agentId,
          originCallId: data.toolCallId,
          parentKey: data.parentId ?? null,
          prompt: this.#taskPrompts.get(data.toolCallId) ?? data.agentDescription,
          sessionRef: agentId,
          stopSupported: true,
          title,
        });
        this.#taskPrompts.delete(data.toolCallId);
        return;
      }
      case "subagent.configured":
        this.nodes.update(agentId, {
          model: event.data.model,
          ...(event.data.reasoningEffort ? { effort: event.data.reasoningEffort } : {}),
        });
        return;
      case "subagent.completed":
        this.nodes.complete(agentId, event.data.cancelled === true ? "interrupted" : "completed");
        return;
      case "subagent.failed":
        this.nodes.complete(agentId, "failed", { result: event.data.error });
        return;
      case "user.message": {
        // Copilot can give a finished agent more work under the same id.
        const known = this.#agents.get(agentId);
        if (known && this.nodes.nodeId(agentId) === undefined)
          this.nodes.open(agentId, {
            nativeRef: event.id,
            originCallId: known.call,
            prompt: event.data.content,
            sessionRef: agentId,
            stopSupported: true,
            title: known.title,
          });
        return;
      }
      default:
        this.#observeOutput(event, agentId);
    }
  }

  /** The Run's whole share, its subagents' included. */
  #countUsage(data: CopilotEventOf<"assistant.usage">["data"]): void {
    const cached = data.cacheReadTokens ?? 0;
    const written = data.cacheWriteTokens ?? 0;
    const before = this.#usage;
    this.#usage = {
      cacheWriteTokens: (before?.cacheWriteTokens ?? 0) + written,
      cachedInputTokens: (before?.cachedInputTokens ?? 0) + cached,
      // Copilot's input already includes what was read from and written to the cache.
      inputTokens:
        (before?.inputTokens ?? 0) + Math.max((data.inputTokens ?? 0) - cached - written, 0),
      outputTokens: (before?.outputTokens ?? 0) + (data.outputTokens ?? 0),
      reasoningTokens: (before?.reasoningTokens ?? 0) + (data.reasoningTokens ?? 0),
    };
  }
}

function toolIdentity(data: CopilotEventOf<"tool.execution_start">["data"]): ToolIdentity {
  return data.mcpServerName === undefined
    ? { name: data.toolName, namespace: "copilot" }
    : opensteerToolIdentity(data.mcpServerName, data.mcpToolName ?? data.toolName);
}

/** Copilot keeps its todo list in a session database; the Run shows it as a plan instead. */
function isHiddenCall(data: CopilotEventOf<"tool.execution_start">["data"]): boolean {
  if (data.mcpServerName !== undefined) return false;
  return (
    hiddenTools.has(data.toolName) ||
    (data.toolName === "sql" &&
      isRecord(data.arguments) &&
      /\btodo(?:s|_deps)\b/iu.test(String(data.arguments.query)))
  );
}

/** Why Copilot sends a model request again. The runtime reports it; the SDK's types leave it out. */
export function retryReason(event: SessionEvent): string | undefined {
  const { data, type }: { readonly data: unknown; readonly type: string } = event;
  return type === "assistant.turn_retry" && isRecord(data) && typeof data.reason === "string"
    ? data.reason
    : undefined;
}
