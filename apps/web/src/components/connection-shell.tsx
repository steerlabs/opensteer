import {
  homeWakeLabel,
  connectionNotice,
  showsClientLive,
  type ClientConnection,
  type ClientConnectionState,
} from "@opensteer/client/connections";
import {
  clientDisplayName,
  feedbackActions,
  mainComputerAwayFor,
  presentClientIssue,
  presentConnectionDetail,
  presentConnectionGate,
  presentConnectionStarting,
  type AwayHome,
  type ClientIssue,
  type ClientIssuePresentation,
} from "@opensteer/client/feedback";
import { useClientConnection } from "@opensteer/client/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { AppUpdateAside, useAppUpdate, type ResolvedAppUpdate } from "./app-update.js";
import { AwayScreen } from "./away-screen.js";
import { ConnectionGate, type ConnectionGateButton } from "./connection-gate.js";
import {
  ConnectionAnnouncement,
  ConnectionPill,
  type ConnectionDetailsProps,
  type ConnectionPillNotice,
} from "./connection-pill.js";
import { Icon } from "./icon.js";

/**
 * The shell's adapters between a session's connection and the one place that
 * speaks about it: the pill over the main column, or a gate while there is
 * nothing to show. Screens never read connection notices themselves.
 */

/** One connection the person is using, with what its words act on. */
export interface ShellConnectionSource {
  readonly key: string;
  readonly connection: ClientConnection;
  readonly mark: "desktop" | "server" | "users";
  readonly onSignIn?: (() => void) | undefined;
  /** What the computer the agents run on is, when known: a Cloud Computer never sleeps. */
  readonly home?: AwayHome | undefined;
}

/** The connection's notice, said of the computer the agents run on as what it is. */
function noticeOf(state: ClientConnectionState, source: ShellConnectionSource): ClientIssue | null {
  const issue = connectionNotice(state);
  return issue && source.home ? { ...issue, home: source.home } : issue;
}

const amberCodes = new Set<ClientIssue["code"]>([
  "sign-in",
  "update-app",
  "update-server",
  "web-outdated",
  "access-lost",
]);

const pageOutdated = presentClientIssue({ code: "web-outdated" });

/**
 * A browser's page comes from the Opensteer it opens: when it is too old for it, a reload is the
 * update, so it says "Opensteer was updated" with Reload, never "Update Opensteer".
 */
function asThisAppUpdates<Said extends ClientIssuePresentation>(
  said: Said,
  appUpdate: ResolvedAppUpdate,
): Said | ClientIssuePresentation {
  return said.action === "update" && appUpdate.reloads ? pageOutdated : said;
}

/** What the pill says about one connection, or null while there is nothing to say. */
function pillNotice(
  state: ClientConnectionState,
  source: ShellConnectionSource,
  appUpdate: ResolvedAppUpdate,
): ConnectionPillNotice | null {
  const waking = homeWakeLabel(state);
  if (waking)
    return { key: "home-wake", label: waking, tone: "muted", trying: false, action: null };
  const issue = noticeOf(state, source);
  if (issue === null) return null;
  const said = asThisAppUpdates(presentClientIssue(issue), appUpdate);
  return {
    key: `${source.key}:${issue.code}:${issue.reason ?? ""}`,
    label: said.title,
    tone: amberCodes.has(issue.code) ? "amber" : "muted",
    trying: state.trying,
    action: pillAction(said.action, source, "pill", appUpdate),
  };
}

function pillAction(
  action: ReturnType<typeof presentClientIssue>["action"],
  source: ShellConnectionSource,
  where: "pill" | "details",
  appUpdate: ResolvedAppUpdate,
): ConnectionPillNotice["action"] {
  switch (action) {
    case "retry":
      return where === "pill"
        ? {
            label: feedbackActions.tryAgain,
            accessibilityLabel: "Try connecting now",
            onPress: () => source.connection.retry(),
          }
        : { label: feedbackActions.tryAgain, onPress: () => source.connection.retry() };
    case "sign-in":
      return source.onSignIn ? { label: feedbackActions.signIn, onPress: source.onSignIn } : null;
    case "update":
      return appUpdate.primary;
    case "reload":
      return { label: feedbackActions.reload, onPress: () => window.location.reload() };
    default:
      return null;
  }
}

