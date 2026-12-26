import { useMemo, useState, type ComponentProps } from "react";
import type { ComputerFolder } from "@opensteer/core";
import type { DraftPick, WorkspaceDraftTarget } from "@opensteer/client/host";
import { useNewTaskChoice, type DraftPickStore } from "@opensteer/client/react";
import type { ShellContext } from "./app-shell.js";
import type { ExecutionControls } from "./execution-controls.js";

/** A pick held only while its composer is open, for one that keeps no draft. */
export function useUnsavedPick(): DraftPickStore {
  const [pick, setPick] = useState<DraftPick | undefined>();
  return useMemo(() => ({ pick, write: setPick }), [pick]);
}

/** What a new task runs on, and the controls that choose it, for Home and Point. */
export function useNewTaskExecution(
  shell: ShellContext,
  draftPick: DraftPickStore,
  agentHome: ComputerFolder | null = null,
  draft?: { scope: string | null; target: WorkspaceDraftTarget | undefined; main?: boolean },
) {
  const { executionPreferences, localRunner = null, placements, snapshot } = shell;
  const { environments, harnesses, machines } = snapshot;
  const choice = useNewTaskChoice({
    draft: draftPick,
    home: useMemo(
      () => ({
        environments,
        executionPreferences,
        harnesses,
        localRunner,
        machines,
        placements,
      }),
      [environments, executionPreferences, harnesses, localRunner, machines, placements],
    ),
    main: draft?.main,
    saved: draft?.target,
    scope: draft?.scope ?? null,
  });
  const { execution } = choice;
  const controls = {
    access: {
      engine: execution.selectedPlacement,
      kept: execution.keptAccessMode,
      mode: execution.accessMode,
      onApply: choice.pickAccessMode,
    },
    blocked: execution.blocked,
    computer: {
      agentHome,
      computers: execution.computers,
      onSelect: choice.pickComputer,
      allowWake: !!draft,
    },
    onApply: choice.pick,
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
  return { ...choice, controls };
}
