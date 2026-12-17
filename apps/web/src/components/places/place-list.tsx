import { useState } from "react";
import type { DeploymentStatusInfo } from "@opensteer/protocol/desktop";
import type { ComputerFacts } from "../../desktop/computer-facts.js";
import type { PlaceRow } from "../../desktop/places.js";
import { AppUpdateAction } from "../app-update.js";
import { PlaceUpdate } from "./place-update.js";
import { Icon } from "../icon.js";

export interface PlaceListProps {
  /** True while a choice is being carried out; every row waits for it. */
  readonly busy?: boolean;
  readonly label: string;
  readonly onCheck: () => void;
  readonly onOpen: (row: PlaceRow) => void;
  readonly rows: readonly PlaceRow[];
}

/**
 * The list of places on the window that opens when no place is open, for an account that still
 * has two or more.
 *
 * A place that is fine opens on one click. A place that is not — asleep,
 * remote access off, could not be checked — explains itself on that click
 * instead, with the one thing a person can do about it, so no row is ever a
 * dead end and no row ever fails silently after it was chosen.
 */
export function PlaceList({ busy = false, label, onCheck, onOpen, rows }: PlaceListProps) {
  const [explained, setExplained] = useState<string | null>(null);
  return (
    <ul aria-label={label} className="place-list">
      {rows.map((row) => {
        // Choosing the place this computer is in is how a person asks for its fix.
        const explains = !row.current && (!row.opens || !plainStatus(row.status));
        const open = explains && explained === row.id;
        return (
          <li className="place-list__item" key={row.id}>
            <div className="place-row-line">
              <button
                aria-current={row.current ? "true" : undefined}
                aria-expanded={explains ? open : undefined}
                className={`place-row${row.current ? " is-current" : ""}`}
                data-autofocus={row.current ? "" : undefined}
                disabled={busy && !row.current}
                onClick={() => {
                  if (explains) setExplained(open ? null : row.id);
                  else onOpen(row);
                }}
                type="button"
              >
                <span aria-hidden className="place-row__check">
                  {row.current ? <Icon name="check" /> : null}
                </span>
                <span aria-hidden className="place-row__mark">
                  <Icon name={row.icon} />
                </span>
                <span className="place-row__text">
                  <span className="place-row__name">{row.name}</span>
                  <span className="place-row__detail">{row.detail}</span>
                </span>
                {row.facts ? <PlaceSignals facts={row.facts} /> : null}
                <PlaceStatus status={row.status} />
              </button>
            </div>
            {open ? (
              <div className="place-row__explain">
                {row.status.reason ? <p>{row.status.reason}</p> : null}
                {row.appNeedsUpdate ? <AppUpdateAction compact /> : null}
                {row.updatable ? <PlaceUpdate row={row} /> : null}
                <div className="place-row__actions">
                  {row.opens && !row.current ? (
                    <button
                      className="btn btn--small"
                      disabled={busy}
                      onClick={() => onOpen(row)}
                      type="button"
                    >
                      {plainStatus(row.status) ? "Open" : "Open anyway"}
                    </button>
                  ) : null}
                  <button className="btn btn--small" onClick={onCheck} type="button">
                    Check again
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** What waits for the person there, in the sidebar's own marks. */
function PlaceSignals({ facts }: { readonly facts: ComputerFacts }) {
  return (
    <>
      {facts.needsYou ? (
        <span
          aria-label={`${facts.needsYou} waiting for your answer`}
          className="side-needs place-row__needs"
          title={`${facts.needsYou} waiting for your answer`}
        >
          <span aria-hidden className="side-needs__bang">
            !
          </span>
          <span aria-hidden>{facts.needsYou}</span>
        </span>
      ) : null}
      {facts.unread && !facts.needsYou ? (
        <span
          aria-label="Unread task results"
          className="task-row__unread"
          title="Unread task results"
        />
      ) : null}
    </>
  );
}

/**
 * The status's dot, or a spinner while it is being checked. The words are the row's own, under
 * its name ("Computer · Asleep"), so they are not said twice.
 */
function PlaceStatus({ status }: { readonly status: DeploymentStatusInfo }) {
  if (status.status === "checking" || status.status === "starting") {
    return (
      <span aria-hidden className="place-status">
        <span className="spinner place-status__spinner" />
      </span>
    );
  }
  return (
    <span aria-hidden className={`place-status place-status--${status.status}`}>
      <span className={`place-status__dot place-status__dot--${status.status}`} />
    </span>
  );
}

/** Ready, or on its way: nothing to explain before it opens. */
export function plainStatus(status: DeploymentStatusInfo): boolean {
  return status.status === "ready" || status.status === "checking" || status.status === "starting";
}
