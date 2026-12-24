import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AnySchema, SchemaOutput } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolResultSchema,
  ErrorCode,
  ListToolsResultSchema,
  McpError,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  type ClientRequest,
  type JSONRPCMessage,
  type RequestId,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  createCredentialResponseRedactor,
  type CredentialResponseRedactor,
} from "@opensteer/access/host";
import {
  hiddenTarget,
  OpensteerError,
  refused,
  type DeviceId,
  type RunId,
  type RunnerId,
} from "@opensteer/core";
import {
  commandNotFoundMessage,
  withPersonalTransaction,
  type AuthoritySubject,
  type ExecutionAuthority,
  type DatabaseSchema,
  type PluginAdmission,
  type PluginServerFence,
  type PluginServerHandoff,
} from "@opensteer/database";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { IntegrationServerId } from "@opensteer/integration-core/ids";
import {
  localToolFilesKey,
  localToolReadKey,
  localToolTimeoutKey,
  type LocalMcpLaunch,
} from "@opensteer/integration-core/local-mcp";
import type { IntegrationToolCatalog } from "@opensteer/integration-core/models";
import { localToolMaterial } from "@opensteer/integration-core/tool-schemas";
import {
  PluginToolRefusalSchema,
  computerMcpLastOutputLabel,
  type AppRuntimeSpec,
  type HostIntegrationsMcpMessage,
  type LocalToolCallFiles,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { isDeepStrictEqual } from "node:util";
import { Readable, Transform } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import type { ToolCaller } from "../../agents/tool-caller.js";
import {
  ComputerMcpSessionError,
  type ComputerAppHub,
  type ComputerMcpSession,
} from "../../computer-apps/computer-app-hub.js";
import type { PluginChangeNotices } from "../../runtime/plugin-change-notices.js";
import { requestAppHttp, type PluginTunnel } from "../plugin-tunnel.js";
import type { ServerGeneration } from "./server-part.js";
import { ServerInput, serverCallTimeoutMs, serverInputTimeoutMs } from "./server-secrets.js";

const connectionTimeoutMs = 15_000;
/** A Mac app answers a call it was told to stop within 6 seconds; a little more for the way back. */
const stoppedAnswerMs = 8_000;
/** How long an app nobody calls keeps its session. The plugin stays on. */
const appIdleMs = 120_000;
const maximumToolResultBytes = 2 * 1_024 * 1_024;

type ToolCallHandoff = (send: () => Promise<void>, id: RequestId) => Promise<void>;

export class RunnerMcpTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  /** Why the computer ended the session, when it said. */
  closeError: ComputerMcpSessionError | null = null;
  handoffToolCall: ToolCallHandoff | undefined;
  readonly #hub: Pick<
    ComputerAppHub,
    "openMcpSession" | "withDeviceAdmission" | "withRunnerAdmission" | "requireAgentAccess"
  >;
  readonly #target: {
    readonly authorize: () => Promise<void>;
    readonly beforeHandoff?: (() => Promise<void>) | undefined;
    readonly owner: { readonly id: string; readonly runnerConnectionId: string } | undefined;
    readonly deviceId: DeviceId;
    readonly launch: LocalMcpLaunch;
    readonly runnerId: RunnerId;
    /** What its launch's secrets were given, which the computer starts it with. */
    readonly secrets: Readonly<Record<string, string>>;
    readonly serverId: IntegrationServerId;
  };
  readonly #redactor: CredentialResponseRedactor;
  /** Aborted by `close`, ending a session the computer is still starting. */
  readonly #abandoned = new AbortController();
  #closed = false;
  #closing: Promise<boolean> | undefined;
  #session: ComputerMcpSession | undefined;

  constructor(
    hub: Pick<
      ComputerAppHub,
      "openMcpSession" | "withDeviceAdmission" | "withRunnerAdmission" | "requireAgentAccess"
    >,
    target: {
      readonly authorize: () => Promise<void>;
      readonly beforeHandoff?: (() => Promise<void>) | undefined;
      readonly owner: { readonly id: string; readonly runnerConnectionId: string } | undefined;
      readonly deviceId: DeviceId;
      readonly launch: LocalMcpLaunch;
      readonly runnerId: RunnerId;
      readonly secrets: Readonly<Record<string, string>>;
      readonly serverId: IntegrationServerId;
    },
  ) {
    this.#hub = hub;
    this.#target = target;
    this.#redactor = createCredentialResponseRedactor(Object.values(target.secrets));
  }

  async start(): Promise<void> {
    const admitted = await this.#hub.withDeviceAdmission(this.#target.deviceId, async () => {
      this.#abandoned.signal.throwIfAborted();
      await this.#target.authorize();
      if (this.#target.launch.type !== "builtin")
        await this.#hub.requireAgentAccess(this.#target.runnerId, this.#target.launch.type);
      this.#abandoned.signal.throwIfAborted();
      return {
        opening: this.#hub.openMcpSession({
          launch: this.#target.launch,
          runnerId: this.#target.runnerId,
          secrets: this.#target.secrets,
          serverId: this.#target.serverId,
          beforeHandoff: this.#target.beforeHandoff,
          owner: this.#target.owner,
          onclose: (error) => {
            if (this.#closed) return;
            this.#closed = true;
            this.closeError = error && this.#withoutSecrets(error);
            if (this.closeError) this.onerror?.(this.closeError);
            this.onclose?.();
          },
          // The computer relays what the server wrote, which the SDK parses as
          // its own message shape.
          onmessage: (message) => this.onmessage?.(message as JSONRPCMessage),
          signal: this.#abandoned.signal,
        }),
      };
    });
    const session = await admitted.opening.catch((error: unknown) => {
      throw error instanceof ComputerMcpSessionError ? this.#withoutSecrets(error) : error;
    });
    // Closed just as the computer answered that it opened: the session ends
    // now rather than outliving the client that gave it up.
    if (this.#closed) {
      await session.close();
      throw new ComputerMcpSessionError("offline", "That MCP session was closed as it opened.");
    }
    this.#session = session;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.#session || this.#closed) {
      throw new ComputerMcpSessionError("offline", "That MCP session has ended.");
    }
    // The SDK can cancel a queued call and let the next caller take its turn
    // while this frame is still waiting for Runner admission.
    const call = "method" in message && "id" in message && message.method === "tools/call";
    const handoff = call ? this.handoffToolCall : undefined;
    // The SDK builds messages with fields left `undefined`, which JSON drops:
    // what the computer is sent is the JSON the message is.
    const transmit = async () => {
      const payload = JSON.parse(JSON.stringify(message)) as HostIntegrationsMcpMessage["message"];
      const send = async () => {
        if (!this.#session || this.#closed) {
          throw new ComputerMcpSessionError("offline", "That MCP session has ended.");
        }
        await this.#session.send(payload);
      };
      if (call && handoff) await handoff(send, message.id);
      else await send();
    };
    // Built-ins list metadata independently of Run tasks. Their call handoff takes device
    // admission itself, including the Runner turn, with the plugin's own access rule.
    if (this.#target.launch.type === "builtin") {
      if (call && !handoff) throw refused("forbidden", "Missing device tool authorization.");
      return transmit();
    }
    await this.#hub.withRunnerAdmission(this.#target.runnerId, async () => {
      await this.#hub.requireAgentAccess(this.#target.runnerId, this.#target.launch.type);
      await transmit();
    });
  }

  /**
   * Why the computer ended a session can quote what the server wrote, which
   * the Host stores as its status and tells agents: never with its secrets.
   */
  #withoutSecrets(error: ComputerMcpSessionError): ComputerMcpSessionError {
    let message = this.#redactor.redactText(error.message);
    // The computer cut the output just after its label, perhaps within a
    // secret: whatever that output starts with of one's end goes too.
    const label = message.indexOf(computerMcpLastOutputLabel);
    if (label >= 0) {
      const start = label + computerMcpLastOutputLabel.length;
      const output = message.slice(start);
      const cut = Math.max(
        0,
        ...Object.values(this.#target.secrets).map((secret) => splitSecretEnd(secret, output)),
      );
      if (cut > 0) message = `${message.slice(0, start)}…${output.slice(cut)}`;
    }
    return message === error.message ? error : new ComputerMcpSessionError(error.code, message);
  }

  async close(): Promise<void> {
    await this.confirmClosed();
  }

  // The SDK closes the transport itself on an initialize error. Discovery can
  // still await the outcome of that exact close, including an unconfirmed exit.
  confirmClosed(): Promise<boolean> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<boolean> {
    if (this.#closed)
      return this.closeError?.code !== "offline" && this.closeError?.code !== "outcome-unknown";
    this.#closed = true;
    this.#abandoned.abort();
    try {
      if (!this.#session) return false;
      await this.#session.close();
      return true;
    } catch {
      return false;
    } finally {
      this.onclose?.();
    }
  }
}

/** How much of `text`'s start is the end of `secret`. */
function splitSecretEnd(secret: string, text: string): number {
  for (let length = Math.min(secret.length, text.length); length > 0; length -= 1) {
    if (text.startsWith(secret.slice(-length))) return length;
  }
  return 0;
}

export function objectValue(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw refused("conflict", "MCP tool schema must be an object");
  }
  return value as Readonly<Record<string, unknown>>;
}

