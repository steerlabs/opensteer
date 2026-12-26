import type { HostTransport } from "@opensteer/runner-client";
import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import type { Kysely, Selectable } from "kysely";
import type { DatabaseSchema } from "@opensteer/database";
import type { HarnessRegistry } from "@opensteer/harness";
import type {
  AgentHomeAccess,
  PreparedIntegrationsModule,
  RunnerLogger,
  RunnerRuntimeOptions,
} from "@opensteer/runner";
import type {
  EnvironmentId,
  HarnessInstanceId,
  NotificationView,
  ThreadAccessMode,
} from "@opensteer/core";
import type { HostCapability } from "@opensteer/deployment-authority";
import type { HarnessInstanceCatalogView, HarnessModelDescriptor } from "@opensteer/protocol";
import type { PersonalHostRuntime as HostRuntime } from "../runtime/runtime.js";
import type { NetworkPartition } from "./network-partition.test-support.js";
import type { RunnerCrashOptions } from "./runner-child.test-support.js";
import type { RunnerWire, RunnerWireOptions } from "./runner-wire.test-support.js";
import type {
  ArtifactContentPart,
  Attachment,
  MessageId,
  MessageOrigin,
  ModelSelection,
  RunId,
  ComputerFolder,
  ThreadId,
} from "@opensteer/core";
import type { HostApiClient } from "@opensteer/protocol";
import { HostToClientMessageSchema, type HostToClientMessage } from "@opensteer/protocol";
import { ScopedHostMessageSchema, type ScopedHostMessage } from "@opensteer/protocol/personal-sync";
import WebSocket, { type RawData } from "ws";

export type VerticalToolCall = Pick<
  Selectable<DatabaseSchema["toolCalls"]>,
  "callId" | "tool" | "arguments" | "integration" | "status" | "isError" | "output" | "startedAt"
>;

export function readVerticalRunTools(database: Kysely<DatabaseSchema>, runId: RunId) {
  return database
    .selectFrom("toolCalls")
    .select([
      "callId",
      "tool",
      "arguments",
      "integration",
      "origin",
      "status",
      "isError",
      "output",
      "startedAt",
      "completedAt",
    ])
    .where("runId", "=", runId)
    .orderBy("startedAt")
    .orderBy("completionOrder")
    .execute();
}

