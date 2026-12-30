import { observeResize } from "@opensteer/shared/resizeObserver";
import { canvasFont, textWidth } from "./text-width.js";
import { OutsideName } from "../ui/address-text.js";
import { useMinuteClock } from "../ui-utils.js";
import {
  agentSignInRow,
  connectAgentsLabel,
  companyRefuses,
  isolatedPlainSentence,
  outsideText,
  type AgentSignInRow,
  type ConnectedAgentRosterLine,
  type HostClient,
} from "@opensteer/client/host";
import {
  useAgentSignIns,
  useHostSelector,
  useConnectedAgentRoster,
  useConnectedAgents,
  useConnectedAgentsNow,
} from "@opensteer/client/react";
import type { AgentConnectionPendingSignIn } from "@opensteer/protocol";
import {
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent,
} from "react";
import { Link } from "react-router";
import { AddButton } from "./add-button.js";
import { AgentRowContent } from "./agent-row.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { later } from "./later.js";
import { ListSection } from "./shared-list.js";

const ConnectAgentHere = later(
  async () => (await import("./settings/sections/external-agents.js")).ConnectAgentHere,
);
const AgentListRow = later(
  async () => (await import("./settings/sections/external-agents.js")).AgentListRow,
);

const settingsPath = "/settings/external-agents";

function sidebarName({ name, agent, distinction }: ConnectedAgentRosterLine) {
  const quoted = !agent.who?.verified;
  return { name, quoted, distinction: distinction ? ` · ${distinction}` : "" };
}

function spokenName({ name, quoted, distinction }: ReturnType<typeof sidebarName>) {
  const text = isolatedPlainSentence([{ name }]);
  return (quoted ? `“${text}”` : text) + distinction;
}

