import type { ModelPreferenceEntry, ThreadAccessMode } from "@opensteer/core";
import {
  Fragment,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import {
  FAVORITES_BROWSER_ID,
  accountNote,
  agentSignInLink,
  type HostClient,
  companyRefuses,
  executionMenu,
  executionAccounts,
  findRoute,
  formatCatalogFreshnessLabel,
  isPlacementPending,
  modelSettings,
  placementForSelection,
  placementAccountTitle,
  accessModeLabel,
  accessModeOptions,
  railShortcutTarget,
  reasoningLevel,
  reducePickerNav,
  routePreferenceEntry,
  type BlockedPlacementRecovery,
  type ExecutionMenu,
  type ExecutionMenuEngine,
  type ExecutionMenuModel,
  type ExecutionMenuSubProviderGroup,
  type ExecutionRoute,
  type ExecutionSelection,
  type PickerNavAction,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { hostsDeployment, onThisComputerTitle } from "@opensteer/client/computers";
import { hereMachine, useHereId } from "./computers/here.js";
import { useOptionalShell } from "./app-shell.js";
import { useConnectedAgentRoster, useModelName } from "@opensteer/client/react";
import { Link } from "react-router";
import { aiSettingsPath, ManageAccountsLink, type AccountFixes } from "./account-picker.js";
import { AccessModePanel, accessModeGlyph } from "./access-mode-control.js";
import type { ExecutionSettings } from "./execution-settings.js";
import { ModelSettingsPanel, LevelMeter } from "./model-options-picker.js";
import { composerFold } from "./fold-to-fit.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { engineProviderId, ProviderLogo } from "./provider-brand.js";
import { PlanLimits } from "./usage-meter.js";
import { useWindowedRows } from "./workspace/windowed-rows.js";

function codexSignIn(placement: ThreadPlacementOption) {
  return placement.driverKind === "codex" &&
    placement.sourceId === "openai" &&
    placement.harnessAuthenticationAllowed &&
    placement.setupAvailable
    ? "Sign in with a ChatGPT account whose plan includes Codex."
    : null;
}

function SignInChoices({
  placement,
  close,
  children,
}: {
  placement: ThreadPlacementOption;
  close: (() => void) | undefined;
  children: ReactNode;
}) {
  const shell = useOptionalShell();
  const here = useHereId();
  if (
    !shell ||
    (placement.availability !== "authentication-required" && !placement.reportedSignedOut) ||
    companyRefuses(shell.snapshot.company, "agents") ||
    (placement.driverKind !== "claude" && !codexSignIn(placement))
  )
    return children;
  const { machines, identityConfig } = shell.snapshot;
  const home = machines.find(hostsDeployment);
  const computer =
    home && (shell.desktopDeployment?.onThisComputer || home === hereMachine(machines, here))
      ? (onThisComputerTitle(home)?.slice("On ".length) ?? "this computer")
      : (home?.name ?? identityConfig?.deployment.name ?? "your computer");
  return (
    <AgentChoices client={shell.hostClient} placement={placement} computer={computer} close={close}>
      {children}
    </AgentChoices>
  );
}

function AgentChoices({
  client,
  placement,
  computer,
  close,
  children,
}: {
  client: HostClient;
  placement: ThreadPlacementOption;
  computer: string;
  close: (() => void) | undefined;
  children: ReactNode;
}) {
  const roster = useConnectedAgentRoster(client);
  const link =
    roster &&
    agentSignInLink(
      placement.driverKind,
      roster.map(({ agent }) => agent.providerId),
    );
  if (!link) return children;
  return (
    <div className="execution-menu__choices">
      <section>
        <strong>Work here with {placement.engineName}</strong>
        {children}
      </section>
      <section>
        <strong>
          Let {link.service} use <bdi>{computer}</bdi>
        </strong>
        <Link
          className="btn btn--small picker__setup"
          onClick={close}
          to={`/settings/external-agents?connect=${link.agent}`}
        >
          {link.label}
        </Link>
      </section>
    </div>
  );
}

export function EngineMark({ driverKind }: { readonly driverKind: string }) {
  const providerId = engineProviderId(driverKind);
  return providerId ? <ProviderLogo providerId={providerId} /> : <Icon name="sparkles" />;
}
/** What the picker asks of the Host. Each reports its own failure. */
export interface ModelPickerActions {
  readonly onToggleFavorite?: ((entry: ModelPreferenceEntry, pinned: boolean) => void) | undefined;
  /**
   * Checks a computer's models again while the ones shown stay. `force` is the
   * person asking; otherwise the Host may answer from a check just made.
   */
  readonly onRevalidate?:
    | ((environmentId: string, options?: { readonly force: boolean }) => Promise<unknown> | void)
    | undefined;
}
interface ModelPickerProps extends AccountFixes, ModelPickerActions {
  blocked?: ExecutionSelection | null;
  disabled?: boolean;
  favorites?: readonly ModelPreferenceEntry[] | undefined;
  /** How much the work may do, which every engine is measured against. */
  accessMode?: ThreadAccessMode | undefined;
  /** The mode the picked engine runs in, by name, where it cannot keep that one. */
  changedMode?: string | null;
  onClearContext?: (() => void) | undefined;
  hiddenModels?: readonly ModelPreferenceEntry[] | undefined;
  history: readonly ExecutionSelection[];
  /** In a chat, whose name says who answers, the AI is its mark alone, unless it can't run. */
  markOnly?: boolean;
  onSelect: (route: ExecutionRoute) => void;
  onAccount?: ((placement: ThreadPlacementOption) => void) | undefined;
  placements: readonly ThreadPlacementOption[];
  reconnecting?: boolean | undefined;
  required?: boolean;
  resourcesLoaded?: boolean | undefined;
  resourcesUnreadable?: boolean | undefined;
  selection: ExecutionSelection | null;
  settings?: ExecutionSettings | null;
  startingEnvironmentIds?: ReadonlySet<string> | null | undefined;
  summary?: string | null;
  conversationRequest?: number;
}
export function ModelPicker({
  blocked = null,
  disabled,
  favorites,
  accessMode,
  changedMode = null,
  onClearContext,
  hiddenModels,
  history,
  markOnly = false,
  onAuthenticate,
  onRefresh,
  onRevalidate,
  onSelect,
  onAccount,
  onToggleFavorite,
  placements,
  reconnecting = false,
  required = false,
  resourcesLoaded = true,
  resourcesUnreadable = false,
  selection,
  settings = null,
  startingEnvironmentIds = null,
  summary = null,
  conversationRequest = 0,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<string | null>(null);
  const [lastRequest, setLastRequest] = useState(conversationRequest);
  if (lastRequest !== conversationRequest) {
    setLastRequest(conversationRequest);
    setOpen(true);
    setView("conversation");
  }
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<PickerPanelHandle | null>(null);
  const route = findRoute(placements, selection ?? blocked);
  const placement =
    route?.placement ?? (blocked ? placementForSelection(placements, blocked) : null);
  const label =
    useModelName(
      route?.model.modelId ?? blocked?.modelSelection.modelId ?? null,
      route?.model.displayName,
    ) ?? "Choose AI";
  const named = [placement?.engineName, label, changedMode, summary].filter(Boolean).join(" · ");
  const pending =
    blocked !== null &&
    route === null &&
    isPlacementPending({
      placement,
      reconnecting,
      resourcesLoaded,
      resourcesUnreadable,
      selectionEnvironmentId: blocked.environmentId,
      startingEnvironmentIds,
    });
  const returning = placement?.returning;
  const unavailable = blocked !== null && route === null && !pending && returning === undefined;
  const mark = markOnly && !required && !unavailable && !returning;
  const missing =
    returning ?? (unavailable ? ((placement && accountNote(placement)) ?? "Unavailable") : null);
  const level =
    route && selection ? reasoningLevel(route.model, selection.modelSelection.options) : null;
  const close = () => {
    setOpen(false);
    setView(null);
  };
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={
          required
            ? "Choose AI"
            : `Agent and model: ${named}${missing ? ` (${missing.toLowerCase()})` : pending ? " (getting ready)" : ""}`
        }
        title={[named, unavailable || pending ? placement?.accountName : null]
          .filter(Boolean)
          .join(" · ")}
        aria-description={
          unavailable
            ? (placement?.detail ?? "Its account is no longer offered here.")
            : pending
              ? (placement?.detail ?? "Getting ready…")
              : undefined
        }
        className={
          required
            ? "btn btn--primary btn--small exec-choose"
            : `exec-pill${mark ? " exec-pill--mark" : ""}${unavailable ? " is-unavailable" : pending ? " is-pending" : ""}`
        }
        onClick={() => setOpen(!open)}
      >
        {placement ? <EngineMark driverKind={placement.driverKind} /> : <Icon name="sparkles" />}
        {mark ? null : (
          <span className="exec-pill__label" data-fold={composerFold.model} data-fold-floor={64}>
            {label}
          </span>
        )}
        {missing ? <span className="exec-summary">· {missing}</span> : null}
        {changedMode ? <span className="exec-summary">· {changedMode}</span> : null}
        {summary && !mark ? (
          <span className="exec-summary" data-fold={composerFold.reasoning}>
            <span className="exec-summary__words">{summary}</span>
            {level ? (
              <span className="exec-summary__meter" data-fold={composerFold.reasoningMeter}>
                <LevelMeter {...level} />
              </span>
            ) : null}
          </span>
        ) : null}
      </button>
      {open && anchorRef.current ? (
        <Popover
          align="end"
          anchor={anchorRef.current}
          className="popover--execution"
          label="Choose an agent and model"
          role="dialog"
          onClose={close}
          onEscape={() => {
            if (view !== null) setView(null);
            else if (panelRef.current?.escape() !== true) close();
          }}
        >
          <EnginePickerPanel
            ref={panelRef}
            accessMode={accessMode}
            blocked={blocked}
            favorites={favorites}
            hiddenModels={hiddenModels}
            history={history}
            placements={placements}
            selection={selection}
            onClose={close}
            onSelect={onSelect}
            onRevalidate={onRevalidate}
            onToggleFavorite={onToggleFavorite}
            onAccount={
              onAccount
                ? (account) => {
                    close();
                    onAccount(account);
                  }
                : undefined
            }
            onAuthenticate={
              onAuthenticate
                ? (account) => {
                    close();
                    onAuthenticate(account);
                  }
                : undefined
            }
            onRefresh={onRefresh}
            settings={settings}
            view={view}
            onView={setView}
            onClearContext={
              onClearContext
                ? () => {
                    close();
                    onClearContext();
                  }
                : undefined
            }
          />
        </Popover>
      ) : null}
    </>
  );
}
/** A row of the model list. Every kind but a signed-out sub-provider answers the keyboard. */
type ListRow =
  | { readonly kind: "model"; readonly key: string; readonly model: ExecutionMenuModel }
  | { readonly kind: "group"; readonly key: string; readonly group: ExecutionMenuSubProviderGroup }
  | {
      readonly kind: "signed-out";
      readonly key: string;
      readonly group: ExecutionMenuSubProviderGroup;
    }
  | {
      readonly kind: "fold";
      readonly key: string;
      readonly section: string;
      readonly count: number;
      readonly open: boolean;
    };

/** Lists longer than this draw only the rows near the view. */
const windowedFrom = 40;

const modelRow = (model: ExecutionMenuModel): ListRow => ({ kind: "model", key: model.key, model });

/**
 * The list top to bottom: the engine's own default, its models, then each
 * sub-provider. Older models fold away at the end of the section they belong
 * to, so a fold never counts models it would not show.
 */
function listRows(menu: ExecutionMenu, unfolded: ReadonlySet<string>): ListRow[] {
  if (menu.results) return menu.results.map(modelRow);
  if (menu.browsingFavorites) return menu.favorites.map(modelRow);
  const rows: ListRow[] = [];
  const section = (
    id: string,
    models: readonly ExecutionMenuModel[],
    legacy: readonly ExecutionMenuModel[],
  ) => {
    rows.push(...models.map(modelRow));
    const open = models.length === 0 || unfolded.has(id);
    if (open) rows.push(...legacy.map(modelRow));
    if (models.length > 0 && legacy.length > 0)
      rows.push({ kind: "fold", key: `fold:${id}`, section: id, count: legacy.length, open });
  };
  if (menu.defaultAlias) rows.push(modelRow(menu.defaultAlias));
  section("", menu.ungroupedModels, menu.ungroupedLegacyModels);
  for (const group of menu.subProviderGroups) {
    const key = `group:${group.subProvider.id}`;
    if (group.signedOut) rows.push({ kind: "signed-out", key, group });
    else if (group.models.length + group.legacyModels.length > 0) {
      rows.push({ kind: "group", key, group });
      if (group.expanded) section(group.subProvider.id, group.models, group.legacyModels);
    }
  }
  rows.push(...menu.unavailableModels.map(modelRow));
  return rows;
}

const routeKey = (route: ExecutionRoute) =>
  [
    route.placement.environmentId,
    route.placement.harnessInstanceId,
    route.model.providerId,
    route.model.modelId,
  ].join("/");

/** fx calls Vercel's gateway just "gateway"; every other sub-provider's id names its mark. */
const subProviderBrand = (driverKind: string | undefined, id: string) =>
  driverKind === "fx" && id === "gateway" ? "vercel" : id;

/**
 * Whether the keyboard can be sent to a control. A narrow menu hides parts it
 * keeps mounted, and a key sent to one of those goes nowhere.
 */
function reachable(control: HTMLElement): boolean {
  if (control.matches(":disabled") || control.closest("[hidden]") !== null) return false;
  // The menu may be in another window's document.
  const view = control.ownerDocument.defaultView;
  if (!view || view.getComputedStyle(control).visibility === "hidden") return false;
  for (let at: HTMLElement | null = control; at; at = at.parentElement)
    if (view.getComputedStyle(at).display === "none") return false;
  return true;
}

/** Sends the keyboard to a control, and says whether it went. */
function focusOn(control: HTMLElement | null | undefined, options?: FocusOptions): boolean {
  if (!control || !reachable(control)) return false;
  control.focus(options);
  return control.ownerDocument.activeElement === control;
}

/** What the popover asks of the panel it holds. */
interface PickerPanelHandle {
  /** Steps back once: settings, then the search. False when nothing is left but to close. */
  readonly escape: () => boolean;
}

interface PanelProps extends AccountFixes, ModelPickerActions {
  blocked: ExecutionSelection | null;
  favorites?: readonly ModelPreferenceEntry[] | undefined;
  accessMode?: ThreadAccessMode | undefined;
  onClearContext?: (() => void) | undefined;
  hiddenModels?: readonly ModelPreferenceEntry[] | undefined;
  history: readonly ExecutionSelection[];
  /** The choice is made and leaves nothing to set. */
  onClose?: (() => void) | undefined;
  onSelect: (route: ExecutionRoute) => void;
  onAccount?: ((placement: ThreadPlacementOption) => void) | undefined;
  placements: readonly ThreadPlacementOption[];
  ref?: Ref<PickerPanelHandle> | undefined;
  selection: ExecutionSelection | null;
  settings?: ExecutionSettings | null;
  view?: string | null;
  onView?: ((view: string | null) => void) | undefined;
}
export function EnginePickerPanel({
  accessMode,
  blocked,
  favorites,
  onClearContext,
  hiddenModels,
  history,
  onAuthenticate,
  onClose,
  onRefresh,
  onRevalidate,
  onSelect,
  onAccount,
  onToggleFavorite,
  placements,
  ref,
  selection,
  settings = null,
  view = null,
  onView = () => {},
}: PanelProps) {
  const [browsing, setBrowsing] = useState<string | null>(null);
  const [browsingPlacement, setBrowsingPlacement] = useState<ThreadPlacementOption | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  /** The computers whose models are being checked. */
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  // The highlighted row, by key so a list that changes under it keeps it, and
  // whether the keyboard put it there: only then is it scrolled to.
  const [active, setActive] = useState<{
    readonly key: string | null;
    readonly cue: "focus" | "none" | "show";
  }>({ key: null, cue: "none" });
  // A model just picked, until its settings arrive to be focused.
  const [awaiting, setAwaiting] = useState<string | null>(null);
  const [picked, setPicked] = useState(false);

  const inForce = selection ?? blocked;
  const menu = useMemo(
    () =>
      executionMenu({
        placements,
        history,
        accessMode,
        selection: inForce,
        browsing,
        browsingPlacement,
        query,
        expandedSubProviderIds: expanded,
        ...(favorites ? { favorites } : {}),
        ...(hiddenModels ? { hiddenModels } : {}),
      }),
    [
      accessMode,
      browsing,
      browsingPlacement,
      expanded,
      favorites,
      hiddenModels,
      history,
      inForce,
      placements,
      query,
    ],
  );
  const accounts = useMemo(() => executionAccounts(placements, inForce), [inForce, placements]);
  const browsedAccounts = useMemo(
    () =>
      menu.account && menu.engineAccounts.length > 1
        ? executionAccounts(placements, menu.account)
        : [],
    [menu.account, menu.engineAccounts, placements],
  );
  const rows = useMemo(() => listRows(menu, unfolded), [menu, unfolded]);
  const stops = useMemo(() => rows.filter((row) => row.kind !== "signed-out"), [rows]);
  const chosen = stops.findIndex((row) => row.kind === "model" && row.model.checked);
  const held = stops.findIndex((row) => row.key === active.key);
  const activeIndex = held >= 0 ? held : query ? 0 : Math.max(0, chosen);
  const activeRow = stops[activeIndex] ?? null;

  // A keyboard goes straight to search; a touch screen keeps its keyboard
  // down until the person asks for it.
  const finePointer =
    typeof window !== "undefined" && window.matchMedia?.("(pointer: fine)").matches === true;
  const account = accounts.find((item) => item.selected);
  const access = settings?.access;
  const options = settings?.options ?? null;
  const settable = options !== null && modelSettings(options.model, options.values).length > 0;
  const listId = useId();
  const paneRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionsRef = useRef<HTMLElement | null>(null);
  const previousView = useRef(view);
  useLayoutEffect(() => {
    const previous = previousView.current;
    previousView.current = view;
    if (previous === view) return;
    if (view !== null)
      paneRef.current?.querySelector<HTMLButtonElement>("[data-view-back]")?.focus();
    else if (previous === "conversation")
      paneRef.current?.querySelector<HTMLButtonElement>(".execution-menu__bottom")?.focus();
    else
      [...(paneRef.current?.querySelectorAll<HTMLButtonElement>("[data-choice]") ?? [])]
        .find((button) => button.dataset.choice === previous)
        ?.focus();
  }, [view]);

  const location = menu.account?.environmentId ?? placements[0]?.environmentId;
  // Favorites come from every AI; the computer in use is the one to ask about them.
  const subject = menu.account ?? menu.current?.placement ?? null;
  // The Home only checks a connected computer, for someone who may manage it.
  const askable =
    subject?.harnessAuthenticationAllowed === true && subject.availability !== "disconnected"
      ? subject.environmentId
      : null;
  const refresh = async (environmentId: string, force: boolean) => {
    if (!onRevalidate) return;
    setChecking((current) => new Set(current).add(environmentId));
    try {
      await (force ? onRevalidate(environmentId, { force }) : onRevalidate(environmentId));
    } finally {
      setChecking((current) => new Set([...current].filter((id) => id !== environmentId)));
    }
  };
  // Looking at a computer shows what is known at once and checks it behind the
  // person's back, once for as long as the menu is open.
  const checked = useRef(new Set<string>());
  const looked = useEffectEvent((environmentId: string) => {
    if (checked.current.has(environmentId)) return;
    checked.current.add(environmentId);
    void refresh(environmentId, false);
  });
  useEffect(() => {
    if (askable !== null) looked(askable);
  }, [askable]);
  const recheck =
    onRefresh ??
    (onRevalidate
      ? (placement: ThreadPlacementOption) => refresh(placement.environmentId, true)
      : undefined);

  const optionControls = () =>
    [...(optionsRef.current?.querySelectorAll<HTMLElement>("button, input") ?? [])].filter(
      reachable,
    );
  const focusedOption = () => {
    const focused = optionsRef.current?.ownerDocument.activeElement;
    return optionControls().findIndex((control) => control === focused);
  };
  // Each says whether the keyboard moved: a key that moves nothing is not the menu's to take.
  const focusOptions = () => {
    const controls = optionControls();
    // The slider before the "Default" beside it: how hard to think is the question.
    return focusOn(controls.find((control) => control.matches('[type="range"]')) ?? controls[0]);
  };
  const focusModels = () =>
    finePointer
      ? focusOn(searchRef.current)
      : focusOn(
          paneRef.current?.querySelector<HTMLElement>('[role="menu"] [data-active] > button'),
          { preventScroll: true },
        );
  useLayoutEffect(() => {
    if (awaiting === null || !menu.current || routeKey(menu.current) !== awaiting) return;
    setAwaiting(null);
    focusOptions();
  }, [awaiting, menu]);

  const search = (value: string) => {
    setQuery(value);
    setPicked(false);
    setActive({ key: null, cue: "none" });
  };
  const browse = (id: string, placement: ThreadPlacementOption | null = null) => {
    setBrowsing(id);
    setBrowsingPlacement(placement);
    setExpanded(null);
    setUnfolded(new Set());
    setAwaiting(null);
    search("");
    onView(null);
  };

  /** Where the keyboard is now, stepped by the state machine every client shares. */
  const step = (action: PickerNavAction) => {
    const optionIndex = focusedOption();
    const outcome = reducePickerNav(
      {
        activeIndex,
        focusColumn: optionIndex < 0 ? "models" : "options",
        optionIndex: Math.max(0, optionIndex),
      },
      action,
      { modelCount: stops.length, optionCount: optionControls().length },
    );
    return { ...outcome, from: optionIndex < 0 ? ("models" as const) : ("options" as const) };
  };
  const move = (action: PickerNavAction) => {
    const { from, state } = step(action);
    if (state.focusColumn === "options") {
      if (from === "models") focusOptions();
      else optionControls()[state.optionIndex]?.focus();
      return;
    }
    if (from === "options") {
      focusModels();
      return;
    }
    const typing = searchRef.current?.ownerDocument.activeElement === searchRef.current;
    setActive({ key: stops[state.activeIndex]?.key ?? null, cue: typing ? "show" : "focus" });
  };
  useImperativeHandle(ref, () => ({
    escape: () => {
      const { effect, from } = step({ type: "escape", hasQuery: query !== "" });
      if (effect === "close") return false;
      if (effect === "clear-query") {
        search("");
        searchRef.current?.focus();
      } else if (from === "options") focusModels();
      return true;
    },
  }));

  const pick = (route: ExecutionRoute) => {
    onSelect(route);
    const { effect } = step({
      type: "model-picked",
      hasOptions: settings !== null && modelSettings(route.model, {}).length > 0,
    });
    if (effect === "close") {
      onClose?.();
      return;
    }
    onView(null);
    setPicked(true);
    setAwaiting(routeKey(route));
  };
  const toggle = (group: ExecutionMenuSubProviderGroup) => {
    const open = new Set(
      menu.subProviderGroups.filter((item) => item.expanded).map((item) => item.subProvider.id),
    );
    if (!open.delete(group.subProvider.id)) open.add(group.subProvider.id);
    setExpanded(open);
  };
  const press = (row: ListRow) => {
    if (row.kind === "model") {
      if (row.model.unavailable === null) pick(row.model.route);
    } else if (row.kind === "group") toggle(row.group);
    else if (row.kind === "fold") {
      const next = new Set(unfolded);
      if (!next.delete(row.section)) next.add(row.section);
      setUnfolded(next);
    }
  };
  const favorite = (model: ExecutionMenuModel) =>
    onToggleFavorite?.(routePreferenceEntry(model.route), !model.isFavorite);

  const engines = menu.engines;
  const railIds = [
    ...(menu.favorites.length > 0 ? [FAVORITES_BROWSER_ID] : []),
    ...engines.map((engine) => engine.driverKind),
  ];

  /** Whether the key was the menu's; anything else is left to what has focus. */
  const steer = (event: KeyboardEvent<HTMLDivElement>): boolean => {
    const { key } = event;
    const modified = event.metaKey || event.ctrlKey;
    // Option types another character on a Mac, so the digit is read from its key.
    const digit = /^(?:Digit|Numpad)([1-9])$/u.exec(event.code)?.[1] ?? key;
    if ((modified || event.altKey) && /^[1-9]$/u.test(digit)) {
      const target = railShortcutTarget(railIds, Number(digit));
      if (target !== null) browse(target);
      return target !== null;
    }
    if (view === "conversation") return false;
    const target = event.target as HTMLElement;
    const typing = target === searchRef.current;
    const listed = typing || target.closest('.execution-menu__pane [role="menu"]') !== null;
    if (modified && key.toLowerCase() === "d" && listed && onToggleFavorite) {
      if (activeRow?.kind === "model") favorite(activeRow.model);
      return true;
    }
    if (modified || event.altKey) return false;
    if (view === null && key.length === 1 && key !== " " && target.tagName !== "INPUT") {
      search(query + key);
      searchRef.current?.focus();
      return true;
    }
    if (tabsRef.current?.contains(target)) {
      const tabs = [...tabsRef.current.querySelectorAll<HTMLElement>('[role="tab"]')].filter(
        reachable,
      );
      const at = tabs.findIndex((tab) => tab === target);
      const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[key];
      if (next !== undefined) tabs.at(next % tabs.length)?.focus();
      else return key === "ArrowRight" && focusModels();
      return true;
    }
    if (optionsRef.current?.contains(target)) {
      // A slider's own keys all step its value.
      if (target.matches('[type="range"]')) return false;
      if (key === "ArrowDown") move({ type: "move-down" });
      else if (key === "ArrowUp") move({ type: "move-up" });
      else if (key === "ArrowLeft") {
        if (view === null) return focusModels();
        onView(null);
      } else return false;
      return true;
    }
    if (!listed || target.closest(".execution-model__star")) return false;
    const caret = searchRef.current?.selectionStart ?? 0;
    switch (key) {
      case "ArrowDown":
        move({ type: "move-down" });
        return true;
      case "ArrowUp":
        move({ type: "move-up" });
        return true;
      case "Home":
      case "End":
        if (typing) return false;
        move({ type: key === "Home" ? "move-home" : "move-end" });
        return true;
      case "Enter":
        if (activeRow) press(activeRow);
        return true;
      case "ArrowRight":
        if (typing && caret < query.length) return false;
        if (activeRow?.kind !== "group" || activeRow.group.expanded) return focusOptions();
        toggle(activeRow.group);
        return true;
      case "ArrowLeft":
        if (typing && query !== "") return false;
        if (activeRow?.kind !== "group" || !activeRow.group.expanded)
          return focusOn(
            tabsRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'),
          );
        toggle(activeRow.group);
        return true;
      case "Tab":
        return !event.shiftKey && focusOptions();
      default:
        return false;
    }
  };

  const tab = (
    id: string,
    name: string,
    mark: ReactNode,
    engine: ExecutionMenuEngine | null = null,
  ) => {
    const selected = engine
      ? menu.browsed?.driverKind === engine.driverKind
      : menu.browsingFavorites;
    return (
      <button
        type="button"
        role="tab"
        aria-label={name}
        aria-selected={selected}
        tabIndex={selected ? 0 : -1}
        className={`execution-menu__engine${engine?.note ? " is-unavailable" : ""}`}
        onClick={() => browse(id)}
      >
        <span className="execution-menu__mark">
          {mark}
          <AccentDot color={engine?.accentColor} />
        </span>
        <span>
          {name}
          {engine?.note ? <small>{engine.note}</small> : null}
        </span>
        {engine?.inUse ? <i className="execution-menu__in-use" aria-label="In use" /> : null}
      </button>
    );
  };
  const freshness = formatCatalogFreshnessLabel(menu.freshness);
  const refreshing = askable !== null && checking.has(askable);
  return (
    <div
      className="execution-menu"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || !steer(event)) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="execution-menu__engines">
        <div className="execution-menu__tabs" ref={tabsRef} role="tablist" aria-label="AIs">
          {menu.favorites.length > 0
            ? tab(FAVORITES_BROWSER_ID, "Favorites", <Icon name="star" />)
            : null}
          {engines.map((engine) => (
            <div key={engine.driverKind}>
              {engine.heading ? (
                <span className="execution-menu__heading">{engine.heading}</span>
              ) : null}
              {tab(
                engine.driverKind,
                engine.name,
                <EngineMark driverKind={engine.driverKind} />,
                engine,
              )}
            </div>
          ))}
        </div>
        {location ? <ManageAccountsLink environmentId={location} /> : null}
      </div>
      <div
        className="execution-menu__pane"
        data-view={view === null ? undefined : view === "conversation" ? "conversation" : "choice"}
        ref={paneRef}
      >
        {view === "conversation" ? (
          <>
            <button
              data-view-back
              className="execution-menu__back"
              type="button"
              onClick={() => onView(null)}
            >
              <Icon name="chevron-left" />
              This conversation
            </button>
            <div className="execution-menu__scroll">
              {access ? (
                <AccessModePanel
                  engine={access.engine}
                  mode={access.mode}
                  onSelect={(mode) => void access.onApply(mode)}
                  startedByOther={access.startedByOther}
                />
              ) : null}
              <h3 className="picker__heading">Account</h3>
              <div role="radiogroup" aria-label="Account">
                {accounts.map((item) => (
                  <Fragment key={item.placement.harnessInstanceId}>
                    <button
                      type="button"
                      className="picker__row"
                      role="radio"
                      aria-checked={item.selected}
                      disabled={!item.placement.available || !onAccount}
                      onClick={() => onAccount?.(item.placement)}
                    >
                      <span className="picker__check">
                        {item.selected ? <Icon name="check" /> : null}
                      </span>
                      <span className="picker__label-stack">
                        <span>{item.title}</span>
                        <small
                          className={
                            item.exhausted ? "execution-menu__exhausted" : "picker__detail"
                          }
                        >
                          {item.detail}
                        </small>
                      </span>
                    </button>
                    {item.limits.length > 0 ? (
                      <div className="execution-menu__limits">
                        <PlanLimits limits={item.limits} />
                      </div>
                    ) : null}
                  </Fragment>
                ))}
              </div>
              {onClearContext ? (
                <button className="picker__row" type="button" onClick={onClearContext}>
                  <span className="picker__label-stack">
                    <span>Clear context for next message</span>
                    <small className="picker__detail">
                      Keep the transcript and leave earlier messages out.
                    </small>
                  </span>
                </button>
              ) : null}
            </div>
          </>
        ) : (
          <>
            <div className="execution-menu__search">
              {/* Always in reach: a touch screen has no key to type a hidden search
                  into, and the model wanted may be on another account. */}
              <label className="picker__search">
                <Icon name="search" />
                <input
                  ref={searchRef}
                  {...(finePointer ? { "data-autofocus": "" } : {})}
                  aria-activedescendant={activeRow ? `${listId}-${activeRow.key}` : undefined}
                  aria-controls={listId}
                  aria-label="Search models"
                  autoComplete="off"
                  spellCheck={false}
                  type="search"
                  value={query}
                  onChange={(event) => search(event.target.value)}
                  placeholder="Search every AI…"
                />
              </label>
              {onRevalidate && askable !== null && !menu.blocked && !query ? (
                <button
                  type="button"
                  className="execution-menu__refresh"
                  aria-busy={refreshing}
                  aria-description={freshness ?? undefined}
                  aria-label="Refresh models"
                  disabled={refreshing}
                  onClick={() => void refresh(askable, true)}
                  title="Refresh models"
                >
                  {freshness ? <span>{freshness}</span> : null}
                  {refreshing ? (
                    <span aria-hidden className="spinner spinner--tiny" />
                  ) : (
                    <Icon name="reload" />
                  )}
                </button>
              ) : freshness && !menu.blocked && !query ? (
                <span className="execution-menu__refresh">{freshness}</span>
              ) : null}
            </div>
            {browsedAccounts.length > 1 && !query ? (
              <div className="execution-menu__accounts" role="group" aria-label="Accounts">
                {browsedAccounts.map((item) => {
                  const twin = browsedAccounts.some(
                    (other) => other !== item && other.title === item.title,
                  );
                  return (
                    <button
                      key={`${item.placement.environmentId}/${item.placement.harnessInstanceId}`}
                      type="button"
                      aria-pressed={item.selected}
                      className={item.placement.available ? undefined : "is-unavailable"}
                      onClick={() => browse(item.placement.driverKind, item.placement)}
                      title={item.detail ?? undefined}
                    >
                      <AccentDot color={item.placement.accentColor} />
                      <span>
                        {twin ? `${item.title} · ${item.placement.whereLabel}` : item.title}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            {menu.accountNeedsSignIn && menu.account && !query ? (
              <SignInChoices placement={menu.account} close={onClose}>
                <div className="execution-menu__attention" role="status">
                  <span>Sign-in needs attention. {codexSignIn(menu.account)}</span>
                  {menu.account.harnessAuthenticationAllowed ? (
                    <AccountAction
                      kind={menu.account.setupAvailable ? "sign-in" : "refresh"}
                      label={menu.account.setupAvailable ? "Sign in" : "Try again"}
                      onAuthenticate={onAuthenticate}
                      onRefresh={recheck}
                      placement={menu.account}
                    />
                  ) : null}
                </div>
              </SignInChoices>
            ) : null}
            {menu.blocked && menu.blockedRecovery && !query ? (
              <div className="execution-menu__scroll">
                <SignInChoices placement={menu.blocked} close={onClose}>
                  <p className="picker__empty">
                    {!(
                      menu.blocked.availability === "authentication-required" &&
                      menu.blockedRecovery.computerName === "Main"
                    ) && (
                      <strong className="execution-menu__where">
                        {menu.blockedRecovery.computerName}
                      </strong>
                    )}
                    {menu.blockedRecovery.kind === "sign-in"
                      ? (codexSignIn(menu.blocked) ?? menu.blockedRecovery.detail)
                      : menu.blockedRecovery.detail}
                  </p>
                  <AccountAction
                    kind={menu.blockedRecovery.kind}
                    label={menu.blockedRecovery.label}
                    onAuthenticate={onAuthenticate}
                    onRefresh={recheck}
                    placement={menu.blocked}
                  />
                </SignInChoices>
              </div>
            ) : (
              <ModelList
                // A different list starts at its own top, or its own chosen model.
                key={query ? `search:${query}` : `${browsing}/${menu.account?.harnessInstanceId}`}
                active={activeRow?.key ?? null}
                cue={held >= 0 ? active.cue : "none"}
                driverKind={menu.browsed?.driverKind}
                id={listId}
                onActive={(key) => setActive({ key, cue: "none" })}
                onFavorite={onToggleFavorite ? favorite : undefined}
                onPress={press}
                rows={rows}
                showEngine={menu.results !== null || menu.browsingFavorites}
              />
            )}
            {menu.updatesRequired.map((update) => (
              <p className="execution-menu__notice" key={update.key}>
                {update.words}{" "}
                <Link to={aiSettingsPath(update.environmentId)}>Update {update.engineName}</Link>
              </p>
            ))}
            {settable ? (
              <section
                aria-label={`${options.model.displayName} settings`}
                className="execution-menu__options"
                // Under another AI's models these would read as that AI's, so hide them while away.
                data-away={menu.settings.length === 0 || (query !== "" && !picked) ? "" : undefined}
                ref={optionsRef}
              >
                <ModelSettingsPanel
                  model={options.model}
                  values={options.values}
                  onChange={options.onChange}
                  choice={view}
                  onChoice={onView}
                />
              </section>
            ) : null}
            <button
              type="button"
              className="execution-menu__bottom"
              onClick={() => onView("conversation")}
            >
              <Icon name={access ? accessModeGlyph[access.mode] : "unlock"} />
              <span className="execution-menu__bottom-words">
                {accessModeOptions.find((option) => option.mode === access?.mode)?.label ??
                  "Full access"}
                <span className="execution-menu__bottom-account">
                  {" · "}
                  {account?.title ??
                    (menu.account ? placementAccountTitle(menu.account) : "Account")}
                </span>
              </span>
              <Icon name="chevron-right" />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** The one thing to press for an account that needs something, when there is one. */
function AccountAction({
  kind,
  label,
  onAuthenticate,
  onRefresh,
  placement,
}: AccountFixes & {
  readonly kind: BlockedPlacementRecovery["kind"];
  readonly label: string | null;
  readonly placement: ThreadPlacementOption;
}) {
  const [checking, setChecking] = useState(false);
  const act =
    kind === "sign-in" && onAuthenticate
      ? () => onAuthenticate(placement)
      : kind === "refresh" && onRefresh
        ? () => {
            setChecking(true);
            void onRefresh(placement).finally(() => setChecking(false));
          }
        : null;
  return act ? (
    <button
      className="btn btn--small picker__setup"
      disabled={checking}
      onClick={act}
      type="button"
    >
      {checking ? "Checking…" : label}
    </button>
  ) : null;
}

function AccentDot({ color }: { readonly color: string | null | undefined }) {
  return color ? <i aria-hidden className="execution-accent" data-accent={color} /> : null;
}

/**
 * The models, with only the rows near the view drawn once there are many. The
 * highlighted row is always drawn, so the keyboard can be taken to it.
 */
function ModelList({
  active,
  cue,
  driverKind,
  id,
  onActive,
  onFavorite,
  onPress,
  rows,
  showEngine,
}: {
  readonly active: string | null;
  readonly cue: "focus" | "none" | "show";
  readonly driverKind: string | undefined;
  readonly id: string;
  readonly onActive: (key: string) => void;
  readonly onFavorite: ((model: ExecutionMenuModel) => void) | undefined;
  readonly onPress: (row: ListRow) => void;
  readonly rows: readonly ListRow[];
  readonly showEngine: boolean;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const keys = useMemo(() => rows.map((row) => row.key), [rows]);
  const pinned = useMemo(() => (active === null ? [] : [active]), [active]);
  const windowed = rows.length > windowedFrom;
  const plan = useWindowedRows({
    all: !windowed,
    estimatedHeight: 40,
    keys,
    list: listRef,
    pinned,
  });
  useLayoutEffect(() => {
    const list = listRef.current!;
    const row = list.querySelector<HTMLElement>("[data-active]");
    // Opened on a model further down than the list shows: bring it to the middle.
    if (row && row.offsetTop + row.offsetHeight > list.clientHeight)
      list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
  }, []);
  useLayoutEffect(() => {
    if (cue === "none") return;
    const row = listRef.current?.querySelector<HTMLElement>("[data-active] > button");
    if (cue === "focus") row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [active, cue]);
  return (
    <div
      className="execution-menu__scroll execution-menu__models"
      id={id}
      ref={listRef}
      role="menu"
      aria-label="Models"
    >
      {rows.length === 0 ? <p className="picker__empty">No models available.</p> : null}
      {plan.map((item, at) => {
        if ("spacer" in item)
          return <div aria-hidden key={`spacer:${at}`} style={{ height: item.spacer }} />;
        const row = rows[item.index];
        if (!row) return null;
        const highlighted = row.key === active;
        const control = {
          id: `${id}-${row.key}`,
          onClick: () => onPress(row),
          tabIndex: highlighted ? 0 : -1,
          type: "button",
        } as const;
        return (
          <div
            className="execution-model"
            data-active={highlighted ? "" : undefined}
            data-motion-key={row.key}
            key={row.key}
            // Movement, not entry: rows scrolled under a still pointer are not pointed at.
            onPointerMove={
              highlighted || row.kind === "signed-out" ? undefined : () => onActive(row.key)
            }
            role="none"
          >
            {row.kind === "model" ? (
              <ModelRow
                control={control}
                model={row.model}
                onFavorite={onFavorite}
                place={windowed ? { index: item.index + 1, of: rows.length } : null}
                showEngine={showEngine}
              />
            ) : row.kind === "fold" ? (
              <button {...control} className="execution-menu__fold" role="menuitem">
                {row.open ? "Show fewer" : `Show more (${row.count})`}
              </button>
            ) : (
              <GroupHeader
                brand={subProviderBrand(driverKind, row.group.subProvider.id)}
                control={row.kind === "group" ? control : null}
                group={row.group}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

interface RowControl {
  readonly id: string;
  readonly onClick: () => void;
  readonly tabIndex: number;
  readonly type: "button";
}

/** A sub-provider's heading; without a control it is signed out, and says how to change that. */
function GroupHeader({
  brand,
  control,
  group,
}: {
  readonly brand: string;
  readonly control: RowControl | null;
  readonly group: ExecutionMenuSubProviderGroup;
}) {
  const { label, unavailableReason } = group.subProvider;
  if (!control)
    return (
      <div className="execution-menu__group is-signed-out">
        <ProviderLogo providerId={brand} />
        <span className="picker__label-stack">
          <span>{label}</span>
          <small title={unavailableReason}>{unavailableReason}</small>
        </span>
      </div>
    );
  return (
    <button
      {...control}
      aria-expanded={group.expanded}
      className="execution-menu__group"
      role="menuitem"
    >
      <ProviderLogo providerId={brand} />
      <span className="picker__label">{label}</span>
      <span className="execution-menu__count">
        {group.models.length + group.legacyModels.length}
      </span>
      <Icon name="chevron-right" />
    </button>
  );
}

function ModelRow({
  control,
  model,
  onFavorite,
  place,
  showEngine,
}: {
  readonly control: RowControl;
  readonly model: ExecutionMenuModel;
  readonly onFavorite: ((model: ExecutionMenuModel) => void) | undefined;
  /** Where the row stands among all of them, when not all are drawn. */
  readonly place: { readonly index: number; readonly of: number } | null;
  readonly showEngine: boolean;
}) {
  const detail = model.unavailable ?? model.description;
  const details = [
    // The description says where a search result runs, which is all that tells
    // one account's copy from another's.
    ...(detail ? [`${control.id}-detail`] : []),
    ...(model.isNew ? [`${control.id}-new`] : []),
  ].join(" ");
  // The engine's default is a way to a model listed below, which carries the star.
  const starred = onFavorite !== undefined && !model.isDefaultAlias;
  return (
    <>
      <button
        {...control}
        role="menuitemradio"
        aria-checked={model.checked}
        aria-disabled={model.unavailable !== null || undefined}
        aria-describedby={details || undefined}
        aria-keyshortcuts={starred ? "Meta+D Control+D" : undefined}
        aria-label={[model.name, model.accessMode && accessModeLabel(model.accessMode)]
          .filter(Boolean)
          .join(" · ")}
        aria-posinset={place?.index}
        aria-setsize={place?.of}
        className={starred ? "picker__row has-star" : "picker__row"}
      >
        {showEngine ? (
          <span className="picker__glyph">
            <EngineMark driverKind={model.route.placement.driverKind} />
          </span>
        ) : null}
        <span className="picker__label-stack">
          <span className="execution-model__name">
            <span className="picker__label">
              {model.name}
              {model.accessMode ? (
                <span className="execution-model__mode">
                  {" · "}
                  {accessModeLabel(model.accessMode)}
                </span>
              ) : null}
            </span>
            {model.isNew ? (
              <span className="execution-model__new" id={`${control.id}-new`}>
                New
              </span>
            ) : null}
          </span>
          {detail ? (
            <span className="picker__detail" id={`${control.id}-detail`}>
              {detail}
            </span>
          ) : null}
        </span>
        <span className="picker__check">{model.checked ? <Icon name="check" /> : null}</span>
      </button>
      {starred ? (
        <button
          type="button"
          aria-label={`Favorite ${model.name}`}
          aria-pressed={model.isFavorite}
          className="execution-model__star"
          onClick={() => onFavorite(model)}
          tabIndex={-1}
          title={model.isFavorite ? "Remove from favorites" : "Add to favorites"}
        >
          <Icon name="star" />
        </button>
      ) : null}
    </>
  );
}
