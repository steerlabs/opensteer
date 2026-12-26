import { isNodeError } from "@opensteer/shared/nodeError";
import { assertPluginDataId, removePluginData } from "@opensteer/shared/privateFiles";
import { mergeEnvironment, selectEnvironment } from "@opensteer/shared/userEnvironment";
import { mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchPluginPackage, readComputerPluginPackage } from "../skills/plugin-cache.js";
import { packageRegisteredServer, type LocalServerPackageServer } from "@opensteer/agent-plugins";
import { spawnSupervised, type SupervisedProcess } from "@opensteer/harness";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { isLoopbackHostname } from "@opensteer/core";
import { MacAppBundleIdSchema, type LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";
import {
  computerAppFrameFits,
  computerAppMaxTimeoutMs,
  computerMcpLastOutputLabel,
  computerMcpMaxSessions,
  type HostIntegrationsMcpClose,
  type HostIntegrationsMcpMessage,
  type HostIntegrationsMcpOpen,
  type McpSessionCloseCode,
  type RunnerIntegrationsMcpClosed,
  type RunnerIntegrationsMcpMessage,
  type RunnerIntegrationsMcpOpened,
} from "@opensteer/protocol";
import type { HostTransport } from "@opensteer/runner-client";

import { macPluginAppFilesFolder } from "@opensteer/shared/macPluginApps";
import type { PluginFileFolders, RunFiles } from "../attachments/run-files.js";
import { MacAppTransport } from "./mac-app-transport.js";
import type { PluginAppBridge } from "./plugin-app-session.js";
import { PluginCallTransport } from "./plugin-call-transport.js";

export type LocalMcpFrame =
  | { readonly type: "runner.integrations.plugin-data.removed"; readonly pluginId: string }
  | Pick<RunnerIntegrationsMcpOpened, "sessionId" | "type">
  | Pick<RunnerIntegrationsMcpMessage, "message" | "sessionId" | "type">
  | Pick<RunnerIntegrationsMcpClosed, "confirmed" | "error" | "sessionId" | "type">;

/** How much of a program's stderr is kept, to say why it stopped. */
const stderrTailBytes = 4_096;
/** How long a program has to stop before everything it started is killed. */
const terminationGraceMs = 2_000;
/**
 * The most a session holds of what it was sent and its server has not taken
 * yet, or of what its server wrote and has not finished; past it, the
 * session ends rather than this computer holding more.
 */
const maxBufferedBytes = 16 * 1_024 * 1_024;
const capacitySentence =
  "Already running as many MCP server sessions as it can; try again when one ends.";
const tooLargeSentence =
  "The MCP server sent a message larger than its stream carries, so its session ended.";
const notReadingSentence = "The MCP server stopped taking what it was sent, so its session ended.";

interface Session {
  /** Whose session it is: a plugin's ID, or the bundle identifier of one that is a Mac app. */
  readonly pluginId: string | undefined;
  /** Its server is an app of its own, which this Runner neither started nor ends. */
  readonly app: boolean;
  /** Removes the private copy of its package this session runs from. */
  readonly releasePackage?: (() => Promise<void>) | undefined;
  closing: boolean;
  error: Error | undefined;
  readonly transport: Transport & { readonly stderrTail?: string };
  /** Bytes sent to the server that it has not taken yet. */
  unsent: number;
}

/** The plugins on this Mac that are apps of their own, which its desktop puts in place and removes. */
export interface MacPluginApps {
  readonly bridge: PluginAppBridge;
  /** This person's, unless a test keeps to one of its own. */
  readonly homeDirectory?: string | undefined;
  /** Quits a plugin's app and deletes what it kept here. */
  remove(bundleId: string): Promise<void>;
}

interface Opening {
  readonly pluginId: string | undefined;
  cancelled: boolean;
  done: Promise<void>;
}

/**
 * The MCP servers this computer runs for its Deployment.
 *
 * The Host is each server's MCP client; this carries the JSON-RPC messages of
 * one session to and from the program it started — or the server on its own
 * loopback, or a signed app of its own on a Mac — reading only what a call's
 * `_meta` asks of this computer (`plugin-call-transport.ts`).
 * The authenticated Host admits the launch.
 * The executor checks that a packaged launch matches the package it runs.
 */
export class LocalMcpServers {
  readonly #stateDirectory: string | undefined;
  /** Where a program is given copies of the files it is sent. */
  readonly #filesDirectory: string;
  readonly #hostTransport: HostTransport | undefined;
  readonly #sessions = new Map<string, Session>();
  readonly #opening = new Map<string, Opening>();
  readonly #closing = new Map<string, { session: Session; done: Promise<void> }>();
  /** Each plugin's last removal. What opens for it next waits, so nothing new is deleted with it. */
  readonly #removals = new Map<string, Promise<void>>();
  /** Bumped by every attach and detach; work begun under another one stops. */
  #generation = 0;
  #send: ((frame: LocalMcpFrame) => Promise<void>) | undefined;
  readonly #macApps: MacPluginApps | undefined;
  #files: RunFiles | undefined;
  #attachedHostTransport: HostTransport | undefined;

  constructor(
    options: {
      readonly stateDirectory?: string;
      readonly filesDirectory?: string;
      readonly hostTransport?: HostTransport;
      /** Present on a Mac beside its Opensteer app. */
      readonly macApps?: MacPluginApps;
    } = {},
  ) {
    this.#macApps = options.macApps;
    this.#stateDirectory = options.stateDirectory;
    this.#filesDirectory =
      options.filesDirectory ?? path.join(tmpdir(), `opensteer-files-${process.pid}`);
    this.#hostTransport = options.hostTransport;
  }
  attach(
    send: (frame: LocalMcpFrame) => Promise<void>,
    hostTransport?: HostTransport,
    files?: RunFiles,
  ): void {
    this.detach();
    this.#files = files;
    this.#send = send;
    this.#attachedHostTransport = hostTransport;
  }

  /** The stream ended: every session ends with it, and every program it started. */
  detach(): void {
    this.#generation += 1;
    this.#send = undefined;
    this.#attachedHostTransport = undefined;
    for (const [sessionId, session] of this.#sessions) {
      this.#sessions.delete(sessionId);
      session.closing = true;
      void this.#closeSession(sessionId, session).catch(() => undefined);
    }
  }

  async open(frame: HostIntegrationsMcpOpen): Promise<void> {
    const { sessionId } = frame;
    if (
      this.#sessions.has(sessionId) ||
      this.#opening.has(sessionId) ||
      this.#closing.has(sessionId)
    )
      return;
    if (this.#sessions.size + this.#opening.size + this.#closing.size >= computerMcpMaxSessions) {
      await this.#closed(sessionId, "failed", capacitySentence);
      return;
    }
    const opening = {
      pluginId: frame.launch.type === "mac-app" ? frame.launch.bundleId : frame.launch.pluginId,
      cancelled: false,
      done: Promise.resolve(),
    };
    this.#opening.set(sessionId, opening);
    opening.done = this.#open(frame, opening);
    try {
      await opening.done;
    } finally {
      this.#opening.delete(sessionId);
    }
  }

  async #open(frame: HostIntegrationsMcpOpen, opening: Opening) {
    const generation = this.#generation;
    const cancelled = () => opening.cancelled || generation !== this.#generation;
    if (opening.pluginId) await this.#removals.get(opening.pluginId);
    if (cancelled()) return;
    let releasePackage: (() => Promise<void>) | undefined;
    // A plugin that comes with the device is an iPhone's.
    if (frame.launch.type === "builtin" || (frame.launch.type === "mac-app" && !this.#macApps)) {
      await this.#closed(frame.sessionId, "unapproved", "No such plugin is available.");
      return;
    }
    if (frame.launch.type === "mac-app") {
      const { bundleId } = frame.launch;
      const { bridge, homeDirectory } = this.#macApps!;
      const files = macPluginAppFilesFolder(bundleId, homeDirectory);
      await this.#run(
        frame.sessionId,
        new MacAppTransport(bridge, frame.launch, frame.prepare),
        generation,
        bundleId,
        undefined,
        { given: files, taken: files },
      );
      return;
    }
    let launch: ProgramLaunch = frame.launch;
    let data: string | null = null;
    if (launch.packageDigest) {
      try {
        if (!this.#stateDirectory || !launch.pluginId)
          throw new Error("Plugin cache is unavailable");
        const hostTransport = this.#hostTransport ?? this.#attachedHostTransport;
        const packageDigest = launch.packageDigest;
        const copy = await launchPluginPackage({
          stateDirectory: this.#stateDirectory,
          digest: packageDigest,
          fetchSnapshot: () =>
            readComputerPluginPackage(hostTransport, packageDigest, frame.packageSource),
        });
        releasePackage = copy.remove;
        if (cancelled()) {
          await releasePackage();
          return;
        }
        data = path.join(this.#stateDirectory, "plugin-data", launch.pluginId);
        await mkdir(data, { recursive: true, mode: 0o700 });
        const root = await realpath(copy.root);
        launch = resolvePluginLaunch(launch, root, data);
        // What runs is what the verified package registers, however it was sent.
        requireRegisteredLaunch(launch, await packageRegisteredServer(root, data));
      } catch (error) {
        await releasePackage?.();
        if (cancelled()) return;
        await this.#closed(
          frame.sessionId,
          "failed",
          error instanceof Error ? error.message : "Plugin package unavailable",
        );
        return;
      }
    }
    if (cancelled()) {
      await releasePackage?.();
      return;
    }
    await this.#run(
      frame.sessionId,
      launchTransport(launch),
      generation,
      frame.launch.pluginId,
      releasePackage,
      { given: this.#filesDirectory, taken: data },
    );
  }

  /** Starts one session over its transport and says it opened. */
  async #run(
    sessionId: string,
    server: Session["transport"],
    generation: number,
    pluginId: string | undefined,
    releasePackage: (() => Promise<void>) | undefined,
    folders: PluginFileFolders,
  ): Promise<void> {
    const transport = new PluginCallTransport(server, { files: this.#files, folders });
    const session: Session = {
      app: server instanceof MacAppTransport,
      pluginId,
      releasePackage,
      closing: false,
      error: undefined,
      transport,
      unsent: 0,
    };
    this.#sessions.set(sessionId, session);
    transport.onmessage = (message: JSONRPCMessage) => this.#relay(sessionId, session, message);
    transport.onerror = (error) => {
      session.error ??= error;
      // Framing and transport failures end the session. Merely remembering
      // them leaves the Host awaiting an answer from a broken, live process.
      void this.#end(sessionId, session, "failed", stoppedSentence(session)).catch(() => undefined);
    };
    transport.onclose = () => {
      if (this.#sessions.get(sessionId) !== session) return;
      this.#sessions.delete(sessionId);
      if (session.closing) return;
      // The program exited on its own; anything it started goes with it.
      session.closing = true;
      void this.#reportExit(sessionId, session, generation, "failed", stoppedSentence(session));
    };
    try {
      await transport.start();
    } catch (error) {
      session.error ??= error instanceof Error ? error : new Error(String(error));
      await this.#end(sessionId, session, "failed", stoppedSentence(session));
      return;
    }
    if (generation !== this.#generation || session.closing) {
      await transport.close().catch(() => undefined);
      return;
    }
    await this.#emit({ sessionId, type: "runner.integrations.mcp.opened" });
  }

  /**
   * Hands the server one message and returns: the stream's frames are
   * handled one at a time, so waiting for a slow server to read would hold up
   * every other app on this computer. A message it cannot take ends the session.
   */
  message(frame: HostIntegrationsMcpMessage): void {
    const session = this.#sessions.get(frame.sessionId);
    if (!session) return;
    const bytes = Buffer.byteLength(JSON.stringify(frame.message));
    if (session.unsent + bytes > maxBufferedBytes) {
      void this.#end(frame.sessionId, session, "failed", notReadingSentence).catch(() => undefined);
      return;
    }
    session.unsent += bytes;
    session.transport.send(frame.message as JSONRPCMessage).then(
      () => {
        session.unsent -= bytes;
      },
      (error: unknown) => {
        session.error ??= error instanceof Error ? error : new Error(String(error));
        void this.#end(frame.sessionId, session, "failed", stoppedSentence(session)).catch(
          () => undefined,
        );
      },
    );
  }

  async close(frame: Pick<HostIntegrationsMcpClose, "sessionId">): Promise<void> {
    const opening = this.#opening.get(frame.sessionId);
    if (opening) opening.cancelled = true;
    const session = this.#sessions.get(frame.sessionId);
    if (!session) return this.#closing.get(frame.sessionId)?.done ?? opening?.done;
    this.#sessions.delete(frame.sessionId);
    session.closing = true;
    await this.#closeSession(frame.sessionId, session);
  }

  removePluginData(pluginId: string): Promise<void> {
    const removal = this.#removePluginData(pluginId, this.#removals.get(pluginId));
    const ended = removal
      .catch(() => undefined)
      .then(() => {
        if (this.#removals.get(pluginId) === ended) this.#removals.delete(pluginId);
      });
    this.#removals.set(pluginId, ended);
    return removal;
  }

  async #removePluginData(pluginId: string, previous: Promise<void> | undefined): Promise<void> {
    const app = MacAppBundleIdSchema.safeParse(pluginId).success;
    // Only this Mac's Opensteer app removes one. Unconfirmed, it is asked for again as this computer
    // next connects, which is how it comes back with that app beside it.
    if (app && !this.#macApps) return;
    if (!app) {
      if (!this.#stateDirectory) throw new Error("Plugin data is unavailable");
      assertPluginDataId(pluginId);
    }
    const open = new Map<string, Opening | Session>([...this.#opening, ...this.#sessions]);
    const ending = [...open]
      .filter(([, session]) => session.pluginId === pluginId)
      .map(([sessionId]) => this.close({ sessionId }));
    ending.push(
      ...[...this.#closing.values()]
        .filter(({ session }) => session.pluginId === pluginId)
        .map(({ done }) => done),
    );
    const ended = await Promise.allSettled(ending);
    await previous;
    // An app finishes what is under way before it goes, whatever its sessions said.
    if (!app) for (const each of ended) if (each.status === "rejected") throw each.reason;
    if (app) await this.#macApps!.remove(pluginId);
    else {
      const stateDirectory = await realpath(this.#stateDirectory!).catch((error: unknown) => {
        if (!isNodeError(error) || error.code !== "ENOENT") throw error;
      });
      if (stateDirectory)
        await removePluginData(path.join(stateDirectory, "plugin-data"), pluginId);
    }
    await this.#emit({ type: "runner.integrations.plugin-data.removed", pluginId });
  }

  #closeSession(sessionId: string, session: Session): Promise<void> {
    const pending = this.#closing.get(sessionId);
    if (pending) return pending.done;
    const closing = (async () => {
      try {
        await session.transport.close();
        await session.releasePackage?.();
        this.#closing.delete(sessionId);
      } catch (error) {
        // An app's calls are over by their deadline; a program that will not end stays counted.
        if (session.app)
          setTimeout(() => this.#closing.delete(sessionId), computerAppMaxTimeoutMs).unref();
        throw new Error("The MCP session did not confirm it closed.", { cause: error });
      }
    })();
    this.#closing.set(sessionId, { session, done: closing });
    return closing;
  }

  #relay(sessionId: string, session: Session, message: JSONRPCMessage): void {
    if (session.closing) return;
    const frame: LocalMcpFrame = {
      // The SDK hands over what it parsed from the server's JSON, typed as
      // its own message shape; on the wire it is that JSON again.
      message: message as RunnerIntegrationsMcpMessage["message"],
      sessionId,
      type: "runner.integrations.mcp.message",
    };
    // The fence the stream adds is a few hundred bytes; this leaves room for it.
    if (!computerAppFrameFits({ ...frame, fence: "x".repeat(1_024) })) {
      void this.#end(sessionId, session, "too-large", tooLargeSentence).catch(() => undefined);
      return;
    }
    void this.#emit(frame);
  }

  async #end(
    sessionId: string,
    session: Session,
    code: McpSessionCloseCode,
    message: string | null,
  ): Promise<void> {
    if (this.#sessions.get(sessionId) !== session) return;
    this.#sessions.delete(sessionId);
    session.closing = true;
    const generation = this.#generation;
    await this.#reportExit(sessionId, session, generation, code, message);
  }

  async #reportExit(
    sessionId: string,
    session: Session,
    generation: number,
    code: McpSessionCloseCode,
    message: string | null,
  ) {
    const confirmed = await this.#closeSession(sessionId, session).then(
      () => true,
      () => false,
    );
    if (generation === this.#generation) await this.#closed(sessionId, code, message, confirmed);
  }

  /** `message` is why it failed, or null for an app that ended with nothing under way. */
  async #closed(
    sessionId: string,
    code: McpSessionCloseCode,
    message: string | null,
    confirmed = true,
  ): Promise<void> {
    await this.#emit({
      confirmed,
      error: message === null ? null : { code, message: message.slice(0, 4_096) },
      sessionId,
      type: "runner.integrations.mcp.closed",
    });
  }

  async #emit(frame: LocalMcpFrame): Promise<void> {
    await this.#send?.(frame).catch(() => undefined);
  }
}