export function sanitizeToolResult<T>(
  result: T,
  responseRedactor: CredentialResponseRedactor | null,
): T {
  const serialized = JSON.stringify(result);
  if (serialized === undefined) throw refused("conflict", "Integration result is not serializable");
  if (Buffer.byteLength(serialized, "utf8") > maximumToolResultBytes) {
    throw refused("conflict", `Integration result exceeds ${maximumToolResultBytes} bytes`);
  }
  if (!responseRedactor) return result;
  // Secret numbers and booleans can be JSON scalars; preserve the MCP envelope.
  const redact = (value: unknown, protocol = false): unknown => {
    if (typeof value === "string") return responseRedactor.redactText(value);
    if (typeof value === "number" || typeof value === "boolean") {
      const text = String(value);
      const redacted = responseRedactor.redactText(text);
      return redacted === text ? value : redacted;
    }
    if (Array.isArray(value)) return value.map((entry) => redact(entry));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          protocol &&
          [
            "content",
            "structuredContent",
            "isError",
            "type",
            "text",
            "data",
            "mimeType",
            "_meta",
          ].includes(key)
            ? key
            : responseRedactor.redactText(key),
          protocol && (key === "type" || key === "isError")
            ? entry
            : protocol && key === "content" && Array.isArray(entry)
              ? entry.map((block) => redact(block, true))
              : redact(entry),
        ]),
      );
    return value;
  };
  return redact(JSON.parse(serialized), true) as T;
}

