import {
  createId,
  macPluginAppsCapability,
  type DeviceFacts,
  type RunnerCapability,
} from "@opensteer/core";
import type { LocalMcpTool } from "@opensteer/integration-core";
import {
  pluginServersCapability,
  runnerDeviceFactsCapability,
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runnerIntegrationsProtocolVersion,
  type HostToIntegrationsModuleMessage,
} from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  calendarTools,
  installMacPlugin,
  installOnAnotherMac,
  refusal,
  text,
} from "../plugins/parts/mac-app.test-support.js";
import { openAuxiliaryStream } from "./computer-apps.test-support.js";
import {
  closed,
  connectPrimary,
  enrollmentToken,
  waitForCondition,
  type MachineAccessHost,
} from "./machine-access-protocol.test-support.js";

/** What a call to a plugin's app answers with; throw a `MacAppRefusal` for one it refuses. */
export type MacAppCall = (call: {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly bundleId: string;
}) => object | Promise<object>;
export class MacAppRefusal extends Error {
  readonly code: string;
  readonly permission: string | undefined;
  constructor(code: string, message: string, permission?: string) {
    super(message);
    this.code = code;
    this.permission = permission;
  }
}

const bundleIdOf = (appName: string) => `com.opensteer.plugin.${appName.toLowerCase()}`;

/**
 * A Mac over its real primary connection and `integrations` stream, whose Runner answers the
 * sessions of the plugin apps installed on it as `plugins.mcp` does. Only the apps are a script.
 */
