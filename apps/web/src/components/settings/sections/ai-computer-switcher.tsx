import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { shouldOfferDeviceApps } from "@opensteer/client/computers";
import {
  aiAccountsSummary,
  companyRefuses,
  type AiComputer,
  type HarnessSummary,
} from "@opensteer/client/host";
import { useMediaQuery } from "../../../ui-utils.js";
import { AddButton } from "../../add-button.js";
import { useOptionalShell } from "../../app-shell.js";
import { Icon } from "../../icon.js";
import { Popover } from "../../popover.js";

/** Past this many, computers take one button and a list rather than a line of pills. */
const inlineComputers = 3;
/**
 * Where the pane has no room for pills beside the page's own buttons: a narrow window, or the
 * dialog beside its list of sections, which starts at 901px. `views.css` narrows the page at the
 * same widths.
 */
const narrowPane = "(max-width: 640px), (min-width: 901px) and (max-width: 960px)";
/** Where two names fit on the line but a third would cut them all short. */
const tightPane = "(max-width: 740px), (min-width: 901px) and (max-width: 1120px)";
const connectLabel = "Connect another computer";

interface ListedComputer {
  readonly accounts: ReturnType<typeof aiAccountsSummary>;
  readonly computer: AiComputer;
  readonly dot: "online" | "offline" | "starting";
  readonly trouble: string | null;
}

/**
 * Which computer's accounts the page shows, on one line however many there are: its name alone,
 * a few side by side, or one button that opens a list to search where they don't fit.
 */
export function ComputerSwitcher(props: ComputerSwitcherProps) {
  const { computers, harnesses, onSelect, selectedId, starting } = props;
  const narrow = useMediaQuery(narrowPane);
  const tight = useMediaQuery(tightPane);
  const listed = useMemo<readonly ListedComputer[]>(
    () =>
      computers.map((computer) => ({
        accounts: aiAccountsSummary(computer.environment, harnesses),
        computer,
        ...computerState(computer, starting),
      })),
    [computers, harnesses, starting],
  );
  const inline = narrow ? 1 : tight ? 2 : inlineComputers;
  if (listed.length > inline) return <ComputerMenu {...props} listed={listed} />;
  const words = (entry: ListedComputer, showAttention: boolean) => (
    <>
      <span aria-hidden className={`ai-dot ai-dot--${entry.dot}`} />
      <span className="ai-computer__name">{entry.computer.name}</span>
      <ComputerNote computer={entry.computer} trouble={entry.trouble} />
      {showAttention && entry.accounts.attention ? (
        <span className="ai-attention" title={entry.accounts.label}>
          <span className="visually-hidden">{entry.accounts.label}</span>
        </span>
      ) : null}
    </>
  );
  return (
    <div className="ai-bar__computers">
      {listed.length === 1 ? (
        <p className="ai-computer ai-computer--only">{words(listed[0]!, false)}</p>
      ) : (
        <div aria-label="Computer" className="ai-bar__pills" role="group">
          {listed.map((entry) => (
            <button
              aria-pressed={entry.computer.id === selectedId}
              className="ai-computer"
              key={entry.computer.id}
              onClick={() => onSelect(entry.computer.id)}
              type="button"
            >
              {words(entry, entry.computer.id !== selectedId)}
            </button>
          ))}
        </div>
      )}
      <ConnectComputer />
    </div>
  );
}

/** Both shortcuts lead to Devices, so wait until that page can offer Add. */
function ConnectComputer({ closeMenu }: { readonly closeMenu?: () => void }) {
  const snapshot = useOptionalShell()?.snapshot;
  if (!snapshot || !shouldOfferDeviceApps(snapshot)) return null;
  const refused = companyRefuses(snapshot.company, "computers");
  if (closeMenu) {
    return (
      <div className="picker__footer">
        {refused === null ? (
          <Link className="picker__row" onClick={closeMenu} to="/settings/devices">
            <Icon name="plus" />
            {connectLabel}
          </Link>
        ) : (
          <AddButton className="picker__row" kind="computers">
            <Icon name="plus" />
            {connectLabel}
          </AddButton>
        )}
      </div>
    );
  }
  const words = refused === null ? connectLabel : `${connectLabel}: ${refused}`;
  const shared = {
    "aria-label": words,
    className: "icon-btn icon-btn--small",
    title: words,
    children: <Icon name="plus" />,
  };
  return refused === null ? (
    <Link {...shared} to="/settings/devices" />
  ) : (
    <button {...shared} disabled type="button" />
  );
}

