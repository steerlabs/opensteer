import {
  canStartTaskOnComputer,
  wakesForTask,
  type ComposerComputers,
} from "@opensteer/client/host";
import { computerSymbols } from "../screens/settings-model.js";
import type { NativeMenuOption } from "../thread/composer-menu.js";

/** The computers a new task could start on, when there is more than one to choose. */
export interface HomeComputerChoice {
  readonly computers: ComposerComputers;
  /** Why no other can be chosen now, such as another start holding the choice; null when one can. */
  readonly disabledReason: string | null;
  readonly onSelect: (environmentId: string) => void;
}

/**
 * Show the removal warning for an offline temporary computer alongside its name.
 * The chosen one is checked, and one that cannot take a task, or any other while the choice is
 * held, dimmed.
 */
export function computerOptions(choice: HomeComputerChoice): NativeMenuOption[] {
  const { options, selected } = choice.computers;
  return options.map((computer) => {
    const checked = computer.environmentId === selected?.environmentId;
    const disabled =
      !checked &&
      (choice.disabledReason !== null ||
        ((!computer.canWakeWorkspace || computer.trafficRestUntil !== undefined) &&
          !canStartTaskOnComputer(computer)));
    return {
      disabled,
      icon: computerSymbols[computer.glyph],
      id: computer.environmentId,
      label:
        computer.trafficRestUntil !== undefined || (computer.temporary && !computer.online)
          ? `${computer.name} · ${computer.detail}`
          : wakesForTask(computer)
            ? `${computer.name} · Asleep`
            : computer.canWakeWorkspace
              ? `${computer.name} · Wake if asleep`
              : computer.online
                ? computer.name
                : `${computer.name} · Offline`,
      onPress: () => {
        if (!checked && !disabled) choice.onSelect(computer.environmentId);
      },
      selected: checked,
    };
  });
}
