import type { ReactNode } from "react";
import { Icon, type IconName } from "./icon.js";

/**
 * A failure, beside the control that caused it: in Settings, in a form, in a dialog. Nothing is
 * drawn while there is nothing to say, so a caller hands it what it holds.
 */
export function InlineFailure({
  action,
  children,
  id,
}: {
  readonly children: ReactNode;
  /** Named by the field it is about (`aria-describedby`). */
  readonly id?: string;
  readonly action?:
    { readonly label: string; readonly run: () => void; readonly disabled?: boolean } | undefined;
}) {
  if (children === null || children === undefined || children === false || children === "")
    return null;
  return (
    <div className="inline-failure" id={id} role="alert">
      <Icon name="alert-circle" />
      {typeof children === "string" ? <p>{children}</p> : children}
      {action ? (
        <button
          className="btn btn--small"
          disabled={action.disabled}
          onClick={action.run}
          type="button"
        >
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

/** What is so on a Settings page or in a dialog, where the person decides something about it. */
export function Notice({
  children,
  icon,
  live = false,
  tone = "plain",
}: {
  readonly children: ReactNode;
  readonly icon?: IconName;
  /** It appears or changes while the page is open, so it is read out. */
  readonly live?: boolean;
  /** `caution`: something to know before going on. */
  readonly tone?: "plain" | "caution";
}) {
  return (
    <div className={`notice notice--${tone}`} role={live ? "status" : undefined}>
      <Icon name={icon ?? (tone === "caution" ? "alert-circle" : "info")} />
      {typeof children === "string" ? <p>{children}</p> : children}
    </div>
  );
}
