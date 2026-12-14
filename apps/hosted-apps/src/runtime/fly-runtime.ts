import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { randomUUID } from "node:crypto";
import type { AppHostedHealth } from "@opensteer/core";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { HostedAppId, HostedAppKey } from "@opensteer/control-plane-protocol";

export const hostedAppEdgeAuthHeader = "x-opensteer-edge-auth";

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
  readonly onResourcesProvisioned?: (resources: HostedAppProvisionedResources) => Promise<void>;
  readonly onStage?: (stage: "checking") => Promise<void>;
  readonly rollback: {
    readonly edgeSecret: string;
    readonly imageRef: string;
    readonly env: Readonly<Record<string, string>>;
    readonly persistentData: boolean;
  } | null;
  readonly signal?: AbortSignal;
}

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
  /** Private Flycast URL (`http://[<flycast-ipv6>]:8080`) reachable ONLY from `edgeNetwork`. */
  readonly upstreamUrl: string;
  /** Restores the live release if cancellation wins the database commit. */
  readonly restorePrevious?: () => Promise<void>;
}

export interface HostedAppRuntimeLogs {
  readonly logs: string;
  readonly truncated: boolean;
}

export interface ListedRuntimeApp {
  readonly appName: string;
  readonly createdAt?: Date;
}

export interface HostedCommand {
  readonly hostedAppId: HostedAppId;
  readonly appName: string;
  readonly machineId: string;
  readonly edgeSecret: string;
  readonly command: string;
  readonly timeoutSeconds: number;
  readonly signal: AbortSignal;
}

export interface HostedCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface HostedAppRuntime {
  prepareBuild?(
    appKey: HostedAppKey,
    signal: AbortSignal,
  ): Promise<{ appName: string; registryToken: string }>;
  deploy(input: HostedAppDeployRuntimeInput): Promise<HostedAppRuntimeDeployment>;
  destroy(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string | null;
    readonly runtimeVolumeId: string | null;
  }): Promise<void>;
  destroyMachine(appName: string, machineId: string): Promise<void>;
  destroyVolume(appName: string, volumeId: string): Promise<void>;
  exec(input: HostedCommand): Promise<HostedCommandOutput>;
  health(appName: string, machineId: string): Promise<AppHostedHealth>;
  getLogs(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
    readonly since?: Date;
  }): Promise<HostedAppRuntimeLogs>;
  /** Lists all `os-app-*` apps in the Fly tenant org for orphan reconciliation. */
  listApps?(): Promise<readonly ListedRuntimeApp[]>;
}

export interface FlyMachinesHostedAppRuntimeConfig {
  readonly apiToken: string;
  readonly orgSlug: string;
  readonly region: string;
  /** Custom Fly private network that the `edge` gateway runs on (one-way Flycast target). */
  readonly edgeNetwork: string;
  readonly apiBaseUrl?: string;
  readonly guestMemoryMb?: number;
  readonly guestCpus?: number;
  readonly volumeSizeGb?: number;
  readonly fetch?: typeof fetch;
  readonly startTimeoutMs?: number;
  readonly answerTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

const defaultFlyApiBaseUrl = "https://api.machines.dev/v1";
const hostedAppFlyPrefix = "os-app-v2-";
export function hostedAppFlyName(appKey: HostedAppKey): string {
  return `${hostedAppFlyPrefix}${appKey}`;
}

const maxLogsBytes = 64 * 1_024;

interface MachineObservation {
  readonly config?: {
    metadata?: { opensteer_hosted_app_id?: string };
    env?: { OPENSTEER_EDGE_SECRET?: string };
  };
  readonly state?: string;
  readonly instance_id?: string;
  readonly checks?: readonly { name: string; status: string; output?: string }[];
}

function flyAuthorizationHeader(apiToken: string): string {
  const trimmed = apiToken.trim();
  if (/^(?:FlyV1|Bearer)\s+/iu.test(trimmed)) return trimmed;
  // Match fly-go's Machines and logs clients. The logs endpoint requires
  // FlyV1 for macaroons, even when the Machines API also accepts Bearer.
  const macaroons = trimmed.split(/\s*,\s*/u).filter((token) => /^(?:fm1r|fm1a|fm2)_/u.test(token));
  if (macaroons.length) return `FlyV1 ${macaroons.join(",")}`;
  return `Bearer ${trimmed}`;
}

/**
 * Isolated Fly.io Firecracker MicroVM runtime for untrusted user server apps:
 * - Each app lives on its OWN custom private network (`net-<appKey>`), blocking
 *   all L3 lateral traffic between user apps and internal infra.
 * - Zero public IPs (no `.fly.dev` public exposure). Instead, allocates ONE free
 *   private Flycast IPv6 address targeted exclusively into `edgeNetwork`, which
 *   still gives native Fly Proxy `autostop: "stop"` + `autostart: true` scale-to-zero.
 * - Mounts the app's disk only for releases that request persistence.
 */
export class FlyMachinesHostedAppRuntime implements HostedAppRuntime {
  readonly #apiBaseUrl: string;
  readonly #authHeader: string;
  readonly #orgSlug: string;
  readonly #region: string;
  readonly #edgeNetwork: string;
  readonly #guestMemoryMb: number;
  readonly #guestCpus: number;
  readonly #volumeSizeGb: number;
  readonly #fetch: typeof fetch;
  readonly #startTimeoutMs: number;
  readonly #answerTimeoutMs: number;
  readonly #pollIntervalMs: number;

