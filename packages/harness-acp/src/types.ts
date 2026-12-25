import type {
  HarnessCapabilities,
  HarnessProcessLaunch,
  HarnessSessionContext,
} from "@opensteer/harness";
import type {
  OpensteerError,
  PendingRequest,
  RequestFormAnswers,
  RequestFormField,
  ThreadAccessMode,
  ToolIdentity,
} from "@opensteer/core";

import type { AcpMcpServer, AcpPromptResult, AcpProtocolClient } from "./protocol.js";

export type AcpElicitationContentValue = string | number | boolean | string[];

export type AcpElicitationResponse =
  | {
      readonly action: "accept";
      readonly content: Readonly<Record<string, AcpElicitationContentValue>>;
    }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };

export interface AcpElicitationRequest {
  readonly message: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly mode: string;
  readonly url?: string;
  readonly requestedSchema?: unknown;
  readonly sessionId?: string;
  readonly toolCallId?: string;
}

export interface AcpElicitationForm {
  readonly fields: readonly RequestFormField[];
  readonly respond: (answers: RequestFormAnswers) => AcpElicitationResponse;
  readonly title?: string;
}

export interface AcpPermissionQuestion {
  readonly field: RequestFormField;
  readonly respond: (answers: RequestFormAnswers) => string | null;
  readonly title?: string;
}

export type AcpProtocolVersion = 1 | 2;

export interface AcpClientInfo {
  readonly name: string;
  readonly version: string;
}

export interface AcpClientCapabilities {
  readonly elicitation: boolean;
  readonly urlElicitation?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly fileSystem: "none" | "read-only";
  readonly terminal: boolean;
}

export type AcpResumePolicy =
  | { readonly method: "load"; readonly suppressReplay: true }
  | { readonly method: "resume"; readonly suppressReplay: false };

export type AcpCancelPolicy = {
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Maximum time to wait for a post-cancel prompt settlement before retiring the process. Defaults to 10s. */
  readonly timeoutMs?: number;
};

/** Protocol behavior that is stable for one concrete engine integration. */
export interface AcpSessionPolicy {
  readonly protocolVersion: AcpProtocolVersion;
  /** When true, negotiates v1/v2 in-place on a single connection instead of enforcing an exact version match. */
  readonly negotiateProtocol?: boolean;
  /** When true, allows HTTP MCP servers even if the agent omits `mcpCapabilities.http`. */
  readonly acceptsUnadvertisedHttpMcp?: boolean;
  readonly clientInfo: AcpClientInfo;
  readonly clientCapabilities: AcpClientCapabilities;
  readonly initializeDeadlineMs: number;
  /** Default RPC timeout for session lifecycle & configuration calls (ms). */
  readonly rpcTimeoutMs?: number;
  /** Maximum duration for `session/load` before timing out (ms). Defaults to 90s. */
  readonly sessionLoadTimeoutMs?: number;
  /** Idle gap after replay notifications stop before `session/load` becomes provisionally ready (ms). Defaults to 2s. */
  readonly sessionLoadReplayIdleGapMs?: number;
  /** Enables provisional `session/load` readiness once replay activity goes idle. */
  readonly sessionLoadReplayIdleReadiness?: boolean;
  /** Inactivity watchdog timeout for silent prompts (ms). Defaults to 15m; 0 disables. */
  readonly inactivityTimeoutMs?: number;
  readonly eagerAuthentication: boolean;
  /** Registry commands choose load or resume from the current initialize response. */
  readonly resume: AcpResumePolicy | "discover";
  readonly cancel?: AcpCancelPolicy;
  readonly initializeMetadata?: Readonly<Record<string, unknown>>;
  readonly accessModeIds?: Readonly<Record<ThreadAccessMode, string>>;
  /** When set to `"prompt"`, mid-turn steers send a follow-up `session/prompt` onto the active session. */
  readonly steering?: "prompt";
  readonly model:
    | {
        readonly type: "discovered";
        readonly configure: (
          client: AcpProtocolClient,
          snapshot: AcpSessionSnapshot,
          context: HarnessSessionContext,
          signal: AbortSignal,
        ) => Promise<void>;
      }
    | {
        readonly type: "set-model";
        readonly effortOptionId?: string;
        readonly effortMetadataKey?: string;
      }
    | {
        readonly type: "config-options";
        readonly modelCategory: "model";
        readonly effortCategory: "thought_level";
        readonly effortOptionId: string;
        /** Suffixes older sessions encoded onto a currently offered model id. */
        readonly legacyModelSuffixes?: readonly string[];
      };
}

export interface AcpPermissionOption {
  readonly description?: string;
  readonly id: string;
  readonly kind: string;
  readonly label: string;
}

