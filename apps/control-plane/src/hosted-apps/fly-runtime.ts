import { setTimeout as delay } from "node:timers/promises";
import type { HostedAppId, HostedAppKey } from "@opensteer/control-plane-protocol";

export interface HostedAppProvisionedResources {
  readonly runtimeAppName: string;
  readonly runtimeMachineId?: string | null;
  readonly runtimeVolumeId?: string | null;
}

export interface HostedAppDeployRuntimeInput {
  readonly hostedAppId: HostedAppId;
  readonly appKey: HostedAppKey;
  readonly imageRef: string;
  readonly startCommand: string;
  readonly edgeSecret: string;
  readonly env: Readonly<Record<string, string>>;
  readonly persistentData: boolean;
  readonly existingRuntimeAppName: string | null;
  readonly existingMachineId: string | null;
  readonly existingVolumeId: string | null;
  /** Invoked as soon as Fly creates app/volume/machine resources, before startup wait. */
  readonly onResourcesProvisioned?: (resources: HostedAppProvisionedResources) => Promise<void>;
  /** Told when the machine runs and the app is being asked whether it answers. */
  readonly onStage?: (stage: "checking") => Promise<void>;
  /**
   * The live image and its environment, put back if this deploy does not answer; null when
   * nothing is live.
   */
  readonly rollback: {
    readonly imageRef: string;
    readonly env: Readonly<Record<string, string>>;
    readonly persistentData: boolean;
  } | null;
  readonly signal?: AbortSignal;
}

/** The header the app's own proxy requires; only the gateway and deploy checks know its value. */
export const hostedAppEdgeAuthHeader = "x-opensteer-edge-auth";

/**
 * A deploy that did not answer. `liveLost` says the previous live copy could not be put back,
 * so nothing verified is running any more.
 */
export class HostedAppDeployError extends Error {
  readonly stage: "starting" | "checking";
  readonly liveLost: boolean;
  constructor(stage: "starting" | "checking", message: string, liveLost: boolean) {
    super(message);
    this.name = "HostedAppDeployError";
    this.stage = stage;
    this.liveLost = liveLost;
  }
}

export interface HostedAppRuntimeDeployment {
  readonly runtimeAppName: string;
  readonly runtimeMachineId: string;
  readonly runtimeVolumeId: string | null;
  readonly upstreamUrl: string;
}

export interface HostedAppRuntimeLogs {
  readonly logs: string;
  readonly truncated: boolean;
}

export interface HostedAppRuntime {
  /** Ensures the runtime app/registry repository and public routing exist before image push. */
  ensureApp?(appName: string): Promise<void>;
  /** Runs this image on the app's machine and returns once it answers a request. */
  deploy(input: HostedAppDeployRuntimeInput): Promise<HostedAppRuntimeDeployment>;
  destroy(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string | null;
    readonly runtimeVolumeId: string | null;
  }): Promise<void>;
  getLogs(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
  }): Promise<HostedAppRuntimeLogs>;
}

export interface FlyMachinesHostedAppRuntimeConfig {
  readonly apiToken: string;
  readonly orgSlug: string;
  readonly region: string;
  readonly apiBaseUrl?: string;
  readonly graphqlUrl?: string;
  readonly guestMemoryMb?: number;
  readonly guestCpus?: number;
  readonly volumeSizeGb?: number;
  readonly fetch?: typeof fetch;
  /** How long a machine may take to start, then the app to answer. */
  readonly startTimeoutMs?: number;
  readonly answerTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

const defaultFlyApiBaseUrl = "https://api.machines.dev/v1";
const defaultFlyGraphqlUrl = "https://api.fly.io/graphql";
const maxLogsBytes = 64 * 1_024;

function flyAuthorizationHeader(apiToken: string): string {
  const trimmed = apiToken.trim();
  if (/^(?:FlyV1|Bearer)\s+/iu.test(trimmed)) return trimmed;
  return `Bearer ${trimmed}`;
}

/**
 * Runs each hosted server app in its own isolated Fly.io Firecracker microVM
 * with scale-to-zero (`autostop: "stop"`, `autostart: true`,
 * `min_machines_running: 0`), 512 MB shared-cpu-1x by default, optional 1 GB
 * persistent `/data` volume, and `OPENSTEER_EDGE_SECRET` injected for the
 * container's `opensteer-app-proxy` gate.
 */
export class FlyMachinesHostedAppRuntime implements HostedAppRuntime {
  readonly #apiBaseUrl: string;
  readonly #graphqlUrl: string | undefined;
  readonly #authHeader: string;
  readonly #orgSlug: string;
  readonly #region: string;
  readonly #guestMemoryMb: number;
  readonly #guestCpus: number;
  readonly #volumeSizeGb: number;
  readonly #fetch: typeof fetch;
  readonly #startTimeoutMs: number;
  readonly #answerTimeoutMs: number;
  readonly #pollIntervalMs: number;

