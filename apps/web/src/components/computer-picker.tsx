import { useRef, useState } from "react";
import type { ExecutionComputer } from "@opensteer/client/host";
import { computerIcon } from "./computers/device-art.js";
import { composerFold } from "./fold-to-fit.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";

interface ComputerPickerProps {
  readonly computers: readonly ExecutionComputer[];
  readonly disabled?: boolean;
  readonly onSelect: (environmentId: string) => void;
  readonly selectedEnvironmentId: string | null;
  readonly startingEnvironmentIds?: ReadonlySet<string> | null | undefined;
}

/**
 * Chooses which computer starts a new task. Shown beside the model picker only
 * when more than one computer can run tasks (or when a remembered computer is
 * currently offline or switched off, so the choice stays visible and switchable).
 */
export function ComputerPicker({
  computers,
  disabled = false,
  onSelect,
  selectedEnvironmentId,
  startingEnvironmentIds = null,
}: ComputerPickerProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  if (computers.length <= 1) return null;
  const selected =
    computers.find((computer) => computer.environmentId === selectedEnvironmentId) ?? computers[0];
  if (!selected) return null;
  const starting =
    !selected.online &&
    !selected.agentsStopped &&
    startingEnvironmentIds?.has(selected.environmentId) === true;
  const unavailable =
    !starting && (!selected.online || !selected.canExecuteTasks || selected.agentsStopped);

  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={
          unavailable
            ? `Computer: ${selected.name} (${selected.detail})`
            : `Computer: ${selected.name}`
        }
        className={unavailable ? "exec-pill is-unavailable" : "exec-pill"}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        ref={anchorRef}
        title={`${selected.name} · ${selected.detail}`}
        type="button"
      >
        <Icon name={computerIcon(selected.glyph)} />
        <span className="exec-pill__label" data-fold={composerFold.computer} data-fold-floor={64}>
          {selected.name}
        </span>
        <Icon className="exec-pill__chevron" name="chevron-down" />
      </button>
      {open && anchorRef.current ? (
        <Popover
          anchor={anchorRef.current}
          className="access-mode-popover"
          label="Computer"
          onClose={() => setOpen(false)}
          returnFocusTo={anchorRef.current}
        >
          <div aria-label="Computer" className="picker__section" role="group">
            <span className="picker__heading">Computer</span>
            {computers.map((computer) => {
              const checked = computer.environmentId === selected.environmentId;
              const disabledRow =
                ((!computer.canExecuteTasks && !computer.canWakeWorkspace) ||
                  computer.agentsStopped) &&
                !checked;
              return (
                <button
                  aria-checked={checked}
                  aria-disabled={disabledRow}
                  className="picker__row"
                  key={computer.environmentId}
                  onClick={() => {
                    if (disabledRow) return;
                    setOpen(false);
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
                      {computer.canWakeWorkspace ? "Offline · Wake if asleep" : computer.detail}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </Popover>
      ) : null}
    </>
  );
}

/**
 * Quiet read-only computer name on an existing task: a task stays on the
 * computer it started on, so there is no control to change it.
 */
export function ComputerLabel({
  computer,
  starting = false,
}: {
  readonly computer: Pick<
    ExecutionComputer,
    "agentsStopped" | "detail" | "glyph" | "name" | "online"
  >;
  readonly starting?: boolean | undefined;
}) {
  const unavailable = (!computer.online && !starting) || computer.agentsStopped;
  return (
    <span
      aria-label={`Runs on ${computer.name}`}
      className={unavailable ? "exec-computer-label is-unavailable" : "exec-computer-label"}
      title={`${computer.name} · ${computer.detail}`}
    >
      <Icon name={computerIcon(computer.glyph)} />
      <span className="exec-pill__label" data-fold={composerFold.computer} data-fold-floor={64}>
        {computer.name}
      </span>
    </span>
  );
}
