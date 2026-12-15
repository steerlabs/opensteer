import { useMemo, useState, type ComponentProps } from "react";
import type { ComputerFolder } from "@opensteer/core";
import {
  resolveComposerExecution,
  selectionForExecutionComputer,
  type ExecutionSelection,
  type WorkspaceDraftTarget,
} from "@opensteer/client/host";
import { useDraftComputer } from "@opensteer/client/react";
import type { ShellContext } from "./app-shell.js";
import type { ExecutionControls } from "./execution-controls.js";

/** Home and Point each own a draft. Both pick a computer and its model in one update. */
export function useNewTaskExecution(
  shell: ShellContext,
  agentHome: ComputerFolder | null = null,
  draft?: { scope: string | null; target: WorkspaceDraftTarget | undefined },
) {
  const {
    executionPreferences,
    localRunner = null,
    placements,
    rememberExecution,
    snapshot,
  } = shell;
  const { environments, harnesses, machines } = snapshot;
  const [accessMode, setAccessMode] = useState(executionPreferences.accessMode);
  // A computer can be selected before it has a signed-in account.
  const {
    pick: choice,
    choose: setChoice,
    chosenEnvironmentId,
    target,
    releaseWorkspace,
  } = useDraftComputer<{
    environmentId: string;
    selection: ExecutionSelection | null;
  }>(draft?.target, draft?.scope ?? null, environments);
  const execution = useMemo(
    () =>
      resolveComposerExecution({
        chosen: choice?.selection ?? null,
        chosenEnvironmentId,
        environments,
        executionPreferences,
        harnesses,
        localRunner,
        machines,
        placements,
      }),
    [
      choice,
      chosenEnvironmentId,
      environments,
      executionPreferences,
      harnesses,
      localRunner,
      machines,
      placements,
    ],
  );

  function choose(environmentId: string, selection: ExecutionSelection | null) {
    setChoice({ environmentId, selection });
    if (selection) rememberExecution({ selection });
  }

  function selectComputer(environmentId: string) {
    const selection = selectionForExecutionComputer({
      environmentId,
      history: executionPreferences.history,
      placements,
    });
    choose(environmentId, selection);
  }

  const controls = {
    access: {
      engine: execution.selectedPlacement,
      mode: accessMode,
      onApply: (mode) => {
        setAccessMode(mode);
        rememberExecution({ accessMode: mode });
      },
    },
    blocked: execution.blocked,
    computer: {
      agentHome,
      computers: execution.computers,
      onSelect: selectComputer,
      allowWake: !!draft,
    },
    onApply: (selection) => {
      if (
        target &&
        (target.scope !== draft?.scope || target.environmentId !== selection.environmentId)
      )
        return;
      choose(selection.environmentId, selection);
    },
    onAuthenticate: shell.openHarnessAuthentication ?? undefined,
    onRefresh: shell.refreshHarnessCatalog,
    placements: execution.placements,
    preferences: executionPreferences,
    reconnecting: shell.reconnecting,
    resourcesLoaded: shell.executionResourcesLoaded,
    resourcesUnreadable: shell.executionResourcesUnreadable,
    selection: execution.selection,
    startingEnvironmentIds: shell.startingEnvironmentIds,
  } satisfies ComponentProps<typeof ExecutionControls>;
  return {
    accessMode,
    controls,
    execution,
    selectComputer,
    chosenEnvironmentId,
    target,
    releaseWorkspace,
  };
}