  constructor(config: FlyMachinesHostedAppRuntimeConfig) {
    this.#apiBaseUrl = (config.apiBaseUrl ?? defaultFlyApiBaseUrl).replace(/\/+$/u, "");
    this.#graphqlUrl =
      config.graphqlUrl ??
      (this.#apiBaseUrl === defaultFlyApiBaseUrl ? defaultFlyGraphqlUrl : undefined);
    this.#authHeader = flyAuthorizationHeader(config.apiToken);
    this.#orgSlug = config.orgSlug;
    this.#region = config.region;
    this.#guestMemoryMb = config.guestMemoryMb ?? 512;
    this.#guestCpus = config.guestCpus ?? 1;
    this.#volumeSizeGb = config.volumeSizeGb ?? 1;
    this.#fetch = config.fetch ?? fetch;
    this.#startTimeoutMs = config.startTimeoutMs ?? 90_000;
    this.#answerTimeoutMs = config.answerTimeoutMs ?? 90_000;
    this.#pollIntervalMs = config.pollIntervalMs ?? 1_000;
  }

  async ensureApp(appName: string): Promise<void> {
    await this.#ensureApp(appName);
    await this.#ensureSharedIp(appName);
  }

  async deploy(input: HostedAppDeployRuntimeInput): Promise<HostedAppRuntimeDeployment> {
    const appName = input.existingRuntimeAppName ?? `os-app-${input.appKey}`;
    await this.ensureApp(appName);
    if (!input.existingRuntimeAppName) {
      await input.onResourcesProvisioned?.({
        runtimeAppName: appName,
        runtimeVolumeId: input.existingVolumeId,
        runtimeMachineId: input.existingMachineId,
      });
    }

    let volumeId = input.existingVolumeId;
    if (input.persistentData && !volumeId) {
      volumeId = await this.#createVolume(appName);
      await input.onResourcesProvisioned?.({
        runtimeAppName: appName,
        runtimeVolumeId: volumeId,
        runtimeMachineId: input.existingMachineId,
      });
    }

    const machineConfig = (
      image: string,
      env: Readonly<Record<string, string>>,
      mountVolumeId: string | null,
    ) => ({
      image,
      env: {
        ...env,
        OPENSTEER_EDGE_SECRET: input.edgeSecret,
        OPENSTEER_PUBLIC_PORT: "8080",
        OPENSTEER_APP_PORT: "49152",
      },
      guest: {
        cpu_kind: "shared",
        cpus: this.#guestCpus,
        memory_mb: this.#guestMemoryMb,
      },
      services: [
        {
          protocol: "tcp",
          internal_port: 8080,
          autostop: "stop",
          autostart: true,
          min_machines_running: 0,
          force_instance_key: null,
          ports: [
            { port: 443, handlers: ["tls", "http"] },
            { port: 80, handlers: ["http"] },
          ],
          concurrency: {
            type: "requests",
            hard_limit: 50,
            soft_limit: 25,
          },
        },
      ],
      ...(mountVolumeId ? { mounts: [{ volume: mountVolumeId, path: "/data" }] } : {}),
      restart: {
        policy: "on-failure",
        max_retries: 5,
      },
      metadata: {
        opensteer_hosted_app_id: input.hostedAppId,
      },
    });

    const deployMountVolumeId = input.persistentData ? volumeId : null;
    const deployConfig = machineConfig(input.imageRef, input.env, deployMountVolumeId);
    let machineId: string;
    let expectedInstanceId: string | undefined;
    let mutatedExistingMachine = false;
    if (input.existingMachineId) {
      mutatedExistingMachine = true;
      const updated = await this.#tryUpdateMachine(
        appName,
        input.existingMachineId,
        deployConfig,
        input.signal,
      );
      if (updated) {
        machineId = input.existingMachineId;
        expectedInstanceId = updated.instance_id;
      } else {
        // Externally destroyed machine (404): provision a fresh machine so retries recover.
        const created = await this.#requestJson<{ id: string; instance_id?: string }>(
          "POST",
          `/apps/${encodeURIComponent(appName)}/machines`,
          { name: "app", region: this.#region, config: deployConfig },
          input.signal,
        );
        machineId = created.id;
        expectedInstanceId = created.instance_id;
        await input.onResourcesProvisioned?.({
          runtimeAppName: appName,
          runtimeMachineId: machineId,
          runtimeVolumeId: volumeId,
        });
      }
    } else {
      const created = await this.#requestJson<{ id: string; instance_id?: string }>(
        "POST",
        `/apps/${encodeURIComponent(appName)}/machines`,
        { name: "app", region: this.#region, config: deployConfig },
        input.signal,
      );
      machineId = created.id;
      expectedInstanceId = created.instance_id;
      await input.onResourcesProvisioned?.({
        runtimeAppName: appName,
        runtimeMachineId: machineId,
        runtimeVolumeId: volumeId,
      });
    }

    const upstreamUrl = `https://${appName}.fly.dev`;
    let stage: "starting" | "checking" = "starting";
    try {
      await this.#runUntilStarted(appName, machineId, expectedInstanceId, input.signal);
      stage = "checking";
      await input.onStage?.("checking");
      await this.#waitUntilAnswers(upstreamUrl, input.edgeSecret, input.signal);
    } catch (error) {
      if (input.signal?.aborted && (!mutatedExistingMachine || !input.rollback)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (!input.rollback) throw new HostedAppDeployError(stage, message, false);
      // The update replaced the live copy in place: put the live image back before answering.
      // When aborted by orderly shutdown, use a fresh bounded signal so rollback still finishes.
      const rollbackSignal = input.signal?.aborted ? AbortSignal.timeout(15_000) : input.signal;
      try {
        const rollbackMountVolumeId = input.rollback.persistentData ? input.existingVolumeId : null;
        const rolled = await this.#updateMachine(
          appName,
          machineId,
          machineConfig(input.rollback.imageRef, input.rollback.env, rollbackMountVolumeId),
          rollbackSignal,
        );
        await this.#runUntilStarted(appName, machineId, rolled.instance_id, rollbackSignal);
        await this.#waitUntilAnswers(upstreamUrl, input.edgeSecret, rollbackSignal);
      } catch (rollbackError) {
        if (rollbackSignal?.aborted && !input.signal?.aborted) throw rollbackError;
        const detail =
          rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new HostedAppDeployError(
          stage,
          `${message}\nThe previous version could not be restored: ${detail}`,
          true,
        );
      }
      if (input.signal?.aborted) throw error;
      throw new HostedAppDeployError(stage, message, false);
    }

    return {
      runtimeAppName: appName,
      runtimeMachineId: machineId,
      runtimeVolumeId: volumeId,
      upstreamUrl,
    };
  }