interface ComputerSwitcherProps {
  readonly computers: readonly AiComputer[];
  /** Every computer's accounts, for what each has waiting. */
  readonly harnesses: readonly HarnessSummary[];
  readonly onSelect: (id: string) => void;
  readonly selectedId: string;
  readonly starting: ReadonlySet<string> | undefined;
}

function computerState(computer: AiComputer, starting: ReadonlySet<string> | undefined) {
  const { connected } = computer.environment;
  const waking = !connected && starting?.has(computer.id) === true;
  return {
    dot: waking ? "starting" : connected ? "online" : "offline",
    trouble: waking ? "Starting" : computer.trouble,
  } as const;
}

/** A computer's role and any trouble, after its name. */
function ComputerNote({
  computer,
  trouble,
}: {
  readonly computer: AiComputer;
  readonly trouble: string | null;
}) {
  const role = computer.role ? ` (${computer.role})` : "";
  return role || trouble ? (
    <span className="ai-computer__note">
      {role}
      {trouble ? ` · ${trouble}` : null}
    </span>
  ) : null;
}

function ComputerMenu({
  computers,
  listed,
  onSelect,
  selectedId,
}: ComputerSwitcherProps & { readonly listed: readonly ListedComputer[] }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const selected = listed.find(({ computer }) => computer.id === selectedId) ?? listed[0]!;
  const waiting = listed.filter((entry) => entry !== selected && entry.accounts.attention).length;
  const wanted = query.trim().toLocaleLowerCase();
  const shown = wanted
    ? listed.filter(({ computer }) => computer.label.toLocaleLowerCase().includes(wanted))
    : listed;
  const close = () => {
    setOpen(false);
    setQuery("");
  };
  return (
    <div className="ai-bar__computers">
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        className="ai-computer ai-computer--menu"
        onClick={() => (open ? close() : setOpen(true))}
        ref={anchorRef}
        type="button"
      >
        <span aria-hidden className={`ai-dot ai-dot--${selected.dot}`} />
        <span className="ai-computer__name">{selected.computer.name}</span>
        <ComputerNote computer={selected.computer} trouble={selected.trouble} />
        <span className="ai-computer__count">
          {computers.length}
          <span className="visually-hidden"> computers</span>
        </span>
        {waiting > 0 ? (
          <span
            className="ai-attention"
            title={`${waiting} other ${waiting === 1 ? "computer has" : "computers have"} accounts to sign in to`}
          >
            <span className="visually-hidden">Another computer has accounts to sign in to</span>
          </span>
        ) : null}
        <Icon name="chevron-down" />
      </button>
      {open && anchorRef.current ? (
        <Popover
          anchor={anchorRef.current}
          below
          className="popover--computers"
          label="Choose a computer"
          onClose={close}
          role="dialog"
        >
          <label className="picker__search">
            <Icon name="search" />
            <input
              aria-label="Filter computers"
              data-autofocus
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Filter ${computers.length} computers…`}
              spellCheck={false}
              type="text"
              value={query}
            />
          </label>
          <div className="picker__list">
            {shown.map(({ accounts, computer, dot, trouble }) => (
              <button
                aria-pressed={computer.id === selected.computer.id}
                className="picker__row ai-computer-option"
                key={computer.id}
                onClick={() => {
                  close();
                  onSelect(computer.id);
                }}
                type="button"
              >
                <span aria-hidden className={`ai-dot ai-dot--${dot}`} />
                <span className="picker__label-stack">
                  <span className="ai-computer-option__name">
                    <span className="picker__label">{computer.name}</span>{" "}
                    {computer.role ? <span className="ai-pill">{computer.role}</span> : null}
                  </span>{" "}
                  <span
                    className={`ai-computer-option__note${accounts.attention ? " is-waiting" : ""}`}
                  >
                    {trouble ? `${trouble} · ` : null}
                    {accounts.label}
                  </span>
                </span>
                {computer.id === selected.computer.id ? (
                  <span aria-hidden className="picker__check">
                    <Icon name="check" />
                  </span>
                ) : null}
              </button>
            ))}
            {shown.length === 0 ? (
              <p className="picker__empty" role="status">
                No computers match “{query.trim()}”.
              </p>
            ) : null}
          </div>
          <ConnectComputer closeMenu={close} />
        </Popover>
      ) : null}
    </div>
  );
}