export interface AcpPermissionRequest {
  readonly nodeKey?: string;
  readonly options: readonly AcpPermissionOption[];
  readonly sessionId?: string;
  readonly toolCall: AcpToolCall;
}

export interface AcpToolCall {
  readonly content?: readonly unknown[];
  readonly id: string;
  readonly kind?: string;
  readonly locations?: readonly { readonly path?: string }[];
  /** The frame's ACP `_meta` bag, where engines name an MCP call's server and tool. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** Not part of ACP; a few engines add it. */
  readonly name?: string;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly status?: string;
  readonly title?: string;
}

export interface AcpPermissionChoice {
  readonly description?: string;
  readonly hint: "allow-once" | "allow-for-run" | "reject-once" | "cancel" | "other";
  readonly optionId: string;
  readonly label: string;
}

export type AcpNormalizedUpdate = { readonly nodeKey?: string } & (
  | {
      readonly kind: "assistant";
      readonly messageId?: string;
      readonly text: string;
    }
  | { readonly kind: "thought"; readonly messageId?: string; readonly text: string }
  | { readonly kind: "tool"; readonly toolCall: AcpToolCall }
  | {
      readonly kind: "subagent";
      /** False for launch notifications with no corresponding completion in the protocol. */
      readonly awaited?: boolean;
      readonly key: string;
      readonly state: "started" | "completed" | "failed" | "interrupted";
      readonly parentKey?: string;
      readonly originCallId?: string;
      readonly model?: string;
      readonly prompt?: string;
      readonly result?: string;
      readonly sessionReference?: string;
      readonly title?: string;
    }
  | {
      readonly kind: "usage";
      readonly cachedInputTokens?: number;
      readonly cacheWriteTokens?: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly reasoningTokens?: number;
    }
  | { readonly kind: "compaction"; readonly compactionId?: string }
  | { readonly kind: "reply-ended" }
  | { readonly kind: "plan"; readonly steps?: readonly { step: string; status: string }[] }
  | { readonly kind: "ignore" }
);

export type AcpErrorContext =
  | {
      readonly operation: "initialize" | "authenticate" | "new" | "resume" | "cancel";
      readonly stderrTail: string;
    }
  | {
      readonly operation: "prompt";
      readonly providerSessionReference: string;
      readonly stderrBeforePrompt?: string;
      readonly stderrTail: string;
    };

export interface AcpHeldAssistantContext {
  readonly assistantText: string;
  readonly providerSessionReference: string;
  readonly stderrBeforePrompt?: string;
  readonly stderrTail: string;
}

export type AcpHeldAssistantDecision =
  | {
      readonly status: "failed";
      readonly error: OpensteerError;
      readonly discardAssistant: boolean;
    }
  | { readonly status: "pending" }
  | { readonly status: "succeeded" };

export type AcpPermissionDisposition = "allow" | "ask" | "deny";

export interface AcpPromptOutcomeWatchContext {
  readonly context: HarnessSessionContext;
  readonly providerSessionReference: string;
}

export interface AcpPromptOutcomeFailure {
  readonly discardAssistant?: boolean;
  readonly error: OpensteerError;
}

export type AcpPromptOutcomeCheck = (
  result: AcpPromptResult,
  context: {
    /** What `holdAssistant` still holds back. */
    readonly assistantText: string;
    /** The message the turn ended on, as it was shown. */
    readonly reply: string;
  },
) => Promise<AcpPromptOutcomeFailure | undefined> | AcpPromptOutcomeFailure | undefined;