  async #updateMachine(
    appName: string,
    machineId: string,
    config: unknown,
    signal?: AbortSignal,
  ): Promise<{ readonly id?: string; readonly instance_id?: string }> {
    return this.#requestJson<{ id?: string; instance_id?: string }>(
      "POST",
      `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`,
      { region: this.#region, config },
      signal,
    );
  }

  async #tryUpdateMachine(
    appName: string,
    machineId: string,
    config: unknown,
    signal?: AbortSignal,
  ): Promise<{ readonly id?: string; readonly instance_id?: string } | null> {
    const path = `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`;
    const response = await this.#rawRequest("POST", path, { region: this.#region, config }, signal);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new Error(`Fly Machines API POST ${path} failed (HTTP ${response.status}): ${detail}`);
    }
    return (await response.json()) as { id?: string; instance_id?: string };
  }

  /**
   * Brings the updated machine instance to `started`. Fly leaves a machine that was stopped when
   * it was updated stopped, and on a warm update the old instance briefly reports `started` until
   * the new `instance_id` replaces it. Waiting for `expectedInstanceId` prevents probing the old
   * container, and requesting `/start` at most once per settling cycle avoids hammering a crash loop.
   */
  async #runUntilStarted(
    appName: string,
    machineId: string,
    expectedInstanceId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const path = `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`;
    const deadline = Date.now() + this.#startTimeoutMs;
    let state = "unknown";
    let startAccepted = false;
    let sawStarting = false;
    for (;;) {
      signal?.throwIfAborted();
      const machine = await this.#requestJson<{ state?: string; instance_id?: string }>(
        "GET",
        path,
        undefined,
        signal,
      );
      state = machine.state ?? "unknown";
      const instanceMatches =
        !expectedInstanceId || !machine.instance_id || machine.instance_id === expectedInstanceId;
      if (state === "started" && instanceMatches) return;
      if (state === "destroyed" || state === "destroying" || state === "failed") break;
      if (instanceMatches) {
        if (state === "starting") {
          sawStarting = true;
        } else if (state === "stopped" && sawStarting) {
          // The new instance started and immediately exited back to stopped (crash loop).
          break;
        } else if (
          (state === "stopped" || state === "suspended" || state === "created") &&
          !startAccepted
        ) {
          // A machine still settling may refuse to start; only stop re-sending once accepted.
          const started = await this.#rawRequest("POST", `${path}/start`, {}, signal);
          await started.body?.cancel();
          if (started.ok) startAccepted = true;
        }
      }
      if (Date.now() >= deadline) break;
      await delay(this.#pollIntervalMs, undefined, { signal });
    }
    throw new Error(`The cloud machine did not start (it is ${state}).`);
  }

  /**
   * Asks the app for its home page through its own proxy until the app answers without a proxy
   * auth rejection (403) or server/gateway error (5xx).
   */
  async #waitUntilAnswers(
    upstreamUrl: string,
    edgeSecret: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + this.#answerTimeoutMs;
    let last = "no answer";
    for (;;) {
      signal?.throwIfAborted();
      try {
        const timeout = AbortSignal.timeout(30_000);
        const response = await this.#fetch(`${upstreamUrl}/`, {
          method: "GET",
          headers: { [hostedAppEdgeAuthHeader]: edgeSecret },
          redirect: "manual",
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
        await response.body?.cancel();
        if (response.status >= 200 && response.status < 500 && response.status !== 403) return;
        last = `HTTP ${response.status}`;
      } catch (error) {
        if (signal?.aborted) throw error;
        last = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() >= deadline) break;
      await delay(this.#pollIntervalMs, undefined, { signal });
    }
    throw new Error(`The app did not answer requests (${last}).`);
  }

  async destroy(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string | null;
    readonly runtimeVolumeId: string | null;
  }): Promise<void> {
    const response = await this.#rawRequest(
      "DELETE",
      `/apps/${encodeURIComponent(deployment.runtimeAppName)}?force=true`,
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return;
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new Error(`Fly app destroy failed (HTTP ${response.status}): ${detail}`);
    }
    await response.body?.cancel();
  }

  async getLogs(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
  }): Promise<HostedAppRuntimeLogs> {
    const sections: string[] = [];

    // 1. Fetch container stdout/stderr logs from Fly's Logs API when reachable.
    const appLogs = await this.#fetchAppStdoutLogs(
      deployment.runtimeAppName,
      deployment.runtimeMachineId,
    );
    if (appLogs) {
      sections.push(appLogs);
    }

    // 2. Also fetch Machine lifecycle events so startup/OOM/exit diagnostics are always visible.
    const response = await this.#rawRequest(
      "GET",
      `/apps/${encodeURIComponent(deployment.runtimeAppName)}/machines/${encodeURIComponent(deployment.runtimeMachineId)}/events`,
    );
    if (response.ok) {
      const events = (await response.json()) as Array<{
        readonly timestamp?: number;
        readonly type?: string;
        readonly status?: string;
        readonly source?: string;
        readonly request?: { readonly exit_event?: { readonly exit_code?: number } };
      }>;
      const eventLines = events
        .slice(0, 50)
        .reverse()
        .map((event) => {
          const ts = event.timestamp ? new Date(event.timestamp).toISOString() : "";
          const exitCode = event.request?.exit_event?.exit_code;
          const exitPart = exitCode !== undefined ? ` (exit ${exitCode})` : "";
          return `${ts} [${event.source ?? "machine"}] ${event.type ?? "event"} -> ${event.status ?? ""}${exitPart}`.trim();
        });
      if (eventLines.length > 0) {
        sections.push(
          appLogs
            ? `--- Machine lifecycle events ---\n${eventLines.join("\n")}`
            : `--- Machine lifecycle events (runtime stdout/stderr unavailable) ---\n${eventLines.join("\n")}`,
        );
      }
    } else {
      await response.body?.cancel();
    }

    const full = sections.join("\n\n");
    const truncated = full.length > maxLogsBytes;
    return {
      logs: truncated ? full.slice(-maxLogsBytes) : full,
      truncated,
    };
  }

  async #fetchAppStdoutLogs(appName: string, machineId: string): Promise<string> {
    if (this.#apiBaseUrl !== defaultFlyApiBaseUrl) return "";
    try {
      const url = `https://api.fly.io/api/v1/apps/${encodeURIComponent(appName)}/logs?instance=${encodeURIComponent(machineId)}`;
      const response = await this.#fetch(url, {
        method: "GET",
        headers: {
          authorization: this.#authHeader,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return "";
      }
      const payload = (await response.json()) as {
        readonly data?: readonly {
          readonly attributes?: {
            readonly timestamp?: string;
            readonly level?: string;
            readonly message?: string;
          };
        }[];
      };
      if (!Array.isArray(payload.data) || payload.data.length === 0) return "";
      return payload.data
        .slice(-200)
        .map((entry) => {
          const attrs = entry.attributes;
          const ts = attrs?.timestamp ?? "";
          const level = attrs?.level ? `[${attrs.level}]` : "";
          const message = attrs?.message ?? "";
          return `${ts} ${level} ${message}`.trim();
        })
        .filter(Boolean)
        .join("\n");
    } catch {
      return "";
    }
  }

  async #ensureApp(appName: string): Promise<void> {
    const response = await this.#rawRequest("POST", "/apps", {
      app_name: appName,
      org_slug: this.#orgSlug,
    });
    if (response.ok || response.status === 422) {
      await response.body?.cancel();
      return;
    }
    const detail = (await response.text().catch(() => "")).slice(0, 400);
    throw new Error(`Fly app create failed (HTTP ${response.status}): ${detail}`);
  }

  async #ensureSharedIp(appName: string): Promise<void> {
    if (!this.#graphqlUrl) return;
    const inspect = await this.#graphqlRequest<{
      readonly app?: {
        readonly sharedIpAddress?: string | null;
        readonly ipAddresses?: {
          readonly nodes?: readonly { readonly type?: string; readonly address?: string }[];
        };
      } | null;
    }>(
      `query($appName: String!) {
        app(name: $appName) {
          sharedIpAddress
          ipAddresses {
            nodes { type address }
          }
        }
      }`,
      { appName },
    );
    if (inspect.app?.sharedIpAddress) {
      return;
    }
    const nodes = inspect.app?.ipAddresses?.nodes ?? [];
    if (nodes.some((node) => node.type === "shared_v4" || node.type === "v4")) {
      return;
    }
    await this.#graphqlRequest(
      `mutation($appId: ID!) {
        allocateIpAddress(input: { appId: $appId, type: shared_v4 }) {
          ipAddress { id address type }
        }
      }`,
      { appId: appName },
    );
  }

  async #graphqlRequest<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    if (!this.#graphqlUrl) {
      throw new Error("Fly GraphQL URL is not configured");
    }
    const response = await this.#fetch(this.#graphqlUrl, {
      method: "POST",
      headers: {
        authorization: this.#authHeader,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new Error(`Fly GraphQL API failed (HTTP ${response.status}): ${detail}`);
    }
    const payload = (await response.json()) as {
      readonly data?: T;
      readonly errors?: readonly { readonly message?: string }[];
    };
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const detail = payload.errors
        .map((err) => err.message ?? "GraphQL error")
        .join("; ")
        .slice(0, 400);
      throw new Error(`Fly GraphQL API error: ${detail}`);
    }
    return payload.data as T;
  }

  async #createVolume(appName: string): Promise<string> {
    const created = await this.#requestJson<{ id: string }>(
      "POST",
      `/apps/${encodeURIComponent(appName)}/volumes`,
      {
        name: "os_data",
        region: this.#region,
        size_gb: this.#volumeSizeGb,
      },
    );
    return created.id;
  }

  async #requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.#rawRequest(method, path, body, signal);
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new Error(
        `Fly Machines API ${method} ${path} failed (HTTP ${response.status}): ${detail}`,
      );
    }
    return (await response.json()) as T;
  }

  async #rawRequest(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(70_000);
    return this.#fetch(`${this.#apiBaseUrl}${path}`, {
      method,
      headers: {
        authorization: this.#authHeader,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
  }
}