const mcpErrorAnswers = new WeakSet<McpError>();
const failedToolAnswers = new WeakSet<RequestOptions>();

/** Mark errors from the protocol request, before Client.callTool validates the tool output. */
export class ToolMcpClient extends Client {
  override async callTool(
    ...[params, resultSchema, options]: Parameters<Client["callTool"]>
  ): ReturnType<Client["callTool"]> {
    const callOptions = { ...options };
    try {
      return await super.callTool(params, resultSchema, callOptions);
    } catch (error) {
      if (error instanceof McpError && failedToolAnswers.has(callOptions))
        mcpErrorAnswers.add(error);
      throw error;
    }
  }

  override async request<T extends AnySchema>(
    request: ClientRequest,
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<SchemaOutput<T>> {
    try {
      const result = await super.request(request, resultSchema, options);
      if (
        request.method === "tools/call" &&
        options &&
        result !== null &&
        typeof result === "object" &&
        "isError" in result &&
        result.isError === true
      )
        failedToolAnswers.add(options);
      return result;
    } catch (error) {
      if (
        error instanceof McpError &&
        error.code !== ErrorCode.ConnectionClosed &&
        error.code !== ErrorCode.RequestTimeout &&
        !options?.signal?.aborted
      )
        mcpErrorAnswers.add(error);
      throw error;
    }
  }
}

export function answeredMcpError(error: unknown): error is McpError {
  return error instanceof McpError && mcpErrorAnswers.has(error);
}

export interface ServerToolCall {
  readonly server: ServerGeneration;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly caller?: Pick<ToolCaller, "run" | "elicit">;
  readonly signal?: AbortSignal;
  readonly subject: AuthoritySubject;
  readonly authorize: PluginAdmission;
  readonly recordOwnerHandoff?: PluginAdmission;
  readonly effect?: "read" | "write";
  /** How the files of a tool that moves them travel. */
  readonly files?: LocalToolCallFiles | undefined;
}

/** What opening an app's session needs of the call that opens it, or of the Home itself. */
export type AppOpening = Pick<ServerToolCall, "server" | "authorize" | "signal">;

export type ServerToolResult = Awaited<ReturnType<Client["callTool"]>>;

export type ServerAttempt = PluginServerHandoff & {
  readonly id: string;
  readonly connectionId?: string | null;
  readonly execution?: ExecutionAuthority;
};

interface ServerMcpOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly computer: Pick<
    ComputerAppHub,
    | "openMcpSession"
    | "stopMcpServer"
    | "withRunnerAdmission"
    | "withDeviceAdmission"
    | "requireAgentAccess"
    | "mcpServerFence"
  >;
  readonly tunnels: Pick<PluginTunnel, "connect">;
  readonly notices: Pick<PluginChangeNotices, "dataChanged">;
  readonly runtimeSpec: (server: ServerGeneration) => Promise<AppRuntimeSpec>;
  readonly secrets: (server: ServerGeneration) => Promise<Readonly<Record<string, string>>>;
  readonly deviceId: (runnerId: RunnerId) => Promise<DeviceId>;
  readonly beginHttpCall: (input: ServerToolCall) => Promise<ServerAttempt>;
  /** Admits the call that opens an app's session and writes that session's attempt. */
  readonly beginAppSession: (input: AppOpening) => Promise<ServerAttempt>;
  /** An app's session that did not open: it is stopped, and its attempt settled. */
  readonly appSessionFailed: (
    server: ServerGeneration,
    attempt: ServerAttempt,
    error: unknown,
  ) => Promise<void>;
  readonly appIdleMs?: number;
  /** An installation once an update under way is in; null when it is gone. */
  readonly settled: (
    server: ServerGeneration,
    signal: AbortSignal | undefined,
  ) => Promise<ServerGeneration | null>;
  /** The session's attempt still stands; read in `database` when a transaction holds one. */
  readonly validateHandoff: (
    attempt: ServerAttempt,
    database?: Kysely<DatabaseSchema>,
  ) => Promise<void>;
  readonly confirmStop: (attempt: ServerAttempt) => Promise<unknown>;
  readonly authorize: (database: Kysely<DatabaseSchema>, server: ServerGeneration) => Promise<void>;
  readonly ended: (
    server: ServerGeneration,
    attempt: ServerAttempt,
    evidence: boolean,
    error?: ComputerMcpSessionError | null,
  ) => Promise<void>;
}

