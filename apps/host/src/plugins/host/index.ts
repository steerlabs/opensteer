/**
 * The plugin host's services for one Home, built together: the supervised process, its client,
 * the capability handlers that answer the worker, the build files, the store and the code part the
 * publisher drives. Nothing starts the host here: the first request that needs it does, so a Home
 * without new-format plugins never runs it.
 */
import type { AesGcmSecretVault } from "@opensteer/access";
import type { UserId } from "@opensteer/core";
import {
  PluginHostStore,
  PluginStore,
  type DatabaseSchema,
  type PluginHostReport,
} from "@opensteer/database";
import type { CallbackInput, CallbackOutput } from "@opensteer/plugin-host/protocol";
import type { Kysely } from "kysely";
import type { PluginService } from "../plugin-service.js";
import { HostBuildFiles } from "./host-builds.js";
import {
  HostInvocations,
  type HostCapabilityHandlers,
  type HostInvocation,
} from "./host-capabilities.js";
import { PluginHostClient } from "./host-client.js";
import { HostGrants } from "./host-grants.js";
import { HostPart } from "./host-part.js";
import { PluginHostProcess, type PluginHostState } from "./host-process.js";
import { HostSettings } from "./host-settings.js";

export { HostPart, type HostBuilt } from "./host-part.js";
export { HostGrants, type HostGrant } from "./host-grants.js";
export type { PluginHostState } from "./host-process.js";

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
  /** Seals the settings the Home generates for plugins. */
  readonly vault: Pick<AesGcmSecretVault, "seal" | "open">;
  /** The plugin engine, which keeps every plugin's linked accounts. Built after these services. */
  readonly engine: () => PluginService;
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

/**
 * Lists the active build's tools for the agent surface after an activation or a link change.
 * Nothing reads host tools yet, so the agent surface lists none and this has nothing to do.
 */
export async function listHostTools(
  _owner: UserId,
  _pluginId: string,
  _build: string,
): Promise<void> {}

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

const notLinked = {
  ok: false,
  error: { reason: "NotLinked", message: "That account is not linked for this call." },
} as const;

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

  const accounts = async <T>(
    invocation: HostInvocation,
    use: (seam: NonNullable<ReturnType<HostGrants["accounts"]>>) => Promise<T>,
  ): Promise<T | typeof notLinked> => {
    const seam = grants.accounts(invocation);
    return seam ? use(seam) : notLinked;
  };

  const handlers: HostCapabilityHandlers = {
    "/capabilities/accounts/token": ({ invocation, input }) =>
      accounts(invocation, (seam) => seam.token(input)),
    "/capabilities/accounts/list": ({ invocation, input }) =>
      accounts(invocation, (seam) => seam.list(input)),
    "/capabilities/accounts/owners": ({ invocation, input }) =>
      accounts(invocation, (seam) => seam.owners(input)),
    "/capabilities/accounts/rejected": ({ invocation, input }) =>
      accounts(invocation, (seam) => seam.rejected(input)),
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
    invocations,
    handlers,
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
  part = new HostPart({
    client,
    running: () => process.state().status === "ready",
    builds,
    store,
    plugins,
    settings,
    grants,
    engine: options.engine,
    listTools: listHostTools,
    onError: (error) => options.onError(error, "plugin host follow-up"),
  });

  return {
    process,
    client,
    invocations,
    handlers,
    grants,
    builds,
    store,
    settings,
    part,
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