/** A launch this computer starts or reaches itself, as against an app its desktop does. */
type ProgramLaunch = Exclude<LocalMcpLaunch, { readonly type: "builtin" | "mac-app" }>;

export function resolvePluginLaunch(
  launch: ProgramLaunch,
  root: string,
  data: string,
): ProgramLaunch {
  if (launch.type !== "stdio") return launch;
  const expand = (value: string) =>
    value.replaceAll("${PLUGIN_ROOT}", root).replaceAll("${PLUGIN_DATA}", data);
  return {
    ...launch,
    command: expand(launch.command),
    cwd: expand(launch.cwd),
    args: launch.args.map(expand),
    env: {
      ...Object.fromEntries(Object.entries(launch.env).map(([k, v]) => [k, expand(v)])),
      PLUGIN_ROOT: root,
      PLUGIN_DATA: data,
    },
  };
}

/**
 * Refuses a launch unless it is the one its package registers: the same program, arguments,
 * folder and environment, or the same loopback address. The owner's secret values may fill only
 * the environment slots the registration declares.
 */
export function requireRegisteredLaunch(
  launch: ProgramLaunch,
  registered: LocalServerPackageServer,
): void {
  const matches = (() => {
    if (launch.type !== "stdio" || registered.type !== "stdio")
      return (
        launch.type === "streamable-http" &&
        registered.type === "streamable-http" &&
        launch.url === registered.url &&
        Object.keys(launch.headers).length === 0
      );
    const slots = new Set((registered.secrets ?? []).map(({ name }) => name));
    return (
      launch.command === registered.command &&
      launch.cwd === registered.cwd &&
      launch.args.length === registered.args.length &&
      launch.args.every((arg, index) => arg === registered.args[index]) &&
      Object.entries(registered.env).every(([name, value]) => launch.env[name] === value) &&
      Object.keys(launch.env).every(
        (name) => Object.hasOwn(registered.env, name) || slots.has(name),
      )
    );
  })();
  if (!matches) throw new Error("This launch is not the one its package registers.");
}

