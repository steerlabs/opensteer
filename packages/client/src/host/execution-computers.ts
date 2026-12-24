import { deviceAccess, type MachineSummary, type RemovedDeviceSummary } from "@opensteer/protocol";
import { z } from "zod";
import {
  computerGlyph,
  computerPresence,
  isServerMachine,
  type ComputerGlyph,
} from "../computers/computers.js";
import { deviceWords } from "../computers/devices-copy.js";
import { deviceStoppedLabel, isDeviceStopped, isTemporaryComputer } from "../computers/devices.js";
import type { EnvironmentSummary, HarnessSummary } from "./client.js";
import { deviceReasonLabel, machineSelfRunnerId } from "./device-projection.js";
import {
  lastExecutionSelection,
  type ExecutionHistory,
  type ExecutionSelection,
} from "./execution-preferences.js";
import { composerExecutionSelection, placementForSelection } from "./model-catalog.js";

import { selectionForDefaultModel } from "@opensteer/core";
export { selectionForExecutionComputer } from "@opensteer/core";
import {
  automaticallyRunnable,
  environmentWakesForTask,
  threadPlacementOptions,
  type LocalRunnerIdentity,
  type ThreadPlacementOption,
} from "./thread-placement.js";

/** A sleeping computer has no runnable model to remember. Only the draft
 * explicitly aimed there keeps that choice, never permission to wake it. */
export const WorkspaceDraftTargetSchema = z.strictObject({
  environmentId: z.string().min(1).max(200),
  scope: z.string().min(1).max(2048),
});
export type WorkspaceDraftTarget = z.infer<typeof WorkspaceDraftTargetSchema>;

export function sameWorkspaceTarget(
  first: WorkspaceDraftTarget | undefined,
  second: WorkspaceDraftTarget | undefined,
): boolean {
  return first?.environmentId === second?.environmentId && first?.scope === second?.scope;
}

/**
 * One computer that a task can run on (or that is currently selected for a
 * draft or existing task, even while offline or switched off so the choice
 * stays visible and explained).
 */
export interface ExecutionComputer {
  readonly agentsStopped: boolean;
  readonly canExecuteTasks: boolean;
  /** The owner can request wake. This alone never permits a task (`canExecuteTasks`). */
  readonly canWakeWorkspace?: true;
  readonly managedWorkspace?: true;
  readonly detail: string;
  readonly environmentId: string;
  readonly glyph: ComputerGlyph;
  readonly home: boolean;
  readonly name: string;
  readonly online: boolean;
  readonly runnerId: string | null;
  readonly temporary: boolean;
}

export interface ExecutionComputersInput {
  readonly environments: readonly EnvironmentSummary[];
  readonly localRunner?: LocalRunnerIdentity | null;
  readonly machines: readonly MachineSummary[];
  readonly now?: Date;
  readonly selectedEnvironmentId?: string | null;
}

/**
 * Every computer configured to run tasks (connected or offline, so sleeping
 * computers stay visible with their state explained rather than blinking out),
 * plus the currently selected computer when it has been switched off. Home
 * comes first, then other computers in name order.
 */
export function executionComputers(input: ExecutionComputersInput): ExecutionComputer[] {
  const localRunner = input.localRunner ?? null;
  const now = input.now ?? new Date();
  const included = input.environments.filter(
    (environment) =>
      configuredForTasks(environment, environmentMachine(environment, input.machines)) ||
      (input.selectedEnvironmentId != null && environment.id === input.selectedEnvironmentId),
  );
  return included
    .map((environment) =>
      toExecutionComputer(
        environment,
        environmentMachine(environment, input.machines),
        localRunner,
        now,
      ),
    )
    .sort(
      (left, right) =>
        Number(right.home) - Number(left.home) ||
        left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) ||
        (left.environmentId < right.environmentId
          ? -1
          : left.environmentId > right.environmentId
            ? 1
            : 0),
    );
}

