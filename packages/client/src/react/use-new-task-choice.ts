import type { ThreadAccessMode } from "@opensteer/core";
import { useCallback, useEffect, useEffectEvent, useMemo } from "react";
import { newTaskExecution, type NewTaskExecution } from "../host/composer-execution.js";
import type { WorkspaceDraftTarget } from "../host/execution-computers.js";
import type { ExecutionSelection } from "../host/execution-preferences.js";
import type { DraftPickStore } from "./use-task-execution.js";
import { useDraftComputer } from "./use-workspace-wake.js";

export interface NewTaskChoice {
  readonly execution: NewTaskExecution;
  /** The computer the person chose for this draft, before it has an AI to run it. */
  readonly chosenEnvironmentId: string | null;
  readonly target: WorkspaceDraftTarget | undefined;
  readonly releaseWorkspace: () => void;
  readonly pick: (selection: ExecutionSelection) => void;
  readonly pickAccessMode: (mode: ThreadAccessMode) => void;
  /** Aims the task at a computer, on the AI last used there. */
  readonly pickComputer: (environmentId: string) => void;
}

/**
 * What a new task runs on, for the web, the phone and Point alike. The pick is the draft's own and
 * Send carries it; without one a task starts on what the person last chose.
 */
export function useNewTaskChoice(input: {
  /** What this device holds of the Home; a new object is a new resolution. */
  readonly home: Omit<Parameters<typeof newTaskExecution>[0], "chosenEnvironmentId">;
  readonly draft: DraftPickStore;
  readonly scope?: string | null;
  readonly saved?: WorkspaceDraftTarget | undefined;
  /** It works on the main computer, whatever was last chosen. */
  readonly main?: boolean | undefined;
}): NewTaskChoice {
  const { home, scope = null } = input;
  const { pick, write } = input.draft;
  // A computer can be chosen before it has a signed-in account.
  const computer = useDraftComputer<{ environmentId: string }>(
    input.saved,
    scope,
    home.environments,
  );
  const { choose, chosenEnvironmentId, target } = computer;
  // A computer chosen during another sign-in is named, but nothing starts on it.
  const foreign = target !== undefined && target.scope !== scope;
  const usable = useMemo(
    () => (foreign && pick ? { ...pick, selection: undefined } : pick),
    [foreign, pick],
  );
  const execution = useMemo(
    () => newTaskExecution({ ...home, chosenEnvironmentId }, usable),
    [chosenEnvironmentId, home, usable],
  );
  const aim = useCallback(
    (environmentId: string, selection: ExecutionSelection | null) => {
      choose({ environmentId });
      write({ ...pick, selection: selection ?? undefined }, pick);
    },
    [choose, pick, write],
  );
  const pickComputer = useCallback(
    (environmentId: string) =>
      aim(
        environmentId,
        newTaskExecution({ ...home, chosenEnvironmentId: environmentId }, undefined).selection,
      ),
    [aim, home],
  );
  const main = input.main ? execution.computers.options.find((option) => option.home) : undefined;
  const elsewhere =
    main && main.environmentId !== execution.environmentId ? main.environmentId : null;
  const aimAtMain = useEffectEvent(pickComputer);
  useEffect(() => {
    if (elsewhere !== null) aimAtMain(elsewhere);
  }, [elsewhere]);
  return {
    chosenEnvironmentId,
    execution,
    pick: useCallback(
      (selection) => {
        // A draft aimed at a sleeping computer keeps to it until another one is chosen.
        if (target && (foreign || target.environmentId !== selection.environmentId)) return;
        aim(selection.environmentId, selection);
      },
      [aim, foreign, target],
    ),
    pickAccessMode: useCallback(
      (accessMode) => write({ ...pick, accessMode }, pick),
      [pick, write],
    ),
    pickComputer,
    releaseWorkspace: computer.releaseWorkspace,
    target,
  };
}
