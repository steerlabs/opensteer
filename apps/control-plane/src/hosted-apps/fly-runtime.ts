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
  deploy(input: HostedAppDeployRuntimeInput): Promise<HostedAppRuntimeDeployment>;
  stop(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
  }): Promise<void>;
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

    const machineConfig = {
      image: input.imageRef,
      env: {
        ...input.env,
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
      ...(volumeId ? { mounts: [{ volume: volumeId, path: "/data" }] } : {}),
      restart: {
        policy: "on-failure",
        max_retries: 5,
      },
      metadata: {
        opensteer_hosted_app_id: input.hostedAppId,
      },
    };

    let machineId: string;
    let instanceId: string | undefined;
    if (input.existingMachineId) {
      const updated = await this.#requestJson<{ id: string; instance_id?: string }>(
        "POST",
        `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(input.existingMachineId)}`,
        { region: this.#region, config: machineConfig },
      );
      machineId = updated.id;
      instanceId = updated.instance_id;
    } else {
      const created = await this.#requestJson<{ id: string; instance_id?: string }>(
        "POST",
        `/apps/${encodeURIComponent(appName)}/machines`,
        { name: "app", region: this.#region, config: machineConfig },
      );
      machineId = created.id;
      instanceId = created.instance_id;
      await input.onResourcesProvisioned?.({
        runtimeAppName: appName,
        runtimeMachineId: machineId,
        runtimeVolumeId: volumeId,
      });
    }

    await this.#waitForState(appName, machineId, "started", instanceId);

    return {
      runtimeAppName: appName,
      runtimeMachineId: machineId,
      runtimeVolumeId: volumeId,
      upstreamUrl: `https://${appName}.fly.dev`,
    };
  }

  async stop(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
  }): Promise<void> {
    const response = await this.#rawRequest(
      "POST",
      `/apps/${encodeURIComponent(deployment.runtimeAppName)}/machines/${encodeURIComponent(deployment.runtimeMachineId)}/stop`,
      {},
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return;
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new Error(`Fly machine stop failed (HTTP ${response.status}): ${detail}`);
    }
    await response.body?.cancel();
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

  async #waitForState(
    appName: string,
    machineId: string,
    state: "started" | "stopped",
    instanceId?: string,
  ): Promise<void> {
    const query = new URLSearchParams({ state, timeout: "60" });
    if (instanceId) query.set("instance_id", instanceId);
    const response = await this.#rawRequest(
      "GET",
      `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/wait?${query.toString()}`,
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new Error(
        `Fly machine failed to reach '${state}' (HTTP ${response.status}): ${detail}`,
      );
    }
    await response.body?.cancel();
  }

  async #requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.#rawRequest(method, path, body);
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new Error(
        `Fly Machines API ${method} ${path} failed (HTTP ${response.status}): ${detail}`,
      );
    }
    return (await response.json()) as T;
  }

  async #rawRequest(method: string, path: string, body?: unknown): Promise<Response> {
    return this.#fetch(`${this.#apiBaseUrl}${path}`, {
      method,
      headers: {
        authorization: this.#authHeader,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(70_000),
    });
  }
}

/**
 * In-memory hosted app runtime for fast unit and integration tests.
 */
export class MemoryHostedAppRuntime implements HostedAppRuntime {
  readonly deployments = new Map<
    string,
    {
      input: HostedAppDeployRuntimeInput;
      state: "running" | "stopped";
      machineId: string;
      volumeId: string | null;
      upstreamUrl: string;
      logs: string;
    }
  >();

  readonly #upstreamUrlForApp: (input: HostedAppDeployRuntimeInput) => string;

  constructor(
    options: { readonly upstreamUrlForApp?: (input: HostedAppDeployRuntimeInput) => string } = {},
  ) {
    this.#upstreamUrlForApp =
      options.upstreamUrlForApp ?? ((input) => `http://127.0.0.1:1/${input.appKey}`);
  }

  async deploy(input: HostedAppDeployRuntimeInput): Promise<HostedAppRuntimeDeployment> {
    const appName = input.existingRuntimeAppName ?? `os-app-${input.appKey}`;
    const machineId = input.existingMachineId ?? `mach_${input.appKey.slice(0, 12)}`;
    const volumeId = input.persistentData
      ? (input.existingVolumeId ?? `vol_${input.appKey.slice(0, 12)}`)
      : input.existingVolumeId;
    const upstreamUrl = this.#upstreamUrlForApp(input);
    this.deployments.set(appName, {
      input,
      state: "running",
      machineId,
      volumeId,
      upstreamUrl,
      logs: `started ${input.startCommand}\n`,
    });
    return {
      runtimeAppName: appName,
      runtimeMachineId: machineId,
      runtimeVolumeId: volumeId,
      upstreamUrl,
    };
  }

  async stop(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
  }): Promise<void> {
    const entry = this.deployments.get(deployment.runtimeAppName);
    if (entry) {
      entry.state = "stopped";
      entry.logs += "stopped\n";
    }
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