/**
 * In-memory hosted app runtime for fast unit and integration tests. `answers` decides whether a
 * deployed image answers requests; one that does not is rolled back like the Fly runtime does.
 */
export class MemoryHostedAppRuntime implements HostedAppRuntime {
  readonly deployments = new Map<
    string,
    {
      input: HostedAppDeployRuntimeInput;
      imageRef: string;
      machineId: string;
      volumeId: string | null;
      upstreamUrl: string;
      logs: string;
    }
  >();

  readonly #upstreamUrlForApp: (input: HostedAppDeployRuntimeInput) => string;
  readonly #answers: (input: HostedAppDeployRuntimeInput) => boolean | Promise<boolean>;

  constructor(
    options: {
      readonly upstreamUrlForApp?: (input: HostedAppDeployRuntimeInput) => string;
      readonly answers?: (input: HostedAppDeployRuntimeInput) => boolean | Promise<boolean>;
    } = {},
  ) {
    this.#upstreamUrlForApp =
      options.upstreamUrlForApp ?? ((input) => `http://127.0.0.1:1/${input.appKey}`);
    this.#answers = options.answers ?? (() => true);
  }

  async deploy(input: HostedAppDeployRuntimeInput): Promise<HostedAppRuntimeDeployment> {
    const appName = input.existingRuntimeAppName ?? `os-app-${input.appKey}`;
    const machineId = input.existingMachineId ?? `mach_${input.appKey.slice(0, 12)}`;
    const volumeId = input.persistentData
      ? (input.existingVolumeId ?? `vol_${input.appKey.slice(0, 12)}`)
      : input.existingVolumeId;
    if (!input.existingMachineId) {
      await input.onResourcesProvisioned?.({
        runtimeAppName: appName,
        runtimeMachineId: machineId,
        runtimeVolumeId: volumeId,
      });
    }
    const upstreamUrl = this.#upstreamUrlForApp(input);
    const previous = this.deployments.get(appName);
    this.deployments.set(appName, {
      input,
      imageRef: input.imageRef,
      machineId,
      volumeId,
      upstreamUrl,
      logs: `${previous?.logs ?? ""}started ${input.startCommand}\n`,
    });
    await input.onStage?.("checking");
    if (!(await this.#answers(input))) {
      if (previous && input.rollback) {
        this.deployments.set(appName, { ...previous, logs: `${previous.logs}rolled back\n` });
      }
      throw new HostedAppDeployError(
        "checking",
        "The app did not answer requests (HTTP 502).",
        false,
      );
    }
    return {
      runtimeAppName: appName,
      runtimeMachineId: machineId,
      runtimeVolumeId: volumeId,
      upstreamUrl,
    };
  }

  async destroy(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string | null;
    readonly runtimeVolumeId: string | null;
  }): Promise<void> {
    this.deployments.delete(deployment.runtimeAppName);
  }

  async getLogs(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
  }): Promise<HostedAppRuntimeLogs> {
    const entry = this.deployments.get(deployment.runtimeAppName);
    return { logs: entry?.logs ?? "", truncated: false };
  }
}