  constructor(config: FlyMachinesHostedAppRuntimeConfig) {
    this.#apiBaseUrl = (config.apiBaseUrl ?? defaultFlyApiBaseUrl).replace(/\/+$/u, "");
    this.#authHeader = flyAuthorizationHeader(config.apiToken);
    this.#orgSlug = config.orgSlug;
    this.#region = config.region;
    this.#edgeNetwork = config.edgeNetwork;
    this.#guestMemoryMb = config.guestMemoryMb ?? 512;
    this.#guestCpus = config.guestCpus ?? 1;
    this.#volumeSizeGb = config.volumeSizeGb ?? 1;
    this.#fetch = config.fetch ?? fetch;
    this.#startTimeoutMs = config.startTimeoutMs ?? 90_000;
    this.#answerTimeoutMs = config.answerTimeoutMs ?? 90_000;
    this.#pollIntervalMs = config.pollIntervalMs ?? 1_000;
  }

  async prepareBuild(
    appKey: HostedAppKey,
    signal: AbortSignal,
  ): Promise<{ appName: string; registryToken: string }> {
    const appName = hostedAppFlyName(appKey);
    await this.#ensureIsolatedApp(appName, `net-${appKey}`, signal);
    const { token } = await this.#requestJson<{ token: string }>(
      "POST",
      `/apps/${encodeURIComponent(appName)}/deploy_token`,
      { expiry: "15m" },
      signal,
    );
    if (!token) throw new Error("Fly did not issue an app-scoped registry token");
    return { appName, registryToken: token };
  }

