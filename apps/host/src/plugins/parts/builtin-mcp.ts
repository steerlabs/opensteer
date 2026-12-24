import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { refused, type DeviceId, type RunnerId } from "@opensteer/core";
import { createIntegrationId, type ComputerAppOperation } from "@opensteer/integration-core";
import { computerAppMaxTimeoutMs } from "@opensteer/protocol";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { ComputerAppHub } from "../../computer-apps/computer-app-hub.js";
import { callDeviceTool, listDeviceTools, type BuiltinToolOutcome } from "./builtin-mcp-wire.js";
import { answeredMcpError, RunnerMcpTransport, ToolMcpClient } from "./server-mcp.js";

type Hub = Pick<
  ComputerAppHub,
  | "builtinPeer"
  | "openMcpSession"
  | "withDeviceAdmission"
  | "withRunnerAdmission"
  | "requireAgentAccess"
>;
interface Session {
  readonly client: ToolMcpClient;
  readonly wire: RunnerMcpTransport;
  readonly turns: MutationQueue;
  readonly operations: readonly ComputerAppOperation[];
}

/**
 * An iPhone's own features (Photos, Location, Calendar and the like), called over the stream its
 * app keeps open. The first call opens a feature's session; the stream or the device's switch
 * ends it, and the next call opens another.
 */
export class BuiltinMcp {
  readonly #sessions = new Map<string, Promise<Session>>();
  readonly #hub: Hub;

  constructor(hub: Hub) {
    this.#hub = hub;
  }

  #session(deviceId: DeviceId, runnerId: RunnerId, pluginId: string, connection: string) {
    const key = JSON.stringify([connection, pluginId]);
    const existing = this.#sessions.get(key);
    if (existing) return existing;
    const forget = () => {
      if (this.#sessions.get(key) === opening) this.#sessions.delete(key);
    };
    const opening = this.#open(deviceId, runnerId, pluginId, connection, forget);
    this.#sessions.set(key, opening);
    opening.catch(forget);
    return opening;
  }

  async #open(
    deviceId: DeviceId,
    runnerId: RunnerId,
    pluginId: string,
    connection: string,
    ended: () => void,
  ): Promise<Session> {
    const client = new ToolMcpClient({ name: "opensteer-device", version: "1" });
    const wire = new RunnerMcpTransport(this.#hub, {
      deviceId,
      runnerId,
      owner: undefined,
      secrets: {},
      serverId: createIntegrationId("server"),
      launch: { type: "builtin", pluginId },
      authorize: async () => {
        if (this.#hub.builtinPeer(runnerId)?.connection !== connection)
          throw refused("conflict", "That device reconnected.");
      },
    });
    client.onclose = ended;
    try {
      await client.connect(wire as unknown as Transport, { timeout: 15_000 });
      const operations = await listDeviceTools(client, { timeout: 15_000 });
      return { client, wire, turns: new MutationQueue(), operations };
    } catch (error) {
      void wire.close();
      throw error;
    }
  }

  async call(input: {
    readonly deviceId: DeviceId;
    readonly runnerId: RunnerId;
    readonly pluginId: string;
    readonly operation: ComputerAppOperation;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal | undefined;
    /** Admits the call and sends it, in that order. */
    readonly handoff: (send: () => Promise<void>) => Promise<void>;
  }): Promise<BuiltinToolOutcome> {
    const { runnerId, pluginId, operation, signal } = input;
    const peer = this.#hub.builtinPeer(runnerId);
    if (!peer) return { kind: "error", code: "offline", message: "That device is offline." };
    const outdated = {
      kind: "error" as const,
      code: "unsupported" as const,
      message: "That device needs an update.",
    };
    if (!peer.capable) return outdated;
    const session = await this.#session(input.deviceId, runnerId, pluginId, peer.connection);
    const { client, wire } = session;
    if (session.operations.find(({ name }) => name === operation.name)?.effect !== operation.effect)
      return outdated;
    return session.turns.run(async (): Promise<BuiltinToolOutcome> => {
      signal?.throwIfAborted();
      let submitted = false;
      let finished = false;
      wire.handoffToolCall = (send) =>
        input.handoff(async () => {
          signal?.throwIfAborted();
          // The SDK gave this call up while it waited to be admitted.
          if (finished) throw refused("conflict", "This call has ended.");
          submitted = true;
          await send();
        });
      try {
        return await callDeviceTool(
          client,
          { name: operation.name, arguments: input.args },
          { timeout: computerAppMaxTimeoutMs, ...(signal ? { signal } : {}) },
        );
      } catch (error) {
        if (!submitted) throw error;
        if (answeredMcpError(error))
          return { kind: "error", code: "invalid-arguments", message: error.message };
        // A submitted write may have taken effect even though its answer was lost.
        return {
          kind: "error",
          code: operation.effect === "write" ? "outcome-unknown" : "lost",
          message: "The device did not confirm the call.",
        };
      } finally {
        finished = true;
        wire.handoffToolCall = undefined;
      }
    });
  }
}