export interface VerticalTurn {
  readonly assistantText: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly items: readonly { id: string; kind: string; position: string | null }[];
  readonly runId: RunId;
  readonly tools: readonly VerticalToolCall[];
}
export interface VerticalStack {
  readonly api: HostApiClient;
  readonly agentHome: ComputerFolder;
  readonly sessionCookie: string;
  readonly hostOrigin: URL;
  readonly host: HostRuntime;
  readonly environmentId: EnvironmentId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly additionalHarnessInstanceIds: readonly HarnessInstanceId[];
  readonly catalog: Extract<HarnessInstanceCatalogView, { status: "ready" }>;
  readonly initialCatalog: HarnessInstanceCatalogView;
  readonly notifications: readonly NotificationView[];
  readonly wire?: RunnerWire;
  readonly runnerDataDirectory: string;
  readonly harnessStateDirectory: string;
  readonly network: Pick<NetworkPartition, "block" | "drop" | "unblock">;
  readonly agentHomePreparations: readonly Parameters<AgentHomeAccess["prepare"]>[0][];
  settledRunEvent(runId: RunId): import("@opensteer/protocol").PendingAgentEvent | undefined;
  /** The person's Stop for one Run on the computer running it, as that computer's menu bar sends it. */
  stopRunLocally(runId: RunId): boolean;
  /** Settles once the Runner reports this Run among the work it is doing. */
  runStarted(runId: RunId): Promise<void>;
  crashRunner(beforeRestart?: () => Promise<void>, options?: RunnerCrashOptions): Promise<void>;
  /** A separate database/Deployment using this harness; closed with this fixture. */
  startAdditionalPersonal(): Promise<VerticalStack>;
  configureModel(
    nativeModelId: string,
    settings: { readonly contextWindow: number; readonly maxOutputTokens?: number } | null,
  ): Promise<HarnessModelDescriptor>;
  createThread(input: {
    readonly generateTitle?: true;
    readonly idempotencyKey?: string;
    readonly modelSelection: ModelSelection;
    readonly title?: string;
  }): Promise<ThreadId>;
  updateThreadExecution(
    threadId: ThreadId,
    modelSelection: ModelSelection,
    options?: {
      readonly harnessInstanceId?: HarnessInstanceId;
      readonly idempotencyKey?: string;
    },
  ): Promise<void>;
  updateThreadAccess(threadId: ThreadId, accessMode: ThreadAccessMode): Promise<void>;
  interruptRun(threadId: ThreadId, runId: RunId): Promise<void>;
  resumeThreadInputQueue(threadId: ThreadId): Promise<void>;
  queueMessage(input: {
    readonly text: string;
    readonly threadId: ThreadId;
  }): Promise<{ readonly messageId: MessageId; readonly runId: RunId | null }>;
  uploadAttachment(input: {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
    readonly name: string;
  }): Promise<Attachment>;
  waitForToolStart(runId: RunId, count?: number): Promise<void>;
  steerMessage(input: {
    readonly attachments?: readonly ArtifactContentPart[];
    readonly text: string;
    readonly threadId: ThreadId;
  }): Promise<{ readonly messageId: MessageId; readonly runId: RunId | null }>;
  sendMessage(input: {
    readonly text: string;
    readonly threadId: ThreadId;
    readonly attachments?: readonly ArtifactContentPart[];
    readonly origin?: MessageOrigin;
    readonly onQueued?: (runId: RunId) => Promise<RunId | void>;
  }): Promise<VerticalTurn>;
  restartHost(outage?: {
    readonly downForMs?: number;
    readonly whileDown?: () => Promise<void>;
  }): Promise<void>;
  /** `planned`: the Runner first says it was asked to stop, as an update or a quit does. */
  restartRunner(
    agentsStoppedSince?: string | null,
    options?: { readonly planned?: boolean },
  ): Promise<void>;
  close(): Promise<void>;
}