export async function connectPluginMac(
  host: MachineAccessHost,
  options: {
    readonly name?: string;
    readonly call?: MacAppCall;
    readonly capabilities?: readonly RunnerCapability[];
  } = {},
) {
  const { name = "Studio Mac" } = options;
  const runnerId = createId("runner");
  const primary = await connectPrimary(
    host.hostPort,
    RunnerDescriptorSchema.parse({
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      capabilities: options.capabilities ?? [
        pluginServersCapability,
        macPluginAppsCapability,
        runnerDeviceFactsCapability,
      ],
      device: { form: "laptop", platform: "macos" },
      modules: {
        integrations: {
          platform: "darwin",
          protocolVersion: runnerIntegrationsProtocolVersion,
          appFiles: 1,
          pluginDataRemoval: 1,
        },
      },
      name,
      runnerId,
      runnerKind: "local",
      runtimeVersion: "integration",
    }),
    {
      token: await enrollmentToken(host, {
        allowedModules: ["integrations"],
        idempotencyKey: `plugin-mac:${runnerId}`,
        name,
      }),
    },
  );
  const script = {
    call: options.call ?? ((): object | Promise<object> => ({ events: [] })),
  };
  /** The tools each installed app lists, by its bundle ID. */
  const tools = new Map<string, readonly LocalMcpTool[]>();
  /** The build each installed app says it is, where it is not the first. */
  const builds = new Map<string, number>();
  const calls: { readonly name: string; readonly arguments: object }[] = [];
  /** The bundle ID of each session's app, in the order they opened. */
  const openedApps: string[] = [];
  /** Each time the Home had this Mac read again what macOS allows, whether or not it changed. */
  let looks = 0;
  primary.socket.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as { readonly type?: string; readonly force?: true };
    if (frame.type === "host.device.look" && frame.force) looks += 1;
  });
  primary.socket.send(
    JSON.stringify({
      ...primary.fence,
      complete: true,
      executions: [],
      type: "runner.executions.attach",
    }),
  );
  let stream: Awaited<ReturnType<typeof openAuxiliaryStream>>;
  const reconnect = async () => {
    const opened = await openAuxiliaryStream(host.hostPort, primary, "integrations");
    stream = opened;
    const sessions = new Map<string, string>();
    const send = (frame: object) => {
      if (opened.socket.readyState === WebSocket.OPEN)
        opened.socket.send(JSON.stringify({ ...opened.fence, ...frame }));
    };
    send({ type: "runner.integrations.status", apps: [] });
    opened.socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as HostToIntegrationsModuleMessage;
      if (frame.type === "host.integrations.mcp.open" && frame.launch.type === "mac-app") {
        sessions.set(frame.sessionId, frame.launch.bundleId);
        if (!frame.prepare) openedApps.push(frame.launch.bundleId);
        send({ type: "runner.integrations.mcp.opened", sessionId: frame.sessionId });
      } else if (frame.type === "host.integrations.mcp.close") {
        sessions.delete(frame.sessionId);
        send({
          type: "runner.integrations.mcp.closed",
          sessionId: frame.sessionId,
          confirmed: true,
          error: null,
        });
      } else if (frame.type === "host.integrations.plugin-data.remove") {
        send({ type: "runner.integrations.plugin-data.removed", pluginId: frame.pluginId });
      } else if (frame.type === "host.integrations.mcp.message") {
        const { sessionId } = frame;
        void respond(sessions.get(sessionId), frame.message as never).then((answer) => {
          if (answer)
            send({
              type: "runner.integrations.mcp.message",
              sessionId,
              message: { jsonrpc: "2.0", ...answer },
            });
        });
      }
    });
  };
  const respond = async (
    bundleId: string | undefined,
    { id, method, params }: { id?: number; method?: string; params?: Record<string, unknown> },
  ) => {
    if (id === undefined || !bundleId) return undefined;
    if (method === "initialize")
      return {
        id,
        result: {
          protocolVersion: params!.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: bundleId, version: String(builds.get(bundleId) ?? 1) },
        },
      };
    if (method === "tools/list") return { id, result: { tools: tools.get(bundleId) ?? [] } };
    if (method !== "tools/call") return { id, error: { code: -32_601, message: "No method" } };
    const call = {
      name: String(params!.name),
      arguments: (params!.arguments ?? {}) as Record<string, unknown>,
    };
    calls.push(call);
    try {
      const value = await script.call({ ...call, bundleId });
      return { id, ...text(JSON.stringify(value), value) };
    } catch (error) {
      if (!(error instanceof MacAppRefusal)) throw error;
      return { id, ...refusal(error.code, error.message, error.permission) };
    }
  };
  const disconnectStream = async () => {
    if (stream.socket.readyState === WebSocket.CLOSED) return;
    stream.socket.close();
    await closed(stream.socket);
  };
  await reconnect();
  const deviceId = await host.store.requireSelfDeviceId(runnerId);
  return {
    name,
    runnerId,
    deviceId,
    primary,
    calls,
    openedApps,
    looks: () => looks,
    script,
    /** What macOS allows here now, as the Runner reports it. */
    reportFacts: (facts: DeviceFacts) =>
      primary.socket.send(JSON.stringify({ ...primary.fence, facts, type: "runner.device.facts" })),
    reconnect,
    disconnectStream,
    /** Installs a signed app here as the catalog does; its rule is the device's until one is set. */
    install: (
      app: {
        readonly name?: string;
        readonly tools?: readonly LocalMcpTool[];
        readonly catalogId?: string;
        /** The plugin this is the next version of, and which one. */
        readonly pluginId?: string;
        readonly build?: number;
      } = {},
    ) => {
      const { name: appName = "Calendar", tools: listed = calendarTools } = app;
      const bundleId = bundleIdOf(appName);
      tools.set(bundleId, listed);
      builds.set(bundleId, app.build ?? 1);
      return installMacPlugin(host.store.database, {
        owner: host.ownerId,
        deviceId,
        bundleId,
        ...app,
        name: appName,
        tools: listed,
      });
    },
    /** The Mac connects again and takes over the version of a plugin that was installed last. */
    takeOver: async (pluginId: string) => {
      await disconnectStream();
      await reconnect();
      await waitForCondition(async () => {
        const row = await host.store.database
          .selectFrom("pluginServers")
          .innerJoin("plugins", "plugins.id", "pluginServers.pluginId")
          .select(["pluginServers.version", "plugins.activeVersion"])
          .where("plugins.id", "=", pluginId)
          .executeTakeFirstOrThrow();
        return row.version === row.activeVersion;
      });
    },
    /** Adds a plugin another Mac has, as the person does on its page. */
    add: (pluginId: string, appName: string, listed: readonly LocalMcpTool[] = calendarTools) => {
      tools.set(bundleIdOf(appName), listed);
      return installOnAnotherMac(host.store.database, { owner: host.ownerId, deviceId, pluginId });
    },
    close: async () => {
      await disconnectStream();
      primary.socket.close();
      await closed(primary.socket);
    },
  };
}
