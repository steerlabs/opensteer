import { DeviceIdSchema, type DeviceId } from "@opensteer/core";
import type {
  MachineSummary,
  PluginServerSummaryView,
  PluginServerView,
  RemovedDeviceSummary,
} from "@opensteer/protocol";
import { appServerControls, appStatus, type AppStatus } from "../host/app-presentation.js";
import { HostClientRequestError } from "../host/client.js";
import { homeFailureText } from "../host/failure-text.js";

export interface PluginServerMachine {
  readonly id: string;
  readonly name: string;
  readonly status: MachineSummary["status"];
  readonly allowedModules: readonly string[];
  readonly selfRunnerId?: string | null | undefined;
}

export interface PluginServerTarget {
  readonly id: DeviceId;
  readonly name: string;
}

export interface PluginServerRow {
  readonly key: string;
  /** Target device ID to pass on server commands; null on an older Home without `plugin-installations-v1`. */
  readonly deviceId: DeviceId | null;
  /** Live machine record when present in `machines` (for linking to the device page). */
  readonly computer: { readonly id: string; readonly name: string } | null;
  /** Display name of the computer (live or removed), or null when unassigned/unknown. */
  readonly computerName: string | null;
  readonly state: PluginServerSummaryView["state"];
  readonly status: AppStatus;
  readonly desiredState: PluginServerView["desiredState"];
  readonly lastError: string | null;
  readonly controls: { readonly start: boolean; readonly stop: boolean };
  readonly canRemove: boolean;
}

export interface PluginServerPlacement {
  readonly mode: "add" | "move";
  /** `install` on a Home with `plugin-installations-v1` (except moving a non-`start` single-computer server, which uses `place`); `place` on an older Home. */
  readonly command: "install" | "place";
  readonly label: string;
  readonly buttonLabel: string;
  readonly targets: readonly PluginServerTarget[];
}

export interface PluginServerScreenView {
  readonly allowsMultiple: boolean;
  readonly installationsApi: boolean;
  readonly rows: readonly PluginServerRow[];
  readonly placement: PluginServerPlacement | null;
  readonly secretsMode: "none" | "single" | "per-row";
  /** Device ID for the standalone Secrets row when `secretsMode === "single"`; null on an older Home. */
  readonly singleSecretsDeviceId: DeviceId | null;
  /** True when any installation is failed (so the Fix row is offered). */
  readonly hasFailure: boolean;
  /** Standalone error text for a single-row server; null with multiple rows (each row shows its own error). */
  readonly singleError: string | null;
}

export interface PluginServerViewInput {
  readonly server: PluginServerView;
  readonly machines: readonly PluginServerMachine[];
  readonly removedDevices?: readonly Pick<RemovedDeviceSummary, "id" | "name">[] | undefined;
  /** Whether the Home advertises `plugin-installations-v1`. */
  readonly installationsAvailable: boolean;
  /** Plugin's active version; null while unbuilt. */
  readonly version: number | null;
}

function findMachine(
  machines: readonly Pick<PluginServerMachine, "id" | "name" | "selfRunnerId">[],
  id: string | null,
) {
  if (id === null) return undefined;
  return machines.find((machine) => machine.id === id || machine.selfRunnerId === id);
}

function computerDisplayName(
  id: string | null,
  machine: Pick<PluginServerMachine, "id" | "name"> | undefined,
  removedDevices?: readonly Pick<RemovedDeviceSummary, "id" | "name">[],
): string | null {
  if (machine) return machine.name;
  if (id === null) return null;
  const removed = removedDevices?.find((device) => device.id === id);
  return removed ? `${removed.name} (removed)` : null;
}

function statusOf(state: PluginServerSummaryView["state"]): AppStatus {
  return appStatus({ server: { computerId: null, state } }, null)!;
}

/**
 * Shared view-model for a plugin's server section on web and mobile: one row per computer,
 * eligible computers to add or move to, per-computer vs single secrets, and the older-Home
 * fallback when `plugin-installations-v1` is absent.
 */