  async verifyRestoredVolume(appKey: HostedAppKey, volumeId: string): Promise<string> {
    const appName = hostedAppFlyName(appKey);
    const path = `/apps/${encodeURIComponent(appName)}`;
    const app = await this.#requestJson<{ network: string; organization?: { slug: string } }>(
      "GET",
      path,
    );
    if (app.network !== `net-${appKey}` || app.organization?.slug !== this.#orgSlug) {
      throw new Error(`Restored volume for ${appName} is outside its tenant network`);
    }
    const volume = await this.#requestJson<{
      id: string;
      state: string;
      attached_machine_id?: string;
    }>("GET", `${path}/volumes/${encodeURIComponent(volumeId)}`);
    if (volume.id !== volumeId || volume.state !== "created" || volume.attached_machine_id) {
      throw new Error(`Restored volume for ${appName} is unavailable`);
    }
    return appName;
  }

  async deploy(input: HostedAppDeployRuntimeInput): Promise<HostedAppRuntimeDeployment> {
    const appName = input.existingRuntimeAppName ?? hostedAppFlyName(input.appKey);
    await this.#ensureIsolatedApp(appName, `net-${input.appKey}`, input.signal);
    if (!input.existingRuntimeAppName) {
      await input.onResourcesProvisioned?.({
        runtimeAppName: appName,
        runtimeVolumeId: input.existingVolumeId,
        runtimeMachineId: input.existingMachineId,
      });
    }

    const flycastIp = await this.#ensurePrivateFlycastIp(appName, input.signal);
    const upstreamUrl = `http://[${flycastIp}]:8080`;

    let volumeId = input.persistentData ? input.existingVolumeId : null;
    if (input.persistentData && !volumeId) {
      volumeId = await this.#createVolume(appName, input.signal);
      await input.onResourcesProvisioned?.({
        runtimeAppName: appName,
        runtimeVolumeId: volumeId,
      });
    }

    const machineConfig = (
      image: string,
      env: Readonly<Record<string, string>>,
      mountVolumeId: string | null,
      secret = input.edgeSecret,
    ) => ({
      image,
      env: {
        ...env,
        OPENSTEER_EDGE_SECRET: secret,
        OPENSTEER_PUBLIC_PORT: "8080",
        OPENSTEER_APP_PORT: "49152",
        OPENSTEER_DATA_DIR: mountVolumeId ? "/data" : "",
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
          ports: [{ port: 8080, handlers: ["http"] }],
          concurrency: {
            type: "requests",
            hard_limit: 50,
            soft_limit: 25,
          },
        },
      ],
      checks: {
        "opensteer-app-ready": {
          type: "http",
          port: 8080,
          method: "GET",
          path: "/.well-known/opensteer-app-ready",
          headers: [{ name: hostedAppEdgeAuthHeader, values: [secret] }],
          interval: "2s",
          timeout: "2s",
          grace_period: "1s",
        },
      },
      ...(mountVolumeId ? { mounts: [{ volume: mountVolumeId, path: "/data" }] } : {}),
      restart: { policy: "on-failure", max_retries: 5 },
      metadata: { opensteer_hosted_app_id: input.hostedAppId },
    });

    const deployConfig = machineConfig(input.imageRef, input.env, volumeId);

    // A Fly volume remains bound to its Machine even when a config update removes
    // the mount. Stage a new Machine when the physical attachment changes.
    let machineId =
      input.rollback?.persistentData === input.persistentData ? input.existingMachineId : null;
    let expectedInstanceId: string | undefined;
    let stage: "starting" | "checking" = "starting";
    const previous = input.rollback;
    const restorePrevious =
      previous && machineId
        ? async () => {
            if (!machineId) return;
            try {
              const mount = previous.persistentData ? input.existingVolumeId : null;
              const rolled = await this.#updateMachine(
                appName,
                machineId,
                machineConfig(previous.imageRef, previous.env, mount, previous.edgeSecret),
              );
              await this.#runUntilStarted(appName, machineId, rolled.instance_id);
              await this.#waitUntilAnswers(appName, machineId, rolled.instance_id);
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              throw new HostedAppDeployError(
                stage,
                `The previous version could not be restored: ${detail}`,
                true,
              );
            }
          }
        : undefined;

    input.signal?.throwIfAborted();
    try {
      const updated = machineId
        ? await this.#tryUpdateMachine(appName, machineId, deployConfig, input.signal)
        : null;
      if (updated && machineId) {
        expectedInstanceId = updated.instance_id;
      } else {
        const created = await this.#requestJson<{ id: string; instance_id?: string }>(
          "POST",
          `/apps/${encodeURIComponent(appName)}/machines`,
          { region: this.#region, config: deployConfig },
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
      await this.#runUntilStarted(appName, machineId, expectedInstanceId, input.signal);
      stage = "checking";
      await input.onStage?.("checking");
      await this.#waitUntilAnswers(appName, machineId, expectedInstanceId, input.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        await restorePrevious?.();
      } catch (restoreError) {
        const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
        throw new HostedAppDeployError(stage, `${message}\n${detail}`, true);
      }
      if (input.signal?.aborted) throw error;
      throw new HostedAppDeployError(stage, message, false);
    }

    return {
      runtimeAppName: appName,
      runtimeMachineId: machineId,
      runtimeVolumeId: volumeId,
      upstreamUrl,
      ...(restorePrevious ? { restorePrevious } : {}),
    };
  }

  async destroy(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string | null;
    readonly runtimeVolumeId: string | null;
  }): Promise<void> {
    const appPath = `/apps/${encodeURIComponent(deployment.runtimeAppName)}`;
    if (deployment.runtimeMachineId) {
      await this.destroyMachine(deployment.runtimeAppName, deployment.runtimeMachineId);
    }
    if (deployment.runtimeVolumeId) {
      await this.destroyVolume(deployment.runtimeAppName, deployment.runtimeVolumeId);
    }
    const appRes = await this.#rawRequest("DELETE", `${appPath}?force=true`);
    await appRes.body?.cancel();
    if (!appRes.ok && appRes.status !== 404) {
      throw new Error(`Failed to destroy Fly app (HTTP ${appRes.status})`);
    }
  }

  async destroyMachine(appName: string, machineId: string): Promise<void> {
    const path = `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}?force=true`;
    const response = await this.#rawRequest("DELETE", path);
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) {
      throw new Error(`Failed to destroy Fly machine (HTTP ${response.status})`);
    }
  }

  async exec(input: HostedCommand): Promise<HostedCommandOutput> {
    const { appName, machineId, signal } = input;
    const path =
      "/apps/" + encodeURIComponent(appName) + "/machines/" + encodeURIComponent(machineId);
    const observeRelease = async () => {
      const machine = await this.#observeMachine(path, signal);
      // The Machine ID may survive an in-place update. Each promotion rotates this value.
      if (
        machine?.config?.metadata?.opensteer_hosted_app_id !== input.hostedAppId ||
        machine.config.env?.OPENSTEER_EDGE_SECRET !== input.edgeSecret
      )
        throw new Error("The assigned Machine changed release");
      return machine;
    };
    const first = await observeRelease();
    if (first.state !== "started") {
      await this.#runUntilStarted(appName, machineId, undefined, signal);
      await observeRelease();
    }
    // No platform credentials are installed on a tenant Machine. Give the command
    // the same loopback address and persistent data path the app normally sees.
    const script = [
      'export PORT="$OPENSTEER_APP_PORT" HOST=127.0.0.1',
      'if [ -n "$OPENSTEER_DATA_DIR" ]; then export DATA_DIR="$OPENSTEER_DATA_DIR"; fi',
      "unset OPENSTEER_EDGE_SECRET OPENSTEER_PUBLIC_PORT OPENSTEER_APP_PORT OPENSTEER_DATA_DIR",
      input.command,
    ].join("\n");
    signal.throwIfAborted();
    const response = await this.#rawRequest(
      "POST",
      path + "/exec",
      {
        command: ["/bin/sh", "-c", script],
        timeout: input.timeoutSeconds,
      },
      signal,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Machine command was not confirmed");
    }
    const bytes = await readBoundedResponse(response, {
      maximumBytes: 256 * 1024,
      sizeError: () => new Error("Command output exceeded the response limit"),
    });
    const result = JSON.parse(new TextDecoder().decode(bytes)) as {
      exit_code: number;
      exit_signal?: number;
      stdout?: string;
      stderr?: string;
    };
    if (
      !Number.isInteger(result.exit_code) ||
      !Number.isInteger(result.exit_signal ?? 0) ||
      typeof (result.stdout ?? "") !== "string" ||
      typeof (result.stderr ?? "") !== "string"
    )
      throw new Error("Invalid Machine command result");
    return {
      exitCode: result.exit_signal ? 128 + result.exit_signal : result.exit_code,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }

  /** Read the assigned Machine's latest check without waking it or running tenant code. */
  async health(appName: string, machineId: string): Promise<AppHostedHealth> {
    const machine = await this.#observeMachine(
      `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`,
      AbortSignal.timeout(5_000),
    );
    if (!machine) return "unknown";
    if (machine.state === "stopped" || machine.state === "suspended") return "sleeping";
    if (machine.state === "starting" || machine.state === "created") return "starting";
    if (machine.state !== "started") return "unhealthy";
    const check = machine.checks?.find((entry) => entry.name === "opensteer-app-ready");
    return !check ? "unknown" : check.status === "passing" ? "ready" : "unhealthy";
  }

  async getLogs(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
    readonly since?: Date;
  }): Promise<HostedAppRuntimeLogs> {
    const url = new URL(
      `/api/v1/apps/${encodeURIComponent(deployment.runtimeAppName)}/logs`,
      "https://api.fly.io",
    );
    url.searchParams.set("instance", deployment.runtimeMachineId);
    const response = await this.#fetch(url, {
      headers: { authorization: this.#authHeader },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return { logs: "", truncated: false };
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Failed to read Fly app logs (HTTP ${response.status})`);
    }
    const bytes = await readBoundedResponse(response, {
      maximumBytes: 2 * 1024 * 1024,
      sizeError: () => new Error("Fly app logs exceeded the response limit"),
    });
    const payload: { data?: Array<{ attributes: { timestamp?: string; message: string } }> } =
      JSON.parse(new TextDecoder().decode(bytes));
    // A reused Machine may still have lines from a previous release and its old settings.
    const lines = (payload.data ?? [])
      .filter(
        ({ attributes }) =>
          !deployment.since ||
          (attributes.timestamp && Date.parse(attributes.timestamp) >= deployment.since.getTime()),
      )
      .map(({ attributes }) => [attributes.timestamp, attributes.message].filter(Boolean).join(" "))
      .join("\n");
    return {
      logs: lines.slice(-maxLogsBytes),
      truncated: lines.length > maxLogsBytes,
    };
  }

  async listApps(): Promise<readonly ListedRuntimeApp[]> {
    const response = await this.#rawRequest(
      "GET",
      `/apps?org_slug=${encodeURIComponent(this.#orgSlug)}`,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Failed to list Fly apps (HTTP ${response.status})`);
    }
    const payload = (await response.json()) as {
      readonly apps?: readonly { readonly name?: string; readonly created_at?: string }[];
    };
    const out: ListedRuntimeApp[] = [];
    for (const app of payload.apps ?? []) {
      if (typeof app.name === "string" && app.name.startsWith(hostedAppFlyPrefix)) {
        const createdAt = app.created_at ? new Date(app.created_at) : undefined;
        out.push({
          appName: app.name,
          ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { createdAt } : {}),
        });
      }
    }
    return out;
  }

  async #ensureIsolatedApp(appName: string, network: string, signal?: AbortSignal): Promise<void> {
    const existing = await this.#rawRequest(
      "GET",
      `/apps/${encodeURIComponent(appName)}`,
      undefined,
      signal,
    );
    if (existing.ok) {
      const app = (await existing.json()) as { network?: string; organization?: { slug?: string } };
      if (app.network !== network || app.organization?.slug !== this.#orgSlug) {
        throw new Error(`Fly app ${appName} is outside its assigned network or organization`);
      }
      return;
    }
    await existing.body?.cancel();
    if (existing.status !== 404) {
      throw new Error(`Fly app lookup failed for ${appName} (HTTP ${existing.status})`);
    }
    const created = await this.#rawRequest(
      "POST",
      "/apps",
      {
        name: appName,
        org_slug: this.#orgSlug,
        network,
        idempotency_key: appName,
      },
      signal,
    );
    if (created.ok) {
      await created.body?.cancel();
      return;
    }
    const detail = (await created.text().catch(() => "")).slice(0, 400);
    throw new Error(`Fly app creation failed for ${appName} (HTTP ${created.status}): ${detail}`);
  }

  /**
   * Ensures ONE free private Flycast IPv6 address targeted into `this.#edgeNetwork`.
   * User apps never receive a public IP or `.fly.dev` public route.
   */
  async #ensurePrivateFlycastIp(appName: string, signal?: AbortSignal): Promise<string> {
    const path = `/apps/${encodeURIComponent(appName)}/ip_assignments`;
    const isInEdgeNetwork = (assignment: {
      readonly ip: string;
      readonly network?: { readonly name: string; readonly org_slug: string };
    }) =>
      assignment.network?.name === this.#edgeNetwork &&
      assignment.network.org_slug === this.#orgSlug &&
      assignment.ip.startsWith("fdaa:") &&
      isIP(assignment.ip) === 6;
    const existing = await this.#requestJson<{ ips: Parameters<typeof isInEdgeNetwork>[0][] }>(
      "GET",
      path,
      undefined,
      signal,
    );
    if (existing.ips.some((assignment) => !isInEdgeNetwork(assignment))) {
      throw new Error(`Fly app ${appName} has IPs outside its assigned ingress network`);
    }
    const match = existing.ips[0];
    if (match) return match.ip;

    const allocated = await this.#requestJson<Parameters<typeof isInEdgeNetwork>[0]>(
      "POST",
      path,
      { type: "private_v6", network: this.#edgeNetwork, org_slug: this.#orgSlug },
      signal,
    );
    if (!isInEdgeNetwork(allocated))
      throw new Error("Fly did not assign an address in the edge network");
    return allocated.ip;
  }

  async #createVolume(appName: string, signal?: AbortSignal): Promise<string> {
    const created = await this.#requestJson<{ id: string }>(
      "POST",
      `/apps/${encodeURIComponent(appName)}/volumes`,
      { name: "os_data", region: this.#region, size_gb: this.#volumeSizeGb },
      signal,
    );
    return created.id;
  }

  async destroyVolume(appName: string, volumeId: string): Promise<void> {
    const res = await this.#rawRequest(
      "DELETE",
      `/apps/${encodeURIComponent(appName)}/volumes/${encodeURIComponent(volumeId)}`,
    );
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) {
      throw new Error(`Failed to delete Fly volume ${volumeId} (HTTP ${res.status})`);
    }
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
      const machine = await this.#observeMachine(path, signal);
      state = machine?.state ?? "unknown";
      const instanceMatches = !expectedInstanceId || machine?.instance_id === expectedInstanceId;
      if (state === "started" && instanceMatches) return;
      if (state === "destroyed" || state === "destroying" || state === "failed") break;
      if (instanceMatches) {
        if (state === "starting") {
          sawStarting = true;
        } else if (state === "stopped" && sawStarting) {
          break;
        } else if ((state === "stopped" || state === "suspended") && !startAccepted) {
          // Fly already boots new Machines. A /start during "created" returns 412.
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

  async #waitUntilAnswers(
    appName: string,
    machineId: string,
    instanceId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const path = `/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`;
    const deadline = Date.now() + this.#answerTimeoutMs;
    let last = "waiting for a health check";
    for (;;) {
      signal?.throwIfAborted();
      const machine = await this.#observeMachine(path, signal);
      if (machine?.state === "started" && (!instanceId || machine.instance_id === instanceId)) {
        const check = machine.checks?.find((entry) => entry.name === "opensteer-app-ready");
        if (check?.status === "passing") return;
        if (check) last = check.output || check.status;
      }
      if (Date.now() >= deadline) break;
      await delay(this.#pollIntervalMs, undefined, { signal });
    }
    throw new Error(`The app did not answer requests (${last}).`);
  }

  async #observeMachine(path: string, signal?: AbortSignal): Promise<MachineObservation | null> {
    const response = await this.#rawRequest("GET", path, undefined, signal);
    // The read endpoint can briefly lag a successful creation or update.
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    return this.#readResponse<MachineObservation>(response, "GET", path);
  }

  async #requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.#rawRequest(method, path, body, signal);
    return this.#readResponse<T>(response, method, path);
  }

  async #readResponse<T>(response: Response, method: string, path: string): Promise<T> {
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
      redirect: "error",
      headers: {
        authorization: this.#authHeader,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
  }
}

