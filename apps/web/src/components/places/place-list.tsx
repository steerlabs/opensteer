import { useState } from "react";
import { deploymentStatusInfoLabel } from "@opensteer/protocol/deployment-status";
import type { DeploymentStatusInfo } from "@opensteer/protocol/desktop";
import type { ComputerFacts } from "../../desktop/computer-facts.js";
import type { PlaceRow } from "../../desktop/places.js";
import { AppUpdateAction } from "../app-update.js";
import { PlaceUpdate } from "./place-update.js";
import { Icon } from "../icon.js";

export interface PlaceListProps {
  /** True while a choice is being carried out; every row waits for it. */
  readonly busy?: boolean;
  /**
   * Whether the current row explains a problem when chosen. Only where
   * choosing it would otherwise just close the list; elsewhere choosing it
   * is how a person asks for the fix.
   */
  readonly explainCurrent?: boolean;
  readonly label: string;
  readonly onCheck: () => void;
  readonly onOpen: (row: PlaceRow) => void;
  readonly rows: readonly PlaceRow[];
}

/**
 * The one list of places, for the sidebar's menu and for the full window alike.
 *
 * A place that is fine opens on one click. A place that is not — asleep,
 * remote access off, could not be checked — explains itself on that click
 * instead, with the one thing a person can do about it, so no row is ever a
 * dead end and no row ever fails silently after it was chosen.
 */
export function PlaceList({
  busy = false,
  explainCurrent = false,
  label,
  onCheck,
  onOpen,
  rows,
}: PlaceListProps) {
  const [explained, setExplained] = useState<string | null>(null);
  return (
    <ul aria-label={label} className="place-list">
      {rows.map((row) => {
        const explains = row.current
          ? explainCurrent && !plainStatus(row.status) && Boolean(row.status.reason)
          : !row.opens || !plainStatus(row.status);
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

/** Ready says nothing but its dot; everything else names itself. */
function PlaceStatus({ status }: { readonly status: DeploymentStatusInfo }) {
  const label = deploymentStatusInfoLabel(status);
  if (status.status === "ready") {
    return (
      <span className="place-status" title={label}>
        <span aria-hidden className="place-status__dot place-status__dot--ready" />
        <span className="visually-hidden">{label}</span>
      </span>
    );
  }
  if (status.status === "checking" || status.status === "starting") {
    return (
      <span className="place-status">
        <span aria-hidden className="spinner place-status__spinner" />
        {label}
      </span>
    );
  }
  return (
    <span className={`place-status place-status--${status.status}`}>
      <span aria-hidden className={`place-status__dot place-status__dot--${status.status}`} />
      {label}
    </span>
  );
}

function plainStatus(status: DeploymentStatusInfo): boolean {
  return status.status === "ready" || status.status === "checking" || status.status === "starting";
}
