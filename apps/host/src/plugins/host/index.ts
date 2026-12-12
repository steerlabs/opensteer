/**
 * The plugin host's services for one Home, built together: the supervised process and its client,
 * the grants every invocation of plugin code runs under, the capability handlers that answer the
 * worker, the build files, the code part the publisher drives, and the agent surface (listing,
 * search, calls). Nothing starts the host here: the first request that needs it does, so a Home
 * without new-format plugins never runs it.
 */
import type { AesGcmSecretVault } from "@opensteer/access";
import type { UserId } from "@opensteer/core";
import {
  PluginHostStore,
  PluginStore,
  type DatabaseSchema,
  type PluginAgentStore,
  type PluginHostReport,
} from "@opensteer/database";
import type { CallbackInput, CallbackOutput } from "@opensteer/plugin-host/protocol";
import type { Kysely } from "kysely";
import { pluginOwnerId } from "../engine-protocol.js";
import type { HostProviders } from "../host-providers.js";
import type { HostCodeView } from "../parts/sandbox-screens.js";
import type { PluginAuthority } from "../plugin-authority.js";
import type { PluginService } from "../plugin-service.js";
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
 * Background work's part of the host. Until it is given, a report mirrors only the plugin's next
 * wake, start failure and parked runs, and a plugin's screens show no schedules or workflows.
 */
export interface HostBackgroundWork {
  /** Records what a report says about scheduled and workflow runs, after its wake is mirrored. */
  readonly report: (pluginId: string, input: CallbackInput<"/report">) => Promise<void>;
  /** The schedules and workflows a plugin's screens show. */
  readonly code: (
    owner: UserId,
    pluginId: string,
  ) => Promise<Pick<HostCodeView, "schedules" | "workflows">>;
}

export interface PluginHostServicesOptions {
  readonly database: Kysely<DatabaseSchema>;
  /** The Home's data directory; the host keeps everything under `plugins/host` in it. */
  readonly dataDirectory: string;
  /** The Home's credential key. Copied here: the caller zeroes its own after building. */
  readonly credentialKey: Uint8Array;
  /** The Home's own origin, which plugin code may never reach. */
  readonly selfOrigin: string;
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
  readonly background?: HostBackgroundWork;
  /** The person the Home belongs to. */
  readonly owner: () => Promise<UserId>;
  /** A plugin's data changed: its pages reload. */
  readonly dataChanged: (owner: UserId, pluginId: string) => void;
  /**
   * Each time a new host process is ready, after the host plugins are brought to their active
   * builds: removals that waited for the host finish here.
   */
  readonly afterStart?: (owner: UserId) => Promise<void>;
  readonly onState?: (state: PluginHostState) => void;
  readonly onError: (error: unknown, context: string) => void;
}

/** Mirrors a report's wake time the way the host arms its alarm (`worker/host.ts`, `#take`). */
function mirroredWake(
  source: CallbackInput<"/report">["source"],
  reported: number | null,
  stored: Date | null,
): Date | null {
  // A wake answers for the plugin's whole schedule; any other call may only bring it earlier.
  if (source === "wake" || source === "alarm" || source === "queued")
    return reported === null ? null : new Date(reported);
  if (reported === null) return stored;
  return stored && stored.getTime() <= reported ? stored : new Date(reported);
}

const ownerContext = { caller: pluginOwnerId, mode: "automatic" } as const;

export function createPluginHost(options: PluginHostServicesOptions) {
  const store = new PluginHostStore(options.database);
  const plugins = new PluginStore(options.database);
  const invocations = new HostInvocations();
  const grants = new HostGrants(invocations, options.engine);
  const settings = new HostSettings(options.vault, store);
  let wakeAt: number | null = null;
  const refreshWake = async () => {
    wakeAt = (await store.nextWakeAt())?.getTime() ?? null;
  };

  const base: HostBaseHandlers = {
    "/capabilities/settings/read": async ({ invocation }) => ({
      ok: true,
      value: { ...(await settings.read(invocation.plugin)), url: null },
    }),
    "/capabilities/pages/changed": async ({ invocation }) => {
      options.dataChanged(await options.owner(), invocation.plugin);
      return { ok: true };
    },
    // The Home keeps no plugin telemetry yet; accepted so the plugin does not retry it.
    "/capabilities/telemetry/export": async () => ({ ok: true }),
    // A call that failed reports too: its wake time is the plugin's schedule all the same.
    "/report": async ({ invocation, input }): Promise<CallbackOutput<"/report">> => {
      const { report, source } = input;
      const stored = await store.state(invocation.plugin);
      const mirrored: PluginHostReport = {
        nextWakeAt: mirroredWake(source, report.nextWakeAt, stored?.nextWakeAt ?? null),
        failure: report.status.failure,
        parked: report.status.parked,
      };
      await store.report(invocation.plugin, mirrored);
      await refreshWake();
      if (report.pagesChanged) options.dataChanged(await options.owner(), invocation.plugin);
      await options.background?.report(invocation.plugin, input);
      return { ok: true };
    },
  };

  let readyGeneration = 0;
  let part: HostPart | undefined;
  const started = async () => {
    const owner = await options.owner();
    await refreshWake();
    await part?.reconcile(owner);
    await options.afterStart?.(owner);
  };

  const process = new PluginHostProcess({
    dataDirectory: options.dataDirectory,
    credentialKey: Uint8Array.from(options.credentialKey),
    selfOrigin: options.selfOrigin,
    ...(options.npmRegistry === undefined ? {} : { npmRegistry: options.npmRegistry }),
    ...(options.artifact === undefined ? {} : { artifact: options.artifact }),
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    invocations,
    handlers: grants.handlers(base),
    nextWakeAt: () => wakeAt,
    onState: (state) => {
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
    /** What a host plugin's screens show of its code: the listed tools, skills and background. */
    async code(owner: UserId, pluginId: string): Promise<HostCodeView> {
      const app = (await tools.plugins(owner)).find(({ id }) => id === pluginId);
      if (!app) return { tools: [], skills: [], schedules: [], workflows: [] };
      const [listed, skills, background] = await Promise.all([
        store.tools(owner, [pluginId]),
        hostSkillSummaries(tools, app, ownerContext),
        options.background?.code(owner, pluginId) ?? { schedules: [], workflows: [] },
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
        ...background,
      };
    },
    /** Begins supervising, and collects builds no version names. Starts no host. */
    async start(): Promise<void> {
      process.start();
      await refreshWake();
      await builds.collectGarbage(store);
    },
    close(): Promise<void> {
      return process.close();
    },
  };
}

export type PluginHostServices = ReturnType<typeof createPluginHost>;
