import type { DeviceId } from "@opensteer/core";
import type {
  MachineSummary,
  PluginInstallationView,
  PluginServerView,
  PluginSummaryView,
} from "@opensteer/protocol";
import { accessCopy } from "../access/copy.js";
import { appServerControls, appServerStatus, type AppStatus } from "../host/app-presentation.js";
import { HostClientRequestError } from "../host/client.js";
import { offInMacos } from "../host/device-permissions.js";
import { homeFailureText } from "../host/failure-text.js";
import { computersOff, pluginPermissionsOff, pluginPlaces } from "./view.js";

export interface PluginServerRow {
  readonly key: string;
  /** Target device ID to pass on server commands. */
  readonly deviceId: DeviceId;
  readonly name: string;
  /** False for a computer that has been removed, which has no page to open. */
  readonly listed: boolean;
  readonly status: AppStatus;
  /** Its version, where that is not the chosen one, and why where it could not take that. */
  readonly behind: string | null;
  readonly lastError: string | null;
  readonly controls: { readonly start: boolean; readonly stop: boolean };
  /** Whether it can leave this computer and stay on another. */
  readonly canRemove: boolean;
  readonly place: PluginInstallationView;
}

export interface PluginServerScreenView {
  readonly rows: readonly PluginServerRow[];
  /** Where else it can go: beside the others, or instead of the one it is on. */
  readonly placement: {
    readonly mode: "add" | "move";
    readonly label: string;
    readonly buttonLabel: string;
    readonly targets: ReturnType<typeof pluginPlaces>;
  } | null;
  /** A plugin's secrets are set once for each computer it is on. */
  readonly secrets: boolean;
}

function behind({ refusal, version }: PluginInstallationView, chosenVersion: number | null) {
  if (version === chosenVersion) return null;
  const still = `Still on version ${version}`;
  return refusal?.version === chosenVersion ? `${still}: ${refusal!.reason}` : still;
}

/** The computers a plugin runs on, and those it can go to. */
export function pluginServerView(
  server: PluginServerView,
  machines: readonly Pick<
    MachineSummary,
    "id" | "name" | "kind" | "device" | "status" | "allowedModules" | "access"
  >[],
  hereId: string | null,
  {
    chosenVersion,
    refused,
  }: Pick<PluginSummaryView, "chosenVersion"> & Partial<Pick<PluginSummaryView, "refused">>,
): PluginServerScreenView {
  const { installations, multiple } = server;
  const app = server.kind === "app";
  const controlsOf = (place: PluginInstallationView) => {
    const { start, stop } = appServerControls({ server: place });
    return { start: start && !refused, stop };
  };
  const off = computersOff(machines);
  const rows = installations.map((place): PluginServerRow => ({
    key: place.deviceId,
    deviceId: place.deviceId,
    name: place.name,
    listed: machines.some(({ id }) => id === place.deviceId),
    // The Mac opens a plugin's own app when it is used, so it is ready rather than running.
    status: off.has(place.deviceId)
      ? { label: accessCopy.preset.none, tone: "muted" }
      : pluginPermissionsOff(place).length
        ? { label: offInMacos, tone: "warn" }
        : app && place.state === "running"
          ? { label: "Ready", tone: "ok" }
          : appServerStatus(place.state),
    behind: behind(place, chosenVersion),
    lastError: place.lastError,
    controls: app ? { start: false, stop: false } : controlsOf(place),
    canRemove: multiple && installations.length > 1,
    place,
  }));
  // A Mac app is put on a Mac whether or not it is there now. Anything else starts there at once.
  const targets = pluginPlaces(
    server.platforms,
    machines.filter(
      ({ id, status, allowedModules }) =>
        !installations.some(({ deviceId }) => deviceId === id) &&
        (app || (status === "online" && allowedModules.includes("shell"))),
    ),
    hereId,
  );
  const mode = multiple || !rows.length ? "add" : "move";
  return {
    rows,
    // One the Home lets nothing of run is stopped and taken away here, and put nowhere else.
    placement:
      targets.length && !refused
        ? {
            mode,
            label: !rows.length
              ? "Run on a computer"
              : mode === "add"
                ? "Add to another computer"
                : "Run on another computer",
            buttonLabel: mode === "add" ? "Add" : "Move",
            targets,
          }
        : null,
    secrets: server.secretCount > 0 && rows.length > 0 && !refused,
  };
}

/** The computers a plugin is on, in a few words; null for one that runs in the Home. */
export function pluginComputersLabel(
  server: Pick<PluginServerView, "installations"> | null,
): string | null {
  const [first, second] = server?.installations ?? [];
  if (!first) return null;
  return second ? `${server!.installations.length} computers` : first.name;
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
