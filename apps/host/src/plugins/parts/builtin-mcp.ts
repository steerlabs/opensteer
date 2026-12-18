import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { refused, type DeviceId, type RunnerId } from "@opensteer/core";
import {
  devicePlugins,
  getSelfDeviceId,
  saveBuiltinOperations,
  withPersonalTransaction,
  type DatabaseSchema,
} from "@opensteer/database";
import { createIntegrationId, type ComputerAppOperation } from "@opensteer/integration-core";
import { computerAppMaxTimeoutMs, type ComputerAppFiles } from "@opensteer/protocol";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { Kysely } from "kysely";
import {
  ComputerMcpSessionError,
  lossOutcome,
  outcomeForResult,
  type ComputerAppHub,
  type ComputerAppInvokeOutcome,
} from "../../computer-apps/computer-app-hub.js";
import { callDeviceTool, listDeviceTools } from "./builtin-mcp-wire.js";
import { answeredMcpError, RunnerMcpTransport, ToolMcpClient } from "./server-mcp.js";

type Hub = Pick<
  ComputerAppHub,
  | "builtinPeer"
  | "openMcpSession"
  | "withDeviceAdmission"
  | "withRunnerAdmission"
  | "requireAgentAccess"
>;
type Handoff = (send: () => Promise<void>) => Promise<void>;
interface Session {
  client: ToolMcpClient;
  wire: RunnerMcpTransport;
  turns: MutationQueue;
  operations: ComputerAppOperation[];
  ready: boolean;
  /** Settles once a session that a call opened again can take that call, and any other. */
  reopening?: Promise<void>;
}

/** How soon a list the device failed to give is asked for again, and at most how seldom. */
const firstRetryMs = 2_000;
const maxRetryMs = 60_000;

/** The session owns its list. Nothing from an earlier stream may authorize a call on this one. */
export class BuiltinMcp {
  readonly #peers = new Map<RunnerId, Map<string, Session>>();
  readonly #retries = new Map<RunnerId, NodeJS.Timeout>();
  readonly #database: Kysely<DatabaseSchema>;
  readonly #hub: Hub;
  readonly #onListed: (runnerId: RunnerId) => void;
  /** `onListed`: a list that had failed was read after `refresh` had already answered. */
  constructor(
    database: Kysely<DatabaseSchema>,
    hub: Hub,
    onListed: (runnerId: RunnerId) => void = () => undefined,
  ) {
    this.#database = database;
    this.#hub = hub;
    this.#onListed = onListed;
  }

  detach(runnerId: RunnerId) {
    clearTimeout(this.#retries.get(runnerId));
    this.#retries.delete(runnerId);
    const previous = this.#peers.get(runnerId);
    this.#peers.delete(runnerId);
    previous?.forEach(({ wire }) => void wire.close());
  }

  async refresh(runnerId: RunnerId) {
    this.detach(runnerId);
    const peer = this.#hub.builtinPeer(runnerId);
    if (!peer) return;
    const sessions = new Map<string, Session>();
    this.#peers.set(runnerId, sessions);
    const current = () =>
      this.#peers.get(runnerId) === sessions &&
      this.#hub.builtinPeer(runnerId)?.connection === peer.connection;
    const deviceId = await getSelfDeviceId(this.#database, runnerId);
    if (!deviceId || !current()) return;
    const device = await this.#database
      .selectFrom("devices")
      .select("platform")
      .where("id", "=", deviceId)
      .executeTakeFirst();
    if (!device || !current()) return;
    const keys = devicePlugins(device.platform).map(({ id }) => id);
    if (!peer.capable) {
      // Kept for 0.1.998: remove downgrade reconciliation after retiring invoke.
      await this.#save(runnerId, new Map(keys.map((key) => [key, null])), current);
      return;
    }
    const errors = await this.#list(deviceId, runnerId, keys, current, sessions, firstRetryMs);
    if (errors.length) throw new AggregateError(errors, "Device plugin discovery failed");
  }

  /**
   * Lists these plugins' tools, and goes on asking for those the device could not list: its app
   * that serves them can start, or come back, long after the stream that this Home reads it on.
   */
  async #list(
    deviceId: DeviceId,
    runnerId: RunnerId,
    keys: readonly string[],
    current: () => boolean,
    sessions: Map<string, Session>,
    retryMs: number,
  ): Promise<unknown[]> {
    const lists = new Map<string, ComputerAppOperation[]>();
    const opened: Session[] = [];
    const failed = new Map<string, unknown>();
    await Promise.all(
      keys.map(async (key) => {
        try {
          const session = await this.#open(deviceId, runnerId, key, current, sessions);
          lists.set(key, session.operations);
          opened.push(session);
        } catch (error) {
          lists.set(key, []);
          // Its build has no such plugin, which is an answer: no tools, and nothing to ask again.
          if (!(error instanceof ComputerMcpSessionError && error.code === "unapproved"))
            failed.set(key, error);
        }
      }),
    );
    if (!current()) return [];
    await this.#save(runnerId, lists, current);
    for (const session of opened) session.ready = true;
    if (failed.size && current()) {
      const retry = setTimeout(() => {
        void this.#list(
          deviceId,
          runnerId,
          // A call may have opened its session, and saved its list, by now.
          [...failed.keys()].filter((key) => !sessions.has(key)),
          current,
          sessions,
          Math.min(retryMs * 2, maxRetryMs),
        ).then(
          (errors) => {
            if (current() && errors.length < failed.size) this.#onListed(runnerId);
          },
          () => undefined,
        );
      }, retryMs);
      retry.unref();
      this.#retries.set(runnerId, retry);
    }
    return [...failed.values()];
  }

