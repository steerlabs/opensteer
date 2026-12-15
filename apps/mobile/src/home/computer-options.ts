import type { ExecutionComputer } from "@opensteer/client/host";
import { computerSymbols } from "../screens/settings-model.js";
import type { NativeMenuOption } from "../thread/composer-menu.js";

/** The computers a new task could start on, when there is more than one to choose. */
export interface HomeComputerChoice {
  readonly computers: readonly ExecutionComputer[];
  /** Why no other can be chosen now, such as another start holding the choice; null when one can. */
  readonly disabledReason: string | null;
  readonly onSelect: (environmentId: string) => void;
  readonly selectedEnvironmentId: string | null;
}

/**
 * Every computer as a menu row of one line: its name, and "Offline" only when it is. The chosen
 * one is checked, and one that cannot take a task, or any other while the choice is held, dimmed.
 */
export function computerOptions(choice: HomeComputerChoice): NativeMenuOption[] {
  const selected =
    choice.computers.find((computer) => computer.environmentId === choice.selectedEnvironmentId) ??
    choice.computers[0];
  return choice.computers.map((computer) => {
    const checked = computer.environmentId === selected?.environmentId;
    return {
      disabled:
        (choice.disabledReason !== null ||
          (!computer.canExecuteTasks && !computer.canWakeWorkspace) ||
          computer.agentsStopped) &&
        !checked,
      icon: computerSymbols[computer.glyph],
      id: computer.environmentId,
      label: computer.canWakeWorkspace
        ? `${computer.name} · Wake if asleep`
        : computer.online
          ? computer.name
          : `${computer.name} · Offline`,
      onPress: () => {
        if (!checked) choice.onSelect(computer.environmentId);
      },
      selected: checked,
    };
  });
}
