import type { ExecutionComputer } from "@opensteer/client/host";
import { computerSymbols } from "../screens/settings-model.js";
import type { NativeMenuOption } from "../thread/composer-menu.js";

/** The computers a new task could start on, when there is more than one to choose. */
export interface HomeComputerChoice {
  readonly computers: readonly ExecutionComputer[];
  /** Stated when the line is tapped while another start holds the choice. */
  readonly disabledReason: string | null;
  readonly onSelect: (environmentId: string) => void;
  readonly selectedEnvironmentId: string | null;
}

/** Every computer as a menu row: the chosen one checked, and one that cannot take a task dimmed. */
export function computerOptions(choice: HomeComputerChoice): NativeMenuOption[] {
  const selected =
    choice.computers.find((computer) => computer.environmentId === choice.selectedEnvironmentId) ??
    choice.computers[0];
  return choice.computers.map((computer) => {
    const checked = computer.environmentId === selected?.environmentId;
    return {
      disabled: (!computer.canExecuteTasks || computer.agentsStopped) && !checked,
      icon: computerSymbols[computer.glyph],
      id: computer.environmentId,
      label: `${computer.name} · ${computer.detail}`,
      onPress: () => {
        if (!checked) choice.onSelect(computer.environmentId);
      },
      selected: checked,
    };
  });
}
