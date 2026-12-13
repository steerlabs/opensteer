/**
 * The plugin host's services for one Home, built together: the supervised process and its client,
 * the grants every invocation of plugin code runs under, the capability handlers that answer the
 * worker, the build files, the code part the publisher drives, and the agent surface (listing,
 * search, calls). A request or a due wake starts the host, so a Home
 * without new-format plugins never runs it.
 */
import { hkdfSync } from "node:crypto";
import type { AesGcmSecretVault } from "@opensteer/access";
import type { UserId } from "@opensteer/core";
import {
  PluginHostStore,
  PluginStore,
  type DatabaseSchema,
  type PluginAgentStore,
} from "@opensteer/database";
import type { Kysely } from "kysely";
import { pluginOwnerId } from "../engine-protocol.js";
import type { HostProviders } from "../host-providers.js";
import type { HostCodeView } from "../parts/sandbox-screens.js";
import type { PluginAuthority } from "../plugin-authority.js";
import type { PluginService } from "../plugin-service.js";
import { HostBackground } from "./host-background.js";
import type { BackgroundNotices } from "./host-reports.js";
import { hostBackgroundDetail } from "./host-resources.js";
import { HostBuildFiles } from "./host-builds.js";
import { HostCalls } from "./host-calls.js";
import { HostInvocations } from "./host-capabilities.js";
import type { HostLauncher } from "./host-launch.js";
import { PluginHostClient } from "./host-client.js";
import { HostGrants, type HostBaseHandlers } from "./host-grants.js";
import { HostPart } from "./host-part.js";
import { PluginHostProcess, type PluginHostState } from "./host-process.js";
import { HostSettings } from "./host-settings.js";
import { hostSkillSummaries } from "./host-skills.js";
import { HostTools } from "./host-tools.js";

export { HostPart, type HostBuilt } from "./host-part.js";
export { HostGrants, type HostGrant, type HostAccountSeam } from "./host-grants.js";
export type { PluginHostState } from "./host-process.js";

/**
 * The key the plugin host seals credential handles with, derived from the Home's credential key
 * while that key is still set. Its own label keeps it apart from every other key the Home derives
 * from the same root, the engine's included.
 */
export function hostHandleKey(root: Uint8Array): Uint8Array {
  // A cleared root would give every Home the same key.
  if (root.length !== 32 || !root.some(Boolean))
    throw new Error("The Home's credential key is missing or has been cleared");
  return new Uint8Array(hkdfSync("sha256", root, "", "opensteer/plugin-host/credentials/v1", 32));
}

export interface PluginHostServicesOptions {
  readonly database: Kysely<DatabaseSchema>;
  /** From `hostHandleKey`. */
  readonly credentialKey: Uint8Array;
  /** The Home's data directory; the host keeps everything under `plugins/host` in it. */
  readonly dataDirectory: string;
  readonly npmRegistry?: string;
  /** The directory with the worker's modules; beside the Home's own module by default. */
  readonly artifact?: string;
  readonly idleMs?: number;
  /** Starts workerd; tests wrap the real launcher to give plugins a provider on loopback. */
  readonly launcher?: HostLauncher;
  /** Seals the settings the Home generates for plugins, and the state a waiting call keeps. */
  readonly vault: Pick<AesGcmSecretVault, "seal" | "open">;
  /** The plugin engine: it keeps every plugin's linked accounts, and runs the other format. */
  readonly engine: PluginService;
  readonly authority: PluginAuthority;
  /** Where executions and their Requests are kept, for both formats. */
  readonly records: PluginAgentStore;
  /** Device data apps and local servers, which agents search beside plugins. */
  readonly localProviders?: Pick<HostProviders, "providers">;
  readonly keepForMs?: number;
  /** How long one health probe of the host may wait. Default 15 s. */
  readonly probeMs?: number;
  /** The person the Home belongs to. */
  readonly owner: () => Promise<UserId>;
  readonly notices: BackgroundNotices;
  /**
   * Each time a new host process is ready, after the host plugins are brought to their active
   * builds: removals that waited for the host finish here.
   */
  readonly afterStart?: (owner: UserId) => Promise<void>;
  readonly onState?: (state: PluginHostState) => void;
  readonly onError: (error: unknown, context: string) => void;
}

const ownerContext = { caller: pluginOwnerId, mode: "automatic" } as const;