export interface VerticalStackOptions {
  readonly agentHome?: ComputerFolder;
  readonly startPersonal?: (options: VerticalStackOptions) => Promise<VerticalStack>;
  readonly executionClock?: import("@opensteer/shared/clock").Clock;
  readonly accountDirectoryFetch?: typeof globalThis.fetch;
  readonly personalAccountIssuer?: URL;
  readonly runnerWire?: RunnerWireOptions;
  /** Child-process Runner for crash/reaping acceptance journeys. */
  readonly runnerChild?: {
    readonly fixture: string;
    readonly arguments: readonly string[];
    readonly stopJourney?: {
      readonly beforeSignal: () => Promise<void>;
      readonly computerUseBridge: { readonly url: URL; readonly token: string };
      readonly afterProof: (pid: number) => void;
    };
  };
  /** Personal Main Runner with its desktop authority; no server enrollment shortcut. */
  readonly integrations?: () => PreparedIntegrationsModule;
  /**
   * A browser this computer relays, reached over the same loopback bridge the
   * desktop app's Runner uses. Without it the Runner offers no browser.
   */
  readonly browser?: {
    readonly bridgeToken: string;
    readonly runtimeId: string;
    readonly url: URL;
  };
  /** The Browser Harness executable a Run's commands invoke. */
  readonly browserHarnessExecutable?: string;
  readonly cleanupTimeoutMs?: number;
  /** Final browser saves run after engines stop, while Host and storage remain alive. */
  readonly beforeHostClose?: (host: HostRuntime) => Promise<void>;
  readonly databaseUrl: string;
  /**
   * The Runner's engines. A factory gives each Runner boot its own registry,
   * as a restarted process has; `restartRunner` needs one, because a Runner
   * closes its registry when it stops.
   */
  readonly harnesses: HarnessRegistry | (() => HarnessRegistry);
  /** The one account the deployment is given before its Runner connects. */
  readonly harnessInstance: {
    readonly config: Readonly<Record<string, unknown>>;
    readonly driverKind: string;
    readonly sourceId: string;
    readonly stateKind: "ambient" | "isolated";
    /**
     * A key to sign the account in with, through the same setup commands the
     * Settings screen sends, when the Runner reports it signed out. With no
     * `value` the method needs nothing typed, as when the server's own
     * settings hold the key.
     */
    readonly apiKey?: {
      readonly connectionSlot?: string;
      readonly methodId: string;
      readonly value?: string;
    };
  };
  /** Additional accounts on the same connected Runner for route-switch journeys. */
  readonly additionalHarnessInstances?: readonly VerticalStackOptions["harnessInstance"][];
  /** How long the Runner may take to report that account's catalog ready. */
  readonly catalogTimeoutMs: number;
  /** How long one Run may take to complete. */
  readonly runTimeoutMs: number;
  /** The Runner fetches plugin and company skill packages, as a real one always does. */
  readonly pluginSync?: true;
  /** Captures Runner diagnostics for engine lifecycle journeys. */
  readonly runnerLogger?: RunnerLogger;
  /** The person's Stop on the Runner's computer, as its menu bar would set it. */
  readonly agentsStoppedSince?: string | null;
  /** Original Host diagnostics, before an acceptance journey scrubs exports. */
  readonly hostLog?: (line: string) => void;
  /** How long a Run survives without word from its Runner; shortened by reattach journeys. */
  readonly executionLeaseMs?: number;
  /** Where the Runner reads model server apps' own settings; a temporary home in tests. */
  readonly modelServerHome?: string;
  /** How long a Run's capability tokens live, shortened by refresh journeys. */
  readonly runCapabilityLifetimeSeconds?: number;
  readonly runCapabilityNow?: () => number;
  readonly credentialRefreshClock?: RunnerRuntimeOptions["credentialRefreshClock"];
  readonly notificationTiming?: Pick<
    import("../notifications/notification-dispatcher.js").NotificationDispatcherOptions,
    "now" | "wait"
  >;
  /** Controls only Host browser activity expiry. */
  readonly browserActivityClock?: import("@opensteer/shared/clock").Clock;
  /** How this Runner's Runs reach other computers; without it they reach none. */
  readonly machineAccess?: RunnerRuntimeOptions["machineAccess"];
  /** Intercepts the in-process Runner's Host requests for network tests. */
  readonly wrapHostTransport?: (transport: HostTransport) => HostTransport;
  /** The canonical origin advertised to people and phones, including TLS front doors. */
  readonly publicOrigin?: URL;
}

export async function startVerticalStack(options: VerticalStackOptions): Promise<VerticalStack> {
  if (options.startPersonal) return options.startPersonal(options);
  return (await import("../runtime/personal-vertical.test-support.js")).startPersonalVertical(
    options,
  );
}
export function attachmentReference(attachment: Attachment): ArtifactContentPart {
  return {
    type: "artifact",
    artifactId: attachment.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
    sizeBytes: attachment.sizeBytes,
  };
}
export async function openVerticalViewer(
  { hostOrigin, sessionCookie }: Pick<VerticalStack, "hostOrigin" | "sessionCookie">,
  threadId: ThreadId,
) {
  // What this Home serves, as an app reads it before it connects.
  const descriptor = await fetch(new URL("/.well-known/opensteer", hostOrigin));
  const { capabilities } = (await descriptor.json()) as { capabilities: HostCapability[] };
  const client = new HttpHostClient({
    baseUrl: hostOrigin,
    capabilities,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", sessionCookie);
      headers.set("origin", hostOrigin.origin);
      return fetch(input, { ...init, headers });
    },
    webSocketFactory: (url) =>
      new WebSocket(url, {
        headers: { cookie: sessionCookie, origin: hostOrigin.origin },
      }) as unknown as WebSocketClient,
  });
  try {
    await client.load();
    client.activateThread(threadId);
    return client;
  } catch (error) {
    client.dispose();
    throw error;
  }
}

