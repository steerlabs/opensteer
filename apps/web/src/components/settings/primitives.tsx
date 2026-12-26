import { Dialog } from "../dialog.js";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { DeploymentDisplayKind } from "@opensteer/core";
import type { DesktopDeploymentSummary } from "@opensteer/protocol/desktop";
import { Icon, type IconName } from "../icon.js";
import type { SettingsFacts } from "./copy.js";
import { InlineFailure } from "../notice.js";

/**
 * Everything every section of Settings needs to know about the place it is
 * describing, derived once by the shell. Whether it is reachable is the
 * shell's connection pill's to say, never a section's.
 */
export interface SettingsView {
  readonly deployment: DesktopDeploymentSummary | null;
  readonly kind: DeploymentDisplayKind;
  /** True when this Deployment's only identity is the implicit machine owner. */
  readonly machineOwner: boolean;
  readonly name: string;
  readonly facts: SettingsFacts;
}

/** A destination can mount after its section's asynchronous read completes.
 * Let that row reveal itself once per visit, including repeat searches. */
export const SettingsDestination = createContext<{ readonly hash: string } | null>(null);

function useSettingsDestination(id: string | undefined) {
  const destination = use(SettingsDestination);
  return id && destination?.hash === `#${id}` ? destination : null;
}

function useSettingsTarget(id: string | undefined) {
  const destination = useSettingsDestination(id);
  const reveal = useCallback(
    (node: HTMLElement | null) => {
      if (!node || !destination) return;
      const control = node.querySelector<HTMLElement>(
        "summary, input:not(:disabled), select:not(:disabled), button:not(:disabled), a[href]",
      );
      (control ?? node).focus({ preventScroll: true });
      node.scrollIntoView({ block: "nearest" });
    },
    [destination],
  );
  return destination ? { ref: reveal, tabIndex: -1 } : {};
}

/** The heading block each Settings section opens with. */
export function SectionHeader({
  lead,
  title,
  action,
}: {
  readonly lead?: ReactNode;
  readonly action?: ReactNode;
  readonly title: string;
}) {
  return (
    <header className="settings-section__header">
      <div className="settings-section__title-row">
        <h1 className="settings-section__title">{title}</h1>
        {action}
      </div>
      {lead ? <p className="settings-section__lead">{lead}</p> : null}
    </header>
  );
}

/**
 * One fact about this place: what it is, what it means, and at most one
 * control. Every row in Settings is this row, so a reader never has to work
 * out which of two shapes they are looking at.
 */
export function SettingsRow({
  action,
  className,
  id,
  detail,
  mark,
  title,
}: {
  readonly action?: ReactNode;
  readonly className?: string;
  readonly id?: string;
  readonly detail?: ReactNode;
  /** Whoever the row is about, drawn before their name. */
  readonly mark?: ReactNode;
  readonly title: ReactNode;
}) {
  return (
    <div
      {...useSettingsTarget(id)}
      id={id}
      className={className ? `card__row ${className}` : "card__row"}
    >
      {mark}
      <span className="card__row-body">
        <span className="card__row-title">{title}</span>
        {detail ? <span className="card__row-detail">{detail}</span> : null}
      </span>
      {action ? <span className="card__row-actions">{action}</span> : null}
    </div>
  );
}

/** One card of rows, under its heading: the one shape everything in Settings has. */
export function SettingsGroup({
  action,
  children,
  detail,
  heading,
  headingId,
  note = null,
}: {
  /** The one control that decides what the whole card shows. */
  readonly action?: ReactNode;
  readonly children: ReactNode;
  /** A quiet line under the heading. */
  readonly detail?: ReactNode;
  /** Null when the card's only row already names the group. */
  readonly heading: string | null;
  readonly headingId: string;
  /** The sentence under the card: what turning this off would take with it. */
  readonly note?: ReactNode;
}) {
  const title = heading ? (
    <h2 className="settings-group__title" id={headingId}>
      {heading}
    </h2>
  ) : null;
  return (
    <section
      {...useSettingsTarget(headingId)}
      aria-labelledby={heading ? headingId : undefined}
      id={heading ? undefined : headingId}
      className="settings-group"
    >
      {action || detail ? (
        <header className="settings-group__head">
          <div>
            {title}
            {detail ? <p className="settings-group__detail">{detail}</p> : null}
          </div>
          {action}
        </header>
      ) : (
        title
      )}
      <div className="card">{children}</div>
      {note ? <p className="settings-footnote">{note}</p> : null}
    </section>
  );
}