/** The same Agents door before and after the first connection. */
export function AgentsMenu({
  children,
  compact,
  client,
  onNavigate,
}: {
  readonly children: ReactNode;
  readonly compact: boolean;
  readonly client: HostClient;
  readonly onNavigate: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const id = useId();
  const close = () => setOpen(false);
  const signIns = useAgentSignIns(client);
  const now = useConnectedAgentsNow(client);
  const working = now.filter(({ state }) => state === "working").length;
  const asking = now.filter(({ state }) => state === "asking").length;
  const waiting = signIns?.length ?? 0;
  const roster = useConnectedAgentRoster(client);
  const row = !compact;
  const count = asking || working;
  const agent =
    count === 1
      ? roster?.find((line) => line.state === (asking ? "asking" : "working"))
      : undefined;
  const refused = useHostSelector(client, ({ company }) => companyRefuses(company, "agents"));
  const direct = roster?.length === 0 && signIns?.length === 0 && !refused;
  const names = roster ?? [];
  const leading = agent ?? names[0];
  const other = names.length === 2 ? names.find((line) => line !== leading) : null;
  const first = leading && sidebarName(leading);
  const second = other && sidebarName(other);
  const more = names.length > 2 ? ` +${names.length - 1}` : "";
  const idle = direct ? connectAgentsLabel : "Agents";
  const status =
    count > 1 ? (asking ? `${asking} agents are asking you` : `${working} agents working`) : null;
  const action = agent ? (asking ? " is asking you" : " is working") : "";
  const label = [
    "Agents",
    first ? spokenName(first) + action + more : direct ? idle : null,
    second && spokenName(second),
    status,
    waiting ? waiting + " asking to connect" : null,
  ]
    .filter(Boolean)
    .join(", ");
  const dot = asking || waiting ? "asking" : !row && working ? "working" : null;
  const button = (
    <button
      aria-controls={open ? id : undefined}
      aria-expanded={direct ? connecting : open}
      aria-haspopup="dialog"
      aria-label={label}
      className={row ? "agents-button agents-button--row" : "icon-btn agents-button"}
      data-agents-button
      onClick={() => (direct ? setConnecting(true) : setOpen((value) => !value))}
      ref={setAnchor}
      title={label}
      type="button"
    >
      <Icon name="agents" />
      {row &&
        (first ? (
          <>
            <AgentStatus {...first} suffix={agent ? (asking ? " asks" : " working") : ""} />
            {second && <AgentStatus {...second} suffix="" />}
            {more && <span>{more}</span>}
            {status && <span className="agents-button__count">{status}</span>}
          </>
        ) : (
          <span>{idle}</span>
        ))}
      {row && !direct && <Icon name="chevron-down" />}
      {dot ? (
        <span aria-hidden className={`agents-button__dot agents-button__dot--${dot}`} />
      ) : null}
    </button>
  );
  return (
    <>
      <div className="sidebar__header">
        <h1 className="sidebar__title">Opensteer</h1>
        {!row ? button : null}
        {children}
      </div>
      {row ? button : null}
      {open && anchor ? (
        <Popover
          anchor={anchor}
          below
          className="popover--agents"
          id={id}
          label="Agents"
          onClose={close}
          role="dialog"
        >
          <AgentsPanel
            client={client}
            onConnect={() => {
              close();
              setConnecting(true);
            }}
            onNavigate={() => {
              close();
              onNavigate();
            }}
            roster={roster}
            signIns={signIns}
          />
        </Popover>
      ) : null}
      {connecting ? (
        <ConnectAgentHere
          client={client}
          onClose={() => {
            setConnecting(false);
            anchor?.focus();
          }}
        />
      ) : null}
    </>
  );
}

/** Only the name shortens. Its quotation marks, distinction and status stay whole. */
function AgentStatus({
  name,
  quoted,
  distinction,
  suffix,
}: ReturnType<typeof sidebarName> & { suffix: string }) {
  const before = quoted ? "“" : "";
  const after = (quoted ? "”" : "") + distinction + suffix;
  const line = useRef<HTMLSpanElement>(null);
  const [shown, show] = useState(name);
  useLayoutEffect(() => {
    const element = line.current!;
    function fit() {
      const width = element.clientWidth;
      if (!width) return show(name);
      const font = canvasFont(getComputedStyle(element.firstElementChild!));
      const remaining =
        width - (textWidth(canvasFont(getComputedStyle(element)), before + after) ?? 0);
      const fits = (value: string) => (textWidth(font, outsideText(value)) ?? 0) <= remaining;
      if (fits(name)) return show(name);
      const letters = Array.from(new Intl.Segmenter().segment(name), (part) => part.segment);
      let low = 0,
        high = letters.length;
      const shortened = (n: number) => letters.slice(0, n).join("").trimEnd() + "…";
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(shortened(mid))) low = mid;
        else high = mid - 1;
      }
      show(shortened(low));
    }
    fit();
    const stop = observeResize([element], fit);
    document.fonts?.addEventListener("loadingdone", fit);
    return () => {
      stop();
      document.fonts?.removeEventListener("loadingdone", fit);
    };
  }, [name, before, after]);
  return (
    <span aria-hidden className="agents-button__label" ref={line}>
      {before}
      <OutsideName value={shown} />
      {after}
    </span>
  );
}

/** What the arrow keys move between: each row and the two controls at its foot. */
const roving = "[data-rove]:not(:disabled)";

