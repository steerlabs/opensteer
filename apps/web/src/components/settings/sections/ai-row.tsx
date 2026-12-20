import type { ReactNode } from "react";
import { Icon } from "../../icon.js";
import { engineProviderId, ProviderLogo } from "../../provider-brand.js";

/** The engine's lab mark; a terminal for an engine no lab is named for, and a server for one. */
export function EngineMark({
  driverKind,
  server = false,
  size = "small",
}: {
  readonly driverKind?: string;
  readonly server?: boolean;
  /** Bare in a menu, a tile on a row, a larger tile at an account's head. */
  readonly size?: "large" | "small" | "tile";
}) {
  const providerId = driverKind && !server ? engineProviderId(driverKind) : null;
  return (
    <span aria-hidden className={`ai-mark${size === "small" ? "" : ` ai-mark--${size}`}`}>
      {providerId !== null ? (
        <ProviderLogo providerId={providerId} />
      ) : (
        <Icon name={server ? "server" : "terminal"} />
      )}
    </span>
  );
}

/**
 * One line of the AI page: who it is, one line about it, and what stands at its end. A line that
 * opens is pressed anywhere; what stands at its end is pressed on its own.
 */
export function AiRow({
  children,
  engine,
  id,
  mark,
  onOpen,
  pills,
  sub,
  title,
  warn = false,
}: {
  /** At the line's end: how much is used, trouble, or the one thing to do. */
  readonly children?: ReactNode;
  /** The engine this line speaks for, which focus follows when the line moves. */
  readonly engine?: string | undefined;
  readonly id?: string;
  readonly mark: ReactNode;
  readonly onOpen?: (() => void) | undefined;
  readonly pills?: ReactNode;
  readonly sub?: ReactNode;
  readonly title: string;
  /** The line under the name says the account waits for the person. */
  readonly warn?: boolean;
}) {
  const words = (
    <>
      <span className="ai-row__title">
        <span className="ai-row__name">{title}</span>
        {pills}
      </span>{" "}
      {sub ? <span className={`ai-row__sub${warn ? " ai-row__sub--warn" : ""}`}>{sub}</span> : null}
    </>
  );
  return (
    <li className="ai-row">
      {mark}
      {onOpen ? (
        <button
          className="ai-row__open"
          data-engine={engine}
          id={id}
          onClick={onOpen}
          type="button"
        >
          {words}
        </button>
      ) : (
        <span className="ai-row__words">{words}</span>
      )}
      <span className="ai-row__end">
        {children}
        {onOpen ? (
          <span aria-hidden className="ai-row__chevron">
            <Icon name="chevron-right" />
          </span>
        ) : null}
      </span>
    </li>
  );
}