/** Keep forms mounted while closed. A button and panel give the desktop window
 * explicit hit regions for the whole disclosure, including its header. */
export function SettingsDisclosure({
  id,
  icon,
  title,
  status,
  attention = false,
  children,
  onOpen,
}: {
  readonly id: string;
  readonly icon: IconName;
  readonly title: string;
  readonly status?: ReactNode;
  readonly attention?: boolean;
  readonly children: ReactNode;
  /** It came open, by hand or by a link to it: the moment to read what takes effort to read. */
  readonly onOpen?: (() => void) | undefined;
}) {
  const destination = useSettingsDestination(id);
  const toggle = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(attention || !!destination);

  useLayoutEffect(() => {
    if (attention) setExpanded(true);
  }, [attention]);

  useEffect(() => {
    if (expanded) onOpen?.();
  }, [expanded]);

  useLayoutEffect(() => {
    if (!destination) return;
    setExpanded(true);
    toggle.current?.focus({ preventScroll: true });
  }, [destination]);

  useLayoutEffect(() => {
    if (expanded && toggle.current === document.activeElement)
      toggle.current?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [expanded, destination]);

  return (
    <div className="settings-disclosure" id={id}>
      <button
        ref={toggle}
        className="settings-disclosure__toggle"
        type="button"
        aria-expanded={expanded}
        aria-controls={`${id}-body`}
        onClick={() => setExpanded(!expanded)}
      >
        <Icon name={icon} />
        <span className="settings-disclosure__title">{title}</span>
        {status ? (
          <span className="settings-disclosure__status" data-attention={attention || undefined}>
            {status}
          </span>
        ) : null}
        <Icon name="chevron-right" />
      </button>
      <div className="settings-disclosure__body" id={`${id}-body`} hidden={!expanded}>
        {children}
      </div>
    </div>
  );
}

/** A compact choice with the platform's own menu and keyboard navigation. */
export function SettingsSelect({
  label,
  value,
  options,
  onChange,
  busy = false,
  disabled = false,
  quiet = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly onChange: (value: string) => void;
  /** A change is saving: nothing acts until it has, and the keyboard keeps its place. */
  readonly busy?: boolean;
  readonly disabled?: boolean;
  /** It holds the usual answer, one of many in a list: drawn without its box until pointed at. */
  readonly quiet?: boolean;
}) {
  return (
    <select
      aria-disabled={busy}
      aria-label={label}
      className={`select-input settings-select${quiet ? " settings-select--quiet" : ""}`}
      disabled={disabled}
      value={value}
      onChange={(event) => {
        if (!busy) onChange(event.currentTarget.value);
      }}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

/** The search over a list in Settings, named by what it asks for. */
export function SettingsSearchField({
  label,
  value,
  onChange,
  autoFocus = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly autoFocus?: boolean;
}) {
  return (
    <label className="settings-search-field">
      <Icon name="search" />
      <input
        aria-label={label}
        autoFocus={autoFocus}
        maxLength={200}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          // Escape empties the search first; with nothing in it, it closes Settings.
          if (event.key !== "Escape" || !value || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          onChange("");
        }}
        placeholder={label}
        type="search"
        value={value}
      />
    </label>
  );
}

/**
 * The one error shape in Settings. It renders inside the section whose control
 * produced it, directly under that card, so a reader never has to reconcile a
 * banner at the top of the page with a button three cards down.
 */
export function SettingsError({ message }: { readonly message: string | null }) {
  if (!message) return null;
  return (
    <InlineFailure>
      <span>{message}</span>
    </InlineFailure>
  );
}

/**
 * A list this section reads could not be loaded: said in the section's error shape, with Try
 * again, in place of a list that would be empty or out of date.
 */
export function SettingsUnreadable({
  held = false,
  label,
  onRetry,
}: {
  /** What was last loaded stays on screen below, with its controls. */
  readonly held?: boolean;
  readonly label: string;
  readonly onRetry: () => void;
}) {
  return (
    <div className="settings-unreadable">
      <SettingsError
        message={
          held
            ? `Couldn't refresh ${label}. Showing what was last loaded.`
            : `Couldn't load ${label}.`
        }
      />
      <button className="btn btn--secondary" onClick={onRetry} type="button">
        Try again
      </button>
    </div>
  );
}

/** A small set of mutually exclusive choices, side by side. */
export function SettingsSegmented<T extends string>({
  disabled = false,
  label,
  onChange,
  options,
  value,
}: {
  readonly disabled?: boolean;
  readonly label: string;
  readonly onChange: (value: T) => void;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly value: T;
}) {
  return (
    <div aria-label={label} className="settings-segmented" role="group">
      {options.map((option) => (
        <button
          aria-pressed={option.value === value}
          disabled={disabled}
          key={option.value}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function formatWhen(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(value),
  );
}

/** Shared, labelled on/off control with a generous hit area. */
interface SwitchProps {
  readonly label: string;
  readonly checked: boolean;
  readonly describedBy?: string;
  readonly disabled?: boolean;
  /** A change is saving: nothing acts until it has, and the keyboard keeps its place. */
  readonly busy?: boolean;
  readonly onChange: (checked: boolean) => void;
}

function Switch({
  busy = false,
  checked,
  describedBy,
  disabled,
  id,
  label,
  onChange,
}: SwitchProps & { readonly id?: string }) {
  return (
    <input
      id={id}
      className="switch"
      type="checkbox"
      role="switch"
      aria-label={label}
      aria-describedby={describedBy}
      aria-disabled={busy}
      checked={checked}
      disabled={disabled}
      onChange={(event) => {
        if (!busy) onChange(event.currentTarget.checked);
      }}
    />
  );
}

export function SettingsSwitch(props: SwitchProps) {
  return (
    <label className="settings-switch-target">
      <Switch {...props} />
    </label>
  );
}

/** One thing that is on or off, changed by pressing anywhere on its row. */
export function SettingsSwitchRow({
  detail,
  menu,
  ...props
}: SwitchProps & {
  readonly detail?: ReactNode;
  /** A choice that goes with it, beside the switch. */
  readonly menu?: ReactNode;
}) {
  const id = useId();
  return (
    <label
      className={`card__row settings-switch-row${menu ? " settings-switch-row--menu" : ""}`}
      htmlFor={id}
    >
      <span className="card__row-body">
        <span className="card__row-title">{props.label}</span>
        {detail ? <span className="card__row-detail">{detail}</span> : null}
      </span>
      {menu}
      <Switch {...props} id={id} />
    </label>
  );
}

/** A quiet "Sign out" on a device's row; the effect is spelled out before it happens. */
export function SettingsSignOut({
  label,
  warning,
  pending,
  error = null,
  onConfirm,
  variant = "link",
}: {
  readonly label: string;
  readonly warning: string;
  /** A link inside a list of devices; a button where it is a row's one action. */
  readonly variant?: "link" | "button";
  readonly pending: boolean;
  /** Why the sign-out did not happen (or could not be confirmed), said where it was asked. */
  readonly error?: string | null;
  readonly onConfirm: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button
        aria-label={label}
        className={variant === "button" ? "btn" : "settings-link"}
        disabled={pending}
        onClick={() => setConfirming(true)}
        type="button"
      >
        {variant === "button" ? "Sign out…" : "Sign out"}
      </button>
      {confirming ? (
        <Dialog
          title="Sign out this device?"
          labelledBy="sign-out-device-title"
          onClose={() => setConfirming(false)}
          footer={
            <>
              <button className="btn btn--ghost" onClick={() => setConfirming(false)} type="button">
                Cancel
              </button>
              <button
                className="btn btn--danger"
                type="button"
                disabled={pending}
                onClick={onConfirm}
              >
                {pending ? "Signing out…" : "Sign out"}
              </button>
            </>
          }
        >
          <p>{warning}</p>
          <SettingsError message={error} />
        </Dialog>
      ) : null}
    </>
  );
}
