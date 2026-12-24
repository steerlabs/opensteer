import { randomBytes, randomUUID } from "node:crypto";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import { createId, type DeviceId, type RunnerId, type UserId } from "@opensteer/core";
import {
  getDeviceSelfRunnerId,
  PluginServerStore,
  PluginStore,
  requireSelfDeviceId,
  type DatabaseSchema,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import type { LocalMcpTool } from "@opensteer/integration-core";
import { RunnerAuxiliaryStreamIdSchema, RunnerBootIdSchema } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import {
  ComputerMcpSessionError,
  type ComputerAppHub,
} from "../../computer-apps/computer-app-hub.js";
import { PluginTunnel } from "../plugin-tunnel.js";
import { ServerPart, type ServerPartOptions } from "./server-part.js";
import type { ServerSources } from "./server-source.js";

type OpenInput = Parameters<ComputerAppHub["openMcpSession"]>[0];
type Reply = { readonly result: object } | { readonly error: { code: number; message: string } };
/** One `tools/call` as the Mac got it, answered when the test says so. */
export interface MacCall {
  readonly name: string;
  readonly params: { readonly arguments: object; readonly _meta?: Record<string, unknown> };
  readonly cancelled: Promise<void>;
  answer(reply: Reply): void;
}

export const text = (value: string, structuredContent?: object) => ({
  result: {
    content: [{ type: "text", text: value }],
    ...(structuredContent ? { structuredContent } : {}),
  },
});
export const refusal = (code: string, message: string, permission?: string) => ({
  result: {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { error: { code, message, ...(permission ? { permission } : {}) } },
  },
});

/** The tools the calendar app's document lists. */
export const calendarTools: readonly LocalMcpTool[] = [
  {
    name: "list_events",
    title: "List events",
    description: "Lists events.",
    inputSchema: { type: "object", properties: { from: { type: "string" } } },
    outputSchema: {
      type: "object",
      properties: { events: { type: "array" } },
      required: ["events"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_event",
    title: "Create event",
    description: "Creates an event.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: false },
  },
];

export const appLaunch = (build = 1, bundleId = "com.opensteer.plugin.apple-calendar") => ({
  type: "mac-app" as const,
  bundleId,
  name: "Opensteer Calendar",
  url: `https://catalog.opensteer.com/blobs/${String(build).repeat(64).slice(0, 64)}.zip`,
  sha256: String(build).repeat(64).slice(0, 64),
  size: 1_000,
  build,
});

/** Macs as the Host reaches them over their streams, each with whatever app a session opens. */
export class FakeMacs {
  /** The tools the app on every Mac lists. */
  tools: readonly LocalMcpTool[];
  /** What a call is answered with; absent leaves it to the test (`calls`). */
  respond: ((call: MacCall) => Reply | undefined) | undefined = (call) => text(call.name);
  readonly calls: MacCall[] = [];
  readonly opened: { runnerId: RunnerId; id: string; launch: OpenInput["launch"] }[] = [];
  /** Each version a Mac downloaded and checked beside the one that answers there. */
  readonly prepared: { runnerId: RunnerId; launch: OpenInput["launch"] }[] = [];
  /** Why a Mac refuses a version, as it prepares or as it opens it; absent takes every one. */
  refuses:
    | ((at: {
        readonly runnerId: RunnerId;
        readonly build: number;
        readonly step: "prepare" | "open";
      }) => string | undefined | Promise<string | undefined>)
    | undefined;
  /** What every app says its build is, in place of the one that is named: another Home put it there. */
  inPlace: number | string | undefined;
  /** Whether two sessions of an app were ever open on one Mac at once. */
  overlapped = false;
  readonly closed: string[] = [];
  readonly removals: { runnerId: RunnerId; dataKey: string }[] = [];
  /** Whether a Mac confirms that a session it is told to close has ended. */
  confirms = true;
  runTasks = true;
  readonly #streams = new Map<RunnerId, { bootId: string; id: string }>();
  readonly #sessions = new Map<string, OpenInput>();

  constructor(tools: readonly LocalMcpTool[]) {
    this.tools = tools;
  }

  connect(runnerId: RunnerId) {
    const id = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
    this.#streams.set(runnerId, {
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      id,
    });
    return id;
  }

  /** The stream drops: every session on it ends with nobody saying what it did. */
  disconnect(runnerId: RunnerId) {
    this.#streams.delete(runnerId);
    for (const [id, session] of this.#sessions)
      if (session.runnerId === runnerId) {
        this.#sessions.delete(id);
        session.onclose(new ComputerMcpSessionError("offline", "That computer went offline."));
      }
  }

  /** The app quit by itself, and the Mac saw it end. */
  quit(error: ComputerMcpSessionError | null = null) {
    for (const [id, session] of this.#sessions) {
      this.#sessions.delete(id);
      session.onclose(error);
    }
  }

  get openSessions() {
    return this.#sessions.size;
  }

  readonly computer: ServerPartOptions["computer"] = {
    withRunnerAdmission: async (_id, work) => work(),
    withDeviceAdmission: async (_id, work) => work(),
    requireAgentAccess: async (_id, launch) => {
      if (launch !== "mac-app" && !this.runTasks) throw new Error("Run tasks is off.");
    },
    mcpServerFence: (runnerId) => {
      const stream = this.#streams.get(runnerId);
      return stream
        ? { runnerId, runnerBootId: stream.bootId as never, runnerConnectionId: stream.id as never }
        : undefined;
    },
    openMcpSession: async (input) => {
      await input.beforeHandoff?.();
      const { launch, prepare, runnerId } = input;
      const stream = this.#streams.get(runnerId)?.id;
      const refusal = await this.refuses?.({
        runnerId,
        build: launch.type === "mac-app" ? launch.build : 0,
        step: prepare ? "prepare" : "open",
      });
      if (!stream || this.#streams.get(runnerId)?.id !== stream)
        throw new ComputerMcpSessionError("outcome-unknown", "The computer went away.");
      if (refusal !== undefined) throw new ComputerMcpSessionError("failed", refusal);
      if (prepare) {
        this.prepared.push({ runnerId, launch });
        return { send: async () => undefined, close: async () => undefined };
      }
      const id = input.owner!.id;
      this.overlapped ||= [...this.#sessions.values()].some((open) => open.runnerId === runnerId);
      this.opened.push({ runnerId, id, launch });
      this.#sessions.set(id, input);
      return {
        send: async (message) => this.#receive(id, input, message as JSONRPCMessage),
        close: () => this.#close(id),
      };
    },
    stopMcpServer: async (_runnerId, _serverId, fence) => this.#close(fence!.id!),
    removePluginData: async (runnerId, dataKey) => {
      this.removals.push({ runnerId, dataKey });
    },
  };

  async #close(id: string) {
    if (!this.confirms) throw new Error("The Mac did not confirm the session ended.");
    this.#sessions.delete(id);
    this.closed.push(id);
  }

  readonly #cancels = new Map<string | number, () => void>();
  #receive(session: string, input: OpenInput, message: JSONRPCMessage) {
    if (!("method" in message)) return;
    if (message.method === "notifications/cancelled") {
      this.#cancels.get((message.params as { requestId: number }).requestId)?.();
      return;
    }
    if (!("id" in message)) return;
    const { id, method, params } = message;
    const answer = (reply: Reply) => {
      this.#cancels.delete(id);
      if (this.#sessions.get(session) === input) input.onmessage({ jsonrpc: "2.0", id, ...reply });
    };
    if (method === "initialize")
      return answer({
        result: {
          protocolVersion: (params as { protocolVersion: string }).protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: "app",
            version: String(
              this.inPlace ?? (input.launch.type === "mac-app" ? input.launch.build : 0),
            ),
          },
        },
      });
    if (method === "tools/list") return answer({ result: { tools: this.tools } });
    if (method !== "tools/call") return answer({ error: { code: -32_601, message: "No method" } });
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#cancels.set(id, resolve);
    const call: MacCall = {
      name: (params as { name: string }).name,
      params: params as unknown as MacCall["params"],
      cancelled: promise,
      answer,
    };
    this.calls.push(call);
    const reply = this.respond?.(call);
    if (reply) answer(reply);
  }
}

/** The Host's server part over fake Macs, on a real database. */
export function macPluginParts(
  database: Kysely<DatabaseSchema>,
  macs: FakeMacs,
  options: Pick<
    ServerPartOptions,
    "appIdleMs" | "look" | "outdated" | "restorePending" | "tookOver"
  > = {},
) {
  const noHttp = async () => {
    throw new Error("An app has no HTTP server.");
  };
  return new ServerPart({
    store: new PluginServerStore(database),
    sources: {} as ServerSources,
    tunnels: new PluginTunnel({
      appConnection: () => undefined,
      syncApps: noHttp,
      requestApp: noHttp,
    }),
    computer: macs.computer,
    vault: new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    ),
    notices: { pluginChanged: () => {}, dataChanged: () => {} },
    agentHome: noHttp,
    files: noHttp,
    runnerForDevice: async (id) => (await getDeviceSelfRunnerId(database, id))!,
    deviceId: (id) => requireSelfDeviceId(database, id),
    ...options,
  });
}

/** What the catalog's publisher does with a signed app's document: reserve, stage, commit. */
export async function stageMacPlugin(
  database: Kysely<DatabaseSchema>,
  part: Pick<ServerPart, "stage">,
  input: {
    readonly owner: UserId;
    readonly deviceId: DeviceId;
    readonly pluginId?: string | undefined;
    readonly name?: string;
    readonly build?: number;
    readonly bundleId?: string;
    readonly tools?: readonly LocalMcpTool[];
    /** What this version asks of macOS. */
    readonly permissions?: readonly string[];
    /** The catalog entry it is installed from; without one it is an agent's. */
    readonly catalogId?: string;
  },
) {
  const { owner, build = 1, name = "Calendar", catalogId } = input;
  const plugins = new PluginStore(database);
  const publishKey = `build-${build}-${randomUUID()}`;
  const reserved = await plugins.reserve({
    ownerId: owner,
    callerKey: "catalog",
    publishKey,
    name,
    source: catalogId
      ? { origin: "catalog", id: catalogId, installed: { version: build, digest: "a".repeat(64) } }
      : { origin: "agent" },
    ...(input.pluginId ? { pluginId: input.pluginId } : {}),
  });
  if (reserved.kind !== "reserved") throw new Error("Expected a new version");
  const { pluginId, nextVersion } = reserved;
  const staged = await part.stage({
    owner,
    pluginId,
    version: nextVersion,
    command: { type: "plugins.remove", pluginId, idempotencyKey: publishKey },
    server: {
      kind: "app",
      targetDeviceId: input.deviceId,
      platforms: ["macos"],
      launch: appLaunch(build, input.bundleId),
      tools: input.tools ?? calendarTools,
      permissions: input.permissions ?? [],
    },
  });
  const commit = () =>
    commitPersonalMutation(database, (tx) =>
      plugins.commitVersion(tx, {
        ownerId: owner,
        pluginId,
        nextVersion,
        callerKey: "catalog",
        publishKey,
        name,
        pageSource: null,
        server: staged.descriptor,
        stagedServer: { ...staged, computerId: staged.runnerId },
      }),
    );
  return { pluginId, staged, commit };
}

/** A Mac plugin installed on one device, for a test that only needs it there. */
export async function installMacPlugin(
  database: Kysely<DatabaseSchema>,
  input: Parameters<typeof stageMacPlugin>[2],
) {
  const part = macPluginParts(database, new FakeMacs(input.tools ?? calendarTools));
  try {
    const { pluginId, commit, staged } = await stageMacPlugin(database, part, input);
    await commit();
    return { pluginId, installationId: staged.installationId ?? pluginId };
  } finally {
    await part.close();
  }
}

/** Adds a plugin's copy on another of the person's Macs. */
export async function installOnAnotherMac(
  database: Kysely<DatabaseSchema>,
  { owner, ...at }: { owner: UserId; pluginId: string; deviceId: DeviceId },
) {
  const part = macPluginParts(database, new FakeMacs(calendarTools));
  try {
    const command = {
      type: "plugins.server.install" as const,
      ...at,
      idempotencyKey: randomUUID(),
    };
    await part.install({ owner, ...at, command });
  } finally {
    await part.close();
  }
}

/** Another of the person's Macs, enrolled as the Home's own computer is and with its rules. */
export async function addMac(database: Kysely<DatabaseSchema>, like: RunnerId, name: string) {
  const runner = await database
    .selectFrom("runners")
    .selectAll()
    .where("id", "=", like)
    .executeTakeFirstOrThrow();
  const device = await database
    .selectFrom("devices")
    .selectAll()
    .where("id", "=", await requireSelfDeviceId(database, like))
    .executeTakeFirstOrThrow();
  const { ownerUserId } = await database
    .selectFrom("personalSettings")
    .select("ownerId as ownerUserId")
    .executeTakeFirstOrThrow();
  const added = { runnerId: createId("runner"), deviceId: createId("device") };
  await database
    .insertInto("runners")
    .values({
      ...runner,
      id: added.runnerId,
      name,
      kind: "local",
      ownerKind: "user",
      ownerUserId,
      enrollmentTokenHash: `sha256:${added.runnerId}`,
      publicKeyFingerprint: `sha256:key-${added.runnerId}`,
      capabilities: sql`'[]'::jsonb`,
      allowedModules: sql`'["integrations"]'::jsonb`,
      moduleDescriptors: sql`'{}'::jsonb`,
    })
    .execute();
  await database
    .insertInto("devices")
    .values({
      ...device,
      id: added.deviceId,
      kind: "computer",
      platform: "macos",
      name,
      ownerKind: "user",
      ownerUserId,
      accessPolicy: sql`${JSON.stringify(device.accessPolicy)}::jsonb`,
    })
    .execute();
  await database
    .insertInto("deviceDrivers")
    .values({ ...added, role: "self", generation: 1 })
    .execute();
  return added;
}