/** Deterministic in-memory runtime for fast unit & integration tests. */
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
      createdAt: Date;
    }
  >();
  readonly commands: HostedCommand[] = [];
  async exec(input: HostedCommand): Promise<HostedCommandOutput> {
    const deployed = this.deployments.get(input.appName);
    if (
      deployed?.machineId !== input.machineId ||
      deployed.input.hostedAppId !== input.hostedAppId ||
      deployed.input.edgeSecret !== input.edgeSecret
    )
      throw new Error("Wrong release");
    this.commands.push(input);
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  readonly destroyedApps: string[] = [];
  readonly deletedVolumes: string[] = [];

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
    input.signal?.throwIfAborted();
    const appName = input.existingRuntimeAppName ?? hostedAppFlyName(input.appKey);
    const volumeId = input.persistentData
      ? (input.existingVolumeId ?? `vol_${randomUUID()}`)
      : null;
    const machineId =
      (input.rollback?.persistentData === input.persistentData ? input.existingMachineId : null) ??
      `mach_${randomUUID()}`;
    await input.onResourcesProvisioned?.({
      runtimeAppName: appName,
      runtimeMachineId: machineId,
      runtimeVolumeId: volumeId,
    });
    const upstreamUrl = this.#upstreamUrlForApp(input);
    const previous = this.deployments.get(appName);
    this.deployments.set(appName, {
      input,
      imageRef: input.imageRef,
      machineId,
      volumeId,
      upstreamUrl,
      logs: `started ${input.startCommand}\n`,
      createdAt: previous?.createdAt ?? new Date(),
    });
    const restorePrevious =
      previous && input.rollback
        ? async () => {
            this.deployments.set(appName, { ...previous, logs: `${previous.logs}rolled back\n` });
          }
        : undefined;
    try {
      await input.onStage?.("checking");
      input.signal?.throwIfAborted();
      if (!(await this.#answers(input))) {
        throw new HostedAppDeployError(
          "checking",
          "The app did not answer requests (HTTP 502).",
          false,
        );
      }
      input.signal?.throwIfAborted();
    } catch (error) {
      await restorePrevious?.();
      throw error;
    }
    return {
      runtimeAppName: appName,
      runtimeMachineId: machineId,
      runtimeVolumeId: volumeId,
      upstreamUrl,
      ...(restorePrevious ? { restorePrevious } : {}),
    };
  }

  async destroy(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string | null;
    readonly runtimeVolumeId: string | null;
  }): Promise<void> {
    this.destroyedApps.push(deployment.runtimeAppName);
    if (deployment.runtimeVolumeId) this.deletedVolumes.push(deployment.runtimeVolumeId);
    this.deployments.delete(deployment.runtimeAppName);
  }

  async destroyMachine(appName: string, machineId: string): Promise<void> {
    const deployment = this.deployments.get(appName);
    if (deployment?.machineId === machineId) this.deployments.delete(appName);
  }

  async destroyVolume(appName: string, volumeId: string): Promise<void> {
    this.deletedVolumes.push(volumeId);
    const deployment = this.deployments.get(appName);
    if (deployment?.volumeId === volumeId) deployment.volumeId = null;
  }

  async health(appName: string, machineId: string): Promise<AppHostedHealth> {
    return this.deployments.get(appName)?.machineId === machineId ? "ready" : "unknown";
  }

  async getLogs(deployment: {
    readonly runtimeAppName: string;
    readonly runtimeMachineId: string;
    readonly since?: Date;
  }): Promise<HostedAppRuntimeLogs> {
    const entry = this.deployments.get(deployment.runtimeAppName);
    return { logs: entry?.logs ?? "", truncated: false };
  }

  async listApps(): Promise<readonly ListedRuntimeApp[]> {
    return [...this.deployments.entries()].map(([appName, entry]) => ({
      appName,
      createdAt: entry.createdAt,
    }));
  }
}