/** Formats a removed device's name consistently wherever history names it. */
export function removedDeviceLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "Removed device";
  return trimmed.endsWith(" (removed)") ? trimmed : `${trimmed} (removed)`;
}

export function removedDeviceForEnvironment(
  environmentId: string | null | undefined,
  removedDevices: readonly RemovedDeviceSummary[] | undefined,
): RemovedDeviceSummary | null {
  if (!environmentId || !removedDevices?.length) return null;
  return (
    removedDevices.find((device) => device.environmentIds.some((id) => id === environmentId)) ??
    null
  );
}

export function removedDeviceForId(
  id: string | null | undefined,
  removedDevices: readonly RemovedDeviceSummary[] | undefined,
): RemovedDeviceSummary | null {
  if (!id || !removedDevices?.length) return null;
  return removedDevices.find((device) => device.id === id || device.runnerId === id) ?? null;
}

export function resolveDeviceDisplayName(input: {
  readonly deviceId?: string | null | undefined;
  readonly environmentId?: string | null | undefined;
  readonly environments?: readonly EnvironmentSummary[] | undefined;
  readonly machines?: readonly MachineSummary[] | undefined;
  readonly removedDevices?: readonly RemovedDeviceSummary[] | undefined;
}): string | null {
  if (input.environmentId) {
    const live = input.environments?.find((candidate) => candidate.id === input.environmentId);
    if (live?.name) return live.name;
    const removed = removedDeviceForEnvironment(input.environmentId, input.removedDevices);
    if (removed) return removedDeviceLabel(removed.name);
  }
  if (input.deviceId) {
    const live = input.machines?.find(
      (candidate) => candidate.id === input.deviceId || candidate.selfRunnerId === input.deviceId,
    );
    if (live?.name) return live.name;
    const removed = removedDeviceForId(input.deviceId, input.removedDevices);
    if (removed) return removedDeviceLabel(removed.name);
  }
  return null;
}

/** One environment as an execution computer, or a quiet removed fallback if it was removed. */
export function executionComputerForEnvironment(input: {
  readonly environmentId: string | null | undefined;
  readonly environments: readonly EnvironmentSummary[];
  readonly fallbackName?: string | null;
  readonly localRunner?: LocalRunnerIdentity | null;
  readonly machines: readonly MachineSummary[];
  readonly now?: Date;
  readonly removedDevices?: readonly RemovedDeviceSummary[] | undefined;
}): ExecutionComputer | null {
  if (!input.environmentId) return null;
  const environment = input.environments.find((candidate) => candidate.id === input.environmentId);
  if (environment) {
    return toExecutionComputer(
      environment,
      environmentMachine(environment, input.machines),
      input.localRunner ?? null,
      input.now ?? new Date(),
    );
  }
  const removed = removedDeviceForEnvironment(input.environmentId, input.removedDevices);
  const fallbackName = removed ? removedDeviceLabel(removed.name) : input.fallbackName?.trim();
  if (!fallbackName) return null;
  return {
    agentsStopped: false,
    canExecuteTasks: false,
    detail: "Removed",
    environmentId: input.environmentId,
    glyph: "computer",
    home: false,
    name: fallbackName,
    online: false,
    runnerId: removed?.runnerId ?? null,
    temporary: false,
  };
}

/**
 * Whether a task's computer was removed: the place it runs is no longer one of
 * the person's. A task stays on its computer, so it can never run again
 * (`taskComputerRemovedSentence` says so). Unknown until the places are read.
 */
export function taskComputerRemoved(input: {
  readonly environmentId: string | null | undefined;
  readonly environments: readonly EnvironmentSummary[];
}): boolean {
  return (
    Boolean(input.environmentId) &&
    input.environments.length > 0 &&
    !input.environments.some((environment) => environment.id === input.environmentId)
  );
}

/**
 * Whether an existing task should show its computer's name as a quiet read-only
 * label: whenever the task is not on the Home, or more than one computer is
 * configured to run tasks (regardless of whether it is currently asleep).
 */