  async #save(
    runnerId: RunnerId,
    lists: ReadonlyMap<string, ComputerAppOperation[] | null>,
    current: () => boolean,
  ) {
    if (!current() || !lists.size) return;
    await withPersonalTransaction(this.#database, (tx) =>
      saveBuiltinOperations(tx, runnerId, lists, current),
    );
  }

  async #open(
    deviceId: DeviceId,
    runnerId: RunnerId,
    pluginId: string,
    current: () => boolean,
    sessions: Map<string, Session>,
  ) {
    const client = new ToolMcpClient({ name: "opensteer-device", version: "1" });
    const wire = new RunnerMcpTransport(this.#hub, {
      deviceId,
      runnerId,
      owner: undefined,
      secrets: {},
      serverId: createIntegrationId("server"),
      launch: { type: "builtin", pluginId },
      authorize: async () => {
        if (!current()) throw refused("conflict", "That device reconnected.");
      },
    });
    const session: Session = {
      client,
      wire,
      turns: new MutationQueue(),
      operations: [],
      ready: false,
    };
    sessions.set(pluginId, session);
    client.onclose = () => {
      if (sessions.get(pluginId) === session) sessions.delete(pluginId);
    };
    try {
      await client.connect(wire as unknown as Transport, { timeout: 15_000 });
      session.operations = await listDeviceTools(client, { timeout: 15_000 });
      return session;
    } catch (error) {
      if (sessions.get(pluginId) === session) sessions.delete(pluginId);
      void wire.close();
      throw error;
    }
  }

  /** Puts the session in `sessions` at once, so a second call waits for it and opens no other. */
  async #reopen(
    deviceId: DeviceId,
    runnerId: RunnerId,
    pluginId: string,
    sessions: Map<string, Session>,
  ) {
    const current = () => this.#peers.get(runnerId) === sessions && this.capable(runnerId);
    const session = await this.#open(deviceId, runnerId, pluginId, current, sessions);
    await this.#save(runnerId, new Map([[pluginId, session.operations]]), current);
    session.ready = true;
  }

  capable(runnerId: RunnerId) {
    return this.#hub.builtinPeer(runnerId)?.capable === true;
  }

  async call(input: {
    deviceId: DeviceId;
    runnerId: RunnerId;
    pluginId: string;
    operation: ComputerAppOperation;
    args: Readonly<Record<string, unknown>>;
    files: ComputerAppFiles | undefined;
    signal: AbortSignal | undefined;
    handoff: Handoff;
  }): Promise<ComputerAppInvokeOutcome> {
    const { runnerId, pluginId, operation, signal } = input;
    const sessions = this.#peers.get(runnerId);
    let session = sessions?.get(pluginId);
    let reopening = session?.reopening;
    // Turning device access off closes open calls. Once allowed again, only this plugin
    // needs a new session, on this same stream.
    if (!session && sessions && this.capable(runnerId)) {
      reopening = this.#reopen(input.deviceId, runnerId, pluginId, sessions);
      session = sessions.get(pluginId);
      if (session) session.reopening = reopening;
    }
    await reopening;
    if (!session?.ready)
      return {
        kind: "error",
        code: "offline",
        message: "That device is offline.",
        retryable: true,
      };
    const { client, wire } = session;
    return session.turns.run(async (): Promise<ComputerAppInvokeOutcome> => {
      signal?.throwIfAborted();
      let submitted = false;
      let finished = false;
      wire.handoffToolCall = (send) =>
        input.handoff(async () => {
          signal?.throwIfAborted();
          const listed = session.operations.find(({ name }) => name === operation.name);
          if (
            finished ||
            this.#peers.get(runnerId)?.get(pluginId) !== session ||
            listed?.effect !== operation.effect
          )
            throw refused("conflict", "This device's tools changed. Search again.");
          submitted = true;
          await send();
        });
      try {
        return outcomeForResult(
          await callDeviceTool(
            client,
            { name: operation.name, arguments: input.args, files: input.files },
            { timeout: computerAppMaxTimeoutMs, ...(signal ? { signal } : {}) },
          ),
        );
      } catch (error) {
        if (!submitted) throw error;
        if (answeredMcpError(error))
          return outcomeForResult({
            kind: "error",
            code: "invalid-arguments",
            message: error.message,
          });
        return lossOutcome(operation.effect, "The device did not confirm the call.");
      } finally {
        finished = true;
        wire.handoffToolCall = undefined;
      }
    });
  }
}