function lastConnected(at: number | null, now: Date): string | null {
  if (at === null) return null;
  const then = new Date(at);
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate());
  const days = Math.round((day(now).getTime() - day(then).getTime()) / 86_400_000);
  const when =
    days === 0
      ? then.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : days === 1
        ? "yesterday"
        : then.toLocaleDateString(undefined, { weekday: "long" });
  return `Last connected ${when}`;
}

const routeWords = {
  "same-computer": "on this computer",
  "private-network": "on your network",
  connect: "over the internet",
} as const;

function details(
  state: ClientConnectionState,
  source: ShellConnectionSource,
  others: ConnectionDetailsProps["others"],
  appUpdate: ResolvedAppUpdate,
): ConnectionDetailsProps | null {
  const issue = noticeOf(state, source);
  if (issue === null) return null;
  const said = asThisAppUpdates(presentConnectionDetail(issue, "device"), appUpdate);
  const action = pillAction(said.action, source, "details", appUpdate);
  const meta = [
    lastConnected(state.lastConnectedAt, new Date()),
    state.route ? routeWords[state.route] : null,
  ].filter((part): part is string => part !== null);
  const explanation =
    said.action === "update" && appUpdate.detail
      ? said.detail
        ? `${said.detail} ${appUpdate.detail}`
        : appUpdate.detail
      : (said.detail ?? "");
  // A Cloud Computer is called what it is, whatever its machine is named.
  const cloud = source.home === "cloud";
  return {
    mark: (
      <span className="connection-details__mark">
        <Icon name={cloud ? "cloud" : source.mark} />
      </span>
    ),
    name: cloud ? "Cloud Computer" : clientDisplayName(state.name, state.target),
    state: said.title,
    explanation,
    action: action === null ? null : { ...action, busy: action.busy === true || state.trying },
    meta: meta.length === 0 ? null : meta.join(" · "),
    others,
  };
}

const noSubscribe = () => () => {};

/** Every source's connection state, as one stable list. */
function useConnectionStates(
  sources: readonly ShellConnectionSource[],
): readonly ClientConnectionState[] {
  const subscribe = useCallback(
    (listener: () => void) => {
      const releases = sources.map((source) => source.connection.subscribe(listener));
      return () => releases.forEach((release) => release());
    },
    [sources],
  );
  const read = useMemo(() => {
    let last: readonly ClientConnectionState[] = [];
    return () => {
      const next = sources.map((source) => source.connection.getSnapshot());
      if (next.length === last.length && next.every((state, index) => state === last[index]))
        return last;
      last = next;
      return next;
    };
  }, [sources]);
  return useSyncExternalStore(sources.length ? subscribe : noSubscribe, read, read);
}

/**
 * The pill for the connection the screen is about, rendered once inside the
 * main column. Other connections with trouble are listed in its details, never
 * as a second pill.
 */