export function showTaskComputerLabel(input: {
  readonly environmentId: string | null | undefined;
  readonly environments: readonly EnvironmentSummary[];
  readonly machines?: readonly MachineSummary[];
}): boolean {
  if (!input.environmentId || input.environments.length === 0) return false;
  const configuredCount = input.environments.filter((environment) =>
    configuredForTasks(environment, environmentMachine(environment, input.machines ?? [])),
  ).length;
  if (configuredCount > 1) return true;
  const environment = input.environments.find((candidate) => candidate.id === input.environmentId);
  return environment?.kind !== "main";
}

/**
 * Which computer a new-task composer is aimed at: an explicit pick this visit
 * (kept pinned while that computer still exists, even if it disconnects, so
 * Send blocks instead of silently switching to another computer's files and
 * accounts), else the remembered selection's computer when still connected,
 * else the Home (`kind === "main"`).
 */
export function resolveComposerEnvironmentId(input: {
  readonly chosen: ExecutionSelection | null;
  readonly chosenEnvironmentId: string | null;
  readonly environments: readonly EnvironmentSummary[];
  readonly machines?: readonly MachineSummary[];
  readonly remembered: ExecutionSelection | null;
}): string | null {
  const present = (environmentId: string | null | undefined): string | null =>
    environmentId && input.environments.some((candidate) => candidate.id === environmentId)
      ? environmentId
      : null;
  return (
    present(input.chosenEnvironmentId) ??
    present(input.chosen?.environmentId) ??
    input.environments.find(
      (environment) =>
        environment.id === input.remembered?.environmentId &&
        (environment.connected || environmentWakesForTask(environment)),
    )?.id ??
    input.environments.find((environment) => environment.kind === "main")?.id ??
    input.environments.find((environment) => environment.can.executeTasks)?.id ??
    null
  );
}

/** The picker and the model list must describe the same destination, even when it goes offline. */
export interface ComposerComputers {
  readonly options: readonly ExecutionComputer[];
  readonly selected: ExecutionComputer | null;
}

/**
 * An unavailable destination stays visible so the person can switch away from it. One that is away
 * takes a task only if the task wakes it.
 */
export function canStartTaskOnComputer(computer: ExecutionComputer): boolean {
  return (
    (computer.online || computer.canWakeWorkspace === true) &&
    computer.canExecuteTasks &&
    !computer.agentsStopped
  );
}
/** Asleep, and woken by the next task sent there. */
export function wakesForTask(computer: ExecutionComputer): boolean {
  return !computer.online && canStartTaskOnComputer(computer);
}

export interface ComposerExecutionState {
  readonly computers: ComposerComputers;
  readonly blocked: ExecutionSelection | null;
  readonly blockedPlacement: ThreadPlacementOption | null;
  readonly environmentId: string | null;
  readonly placements: readonly ThreadPlacementOption[];
  readonly runnable: readonly ThreadPlacementOption[];
  readonly selectedPlacement: ThreadPlacementOption | null;
  readonly selection: ExecutionSelection | null;
}

export interface ResolveComposerExecutionInput {
  readonly chosen?: ExecutionSelection | null;
  readonly chosenEnvironmentId?: string | null;
  readonly environments: readonly EnvironmentSummary[];
  readonly executionPreferences: ExecutionHistory;
  readonly harnesses: readonly HarnessSummary[];
  readonly localRunner?: LocalRunnerIdentity | null;
  /** The person's devices, so a temporary computer that is gone is not aimed at. */
  readonly machines?: readonly MachineSummary[];
  readonly placements?: readonly ThreadPlacementOption[];
}

/**
 * Resolves a new-task composer's active computer, placements, engine/model
 * selection, and blocked state in one place for both web and mobile.
 *
 * The remembered choice is keyed to the resolved active computer rather than
 * only an explicit pick: if the computer a person last ran on was removed and
 * the composer falls back to Home, Home's newest history entry (or default)
 * takes over instead of leaving the composer blocked on the removed computer.
 */