function launchTransport(launch: ProgramLaunch): Session["transport"] {
  if (launch.type === "stdio") return new ProgramTransport(launch);
  const url = new URL(launch.url);
  // The schema holds this already; a launch that reaches past this computer
  // is not one it runs, whatever parsed it.
  if (!isLoopbackHostname(url.hostname)) throw new Error("A local MCP server listens on loopback");
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { ...launch.headers } },
  }) as unknown as Transport;
}

/**
 * A local program's environment: the SDK's safe defaults and the Windows
 * baseline, under the person's approved variables. On Windows an approved
 * `Path` replaces `PATH` rather than standing beside it.
 */
export function localMcpEnvironment(
  approved: Readonly<Record<string, string>>,
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const defaults = mergeEnvironment(
    getDefaultEnvironment(),
    selectEnvironment(source, [], platform),
    platform,
  );
  return mergeEnvironment(defaults, approved, platform);
}

/**
 * A program's MCP session over its standard input and output, under the
 * process supervisor. A program is often a launcher — `npx`, `uvx`, a shell
 * script — whose own child is the server, so ending the session ends every
 * process the program started, not only the program.
 */
class ProgramTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #buffer = new ReadBuffer({ maxBufferSize: maxBufferedBytes });
  readonly #launch: Extract<LocalMcpLaunch, { readonly type: "stdio" }>;
  #process: SupervisedProcess | undefined;
  #running = false;
  #stopping: Promise<void> | undefined;
  #stderr = "";

  constructor(launch: Extract<LocalMcpLaunch, { readonly type: "stdio" }>) {
    this.#launch = launch;
  }

  /** The end of what the program wrote to stderr, to say why it stopped. */
  get stderrTail(): string {
    return this.#stderr;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      // The session bounds what it holds itself, so no byte of a long one is dropped.
      const supervised = spawnSupervised({
        args: this.#launch.args,
        cwd: this.#launch.cwd,
        environment: localMcpEnvironment(this.#launch.env),
        executable: this.#launch.command,
        output: "raw",
      });
      this.#process = supervised;
      this.#running = true;
      const { child } = supervised;
      child.once("error", (error) => {
        reject(error);
        this.onerror?.(error);
      });
      child.once("spawn", () => resolve());
      // The supervisor exits once the program and everything it started have
      // ended, so the session ends with it. What the program wrote before
      // exiting is still read from the pipe.
      // A failed read is reported as the session's error; the session still closes.
      const reported = (reading: Promise<void>) =>
        reading.catch((error: unknown) =>
          this.onerror?.(error instanceof Error ? error : new Error(String(error))),
        );
      void Promise.all([
        supervised.exited.catch(() => undefined),
        reported(this.#read(supervised.stdout)),
        reported(this.#readStderr(supervised.stderr)),
      ]).then(() => {
        this.#running = false;
        void this.close().catch(() => undefined);
        this.onclose?.();
      });
      child.stdin.on("error", (error) => this.onerror?.(error));
    });
  }

  async #read(stdout: AsyncIterable<Buffer>): Promise<void> {
    for await (const chunk of stdout) {
      if (this.#stopping) continue;
      try {
        this.#buffer.append(chunk);
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      while (!this.#stopping) {
        let message: JSONRPCMessage | null;
        try {
          message = this.#buffer.readMessage();
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
          break;
        }
        if (message === null) break;
        this.onmessage?.(message);
      }
    }
  }

  async #readStderr(stderr: AsyncIterable<Buffer>): Promise<void> {
    for await (const chunk of stderr) {
      this.#stderr = `${this.#stderr}${chunk.toString("utf8")}`.slice(-stderrTailBytes);
    }
  }

  /**
   * Settles when the program's input took the message, or with why it could
   * not: a program that stopped reading never leaves a send waiting forever.
   */
  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.#running ? this.#process?.child.stdin : undefined;
    if (!stdin?.writable) return Promise.reject(new Error("The MCP server is not running."));
    return new Promise((resolve, reject) => {
      stdin.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  /**
   * Ends the program and every process it started: the supervisor asks the
   * whole tree to stop and kills whatever of it is left after the grace.
   */
  close(): Promise<void> {
    this.#stopping ??= this.#stop();
    return this.#stopping;
  }

  async #stop(): Promise<void> {
    const supervised = this.#process;
    if (!supervised) return;
    supervised.child.stdin.destroy();
    await supervised.terminate(terminationGraceMs);
  }
}

function stoppedSentence(session: Session): string | null {
  const reason = session.error?.message ?? null;
  if (session.app) return reason;
  const stderr = (session.transport.stderrTail ?? "").trim();
  return [
    reason ? `The MCP server stopped: ${reason}` : "The MCP server stopped.",
    stderr ? `${computerMcpLastOutputLabel}${stderr.slice(-1_000)}` : null,
  ]
    .filter((line) => line !== null)
    .join(" ");
}