export interface AcpNativeHooks {
  /** An agent may opt into a marked follow-up prompt during initialize. */
  steerPromptMetadata?(info: AcpInspectionSnapshot): Readonly<Record<string, unknown>> | undefined;
  /** Resolves only when the agent confirms that the running turn read this message. */
  queueSteer?(
    client: Pick<AcpProtocolClient, "requestExtension">,
    sessionId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Engine-specific extensions and quirks only; standard ACP updates are normalized first. */
  normalizeUpdate?(update: unknown, sessionId?: string): readonly AcpNormalizedUpdate[] | undefined;
  toolUpdates?(call: AcpToolCall): readonly AcpNormalizedUpdate[];
  /**
   * Names a call by the engine's own title convention, read once from the
   * call's first frame. Undefined falls back to the structured ACP fields.
   */
  toolIdentity?(call: AcpToolCall, context: HarnessSessionContext): ToolIdentity | undefined;
  /**
   * Whether an open root tool left running after a reply ends still holds the
   * task's completion (true by default). Return false only for unawaited
   * persistent commands such as a background daemon.
   */
  toolHoldsCompletion?(call: AcpToolCall): boolean;
  /** Also interprets a settled prompt result when `error` is undefined. */
  classifyError(error: unknown, context: AcpErrorContext): OpensteerError;
  /** Holds a short assistant-only prefix until the prompt result can validate it. */
  holdAssistant?: {
    readonly deadlineMs: number;
    readonly maxCharacters: number;
    readonly settle: (context: AcpHeldAssistantContext) => AcpHeldAssistantDecision;
  };
  /**
   * Decides whether a native permission prompt should be automatically allowed,
   * denied, or forwarded to the person for approval based on the session's access mode.
   */
  permissionDisposition?(
    request: AcpPermissionRequest,
    context: HarnessSessionContext,
  ): AcpPermissionDisposition;
  permissionChoices(request: AcpPermissionRequest): readonly AcpPermissionChoice[];
  /** Engine-specific permission requests that represent user questions rather than tool approvals. */
  extractPermissionQuestion?(request: AcpPermissionRequest): AcpPermissionQuestion | undefined;
  /** Engine-specific ACP form elicitation mapping; falls back to generic ACP schema parsing. */
  extractElicitationForm?(request: AcpElicitationRequest): AcpElicitationForm | undefined;
  /**
   * Snapshots engine-owned session state before a prompt and inspects it once the
   * prompt settles to surface hidden failures that the ACP protocol reports as a normal stop.
   */
  watchPromptOutcome?(
    context: AcpPromptOutcomeWatchContext,
  ): Promise<AcpPromptOutcomeCheck | undefined> | AcpPromptOutcomeCheck | undefined;
  /** Engine-specific `_meta` attached to `session/new`, `session/load`, and `session/resume`. */
  sessionMetadata?(
    inspection: AcpInspectionSnapshot,
    servers: readonly AcpMcpServer[],
    context: HarnessSessionContext,
  ): Readonly<Record<string, unknown>> | undefined;
  /** Returns true when a settled tool call actually represents a cancelled execution. */
  isCancelledToolCall?(call: AcpToolCall): boolean;
  /**
   * Checks engine-owned state when a silent prompt trips the inactivity watchdog.
   * Returning `"completed"` finishes the turn cleanly (e.g., Antigravity SQLite `plannerFinal`);
   * returning a failure surfaces it; returning `undefined` times out the silent turn.
   */
  checkInactivityCompletion?(
    context: AcpPromptOutcomeWatchContext & { readonly assistantText: string },
  ):
    | Promise<"completed" | AcpPromptOutcomeFailure | undefined>
    | "completed"
    | AcpPromptOutcomeFailure
    | undefined;
  authenticationMethod?(
    context: HarnessSessionContext,
    inspection: AcpInspectionSnapshot,
  ): string | undefined;
  rewritePromptText?(text: string, context: HarnessSessionContext): Promise<string> | string;
  /** Removes engine-owned non-JSON lines before the ACP SDK sees stdout. */
  transformStdout?(stdout: AsyncIterable<Buffer>): AsyncIterable<Buffer>;
}

export interface AcpLaunchOptions {
  readonly accessMode: ThreadAccessMode;
  readonly context: HarnessSessionContext;
  readonly containedTitle?: boolean;
}

export interface AcpHarnessOptions {
  readonly capabilities: HarnessCapabilities;
  readonly engineLabel: string;
  readonly launch: (
    options: AcpLaunchOptions,
  ) => Promise<HarnessProcessLaunch> | HarnessProcessLaunch;
  readonly policy: AcpSessionPolicy;
  readonly hooks: AcpNativeHooks;
}

export interface AcpInspectionSnapshot {
  readonly agentCapabilities: Readonly<Record<string, unknown>>;
  readonly agentInfo?: { readonly name: string; readonly version: string };
  readonly authMethods: readonly {
    readonly id: string;
    readonly name: string;
    readonly terminal?: boolean;
    readonly environment?: boolean;
  }[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly protocolVersion: number;
}

export interface AcpSessionSnapshot {
  readonly configOptions: readonly AcpSessionConfigOption[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly legacyModels?: {
    readonly currentModelId: string;
    readonly availableModels: readonly { readonly modelId: string; readonly name: string }[];
  };
  readonly modes?: {
    readonly currentModeId: string;
    readonly availableModes: readonly { readonly id: string; readonly name: string }[];
  };
  readonly sessionId: string;
}

export interface AcpSessionConfigOption {
  readonly category?: string;
  readonly currentValue: boolean | string;
  readonly id: string;
  readonly name: string;
  readonly options?: readonly {
    readonly description?: string;
    readonly label: string;
    readonly value: string;
  }[];
  readonly type: "boolean" | "select";
}

export interface AcpRequestBinding {
  readonly pending: PendingRequest;
  readonly settle: (response: unknown) => void;
}