export function resolveComposerExecution(
  input: ResolveComposerExecutionInput,
): ComposerExecutionState {
  const localRunner = input.localRunner ?? null;
  const allPlacements =
    input.placements ?? threadPlacementOptions(input.environments, input.harnesses, localRunner);
  const remembered = lastExecutionSelection(input.executionPreferences);
  const chosen = input.chosen ?? null;
  const environmentId = resolveComposerEnvironmentId({
    chosen,
    chosenEnvironmentId: input.chosenEnvironmentId ?? null,
    environments: input.environments,
    ...(input.machines ? { machines: input.machines } : {}),
    remembered,
  });
  const options = executionComputers({
    environments: input.environments,
    localRunner,
    machines: input.machines ?? [],
    selectedEnvironmentId: environmentId,
  });
  const selected = options.find((computer) => computer.environmentId === environmentId) ?? null;
  const environmentTakingTasks = selected === null || canStartTaskOnComputer(selected);
  const placements =
    environmentId === null
      ? allPlacements
      : allPlacements.filter((placement) => placement.environmentId === environmentId);
  const runnable = environmentTakingTasks
    ? placements.filter((placement) => placement.available)
    : [];
  const activeChosen =
    chosen !== null && (environmentId === null || chosen.environmentId === environmentId)
      ? chosen
      : null;
  const activeRemembered =
    environmentId !== null
      ? (selectionForDefaultModel({
          defaultModel: input.executionPreferences.defaultModel,
          environmentId,
          placements: runnable,
        }) ??
        input.executionPreferences.history.find((entry) => entry.environmentId === environmentId) ??
        null)
      : remembered;
  const mainIds =
    environmentId === null
      ? new Set(
          input.environments
            .filter((environment) => environment.kind === "main")
            .map(({ id }) => id),
        )
      : null;
  // As the Home picks for new work (`selectionForExecutionComputer`): the default account, else
  // any a default may use, so the first AI someone signs in to is the one a task starts on.
  const usable = environmentTakingTasks
    ? placements.filter(
        (option) =>
          automaticallyRunnable(option) && (mainIds === null || mainIds.has(option.environmentId)),
      )
    : [];
  const defaultPlacement = usable.find((option) => option.defaultAccount) ?? usable[0] ?? null;
  const selection = environmentTakingTasks
    ? composerExecutionSelection({
        chosen: activeChosen,
        defaultPlacement,
        placements,
        remembered: activeRemembered,
      })
    : null;
  const blocked = selection === null ? (activeChosen ?? activeRemembered) : null;
  const blockedPlacement = blocked ? placementForSelection(placements, blocked) : null;
  const selectedPlacement = selection ? placementForSelection(placements, selection) : null;
  return {
    blocked,
    blockedPlacement,
    computers: { options, selected },
    environmentId,
    placements,
    runnable,
    selectedPlacement,
    selection,
  };
}

/**
 * The device a computer is. The Home names a device by its own id and says which Runner is its
 * own, while an older Host names the device by that Runner.
 */
export function environmentMachine(
  environment: Pick<EnvironmentSummary, "runnerId">,
  machines: readonly MachineSummary[],
): MachineSummary | undefined {
  const { runnerId } = environment;
  if (!runnerId) return undefined;
  return machines.find(
    (machine) => machineSelfRunnerId(machine) === runnerId || machine.id === runnerId,
  );
}

/** Whether the person has this computer run tasks, whether or not it can right now. */
export function configuredForTasks(
  environment: EnvironmentSummary,
  machine: MachineSummary | undefined,
): boolean {
  if (environment.kind === "main") return true;
  const tasks = machine?.capabilities?.find((entry) => entry.id === "agents");
  if (tasks) return tasks.allowed && tasks.reason?.kind !== "access-off";
  if (machine?.access && !deviceAccess(machine.access.policy).agents) return false;
  return environment.can.executeTasks || !environment.connected;
}

