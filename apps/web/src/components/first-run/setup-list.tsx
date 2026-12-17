import type { ReactNode } from "react";
import { Icon } from "../icon.js";

/**
 * What a person sets up, drawn the same way wherever it appears: the first-run
 * screen and the window before the app has started. A row names
 * a real thing — this computer, a permission — says how it stands in a word or
 * two, and offers at most one action.
 */
export function SetupList({
  children,
  label,
}: {
  readonly children: ReactNode;
  readonly label: string;
}) {
  return (
    <ul aria-label={label} className="setup-list">
      {children}
    </ul>
  );
}

export type SetupRowTone = "attention" | "idle" | "missing" | "ready" | "waiting";

export function SetupRow({
  detail,
  icon,
  title,
  tone = "idle",
  trailing,
}: {
  readonly detail?: ReactNode;
  /** Absent for a row with no mark. */
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly tone?: SetupRowTone;
  readonly trailing?: ReactNode;
}) {
  return (
    <li className={`setup-row setup-row--${tone}`}>
      <div className="setup-row__main">
        {icon ? (
          <span aria-hidden className="setup-row__icon">
            {icon}
          </span>
        ) : null}
        <span className="setup-row__text">
          <span className="setup-row__title">{title}</span>
          {detail ? <span className="setup-row__detail">{detail}</span> : null}
        </span>
        {trailing ? <span className="setup-row__trailing">{trailing}</span> : null}
      </div>
    </li>
  );
}

/** How a row stands, in one word: a lit chip when it is done, a spinner while it works. */
export function SetupStatus({
  label,
  state,
}: {
  readonly label: string;
  readonly state: "attention" | "ready" | "working";
}) {
  if (state === "working") {
    return (
      <span className="setup-status" role="status">
        <span aria-hidden className="spinner" />
        <span className="visually-hidden">{label}</span>
      </span>
    );
  }
  return (
    <span className={`chip ${state === "ready" ? "chip--ok" : "chip--warn"} setup-status__chip`}>
      {state === "ready" ? <Icon name="check" /> : null}
      {label}
    </span>
  );
}
