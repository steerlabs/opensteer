import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { refused, type DeviceId, type RunnerId } from "@opensteer/core";
import {
  devicePlugins,
  getSelfDeviceId,
  saveBuiltinOperations,
  withPersonalTransaction,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  ComputerAppOperationSchema,
  createIntegrationId,
  type ComputerAppOperation,
} from "@opensteer/integration-core";
import {
  ComputerAppErrorCodeSchema,
  computerAppMaxTimeoutMs,
  type ComputerAppFiles,
} from "@opensteer/protocol";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { Kysely } from "kysely";
import { z } from "zod";
import {
  lossOutcome,
  outcomeForResult,
  type ComputerAppHub,
  type ComputerAppInvokeOutcome,
} from "../../computer-apps/computer-app-hub.js";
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
}

const failure = z.object({
  error: z.object({
    code: ComputerAppErrorCodeSchema.or(z.literal("unavailable")),
    message: z.string().min(1).max(16_384),
  }),
});

/** The session owns its list. Nothing from an earlier stream may authorize a call on this one. */
export class BuiltinMcp {
  readonly #peers = new Map<RunnerId, Map<string, Session>>();
  readonly #database: Kysely<DatabaseSchema>;
  readonly #hub: Hub;
  constructor(database: Kysely<DatabaseSchema>, hub: Hub) {
    this.#database = database;
    this.#hub = hub;
  }

  detach(runnerId: RunnerId) {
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
    const lists = new Map<string, ComputerAppOperation[] | null>();
    const errors: unknown[] = [];
    await Promise.all(
      devicePlugins(device.platform).map(async (definition) => {
        const key = definition.id;
        if (!peer.capable) {
          // Kept for 0.1.998: remove downgrade reconciliation after retiring invoke.
          lists.set(key, null);
          return;
        }
        try {
          const session = await this.#open(deviceId, runnerId, key, current, sessions);
          lists.set(key, session.operations);
        } catch (error) {
          lists.set(key, []);
          errors.push(error);
        }
      }),
    );
    if (current() && lists.size) {
      await withPersonalTransaction(this.#database, (tx) =>
        saveBuiltinOperations(tx, runnerId, lists, current),
      );
      for (const session of sessions.values()) session.ready = true;
      if (errors.length) throw new AggregateError(errors, "Device plugin discovery failed");
    }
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
      const { tools } = await client.request({ method: "tools/list" }, ListToolsResultSchema, {
        timeout: 15_000,
      });
      const names = new Set<string>();
      for (const tool of tools) {
        if (names.has(tool.name) || names.size >= 64) throw new Error("Invalid device tool list");
        names.add(tool.name);
        session.operations.push(
          ComputerAppOperationSchema.parse({
            name: tool.name,
            title: tool.title ?? tool.name,
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema ?? null,
            effect: tool.annotations?.readOnlyHint === true ? "read" : "write",
          }),
        );
      }
      return session;
    } catch (error) {
      if (sessions.get(pluginId) === session) sessions.delete(pluginId);
      void wire.close();
      throw error;
    }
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
    // Turning device access off closes open calls. Once allowed again, only this plugin
    // needs a new session, on this same stream.
    if (!session && sessions && this.capable(runnerId)) {
      const current = () => this.#peers.get(runnerId) === sessions && this.capable(runnerId);
      session = await this.#open(input.deviceId, runnerId, pluginId, current, sessions);
      const lists = new Map([[pluginId, session.operations]]);
      await withPersonalTransaction(this.#database, (tx) =>
        saveBuiltinOperations(tx, runnerId, lists, current),
      );
      session.ready = true;
    }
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
        // The SDK's callTool checks even a structured error against the success schema.
        // Parse the envelope first so a permission refusal reaches the usual setup path.
        const answer = await client.request(
          {
            method: "tools/call",
            params: {
              name: operation.name,
              arguments: { ...input.args },
              ...(input.files ? { _meta: { "opensteer/files": input.files } } : {}),
            },
          },
          CallToolResultSchema,
          { timeout: computerAppMaxTimeoutMs, ...(signal ? { signal } : {}) },
        );
        if (answer.isError) {
          const { error } = failure.parse(answer.structuredContent);
          return outcomeForResult({
            kind: "error",
            code: error.code === "unavailable" ? "failed" : error.code,
            message: error.message,
          });
        }
        return {
          kind: "ok",
          value: z.record(z.string(), z.json()).parse(answer.structuredContent),
        };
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