export function ShellConnectionPill({
  current,
  others = [],
}: {
  readonly current: ShellConnectionSource;
  readonly others?: readonly ShellConnectionSource[];
}) {
  const gated = useContext(GateContext).gated;
  const sources = useMemo(() => [current, ...others], [current, others]);
  const states = useConnectionStates(sources);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const needsUpdate = states.some((state) => {
    const issue = connectionNotice(state);
    return issue !== null && presentClientIssue(issue).action === "update";
  });
  const appUpdate = useAppUpdate({ active: needsUpdate });
  const notice = pillNotice(states[0]!, current, appUpdate);
  const status = { gated, notice, ready: states[0]!.phase === "ready", source: current.key };
  // The details follow a listed connection once picked, back to this one when it recovers.
  const focusedIndex = Math.max(
    0,
    sources.findIndex((source, index) => source.key === focusedKey && states[index]),
  );
  useEffect(() => {
    if (notice === null) setFocusedKey(null);
  }, [notice === null]);
  const shown = details(
    states[focusedIndex]!,
    sources[focusedIndex]!,
    sources.flatMap((source, index) => {
      const issue = index === focusedIndex ? null : noticeOf(states[index]!, source);
      return issue === null
        ? []
        : [
            {
              key: source.key,
              name: clientDisplayName(states[index]!.name, states[index]!.target),
              state: asThisAppUpdates(presentConnectionDetail(issue, "device"), appUpdate).title,
              onPress: () => setFocusedKey(source.key),
            },
          ];
    }),
    appUpdate,
  );
  const { host, returnFocus, slot } = useContext(PillSlotContext);
  const [inline, setInline] = useState<HTMLElement | null>(null);
  // One element holds the pill wherever it sits: moving it between a column and the main one
  // keeps the pill, its open details and its live region, rather than drawing a new one.
  useLayoutEffect(() => {
    const parent = slot ?? inline;
    if (!host || !parent || host.parentElement === parent) return;
    // A move takes focus out of the document; give it back to the same control.
    const focused = returnFocus.current ?? document.activeElement;
    returnFocus.current = null;
    parent.append(host);
    if (
      focused instanceof HTMLElement &&
      host.contains(focused) &&
      document.activeElement !== focused
    )
      focused.focus({ preventScroll: true });
  }, [host, inline, returnFocus, slot]);
  useLayoutEffect(() => () => host?.remove(), [host]);
  if (!host)
    return (
      <>
        <ConnectionPill details={shown} {...status} />
        {appUpdate.dialog}
      </>
    );
  return (
    <>
      {appUpdate.dialog}
      <span className="connection-pill-host" ref={setInline} />
      {/* Screen readers can say a live region again when it moves, so it stays here. */}
      <ConnectionAnnouncement {...status} />
      {createPortal(<ConnectionPill announce={false} details={shown} {...status} />, host)}
    </>
  );
}

interface PillSlotValue {
  readonly host: HTMLElement | null;
  /** The pill's focused control as its column went away, to focus again where it lands. */
  readonly returnFocus: { current: HTMLElement | null };
  readonly slot: HTMLElement | null;
  readonly place: (element: HTMLElement) => () => void;
}
const PillSlotContext = createContext<PillSlotValue>({
  host: null,
  returnFocus: { current: null },
  slot: null,
  place: () => () => {},
});

/**
 * Hands the pill to the primary column of a layout with more than one (the
 * conversation beside a page, a settings page beside its navigation), so it
 * never straddles two panes. The element must be positioned.
 */
export function useConnectionPillSlot(element: HTMLElement | null): void {
  const place = useContext(PillSlotContext).place;
  useLayoutEffect(() => (element ? place(element) : undefined), [element, place]);
}

/** The sidebar footer's dot for its place, and the words a screen reader hears for it. */
export function useConnectionDot(connection: ClientConnection): {
  readonly tone: "green" | "muted" | "amber";
  readonly words: string | null;
} {
  // Only what the dot shows: the sidebar redraws when its meaning changes, not on every publish.
  const read = useCallback(() => {
    const state = connection.getSnapshot();
    const issue = connectionNotice(state);
    if (issue !== null)
      return `${amberCodes.has(issue.code) ? "amber" : "muted"}\u0000${presentClientIssue(issue).title}`;
    return state.phase === "ready" ? "green" : "muted";
  }, [connection]);
  const key = useSyncExternalStore(connection.subscribe, read, read);
  return useMemo(() => {
    const [tone, words] = key.split("\u0000") as ["green" | "muted" | "amber", string?];
    return { tone, words: words ?? null };
  }, [key]);
}

/**
 * The connection's notice, for the Settings footer's line that names where the agents run: read
 * here so the shell stays the one reader of connection notices, and that line turns asleep or not
 * responding together with the pill.
 */
export function useConnectionNotice(connection: ClientConnection | null): ClientIssue | null {
  const state = useClientConnection(connection);
  return useMemo(() => (state ? connectionNotice(state) : null), [state]);
}

/** Whether this connection is past its quiet moment and still not ready. */
export function useConnectionInterrupted(connection: ClientConnection): boolean {
  const read = useCallback(() => {
    const state = connection.getSnapshot();
    return state.showInterruption && state.phase !== "ready";
  }, [connection]);
  return useSyncExternalStore(connection.subscribe, read, read);
}