export function createPluginHost(options: PluginHostServicesOptions) {
  const store = new PluginHostStore(options.database);
  const plugins = new PluginStore(options.database);
  const invocations = new HostInvocations();
  const grants = new HostGrants(invocations, options.engine);
  const settings = new HostSettings(options.vault, store);
  const base: HostBaseHandlers = {
    "/capabilities/settings/read": async ({ invocation }) => ({
      ok: true,
      value: { ...(await settings.read(invocation.plugin)), url: null },
    }),
    "/capabilities/pages/changed": async ({ invocation }) => {
      options.notices.dataChanged(await options.owner(), invocation.plugin);
      return { ok: true };
    },
    // The Home keeps no plugin telemetry yet; accepted so the plugin does not retry it.
    "/capabilities/telemetry/export": async () => ({ ok: true }),
    "/report": (call, signal) => background.report(call, signal),
    "/work-queued": (call) => background.queued(call),
  };

  let readyGeneration = 0;
  let part: HostPart | undefined;
  const started = async () => {
    const owner = await options.owner();
    await part?.reconcile(owner);
    await options.afterStart?.(owner);
  };

  const process = new PluginHostProcess({
    dataDirectory: options.dataDirectory,
    credentialKey: options.credentialKey,
    ...(options.npmRegistry === undefined ? {} : { npmRegistry: options.npmRegistry }),
    ...(options.artifact === undefined ? {} : { artifact: options.artifact }),
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    invocations,
    handlers: grants.handlers(base),
    ...(options.keepForMs === undefined ? {} : { keepForMs: options.keepForMs }),
    ...(options.probeMs === undefined ? {} : { probeMs: options.probeMs }),
    nextWakeAt: () => background.nextWakeAt(),
    onState: (state) => {
      background.hostChanged(state);
      options.onState?.(state);
      if (state.status !== "ready" || state.generation === readyGeneration) return;
      readyGeneration = state.generation;
      void started().catch((error: unknown) => options.onError(error, "plugin host start"));
    },
    onCapabilityError: (path, error) => options.onError(error, `plugin host capability ${path}`),
  });
  const client = new PluginHostClient(process);
  const builds = new HostBuildFiles(process.directory);
  const tools = new HostTools({
    store,
    service: options.engine,
    client,
    process,
    grants,
    builds,
    authority: options.authority,
    ...(options.localProviders ? { localProviders: options.localProviders } : {}),
    onError: (error) => options.onError(error, "plugin host listing"),
  });
  const background: HostBackground = new HostBackground({
    tools,
    process,
    notices: options.notices,
    activate: async (owner, plugin) => {
      await part?.activate(owner, plugin, { unlessCurrent: true });
    },
  });
  const calls = new HostCalls({ tools, records: options.records, vault: options.vault });
  part = new HostPart({
    client,
    running: () => process.state().status === "ready",
    builds,
    store,
    plugins,
    settings,
    grants,
    engine: options.engine,
    listing: tools,
    background,
    onError: (error) => options.onError(error, "plugin host follow-up"),
  });

  return {
    process,
    client,
    invocations,
    grants,
    builds,
    store,
    settings,
    part,
    tools,
    calls,
    background,
    /** What a host plugin's screens show of its code: the listed tools, skills and background. */
    async code(owner: UserId, pluginId: string): Promise<HostCodeView> {
      const app = (await tools.plugins(owner)).find(({ id }) => id === pluginId);
      if (!app) return { tools: [], skills: [], schedules: [], workflows: [] };
      const [listed, skills, background] = await Promise.all([
        store.tools(owner, [pluginId]),
        app.startFailure || process.state().status === "unavailable"
          ? []
          : hostSkillSummaries(tools, app, ownerContext),
        hostBackgroundDetail(tools, owner, pluginId),
      ]);
      return {
        tools: listed
          .filter(({ build }) => build === app.host.build)
          .map((tool) => ({
            name: tool.name,
            description: (tool.description ?? tool.title ?? "").slice(0, 2_000),
            readOnly: tool.annotations.readOnlyHint === true,
          })),
        skills,
        schedules: background?.schedules ?? [],
        workflows: background?.workflows ?? [],
        backgroundUnavailable: background?.backgroundUnavailable ?? null,
      };
    },
    /** Begins supervising, and collects builds no version names. A due wake may start the host. */
    async start(): Promise<void> {
      process.start();
      await background.start();
      await builds.collectGarbage(store);
    },
    close(): Promise<void> {
      background.close();
      return process.close();
    },
  };
}

export type PluginHostServices = ReturnType<typeof createPluginHost>;