export function waitForRealtimeMessage(
  socket: WebSocket,
  predicate: (message: HostToClientMessage | ScopedHostMessage) => boolean,
): Promise<HostToClientMessage | ScopedHostMessage> {
  return new Promise((resolve, reject) => {
    const finish = (effect: () => void) => {
      clearTimeout(timer);
      socket.off("message", receive);
      socket.off("close", closed);
      effect();
    };
    const receive = (frame: RawData, isBinary: boolean) => {
      try {
        if (isBinary) throw new Error("Realtime sent a binary frame");
        const raw: unknown = JSON.parse(frame.toString());
        const scoped = ScopedHostMessageSchema.safeParse(raw);
        const message = scoped.success ? scoped.data : HostToClientMessageSchema.parse(raw);
        if (predicate(message)) finish(() => resolve(message));
      } catch (error) {
        finish(() => reject(error));
      }
    };
    const closed = () =>
      finish(() => reject(new Error("Realtime closed before the expected message")));
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(new Error("Expected realtime message did not arrive within 10 seconds")),
        ),
      10_000,
    );
    socket.on("message", receive);
    socket.on("close", closed);
  });
}

export interface PersonalVerticalRuntime {
  readonly host: HostRuntime;
  readonly api: HostApiClient;
  readonly environmentId: import("@opensteer/core").EnvironmentId;
  readonly harnessInstanceId: import("@opensteer/core").HarnessInstanceId;
  readonly sessionCookie: string;
  readonly hostOrigin: URL;
  /** Observes the durable input's actual consuming Run, including a completion already committed. */
  waitForInput(
    messageId: MessageId,
    signal: AbortSignal,
    replacementRunId?: RunId,
  ): Promise<VerticalTurn>;
  restartHost(): Promise<void>;
  /** `planned`: the Runner first says it was asked to stop, as an update or a quit does. */
  restartRunner(
    agentsStoppedSince?: string | null,
    options?: { readonly planned?: boolean },
  ): Promise<void>;
  close(): Promise<void>;
}

/** Personal task admission and turn collection; the runtime collaborator owns Host/Runner startup. */
export function createPersonalVerticalStack(
  agentHome: ComputerFolder,
  runtime: PersonalVerticalRuntime,
): Pick<
  VerticalStack,
  | "api"
  | "agentHome"
  | "sessionCookie"
  | "hostOrigin"
  | "createThread"
  | "queueMessage"
  | "sendMessage"
  | "restartHost"
  | "restartRunner"
  | "close"
> {
  const send = async (input: {
    readonly text: string;
    readonly threadId: ThreadId;
    readonly attachments?: readonly ArtifactContentPart[];
    readonly origin?: MessageOrigin;
  }) => {
    const response = await runtime.api["commands.dispatch"]({
      type: "thread.sendMessage",
      idempotencyKey: crypto.randomUUID(),
      delivery: "queue",
      threadId: input.threadId,
      content: [{ type: "text", text: input.text }, ...(input.attachments ?? [])],
      ...(input.origin ? { origin: input.origin } : {}),
    });
    if (!response.ok) throw new Error(response.error.message);
    if (response.data.type !== "thread.sendMessage")
      throw new Error("Host returned another command's receipt");
    return { messageId: response.data.message.id, runId: response.data.run?.id ?? null };
  };
  return {
    api: runtime.api,
    agentHome,
    sessionCookie: runtime.sessionCookie,
    hostOrigin: runtime.hostOrigin,
    async createThread(input) {
      return (
        await runtime.host.store.createThread({
          createdBy: (await runtime.host.store.firstUser())!.id,
          idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
          ...(input.generateTitle ? { generateTitle: true } : {}),
          environmentId: runtime.environmentId,
          harnessInstanceId: runtime.harnessInstanceId,
          modelSelection: input.modelSelection,
          title: input.title ?? "Fixture task",
        })
      ).thread.id;
    },
    queueMessage: send,
    async sendMessage(input) {
      const receipt = await send(input);
      const replacementRunId =
        input.onQueued && receipt.runId ? await input.onQueued(receipt.runId) : undefined;
      return runtime.waitForInput(
        receipt.messageId,
        AbortSignal.timeout(60_000),
        replacementRunId ?? undefined,
      );
    },
    restartHost: () => runtime.restartHost(),
    restartRunner: (mode, options) => runtime.restartRunner(mode, options),
    close: () => runtime.close(),
  };
}