/** Whether live marks (breathing dots, typing) may keep moving for this connection. */
export function useConnectionLive(connection: ClientConnection): boolean {
  const read = useCallback(() => showsClientLive(connection.getSnapshot()), [connection]);
  return useSyncExternalStore(connection.subscribe, read, read);
}

/* ---- Gates ---- */

interface GateValue {
  readonly gated: boolean;
  readonly claim: () => () => void;
}
const GateContext = createContext<GateValue>({ gated: false, claim: () => () => {} });

/** Holds whether a route gate is explaining, so the pill steps aside meanwhile, and where it sits. */
export function ConnectionGateScope({ children }: { readonly children: ReactNode }) {
  const [claims, setClaims] = useState(0);
  const value = useMemo<GateValue>(
    () => ({
      gated: claims > 0,
      claim: () => {
        setClaims((count) => count + 1);
        return () => setClaims((count) => count - 1);
      },
    }),
    [claims > 0],
  );
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [host] = useState(() => {
    if (typeof document === "undefined") return null;
    const element = document.createElement("span");
    element.className = "connection-pill-host";
    return element;
  });
  const returnFocus = useRef<HTMLElement | null>(null);
  const pillSlot = useMemo<PillSlotValue>(
    () => ({
      host,
      returnFocus,
      slot,
      place: (element) => {
        setSlot(element);
        return () => {
          // Runs before React takes the column out of the page, focus with it.
          const focused = document.activeElement;
          if (focused instanceof HTMLElement && host?.contains(focused))
            returnFocus.current = focused;
          setSlot((current) => (current === element ? null : current));
        };
      },
    }),
    [host, slot],
  );
  return (
    <GateContext value={value}>
      <PillSlotContext value={pillSlot}>{children}</PillSlotContext>
    </GateContext>
  );
}

/** While `active`, this route's own screen is the explanation, so the pill steps aside. */
export function useClaimConnectionGate(active: boolean): void {
  const claim = useContext(GateContext).claim;
  useEffect(() => (active ? claim() : undefined), [active, claim]);
}

/** What the app knows of the computer its agents run on, while it can't be reached. */
export interface GateHome {
  readonly kind: AwayHome;
  /** Its own name, for a connection that carries none. */
  readonly name: string | null;
  /** A browser opens the screen's help in place; the desktop app asks in a dialog. */
  readonly helpInPlace: boolean;
}

/**
 * The single explanation for a screen with nothing usable to show: its
 * connection's state, or, once connected, a quiet line while its first answer
 * is on the way. `ready` is the route's primary content having arrived.
 */
export function useConnectionGate(
  connection: ClientConnection,
  options: {
    readonly scope: "app" | "route";
    readonly ready: boolean;
    readonly onBack?: (() => void) | undefined;
    readonly onSignIn?: (() => void) | undefined;
    readonly secondary?: ConnectionGateButton | null | undefined;
    /**
     * The route's primary read gave up while the connection itself is fine:
     * a fact about that read, with its own way to try again.
     */
    readonly failed?: { readonly resource: string; readonly onRetry: () => void } | null;
    /** Said under the explanation only when the Home can't be reached from here. */
    readonly unreachableAside?: ReactNode;
    /** The computer the agents run on, for the whole-window screen when it can't be reached. */
    readonly home?: GateHome | null;
  },
): ReactNode | null {
  const gating = !options.ready;
  useClaimConnectionGate(gating && options.scope === "route");
  // The caller doesn't redraw for the connection; only the gate it shows does.
  return gating ? <GateFor connection={connection} options={options} /> : null;
}