interface Session {
  readonly attempt: ServerAttempt;
  readonly server: ServerGeneration;
  readonly ready: Promise<ToolMcpClient>;
  readonly signal: AbortSignal;
  readonly setHandoff: (handoff?: ToolCallHandoff) => void;
  readonly close: () => Promise<boolean>;
  readonly answered: () => void;
  readonly end: () => Promise<void>;
  readonly used: () => boolean;
  /** Keeps an app's session open while a call uses it; the last release starts its idle time. */
  readonly hold: () => () => void;
}

const keyFor = ({ installationId, runnerId, generation }: ServerGeneration) =>
  JSON.stringify([installationId, runnerId, generation]);

/** Each connection to an upstream MCP server uses the same client, catalogue and call path. */
export class ServerMcp {
  readonly #sessions = new Map<string, Session>();
  readonly #launches = new Map<string, Session>();
  readonly #opening = new Map<string, Promise<Session>>();
  readonly #inputs = new ServerInput();
  readonly #closing = new AbortController();

  readonly #options: ServerMcpOptions;

  constructor(options: ServerMcpOptions) {
    this.#options = options;
  }

  async catalogue(
    server: ServerGeneration,
    attempt: ServerAttempt,
    signal?: AbortSignal,
  ): Promise<IntegrationToolCatalog> {
    if (server.descriptor.kind === "start" && !server.descriptor.spec.mcpPath)
      return { tools: [], definitions: {} };
    const session = this.#open(server, attempt, signal);
    try {
      const catalog = await listTools(
        await session.ready,
        server.descriptor.kind === "start" ? 500 : 2_000,
        session.signal,
      );
      session.answered();
      return catalog;
    } finally {
      if (server.descriptor.kind === "start") await session.close();
      // Nobody called it yet: its idle time starts now.
      else session.hold()();
    }
  }

  /** Has the Mac download and check an app while the version there goes on answering. */
  async prepare(server: ServerGeneration): Promise<void> {
    const { computer, deviceId } = this.#options;
    const { descriptor, pluginId, runnerId } = server;
    if (descriptor.kind !== "app") return;
    const { opening } = await computer.withDeviceAdmission(await deviceId(runnerId), async () => {
      await computer.requireAgentAccess(runnerId, descriptor.launch.type);
      return {
        opening: computer.openMcpSession({
          launch: descriptor.launch,
          prepare: true,
          runnerId,
          secrets: {},
          serverId: (descriptor.transportId ?? pluginId) as IntegrationServerId,
          onclose: () => undefined,
          onmessage: () => undefined,
          signal: this.#closing.signal,
        }),
      };
    });
    await (await opening).close().catch(() => undefined);
  }

  /** Opens an app for the Home itself, unless a call has it open already. */
  async open(server: ServerGeneration): Promise<void> {
    await this.#appSession({ server, authorize: async () => {} }, this.#closing.signal);
  }

  /**
   * Ends an app's session that no call is using, so that the next one opens the app as it is now:
   * macOS gives a permission only to an app that starts after it was given.
   */
  async rest(server: ServerGeneration): Promise<void> {
    const session = this.#launches.get(keyFor(server));
    if (session && !session.used()) await session.end();
  }

  /** `rest` for every app: each opens again at its next call. */
  async restApps(): Promise<void> {
    await Promise.all(
      [...this.#launches.values()]
        .filter(({ server }) => server.descriptor.kind === "app")
        .map(({ server }) => this.rest(server)),
    );
  }

  async call(input: ServerToolCall): Promise<ServerToolResult> {
    try {
      return await this.#call(input);
    } catch (error) {
      // The Mac restarts an app given a permission, and an update puts another in its place.
      if (error instanceof AppSessionEnded) await error.session.end();
      else if (!(error instanceof AppUpdating)) throw error;
      return this.#call(await this.#asItIsNow(input), true);
    }
  }

  /** The same call for the app as it is now, where the tool is the one the call was made for. */
  async #asItIsNow(input: ServerToolCall): Promise<ServerToolCall> {
    const server = await this.#options.settled(input.server, input.signal);
    if (!server) throw hiddenTarget(commandNotFoundMessage, "not_found");
    const tool = ({ descriptor }: ServerGeneration) =>
      descriptor.kind === "app" && descriptor.tools.find(({ name }) => name === input.name);
    if (canonicalJson(tool(server) ?? null) !== canonicalJson(tool(input.server) ?? null))
      throw refused(
        "conflict",
        "This plugin was updated before the call ran, and this tool was removed or changed.",
        "Nothing was done. Search for tools again.",
      );
    return { ...input, server };
  }

