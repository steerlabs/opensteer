import { DeviceIdSchema, type DeviceId } from "@opensteer/core";
import type {
  MachineSummary,
  PluginServerSummaryView,
  PluginServerView,
  RemovedDeviceSummary,
} from "@opensteer/protocol";
import {
  appServerControls,
  appServerStatus,
  type AppStatus,
  type PluginServerInstallationDesiredState,
  type PluginServerInstallationState,
} from "../host/app-presentation.js";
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
  /** Target device ID to pass on server commands. */
  readonly deviceId: DeviceId;
  /** Live machine record when present in `machines` (for linking to the device page). */
  readonly computer: { readonly id: string; readonly name: string } | null;
  /** Display name of the computer (live or removed), or null when unassigned/unknown. */
  readonly computerName: string | null;
  readonly state: PluginServerInstallationState;
  readonly status: AppStatus;
  readonly desiredState: PluginServerInstallationDesiredState;
  readonly lastError: string | null;
  readonly controls: { readonly start: boolean; readonly stop: boolean };
  readonly canRemove: boolean;
}

export interface PluginServerPlacement {
  readonly mode: "add" | "move";
  readonly label: string;
  readonly buttonLabel: string;
  readonly targets: readonly PluginServerTarget[];
}

export interface PluginServerScreenView {
  readonly allowsMultiple: boolean;
  readonly rows: readonly PluginServerRow[];
  readonly placement: PluginServerPlacement | null;
  readonly secretsMode: "none" | "single" | "per-row";
  /** Device ID for the standalone Secrets row when `secretsMode === "single"`; null otherwise. */
  readonly singleSecretsDeviceId: DeviceId | null;
  /** True when any installation is failed (so the Fix row is offered). */
  readonly hasFailure: boolean;
  /** Standalone error text for a single-row server; null with multiple rows (each row shows its own error). */
  readonly singleError: string | null;
}

export interface PluginServerViewInput {
  readonly server: Pick<PluginServerView, "multiple" | "installations" | "secretCount">;
  readonly machines: readonly PluginServerMachine[];
  readonly removedDevices?: readonly Pick<RemovedDeviceSummary, "id" | "name">[] | undefined;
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

/**
 * Shared view-model for a plugin's server section on web and mobile: one row per computer,
 * eligible computers to add or move to, and per-computer vs single secrets.
 */
export function pluginServerView(input: PluginServerViewInput): PluginServerScreenView {
  const { server, machines, removedDevices, version } = input;
  const allowsMultiple = server.multiple === true;
  const installedIds = new Set<string>();
  const rows: PluginServerRow[] = (server.installations ?? []).map((installation) => {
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
      status: appServerStatus(installation.state),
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
            label: rows.length === 0 ? "Run on a computer" : "Add to another computer",
            buttonLabel: "Add",
            targets,
          }
        : {
            mode: "move",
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
  server: Pick<PluginServerSummaryView, "installations"> | null,
  machines: readonly Pick<PluginServerMachine, "id" | "name" | "selfRunnerId">[],
  removedDevices: readonly Pick<RemovedDeviceSummary, "id" | "name">[] = [],
): string | null {
  const installations = server?.installations;
  if (!installations || installations.length === 0) return null;
  if (installations.length > 1) return `${installations.length} computers`;
  const singleId = installations[0]!.deviceId;
  const machine = findMachine(machines, singleId);
  const name = computerDisplayName(singleId, machine, removedDevices);
  if (name && name.endsWith(" (removed)")) return name;
  return machines.length > 1 ? name : null;
}

/** Short list subtitle part for a plugin's server when devices aren't already named in the row. */
export function pluginServerCountLabel(
  server: Pick<PluginServerSummaryView, "installations"> | null,
): string | null {
  if (!server?.installations || server.installations.length <= 1) return null;
  return `${server.installations.length} computers`;
}