function AgentsPanel({
  client,
  onConnect,
  onNavigate,
  signIns,
  roster,
}: {
  readonly client: HostClient;
  readonly onConnect: () => void;
  readonly onNavigate: () => void;
  readonly roster: readonly ConnectedAgentRosterLine[] | null;
  readonly signIns: readonly AgentConnectionPendingSignIn[] | null;
}) {
  const { error, readFailed } = useConnectedAgents(client);
  const now = useMinuteClock();
  const waiting = (signIns ?? []).map((signIn) => agentSignInRow(signIn, new Date(now)));
  // As the menu opens, whoever is at work or asks stands first, all of them, where their Stop is in
  // sight, then those the person stopped. While it is open every row keeps its place: agents start
  // and finish by themselves, and none may move under a press meant for another.
  const [order, setOrder] = useState<readonly string[]>([]);
  const added = [...(roster ?? [])]
    .sort((left, right) => standing(left) - standing(right))
    .flatMap(({ connectionId }) => (order.includes(connectionId) ? [] : [connectionId]));
  const places = added.length ? [...order, ...added] : order;
  if (added.length) setOrder(places);
  const lines: readonly AgentLine[] = [
    ...waiting.map((signIn) => ({ id: signIn.requestId, inUse: true, signIn })),
    ...[...(roster ?? [])]
      .sort((left, right) => places.indexOf(left.connectionId) - places.indexOf(right.connectionId))
      .map((line) => ({ id: line.connectionId, inUse: standing(line) === 0, line })),
  ];
  const [mostShown, setMostShown] = useState(0);
  const shown = Math.max(
    mostShown,
    lines.filter(({ inUse }) => inUse).length + idleShown,
    lines.findLastIndex(({ inUse }) => inUse) + 1,
  );
  if (shown > mostShown) setMostShown(shown);
  // The panel opens before the list is read, with focus on what it holds then (Connect). When the
  // rows arrive and the person has not moved yet, focus goes to the first of them.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const moved = useRef(false);
  const listed = roster !== null && (roster.length > 0 || waiting.length > 0);
  useEffect(() => {
    if (!listed || moved.current) return;
    panelRef.current?.querySelector<HTMLElement>(`.agents-menu__list ${roving}`)?.focus();
  }, [listed]);
  // The Popover roves through every control; here the arrows move between rows only, so a row's
  // Stop or Resume is reached with Tab and never stands in the way of the next agent.
  const rove = (event: KeyboardEvent<HTMLDivElement>) => {
    moved.current = true;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(roving)];
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const index = items.findIndex((item) => item === document.activeElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (index + 1) % items.length
            : index <= 0
              ? items.length - 1
              : index - 1;
    items[next]?.focus();
  };
  return (
    <div
      className="agents-menu"
      onKeyDown={rove}
      onPointerDown={() => {
        moved.current = true;
      }}
      ref={panelRef}
    >
      <div className="agents-menu__rows">
        {roster === null ? (
          error || readFailed ? (
            <p className="agents-menu__note" role="alert">
              Couldn’t read your agents.
            </p>
          ) : (
            <p className="agents-menu__note" role="status">
              Loading…
            </p>
          )
        ) : lines.length === 0 ? (
          <p className="agents-menu__note">
            Let Claude, ChatGPT or another agent use your browsers and devices.
          </p>
        ) : (
          <ListSection alone rows={lines} shown={shown} title="Agents">
            {(row) =>
              "signIn" in row ? (
                <SignInItem onOpen={onNavigate} row={row.signIn} />
              ) : (
                <AgentListRow client={client} line={row.line} onOpen={onNavigate} />
              )
            }
          </ListSection>
        )}
      </div>
      <div className="agents-menu__foot">
        <AddButton className="agents-menu__connect" data-rove kind="agents" onClick={onConnect}>
          <Icon name="plus" />
          Connect an agent
        </AddButton>
        <Link
          className="settings-link agents-menu__manage"
          data-rove
          onClick={onNavigate}
          to={settingsPath}
        >
          All agents <Icon name="chevron-right" />
        </Link>
      </div>
    </div>
  );
}

type AgentLine = { readonly id: string; readonly inUse: boolean } & (
  { readonly signIn: AgentSignInRow } | { readonly line: ConnectedAgentRosterLine }
);

/** Agents that rest, shown before the others of them wait behind "6 more". */
const idleShown = 2;
const standing = ({ state }: ConnectedAgentRosterLine) =>
  state === "working" || state === "asking" ? 0 : state === "stopped" ? 1 : 2;

/** An agent that waits to connect: opening it opens where the person lets it in, or not. */
function SignInItem({
  onOpen,
  row,
}: {
  readonly onOpen: () => void;
  readonly row: AgentSignInRow;
}) {
  return (
    <Link
      className="agent-row agents-menu__row"
      data-rove
      data-row-id={row.requestId}
      onClick={onOpen}
      to={`${settingsPath}/waiting/${encodeURIComponent(row.requestId)}`}
    >
      <AgentRowContent
        distinction={null}
        end={<span className="agents-menu__review">Review</span>}
        identity={row.identity}
        line={{ parts: row.lineParts, tone: "asking" }}
        markSize={26}
        nameParts={row.nameParts}
        placeParts={[]}
        quoteName
        working={false}
      />
    </Link>
  );
}