function GateFor({
  connection,
  options,
}: {
  readonly connection: ClientConnection;
  readonly options: Omit<Parameters<typeof useConnectionGate>[1], "ready">;
}) {
  const live = useClientConnection(connection);
  const home = options.home ?? null;
  // A connection that carries no name is the agents' computer, by the name the app knows for it.
  const state = useMemo(
    () => (live.name || !home?.name ? live : { ...live, name: home.name }),
    [home?.name, live],
  );
  const gate = presentConnectionGate(state, home?.kind);
  const trouble = state.showInterruption && state.issue !== null && state.phase !== "ready";
  const appUpdate = useAppUpdate({ active: trouble && gate.action === "update" });
  const said = asThisAppUpdates(gate, appUpdate);
  const needsUpdate = trouble && said.action === "update";
  const back = options.onBack === undefined ? null : { label: "Back", onPress: options.onBack };
  if (!trouble && options.failed && state.phase === "ready") {
    const failed = presentClientIssue({ code: "read-failed", resource: options.failed.resource });
    return (
      <ConnectionGate
        detail=""
        primary={{ label: feedbackActions.tryAgain, onPress: options.failed.onRetry }}
        scope={options.scope}
        secondary={back}
        stateKey="read-failed"
        title={failed.title}
      />
    );
  }
  // Connected and waiting only on this route's own first answer: nothing to say yet.
  if (!trouble && state.phase === "ready")
    return <ConnectionGate detail="" scope={options.scope} stateKey="loading" title={null} />;
  if (!trouble)
    return (
      <ConnectionGate
        detail={presentConnectionStarting(state.name, state.target)}
        scope={options.scope}
        stateKey="connecting"
        title={null}
      />
    );
  const primary: ConnectionGateButton | null =
    said.action === "retry"
      ? {
          label: feedbackActions.tryAgain,
          onPress: () => connection.retry(),
          busy: state.trying,
        }
      : said.action === "sign-in" && options.onSignIn
        ? { label: feedbackActions.signIn, onPress: options.onSignIn }
        : said.action === "update"
          ? appUpdate.primary
          : said.action === "reload"
            ? { label: feedbackActions.reload, onPress: () => window.location.reload() }
            : null;
  const asleep =
    state.issue?.code === "connection" &&
    state.issue.reason === "unreachable" &&
    (state.route ?? state.issue.route) !== "same-computer" &&
    (state.asleep ?? state.issue.asleep) !== false &&
    state.signedOut !== true &&
    state.issue.signedOut !== true;
  // The whole window waiting on the computer the agents run on: the screen that names it and
  // says what is true of it (asleep, paused, a Cloud Computer not responding), with Try again
  // always on offer (it checks now instead of on the shared clock) and what else helps. The
  // account's own way out is at the frame's foot.
  const away =
    options.scope === "app" ? mainComputerAwayFor(state, home ? { home: home.kind } : {}) : null;
  if (away) {
    const kind = home?.kind ?? "computer";
    // Every case offers its help. A browser opens it in place; the desktop app asks how to wake an
    // asleep computer in a dialog and opens any other help in place, as its entry screen does.
    const sleeps = asleep && kind === "computer";
    return (
      <AwayScreen
        detail={away.detail}
        helpIn={sleeps && home?.helpInPlace !== true ? "dialog" : "place"}
        home={kind}
        lastSeenAt={state.lastConnectedAt}
        onRetry={() => connection.retry()}
        retrying={state.trying}
        signedOut={!asleep}
        suggestion={sleeps ? options.unreachableAside : null}
        tips={away.help}
        title={away.title}
      />
    );
  }
  const aside = needsUpdate ? (
    <AppUpdateAside {...appUpdate} />
  ) : asleep ? (
    options.unreachableAside
  ) : null;
  return (
    <ConnectionGate
      aside={aside}
      detail={said.detail ?? ""}
      primary={primary ?? back}
      scope={options.scope}
      secondary={options.secondary ?? (primary === null ? null : back)}
      stateKey={`${state.phase}:${state.issue?.code ?? ""}:${state.issue?.reason ?? ""}:${state.signedOut ? "signed-out" : state.asleep === false ? "cant-reach" : state.asleep === true ? "asleep" : ""}`}
      title={said.title}
    />
  );
}

/** A gate as an element, for a screen that decides to show one only some of the time. */
export function ConnectionGateView({
  connection,
  ...options
}: Omit<Parameters<typeof useConnectionGate>[1], "ready"> & {
  readonly connection: ClientConnection;
}) {
  return useConnectionGate(connection, { ...options, ready: false });
}
