import { useId, useRef, useState } from "react";
import type { ComputerFolder } from "@opensteer/core";
import {
  canStartTaskOnComputer,
  type ComposerComputers,
  type ExecutionComputer,
} from "@opensteer/client/host";
import { computerIcon } from "./computers/device-art.js";
import { composerFold } from "./fold-to-fit.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";

export interface ComputerPickerOptions {
  /** The default folder, only when starting in Agent home on the Home computer. */
  readonly agentHome?: ComputerFolder | null;
  /** Only a composer that offers a wake action can pick a sleeping workspace. */
  readonly allowWake?: boolean;
  readonly computers: ComposerComputers;
  readonly onSelect: (environmentId: string) => void;
}

interface ComputerPickerProps extends ComputerPickerOptions {
  readonly disabled?: boolean;
  readonly startingEnvironmentIds?: ReadonlySet<string> | null | undefined;
}

/** What the control naming the chosen computer says of it, and whether a task can't start there. */
export function chosenComputer(
  computer: ExecutionComputer,
  startingEnvironmentIds: ReadonlySet<string> | null | undefined,
): { readonly label: string; readonly title: string; readonly unavailable: boolean } {
  const { detail, name } = computer;
  const starting =
    !computer.online &&
    !computer.agentsStopped &&
    startingEnvironmentIds?.has(computer.environmentId) === true;
  const unavailable = !starting && !canStartTaskOnComputer(computer);
  return {
    label: unavailable ? `Computer: ${name} (${detail})` : `Computer: ${name}`,
    title: `${name} · ${detail}`,
    unavailable,
  };
}

/**
 * Chooses which computer starts a new task. Shown beside the model picker only
 * when more than one computer can run tasks (or when a remembered computer is
 * currently offline or switched off, so the choice stays visible and switchable).
 */
export function ComputerPicker({
  disabled = false,
  startingEnvironmentIds = null,
  ...choice
}: ComputerPickerProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const { options, selected } = choice.computers;
  if (options.length <= 1 || !selected) return null;
  const { label, title, unavailable } = chosenComputer(selected, startingEnvironmentIds);

  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className={unavailable ? "exec-pill is-unavailable" : "exec-pill"}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        ref={anchorRef}
        title={title}
        type="button"
      >
        <Icon name={computerIcon(selected.glyph)} />
        <span className="exec-pill__label" data-fold={composerFold.computer} data-fold-floor={64}>
          {selected.name}
        </span>
        <Icon className="exec-pill__chevron" name="chevron-down" />
      </button>
      {open && anchorRef.current ? (
        <ComputerMenu {...choice} anchor={anchorRef.current} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

/** Every computer a new task could start on, the chosen one checked. */
export function ComputerMenu({
  agentHome,
  allowWake = false,
  anchor,
  below = false,
  computers,
  onClose,
  onSelect,
}: ComputerPickerOptions & {
  readonly anchor: HTMLElement;
  readonly below?: boolean;
  readonly onClose: () => void;
}) {
  const folderId = useId();
  const { options, selected } = computers;
  const folder =
    selected?.home && agentHome?.computerId === selected.runnerId ? agentHome.path : null;
  return (
    <Popover
      anchor={anchor}
      below={below}
      className="access-mode-popover"
      label="Computer"
      onClose={onClose}
      returnFocusTo={anchor}
    >
      <div aria-label="Computer" className="picker__section" role="group">
        <span className="picker__heading">Computer</span>
        {options.map((computer) => {
          const checked = computer.environmentId === selected?.environmentId;
          const wakeable =
            allowWake && computer.canWakeWorkspace && computer.trafficRestUntil === undefined;
          const disabledRow = !checked && !wakeable && !canStartTaskOnComputer(computer);
          return (
            <button
              aria-checked={checked}
              aria-describedby={checked && folder ? folderId : undefined}
              aria-disabled={disabledRow}
              className="picker__row"
              key={computer.environmentId}
              onClick={() => {
                if (disabledRow) return;
                onClose();
                if (!checked) onSelect(computer.environmentId);
              }}
              role="menuitemradio"
              type="button"
            >
              <span className="picker__check">{checked ? <Icon name="check" /> : null}</span>
              <span className="picker__glyph">
                <Icon name={computerIcon(computer.glyph)} />
              </span>
              <span className="picker__label-stack">
                <span className="picker__label">{computer.name}</span>
                <span className="picker__detail">
                  {wakeable && !canStartTaskOnComputer(computer)
                    ? "Offline · Wake if asleep"
                    : computer.detail}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {folder ? (
        <div className="picker__info" id={folderId}>
          <span className="picker__glyph">
            <Icon name="folder" />
          </span>
          <span>
            <span className="visually-hidden">Agent home: </span>
            {folder}
          </span>
        </div>
      ) : null}
    </Popover>
  );
}
