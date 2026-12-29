import {
  firstRows,
  type SharedBrowserRow,
  type SharedDeviceRow,
  type SharedListRow,
} from "@opensteer/client/host";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { OutsideName, SentenceText } from "../ui/address-text.js";
import { computerIcon } from "./computers/device-art.js";
import { Icon } from "./icon.js";
import { ProfileAvatar } from "./workspace/identity.js";

/*
 * The person's browsers and devices as rows (`sharedList`). They only draw what they are given and
 * say what was pressed, so the agents menu and a window with no Home of its own can both show them.
 */

/** One section of the menu's list: its rows, the first few of them until the person asks for all. */
export function ListSection<Row extends { readonly id: string; readonly inUse: boolean }>({
  alone = false,
  children,
  rows,
  shown: limit,
  title,
}: {
  /** The only section there: its title is read out, and not drawn. */
  readonly alone?: boolean;
  /** One row's own control, wearing `data-row-id`. */
  readonly children: (row: Row) => ReactNode;
  readonly rows: readonly Row[];
  /** How many before the rest wait behind a press. */
  readonly shown?: number;
  readonly title: string;
}) {
  const heading = useId();
  const [all, setAll] = useState(false);
  const shown = all ? rows : firstRows(rows, limit);
  const hidden = rows.length - shown.length;
  // The line that showed the rest is gone with the press: its keyboard goes on to the first of them.
  const list = useRef<HTMLUListElement | null>(null);
  const next = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!all || next.current === null) return;
    list.current
      ?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(next.current)}"]`)
      ?.focus();
    next.current = null;
  }, [all]);
  return (
    <section aria-labelledby={heading} className="shared-list">
      <h2 className={alone ? "visually-hidden" : "shared-list__title"} id={heading}>
        {title}
      </h2>
      <ul aria-labelledby={heading} className="agents-menu__list" ref={list}>
        {shown.map((row) => (
          <li className="agents-menu__item" key={row.id}>
            {children(row)}
          </li>
        ))}
      </ul>
      {hidden > 0 ? (
        <button
          aria-label={`${hidden} more ${title.toLowerCase()}`}
          className="shared-list__more"
          data-rove
          onClick={() => {
            next.current = rows.find((row) => !shown.includes(row))?.id ?? null;
            setAll(true);
          }}
          type="button"
        >
          {hidden} more
        </button>
      ) : null}
    </section>
  );
}

/** A section of browsers or devices; without any it isn't there. */
export function SharedListSection<Row extends SharedBrowserRow | SharedDeviceRow>({
  onOpen,
  rows,
  title,
}: {
  readonly onOpen: (row: Row) => void;
  readonly rows: readonly Row[];
  readonly title: string;
}) {
  if (rows.length === 0) return null;
  return (
    <ListSection rows={rows} title={title}>
      {(row) => (
        <button
          className="agent-row shared-list__row"
          data-away={row.here ? undefined : ""}
          data-working={row.working ? "" : undefined}
          data-rove
          data-row-id={row.id}
          onClick={() => onOpen(row)}
          type="button"
        >
          <SharedListRowContent mark={rowMark(row)} row={row} />
        </button>
      )}
    </ListSection>
  );
}

function rowMark(row: SharedBrowserRow | SharedDeviceRow): ReactNode {
  return row.kind === "browser" ? (
    <ProfileAvatar identity={row.mark} size={26} />
  ) : (
    <Icon name={computerIcon(row.glyph)} />
  );
}

function SharedListRowContent({
  mark,
  row,
}: {
  readonly mark: ReactNode;
  readonly row: SharedListRow;
}) {
  return (
    <>
      <span aria-hidden className="shared-list__mark">
        {mark}
        {row.working ? <span className="shared-list__live" /> : null}
      </span>
      <span className="agent-row__text">
        <span className="agent-row__name">
          <OutsideName value={row.name} />
        </span>
        {row.lineParts.length > 0 ? (
          <span className="agent-row__line">
            <SentenceText parts={row.lineParts} quoteNames={false} />
            {row.working ? <span className="visually-hidden">, working now</span> : null}
          </span>
        ) : null}
      </span>
      {row.end ? (
        <span className="agent-row__time">
          <OutsideName value={row.end} />
        </span>
      ) : null}
    </>
  );
}