  async #call(input: ServerToolCall, again = false): Promise<ServerToolResult> {
    const { server } = input;
    const http = server.descriptor.kind === "start";
    const app = server.descriptor.kind === "app" ? server.descriptor : undefined;
    const signal = input.signal ?? new AbortController().signal;
    const session = http
      ? this.#open(server, await this.#options.beginHttpCall(input), signal)
      : app
        ? await this.#appSession(input, signal)
        : this.#launches.get(keyFor(server));
    if (!session) {
      await withPersonalTransaction(this.#options.database, input.authorize);
      throw refused("conflict", "This plugin's server is stopped or offline.");
    }
    const letGo = session.hold();
    const writes = input.effect !== "read" || !!input.recordOwnerHandoff;
    let submitted = false;
    // Asked only where the call changed nothing. A file on its way between computers goes once.
    const repeatable = () =>
      !!app &&
      !again &&
      !signal.aborted &&
      !input.recordOwnerHandoff &&
      !(submitted && input.files && "transfers" in input.files);
    try {
      const client = await session.ready;
      const release = await this.#inputs.turn(client, signal);
      const active = this.#inputs.start(
        client,
        input.caller ?? { run: null },
        AbortSignal.any([signal, session.signal]),
      );
      let requestId: RequestId | undefined;
      const sendAtHandoff: ToolCallHandoff = async (send, id) => {
        requestId = id;
        let pending: Promise<void> | undefined;
        const submit = () => {
          active.signal.throwIfAborted();
          submitted = true;
          pending = send();
          void pending.catch(() => undefined);
        };
        await withPersonalTransaction(this.#options.database, async (tx) => {
          await input.authorize(tx);
          await this.#options.authorize(tx, server);
          // An HTTP server's call is checked here, on this transaction, not again as it is sent.
          if (http) await this.#options.validateHandoff(session.attempt, tx);
          active.signal.throwIfAborted();
          if (input.recordOwnerHandoff) await input.recordOwnerHandoff(tx);
          else submit();
        });
        if (input.recordOwnerHandoff) submit();
        await pending;
      };
      const ending = new AbortController();
      let waiting: ReturnType<typeof setTimeout> | undefined;
      // Only the app knows whether a call it was told to stop changed anything, so its answer is
      // waited for. Another server need not answer a cancelled call at all.
      const stopCall = () => {
        if (!app || !submitted || requestId === undefined)
          return ending.abort(active.signal.reason);
        void client
          .notification({ method: "notifications/cancelled", params: { requestId } })
          .catch(() => undefined);
        waiting = setTimeout(() => ending.abort(active.signal.reason), stoppedAnswerMs);
      };
      active.signal.addEventListener("abort", stopCall, { once: true });
      if (active.signal.aborted) stopCall();
      session.setHandoff(sendAtHandoff);
      try {
        const params = {
          name: input.name,
          arguments: { ...input.arguments },
          ...(http
            ? {}
            : {
                _meta: {
                  [localToolTimeoutKey]: serverCallTimeoutMs,
                  ...(app && !writes ? { [localToolReadKey]: true } : {}),
                  ...(input.files ? { [localToolFilesKey]: input.files } : {}),
                },
              }),
        };
        const options = {
          signal: ending.signal,
          timeout: serverInputTimeoutMs + stoppedAnswerMs,
          maxTotalTimeout: serverInputTimeoutMs + stoppedAnswerMs,
        };
        // The SDK's callTool holds even a refusal to the tool's output schema.
        const answer = app
          ? await client.request({ method: "tools/call", params }, CallToolResultSchema, options)
          : await client.callTool(params, undefined, options);
        if (!app) active.signal.throwIfAborted();
        session.answered();
        const refusal = app && appRefusal(answer)?.code;
        if (writes && refusal === "outcome-unknown") throw unconfirmed();
        if (refusal === "busy" && repeatable()) throw new AppSessionEnded(session);
        return sanitizeToolResult(answer, active.redactor());
      } finally {
        active.signal.removeEventListener("abort", stopCall);
        clearTimeout(waiting);
        session.setHandoff();
        try {
          await this.#inputs.finish(client, active);
        } finally {
          release();
        }
      }
    } catch (error) {
      if (error instanceof AppSessionEnded) throw error;
      if (answeredMcpError(error)) session.answered();
      if (submitted && !answeredMcpError(error) && writes)
        throw error instanceof OperationOutcomeUnknown ? error : unconfirmed();
      if (!answeredMcpError(error) && session.signal.aborted && repeatable())
        throw new AppSessionEnded(session);
      if (app && submitted && !signal.aborted && !answeredMcpError(error))
        throw refused("conflict", `${app.launch.name} did not answer. Try again.`);
      throw error;
    } finally {
      letGo();
      if (http) {
        const ended = await session.close();
        if (ended) await this.#options.confirmStop(session.attempt);
      }
    }
  }

  /**
   * The one session of an app's generation. The first admitted call opens it, under its own
   * authority; a call that comes meanwhile waits for it, and opens its own if that one failed.
   */
  async #appSession(input: AppOpening, signal: AbortSignal): Promise<Session> {
    const key = keyFor(input.server);
    for (;;) {
      signal.throwIfAborted();
      const opening = this.#opening.get(key);
      if (opening) {
        await unlessAborted(
          opening.catch(() => undefined),
          signal,
        );
        continue;
      }
      const open = this.#launches.get(key);
      if (open && !open.signal.aborted) return open;
      const work = this.#openApp(input, open).finally(() => this.#opening.delete(key));
      this.#opening.set(key, work);
      return unlessAborted(work, signal);
    }
  }

  async #openApp(input: AppOpening, closing: Session | undefined): Promise<Session> {
    await closing?.close();
    const { server } = input;
    const attempt = await this.#options.beginAppSession(input);
    // Whoever's call it was, the session is not theirs: their stop never ends it.
    const session = this.#open(server, attempt);
    try {
      await session.ready;
      // Nobody may be left waiting for it.
      session.hold()();
      return session;
    } catch (error) {
      await this.#options.appSessionFailed(server, attempt, error);
      const said =
        error instanceof ComputerMcpSessionError &&
        error.code !== "offline" &&
        error.code !== "outcome-unknown"
          ? error.message
          : `${server.descriptor.kind === "app" ? server.descriptor.launch.name : "The app"} did not open. Try again.`;
      throw error instanceof OpensteerError ? error : refused("conflict", said);
    }
  }

  async stop(server: ServerGeneration): Promise<boolean> {
    const sessions = [...this.#sessions.values()].filter(
      (session) => keyFor(session.server) === keyFor(server),
    );
    const results = await Promise.all(sessions.map((session) => session.close()));
    return results.every(Boolean);
  }

  async stopAttempt(attempt: ServerAttempt, fence: PluginServerFence = attempt): Promise<boolean> {
    const session = this.#sessions.get(attempt.id);
    const closing = session?.close();
    if (attempt.backend === "http-mcp") return closing ?? false;
    if (attempt.backend !== "mcp") return false;
    try {
      await this.#options.computer.withRunnerAdmission(attempt.runnerId, () =>
        this.#options.computer.stopMcpServer(
          attempt.runnerId,
          (attempt.transportResourceId ?? attempt.resourceId) as IntegrationServerId,
          { ...fence, id: attempt.id },
        ),
      );
      await closing;
      return true;
    } catch {
      return false;
    }
  }

  endRun(runId: RunId, generation?: number) {
    this.#inputs.endRun(runId, generation);
  }

  async close() {
    this.#closing.abort();
    await Promise.allSettled([...this.#sessions.values()].map((session) => session.close()));
    await this.#inputs.close();
  }

  #open(server: ServerGeneration, attempt: ServerAttempt, signal?: AbortSignal): Session {
    if (this.#closing.signal.aborted)
      throw refused("conflict", "The plugin server service is shutting down.");
    const persistent = server.descriptor.kind !== "start";
    const key = keyFor(server);
    const existing = persistent && this.#launches.get(key);
    if (existing) return existing;
    const cancel = new AbortController();
    const life = cancel.signal;
    const setup = AbortSignal.any([life, ...(signal ? [signal] : [])]);
    const client = new ToolMcpClient(
      { name: "opensteer-plugin-server", version: "1" },
      persistent ? { capabilities: { elicitation: { form: {} } } } : {},
    );
    let wire: RunnerMcpTransport | HttpMcpTransport | undefined;
    let ending: Promise<boolean> | undefined;
    const idleMs = this.#options.appIdleMs ?? appIdleMs;
    let uses = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let settling: Promise<void> | undefined;
    const settle = (error?: ComputerMcpSessionError | null) =>
      (settling ??= session
        .close()
        .then((evidence) => this.#options.ended(server, attempt, evidence, error))
        .catch((error: unknown) =>
          console.warn("Could not settle a plugin server session", error),
        ));
    const notice = () => this.#options.notices.dataChanged(server.owner, server.pluginId);
    // Install the handlers before initialize. The session already serves a catalogue or a call.
    client.setNotificationHandler(ToolListChangedNotificationSchema, notice);
    client.setNotificationHandler(ResourceListChangedNotificationSchema, notice);
    const forget = () => {
      if (this.#sessions.get(attempt.id) === session) this.#sessions.delete(attempt.id);
      if (this.#launches.get(key) === session) this.#launches.delete(key);
    };
    const session: Session = {
      server,
      attempt,
      signal: life,
      ready: (async () => {
        const check = () => this.#options.validateHandoff(attempt);
        const { descriptor } = server;
        const secrets = await this.#options.secrets(server);
        // Only a session that declared it takes the server's questions: the client refuses the
        // handler without the capability.
        if (persistent) this.#inputs.register(client, Object.values(secrets));
        if (descriptor.kind === "start") {
          if (!descriptor.spec.mcpPath) throw hiddenTarget(commandNotFoundMessage, "not_found");
          const spec = await this.#options.runtimeSpec(server);
          wire = new HttpMcpTransport(
            this.#options.tunnels,
            spec,
            descriptor.spec.mcpPath,
            attempt,
            life,
            check,
          );
        } else {
          const deviceId = await this.#options.deviceId(server.runnerId);
          wire = new RunnerMcpTransport(this.#options.computer, {
            deviceId,
            runnerId: server.runnerId,
            serverId: (attempt.transportResourceId ?? server.pluginId) as IntegrationServerId,
            launch: descriptor.launch,
            secrets,
            owner: attempt,
            authorize: check,
            beforeHandoff: check,
          });
        }
        await check();
        setup.throwIfAborted();
        const abandon = () => void session.close().catch(() => undefined);
        setup.addEventListener("abort", abandon, { once: true });
        try {
          await client.connect(wire as unknown as Transport, {
            signal: setup,
            timeout: connectionTimeoutMs,
            maxTotalTimeout: connectionTimeoutMs,
          });
          setup.throwIfAborted();
          if (wire instanceof HttpMcpTransport) wire.answered();
          if (descriptor.kind === "app") await requireDocumentTools(client, descriptor, setup);
          return client;
        } finally {
          setup.removeEventListener("abort", abandon);
        }
      })(),
      setHandoff(handoff) {
        if (wire) wire.handoffToolCall = handoff;
      },
      answered() {
        if (wire instanceof HttpMcpTransport) wire.answered();
      },
      end: async () => {
        // Settled, its attempt no longer stands in the way of the next session.
        if (ending && !settling) await ending;
        else await settle();
      },
      used: () => uses > 0,
      hold() {
        if (server.descriptor.kind !== "app") return () => undefined;
        uses += 1;
        clearTimeout(idle);
        return () => {
          uses -= 1;
          if (uses || life.aborted) return;
          idle = setTimeout(() => void settle(), idleMs);
          idle.unref();
        };
      },
      close: () => {
        ending ??= (async () => {
          clearTimeout(idle);
          cancel.abort();
          const ended = (await wire?.confirmClosed()) ?? true;
          await client.close().catch(() => undefined);
          forget();
          return ended;
        })();
        return ending;
      },
    };
    this.#sessions.set(attempt.id, session);
    if (persistent) this.#launches.set(key, session);
    client.onclose = () => {
      if (ending || !(wire instanceof RunnerMcpTransport)) return;
      void settle(wire.closeError);
    };
    void session.ready.catch(() => session.close()).catch(() => undefined);
    return session;
  }
}

async function listTools(
  client: Client,
  limit: number,
  signal: AbortSignal,
): Promise<IntegrationToolCatalog> {
  if (!client.getServerCapabilities()?.tools) return { tools: [], definitions: {} };
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  const deadline = Date.now() + (limit === 500 ? connectionTimeoutMs : 4 * connectionTimeoutMs);
  let cursor: string | undefined;
  do {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || cursors.size >= 100)
      throw refused("conflict", "The MCP server did not finish listing its tools.");
    const page = await client.listTools(cursor === undefined ? undefined : { cursor }, {
      signal,
      maxTotalTimeout: remaining,
      timeout: Math.min(connectionTimeoutMs, remaining),
    });
    for (const tool of page.tools) {
      if (!tool.name || tool.name.length > 200 || tools.has(tool.name) || tools.size >= limit)
        throw refused(
          "conflict",
          `The server must declare at most ${limit} distinct MCP tool names.`,
        );
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (cursors.has(cursor))
        throw refused("conflict", "The MCP server listed the same page twice.");
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return { definitions: {}, tools: localToolMaterial([...tools.values()]) };
}

type AppDescriptor = Extract<ServerGeneration["descriptor"], { kind: "app" }>;

/**
 * The app must be the one its document describes: its rules were set against those tools. A newer one
 * may be in its place, which another Home on that Mac uses (`PluginApps`). It serves this Home too
 * while it has each of these tools as it was; what else it can do is no tool here. An earlier one
 * never does: what was mended since is open in it.
 */
async function requireDocumentTools(
  client: Client,
  { launch, tools }: AppDescriptor,
  signal: AbortSignal,
) {
  const material = (catalog: IntegrationToolCatalog) =>
    catalog.tools
      .map(({ id: _id, ...tool }) => tool)
      .sort((left, right) => left.name.localeCompare(right.name));
  const running = client.getServerVersion()?.version ?? "";
  if (!/^\d+$/u.test(running) || Number(running) < launch.build)
    throw new ComputerMcpSessionError(
      "failed",
      `The ${launch.name} that answered on this Mac is not the version this plugin installed. Try again shortly.`,
    );
  const document = { tools: localToolMaterial(ListToolsResultSchema.parse({ tools }).tools) };
  const asked = material({ ...document, definitions: {} });
  const offered = material(await listTools(client, 500, signal));
  const own = Number(running) === launch.build;
  if (own && !isDeepStrictEqual(offered, asked)) throw new AppMismatch(launch.name);
  if (!own && !asked.every((tool) => offered.some((other) => isDeepStrictEqual(other, tool))))
    throw new AppOutdated(launch.name);
}

/** Another Home's newer app is on that Mac, and does not do what this version of it did. */
export class AppOutdated extends ComputerMcpSessionError {
  constructor(name: string) {
    super(
      "failed",
      `Another Opensteer on this Mac uses a newer version of ${name}. It works here again once this plugin is updated too, which happens by itself.`,
    );
  }
}

/** The app offers other tools than the version it is of. */
export class AppMismatch extends ComputerMcpSessionError {
  constructor(name: string) {
    super(
      "failed",
      `${name} is not the app this plugin installed. Remove the plugin and install it again to repair it.`,
    );
  }
}

/** Why a Mac app refused or stopped a call, in its own words. */
export function appRefusal(answer: ServerToolResult) {
  return PluginToolRefusalSchema.safeParse(answer).data?.structuredContent.error;
}

/**
 * An app's session ended, or is about to, under a call that changed nothing: one not sent yet, one
 * the app turned away because it is restarting, or a read. It may be sent once more.
 */
class AppSessionEnded extends Error {
  readonly session: Session;
  constructor(session: Session) {
    super("The app's session ended.");
    this.session = session;
  }
}

/** A new version of the app is taking over on that Mac right now; the call was not sent. */
export class AppUpdating extends OpensteerError {
  constructor() {
    super({
      code: "conflict",
      message: "This plugin is being updated. Try again shortly.",
    });
  }
}

const unconfirmed = () =>
  new OperationOutcomeUnknown(
    "The server did not confirm the tool call. Check its outcome before repeating it.",
  );

/** The caller stops waiting; the work goes on for whoever else waits for it. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  void work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** The HTTP SDK speaks only to the declared endpoint, along the fenced plugin tunnel. */
class HttpMcpTransport extends StreamableHTTPClientTransport {
  handoffToolCall: ToolCallHandoff | undefined;
  readonly #status: { sent: boolean; settled: boolean; deleted?: number };
  readonly #check: () => Promise<void>;
  #ending: Promise<boolean> | undefined;

  constructor(
    tunnel: Pick<PluginTunnel, "connect">,
    spec: AppRuntimeSpec,
    path: string,
    attempt: ServerAttempt,
    signal: AbortSignal,
    check: () => Promise<void>,
  ) {
    const url = new URL(path, "http://app.invalid");
    const status: { sent: boolean; settled: boolean; deleted?: number } = {
      sent: false,
      settled: true,
    };
    super(url, {
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const ending = request.method === "DELETE";
        if (request.url !== url.href || !["GET", "POST", "DELETE"].includes(request.method))
          throw new Error("The MCP server must use its declared endpoint");
        const lifetime = AbortSignal.any([
          request.signal,
          ...(ending ? [AbortSignal.timeout(3_000)] : [signal]),
        ]);
        // A POST is checked as its message is sent (`send`); the stream it opens, here.
        if (request.method === "GET") await check();
        lifetime.throwIfAborted();
        status.sent = true;
        const reply = await requestAppHttp({
          connect: (signal) =>
            tunnel.connect(spec, signal, attempt.runnerConnectionId as AppRuntimeSpecConnectionId),
          method: request.method,
          path,
          prefix: "",
          headers: Object.fromEntries(request.headers),
          ...(request.body
            ? { body: Readable.fromWeb(request.body as ReadableStream<Uint8Array>) }
            : {}),
          signal: lifetime,
        });
        if (ending) status.deleted = reply.status;
        if (reply.status >= 300 && reply.status < 400) {
          reply.body.destroy();
          throw new Error("The MCP endpoint redirected the request");
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(reply.headers))
          for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
        if (reply.status === 204 || reply.status === 205) {
          reply.body.resume();
          return new Response(null, { status: reply.status, headers });
        }
        let bytes = 0;
        const cap = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > 1024 * 1024) callback(new Error("The MCP response exceeded 1 MiB"));
            else callback(null, chunk);
          },
        });
        reply.body.once("error", (error) => cap.destroy(error));
        cap.once("close", () => reply.body.destroy());
        return new Response(
          Readable.toWeb(reply.body.pipe(cap)) as globalThis.ReadableStream<Uint8Array>,
          {
            status: reply.status,
            headers,
          },
        );
      },
    });
    this.#status = status;
    this.#check = check;
  }

  override async send(
    ...[message, options]: Parameters<StreamableHTTPClientTransport["send"]>
  ): Promise<void> {
    if (!Array.isArray(message) && "method" in message && "id" in message) {
      this.#status.settled = false;
      // The handoff checks a tool call in its own transaction before it leaves.
      if (message.method === "tools/call" && this.handoffToolCall)
        return this.handoffToolCall(() => super.send(message, options), message.id);
    }
    await this.#check();
    return super.send(message, options);
  }

  answered() {
    this.#status.settled = true;
  }

  override async close(): Promise<void> {
    await this.confirmClosed();
  }

  confirmClosed(): Promise<boolean> {
    this.#ending ??= (async () => {
      const status = this.#status;
      const settled = status.settled || !status.sent;
      try {
        if (!this.sessionId) return settled;
        await this.terminateSession().catch(() => undefined);
        const deleted = status.deleted;
        return (
          deleted !== undefined &&
          ((deleted >= 200 && deleted < 300) || (settled && (deleted === 404 || deleted === 405)))
        );
      } finally {
        await super.close();
      }
    })();
    return this.#ending;
  }
}

type AppRuntimeSpecConnectionId = NonNullable<Parameters<PluginTunnel["connect"]>[2]>;