export function toExecutionComputer(
  environment: EnvironmentSummary,
  machine: MachineSummary | undefined,
  localRunner: LocalRunnerIdentity | null,
  now: Date,
): ExecutionComputer {
  const name = computerName(environment, machine, localRunner);
  const agentsStopped = isDeviceStopped({
    agentsStoppedSince: environment.agentsStoppedSince ?? machine?.agentsStoppedSince ?? null,
  });
  return {
    agentsStopped,
    canExecuteTasks: environment.can.executeTasks,
    ...(environment.managedWorkspace ? { managedWorkspace: true } : {}),
    ...(environment.can.wakeWorkspace &&
    !environment.connected &&
    (environment.kind !== "main" || environment.managedWorkspace) &&
    environment.runnerId &&
    !agentsStopped &&
    configuredForTasks(environment, machine)
      ? { canWakeWorkspace: true }
      : {}),
    detail: computerDetail(environment, machine, name, now),
    environmentId: environment.id,
    glyph: machine ? computerGlyph(machine) : "computer",
    home: environment.kind === "main",
    name,
    online: environment.connected,
    runnerId: environment.runnerId,
    temporary: machine !== undefined && isTemporaryComputer(machine),
  };
}

function computerName(
  environment: EnvironmentSummary,
  machine: MachineSummary | undefined,
  localRunner: LocalRunnerIdentity | null,
): string {
  if (localRunner && environment.runnerId === localRunner.runnerId) return localRunner.label;
  return machine?.name || environment.name || (environment.kind === "main" ? "Home" : "Computer");
}

function computerDetail(
  environment: EnvironmentSummary,
  machine: MachineSummary | undefined,
  name: string,
  now: Date,
): string {
  const temporary =
    machine !== undefined && isTemporaryComputer(machine)
      ? deviceWords("devices.temporary.badge")
      : null;
  const mark = (status: string) => (temporary ? `${temporary} · ${status}` : status);
  const stopped = deviceStoppedLabel(
    {
      agentsStoppedSince: environment.agentsStoppedSince ?? machine?.agentsStoppedSince ?? null,
      name,
    },
    now,
  );
  if (stopped) return mark(stopped);
  if (!environment.connected) {
    // Gone, a temporary computer takes no new task: it is removed unless it returns in time.
    if (temporary) return `${temporary} · ${deviceWords("devices.temporary.away")}`;
    return mark(environmentPresence(environment, machine, false));
  }
  if (!environment.can.executeTasks) {
    const tasks = machine?.capabilities?.find((entry) => entry.id === "agents");
    if (
      tasks?.allowed === false ||
      tasks?.reason?.kind === "access-off" ||
      (machine?.access && !deviceAccess(machine.access.policy).agents)
    ) {
      return mark("Tasks turned off");
    }
    if (
      machine?.status === "needs-update" ||
      machine?.status === "updating" ||
      machine?.status === "update-pending" ||
      tasks?.reason?.kind === "driver-update-required"
    ) {
      return mark(machine?.detail ?? deviceWords("devices.status.needsUpdate", { device: name }));
    }
    if (tasks?.reason) {
      return mark(deviceReasonLabel(tasks.reason));
    }
    return mark("Unavailable");
  }
  const presence = environmentPresence(environment, machine, true);
  return environment.kind === "main" && !environment.managedWorkspace
    ? `Home · ${presence}`
    : mark(presence);
}

/**
 * How the computer of one environment is. A server never sleeps. The computer a Cloud Computer's
 * agents work on does, and while the Home can wake it, that is what it is doing.
 */
export function environmentPresence(
  environment: Pick<EnvironmentSummary, "managedWorkspace"> & {
    readonly can?: Pick<EnvironmentSummary["can"], "wakeWorkspace">;
  },
  machine: Pick<MachineSummary, "kind"> | undefined,
  awake: boolean,
): string {
  return computerPresence({
    awake,
    alwaysOn:
      environment.can?.wakeWorkspace !== true &&
      (environment.managedWorkspace === true ||
        (machine !== undefined && isServerMachine(machine))),
  });
}