export function pluginServerView(input: PluginServerViewInput): PluginServerScreenView {
  const { server, machines, removedDevices, version } = input;
  const installationsApi = input.installationsAvailable && server.installations !== undefined;

  if (!installationsApi) {
    const computer = findMachine(machines, server.computerId);
    const computerName = computerDisplayName(server.computerId, computer, removedDevices);
    const row: PluginServerRow = {
      key: server.computerId ?? "single",
      deviceId: null,
      computer: computer ? { id: computer.id, name: computer.name } : null,
      computerName,
      state: server.state,
      status: statusOf(server.state),
      desiredState: server.desiredState,
      lastError: server.lastError,
      controls: appServerControls({ server }),
      canRemove: false,
    };
    const targets: PluginServerTarget[] = [];
    for (const machine of machines) {
      if (
        machine.id === computer?.id ||
        machine.status !== "online" ||
        !machine.allowedModules.includes("shell")
      )
        continue;
      const parsed = DeviceIdSchema.safeParse(machine.id);
      if (parsed.success) targets.push({ id: parsed.data, name: machine.name });
    }
    return {
      allowsMultiple: false,
      installationsApi: false,
      rows: [row],
      placement:
        targets.length > 0 && version !== null
          ? {
              mode: "move",
              command: "place",
              label: "Run on another computer",
              buttonLabel: "Move",
              targets,
            }
          : null,
      secretsMode: server.secretCount > 0 ? "single" : "none",
      singleSecretsDeviceId: null,
      hasFailure: server.state === "failed",
      singleError: server.lastError,
    };
  }

  const allowsMultiple = server.multiple ?? server.kind !== "start";
  const installedIds = new Set<string>();
  const rows: PluginServerRow[] = server.installations!.map((installation) => {
    const computer = findMachine(machines, installation.deviceId);
    installedIds.add(installation.deviceId);
    if (computer) {
      installedIds.add(computer.id);
      if (computer.selfRunnerId) installedIds.add(computer.selfRunnerId);
    }
    return {
      key: installation.deviceId,
      deviceId: installation.deviceId,
      computer: computer ? { id: computer.id, name: computer.name } : null,
      computerName: computerDisplayName(installation.deviceId, computer, removedDevices),
      state: installation.state,
      status: statusOf(installation.state),
      desiredState: installation.desiredState,
      lastError: installation.lastError,
      controls: appServerControls({
        server: { state: installation.state, desiredState: installation.desiredState },
      }),
      canRemove: allowsMultiple,
    };
  });

  const targets: PluginServerTarget[] = [];
  for (const machine of machines) {
    if (
      installedIds.has(machine.id) ||
      (machine.selfRunnerId && installedIds.has(machine.selfRunnerId)) ||
      machine.status !== "online" ||
      !machine.allowedModules.includes("shell")
    )
      continue;
    const parsed = DeviceIdSchema.safeParse(machine.id);
    if (parsed.success) targets.push({ id: parsed.data, name: machine.name });
  }

  const placement: PluginServerPlacement | null =
    targets.length > 0 && version !== null
      ? allowsMultiple
        ? {
            mode: "add",
            command: "install",
            label: rows.length === 0 ? "Run on a computer" : "Add to another computer",
            buttonLabel: "Add",
            targets,
          }
        : {
            mode: "move",
            command: rows.length === 0 || server.kind === "start" ? "install" : "place",
            label: rows.length === 0 ? "Run on a computer" : "Run on another computer",
            buttonLabel: rows.length === 0 ? "Add" : "Move",
            targets,
          }
      : null;

  const secretsMode: PluginServerScreenView["secretsMode"] =
    server.secretCount === 0 || rows.length === 0
      ? "none"
      : rows.length === 1
        ? "single"
        : "per-row";

  return {
    allowsMultiple,
    installationsApi: true,
    rows,
    placement,
    secretsMode,
    singleSecretsDeviceId: secretsMode === "single" ? (rows[0]?.deviceId ?? null) : null,
    hasFailure: rows.some((row) => row.state === "failed"),
    singleError: rows.length === 1 ? (rows[0]?.lastError ?? null) : null,
  };
}

/**
 * The Home's own refusal reason for a plugin server command (unsupported platform, phone,
 * update required, or offline computer). Returns null for non-refusals, internal errors, or
 * invalid-request reports so the caller falls back to standard client-issue wording.
 */
export function pluginServerRefusalText(error: unknown): string | null {
  const refusal = homeFailureText(error, "");
  if (refusal) return refusal;
  if (
    error instanceof HostClientRequestError &&
    error.provenance === "host" &&
    error.code === "runner_offline"
  ) {
    const text = error.message.trim();
    if (text) return text;
  }
  return null;
}

/**
 * Short computer label for a plugin summary in lists/tiles: the single computer's name when
 * there are several computers (or the computer was removed), or `"N computers"` when installed
 * on several.
 */
export function pluginServerComputersLabel(
  server: PluginServerSummaryView | null,
  machines: readonly Pick<PluginServerMachine, "id" | "name" | "selfRunnerId">[],
  removedDevices: readonly Pick<RemovedDeviceSummary, "id" | "name">[] = [],
): string | null {
  if (!server) return null;
  let singleId: string | null;
  if (server.installations !== undefined) {
    if (server.installations.length === 0) return null;
    if (server.installations.length > 1) return `${server.installations.length} computers`;
    singleId = server.installations[0]!.deviceId;
  } else {
    singleId = server.computerId;
  }
  if (!singleId) return null;
  const machine = findMachine(machines, singleId);
  const name = computerDisplayName(singleId, machine, removedDevices);
  if (name && name.endsWith(" (removed)")) return name;
  return machines.length > 1 ? name : null;
}

/** Short list subtitle part for a plugin's server when devices aren't already named in the row. */
export function pluginServerCountLabel(server: PluginServerSummaryView | null): string | null {
  if (!server?.installations || server.installations.length <= 1) return null;
  return `${server.installations.length} computers`;
}
