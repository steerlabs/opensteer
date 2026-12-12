import { earlierPage, type EarlierPage, type EarlierPageState } from "@opensteer/client/host";
import type { MouseEventHandler, Ref } from "react";
import { Icon } from "./icon.js";

export function EarlierMessages(props: {
  readonly state: EarlierPageState;
  readonly onClick: () => void;
}) {
  const page = earlierPage("Earlier messages", props.state);
  return (
    <div className="transcript__history">
      <div className="transcript__history-divider">
        <EarlierButton page={page} className="transcript__load-earlier" onClick={props.onClick} />
      </div>
      {page.issue ? (
        <p className="transcript__history-issue" role="alert">
          {page.issue}
        </p>
      ) : null}
    </div>
  );
}

/** The same history control in a date heading or between a transcript's divider lines. */
export function EarlierButton({
  page,
  onClick,
  ref,
  className,
}: {
  readonly page: EarlierPage;
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
  readonly ref?: Ref<HTMLButtonElement>;
  readonly className: string;
}) {
  const { disabled: busy, idleLabel, label, issue, accessibilityLabel } = page;
  return (
    <button
      aria-busy={busy}
      aria-label={accessibilityLabel}
      className={`btn btn--small earlier-button ${className}`}
      disabled={busy}
      onClick={onClick}
      ref={ref}
      type="button"
    >
      <span className="transcript__earlier-label">
        {busy || issue !== null ? (
          <span aria-hidden="true">
            <Icon name="arrow-up" />
            {idleLabel}
          </span>
        ) : null}
        <span>
          {busy ? (
            <span aria-hidden="true" className="spinner" />
          ) : (
            <Icon name={issue ? "reload" : "arrow-up"} />
          )}
          {label}
        </span>
      </span>
    </button>
  );
}
