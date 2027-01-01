import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
  type NavigationType,
  type To,
} from "react-router";
import { z } from "zod";
import {
  bindLocalTabPreviewRef,
  forgetLocalTabPreview,
  keepPinnedTab,
  workspaceBrowsers,
  parseNavigationInput,
  machineSelfRunnerId,
  releaseLocalTabPreviewUpload,
  rememberLocalTabPreview,
  type HostClient,
  type TabDestination as SurfaceDestination,
} from "@opensteer/client/host";
import { redirectSettingsPath } from "@opensteer/client/settings";
import {
  AgentConnectionIdSchema,
  createLocalTabId,
  type BrowserSessionId,
  DeploymentIdSchema,
  PageOpenUrlSchema,
  deriveBrowserSecurityState,
  TabSchema,
  tabsMaxPerMutation,
  type TabTarget,
  TabIdSchema,
  ThreadIdSchema,
  type TabId,
  type WorkOwner,
} from "@opensteer/core";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { localDesktopRuntimeFor } from "../../desktop/local-profiles.js";
import type { TabRegisterLocalInput } from "@opensteer/protocol";
import type { DesktopBrowserPresentationBridge } from "@opensteer/protocol/desktop";
import { agentViewPath, taskPath } from "./paths.js";
export { agentViewPath, taskPath } from "./paths.js";

/**
 * The address has two axes and this module is the only thing that writes
 * either: the path names the conversation (or another conversation-area page),
 * the query names the place in the middle. Every explicit choice pushes exactly
 * one history entry; canonicalising an old address replaces once. A Host event
 * navigates only when it takes the place in the middle away, and then once, by
 * replace, or when the person's own input opened a popup, which is their
 * choice and pushes ([place succession](./place-succession.ts)).
 */

/**
 * The query parameters that name the place in the middle. `panel` alone is the
 * start page.
 */
const placeParams = ["panel", "tab"] as const;

/** Addresses of the stage before places: read once, then replaced away. */
const legacyParams = [
  "browserWorkspace",
  "surfaceThread",
  "surfaces",
  "computerWindow",
  "computerView",
  "computerViewGeneration",
  "browser",
  "browserTab",
  "pendingBrowserTab",
  "computerSession",
  "app",
  "mac",
  "phone",
  "display",
  "opensteerApp",
] as const;

/** What the middle shows, as the address says it. */
export type PlaceSelection =
  | { readonly kind: "talk" }
  | { readonly kind: "launcher" }
  | { readonly kind: "place"; readonly destination: SurfaceDestination };

export function placeSelection(params: URLSearchParams): PlaceSelection {
  if (!params.has("panel")) return { kind: "talk" };
  const destination = placeDestination(params);
  return destination ? { kind: "place", destination } : { kind: "launcher" };
}

/**
 * Where the start page was opened from, carried in its history entry: the
 * place query it replaced, so Esc and its × go back there, and the default
 * profile is read from that tab. History state is untrusted; anything else
 * is no place at all.
 */
export function startPageOrigin(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("startFrom" in state)) return null;
  const from = state.startFrom;
  return typeof from === "string" && from.length <= 2048 ? from : null;
}

/** Which opening of the start page this entry is: a new one starts fresh, a reload does not. */
export function startPageOpening(state: unknown): string {
  if (typeof state !== "object" || state === null || !("startId" in state)) return "";
  const id = state.startId;
  return typeof id === "string" && id.length <= 64 ? id : "";
}
export interface StartPageLink {
  readonly address: string;
  readonly open: boolean;
}
/**
 * The web address a link asked this start page to open, and whether that is
 * still to happen. Opening clears `open` in the same history entry, so Back,
 * Forward and reload show the address without opening it again. History
 * state is untrusted; anything but a web address is no link at all.
 */
export function startPageLink(state: unknown): StartPageLink | null {
  if (typeof state !== "object" || state === null || !("startAddress" in state)) return null;
  const address = state.startAddress;
  if (
    typeof address !== "string" ||
    address.length > 8192 ||
    parseNavigationInput(address).kind !== "url"
  )
    return null;
  return { address, open: "startOpen" in state && state.startOpen === true };
}
let openings = 0;

function placeDestination(params: URLSearchParams): SurfaceDestination | null {
  const tabId = TabIdSchema.safeParse(params.get("tab"));
  return tabId.success ? { kind: "tab", tabId: tabId.data } : null;
}

/** The tab catalog's key for a destination. */
export function destinationPlaceKey(destination: SurfaceDestination): TabId {
  return destination.tabId;
}

/** A destination as the address names it: two destinations are one place exactly when these match. */
export function placeAddress(destination: SurfaceDestination): string {
  const params = new URLSearchParams();
  writePlace(params, { kind: "place", destination });
  return params.toString();
}

function clearPlace(params: URLSearchParams): void {
  for (const name of placeParams) params.delete(name);
  for (const name of legacyParams) params.delete(name);
}

function writePlace(params: URLSearchParams, selection: PlaceSelection): void {
  clearPlace(params);
  if (selection.kind === "talk") return;
  params.set("panel", "browser");
  if (selection.kind === "launcher") return;
  params.set("tab", selection.destination.tabId);
}

/** Only the place survives a change of conversation; a message anchor or request focus does not. */
function placeOnly(search: string): URLSearchParams {
  const current = new URLSearchParams(search);
  const next = new URLSearchParams();
  for (const name of placeParams) {
    const value = current.get(name);
    if (value !== null) next.set(name, value);
  }
  return next;
}

/** Everything except the place parameters, preserved when building a link to another place. */
function nonPlaceOnly(search: string): URLSearchParams {
  const next = new URLSearchParams(search);
  clearPlace(next);
  return next;
}

function searchString(params: URLSearchParams): string {
  const value = params.toString();
  return value ? `?${value}` : "";
}

/**
 * A conversation-area page, as an address that keeps the place in the middle:
 * the target's own parameters (a message anchor) join the place's, never
 * replace them.
 */
function areaAddress(to: string, currentSearch: string): Address & { readonly hash: string } {
  const target = new URL(to, "http://workspace.invalid");
  const params = placeOnly(currentSearch);
  for (const [name, value] of target.searchParams)
    if (!(placeParams as readonly string[]).includes(name)) params.set(name, value);
  return { hash: target.hash, pathname: target.pathname, search: searchString(params) };
}

/**
 * The canonical form of an address, or null when it already is one. Legacy
 * stage parameters go, `panel=computer` becomes `panel=browser`, and a browser
 * address naming only its session names the tab the session shows, once the
 * catalog can say which.
 */
export function canonicalPlaceSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  let changed = false;
  for (const name of legacyParams) {
    if (params.has(name)) {
      params.delete(name);
      changed = true;
    }
  }
  if (params.get("panel") === "computer") {
    params.set("panel", "browser");
    changed = true;
  }
  return changed ? searchString(params) : null;
}

/* ---- The last place the person chose, per deployment and user ---- */

const RememberedPlaceSchema = z.object({ kind: z.literal("tab"), tabId: TabIdSchema });

const RememberedTalkSchema = z.object({
  kind: z.literal("talk"),
  lastPlace: RememberedPlaceSchema.nullable(),
});

export interface PlaceMemoryScope {
  readonly deploymentId: string | null;
  readonly userId: string | null;
}

function memoryKey(scope: PlaceMemoryScope): string | null {
  if (!scope.deploymentId || !scope.userId) return null;
  return `opensteer.workspace.last-place.v1:${encodeURIComponent(scope.deploymentId)}:${encodeURIComponent(scope.userId)}`;
}

export function rememberedPlace(scope: PlaceMemoryScope): SurfaceDestination | null {
  const key = memoryKey(scope);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    const talk = RememberedTalkSchema.safeParse(value);
    const parsed = RememberedPlaceSchema.safeParse(talk.success ? talk.data.lastPlace : value);
    if (!parsed.success) return null;
    return parsed.data;
  } catch {
    // A convenience, not authority: unreadable or refused storage remembers nothing.
    return null;
  }
}

export function rememberedNewTab(scope: PlaceMemoryScope): boolean {
  const key = memoryKey(scope);
  if (!key) return false;
  try {
    return localStorage.getItem(key) === '{"kind":"launcher"}';
  } catch {
    return false;
  }
}
export function rememberedTalk(scope: PlaceMemoryScope): boolean {
  const key = memoryKey(scope);
  if (!key) return false;
  try {
    return RememberedTalkSchema.safeParse(JSON.parse(localStorage.getItem(key) ?? "null")).success;
  } catch {
    return false;
  }
}
function rememberTalk(scope: PlaceMemoryScope): void {
  const key = memoryKey(scope);
  if (!key) return;
  try {
    const lastPlace = rememberedPlace(scope);
    localStorage.setItem(key, JSON.stringify({ kind: "talk", lastPlace }));
  } catch {
    /* Navigation works without storage. */
  }
}
export function rememberNewTab(scope: PlaceMemoryScope): void {
  const key = memoryKey(scope);
  if (!key) return;
  try {
    localStorage.setItem(key, '{"kind":"launcher"}');
  } catch {
    /* Navigation works without storage. */
  }
}

/** The place the address shows, kept as the one Show computer returns to. */
export function rememberPlace(scope: PlaceMemoryScope, destination: SurfaceDestination): void {
  const key = memoryKey(scope);
  if (!key) return;
  const parsed = RememberedPlaceSchema.safeParse(destination);
  if (!parsed.success) return;
  try {
    localStorage.setItem(key, JSON.stringify(parsed.data));
  } catch {
    // Storage denial must not prevent navigation.
  }
}

/* ---- Settings, drawn over the workspace ---- */

/**
 * Whether this address is Settings: a section under `/settings`, or an older address of one
 * (`/devices`, `/account`…) on its way there.
 */
export function opensSettings(pathname: string): boolean {
  return (
    pathname === "/settings" ||
    pathname.startsWith("/settings/") ||
    (redirectSettingsPath(pathname)?.startsWith("/settings/") ?? false)
  );
}

/**
 * Settings, as the root of the app holds it. The workspace keeps rendering the address it was
 * left at (its background) while Settings is open over it; only the dialog reads the real one.
 */
export interface SettingsLayer {
  /** Whether Settings is open over the workspace. */
  readonly open: boolean;
  /**
   * How the address last changed. Rendered against its background, the workspace would be told
   * every change was a pop; this is what the router really did.
   */
  readonly navigationType: { readonly current: NavigationType };
}

export const SettingsLayerContext = createContext<SettingsLayer | null>(null);

/** The address Settings shows, while it is open; only the dialog's routes read it. */
export const SettingsAddressContext = createContext<Location | null>(null);

/** Where Settings fills the window instead of lying over the middle of it (dialogs.css). */
export const settingsFillQuery = "(max-width: 900px)";

/** Whether Settings is open over the workspace this is part of. */
export function useSettingsOpen(): boolean {
  return useContext(SettingsLayerContext)?.open ?? false;
}

const home: Location = {
  hash: "",
  key: "default",
  pathname: "/",
  search: "",
  state: null,
};

/** The same address with the same history state: the browser keeps a copy of the state, not it. */
function sameEntry(a: Location, b: Location): boolean {
  if (a.pathname !== b.pathname || a.search !== b.search || a.hash !== b.hash) return false;
  try {
    return JSON.stringify(a.state ?? null) === JSON.stringify(b.state ?? null);
  } catch {
    return false;
  }
}

/**
 * The two addresses the app renders at once: the workspace's background, the last address that
 * was not Settings (Home for a window opened on Settings), and Settings' own while it is open.
 *
 * The background keeps its identity while it stands, so closing Settings onto it (a push of the
 * same address) changes nothing beneath. A workspace that keeps its own address up to date under
 * Settings (Home naming its draft, a closed tab's place succeeding) replaces the entry: that
 * moves the background, and Settings is put back over it in the same turn.
 */
export function useSettingsAddresses(): {
  readonly background: Location;
  readonly settings: Location | null;
  readonly layer: SettingsLayer;
} {
  const location = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  const navigationType = useRef(type);
  navigationType.current = type;
  const held = useRef<{ background: Location; settings: Location | null }>({
    background: opensSettings(location.pathname) ? home : location,
    settings: null,
  });
  const before = held.current;
  // Put back over what moved beneath it, Settings is where it was: nothing in it has moved.
  const kept = useRef<{ readonly settings: Location; key: string | null } | null>(null);
  let next: { background: Location; settings: Location | null };
  let restore: Location | null = null;
  if (opensSettings(location.pathname)) {
    const back = kept.current;
    if (back?.key === null && sameEntry(back.settings, location)) back.key = location.key;
    next = {
      background: before.background,
      settings: back?.key === location.key ? back.settings : location,
    };
  } else if (before.settings && type === "REPLACE") {
    next = { background: location, settings: before.settings };
    restore = before.settings;
    kept.current = { settings: restore, key: null };
  } else
    next = {
      // Closing Settings onto the address beneath it leaves the workspace as it was.
      background:
        before.settings && sameEntry(before.background, location) ? before.background : location,
      settings: null,
    };
  if (next.background !== before.background || next.settings !== before.settings)
    held.current = next;
  useLayoutEffect(() => {
    if (restore) void navigate(restore, { replace: true, state: restore.state });
  }, [navigate, restore]);
  const open = held.current.settings !== null;
  const layer = useMemo(() => ({ open, navigationType }), [open]);
  return { background: held.current.background, settings: held.current.settings, layer };
}

/* ---- The hook every control uses ---- */

/**
 * The setup screen: this computer, its AI and a phone, over the whole window.
 * Not `/setup`, which is where a server's one-time owner link lands.
 */
export const setupPath = "/get-started";

/** Where a task or a connected agent opens: its conversation, or its agent view. */
export function ownerPath(owner: WorkOwner): string {
  return owner.kind === "agent" ? agentViewPath(owner.connectionId) : taskPath(owner.threadId);
}

/** The task a path shows, if it shows one. */
export function taskAt(pathname: string): string | null {
  const match = /^\/tasks\/([^/]+)/u.exec(pathname);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** The address of a new task that starts in a group, or in none. */
export function newTaskPath(groupId: string | null): string {
  return groupId === null ? "/" : `/?${new URLSearchParams({ group: groupId })}`;
}

/** The new task an address shows, with the group it names; null where it shows something else. */
export function newTaskAt({
  pathname,
  search,
}: {
  readonly pathname: string;
  readonly search: string;
}): { readonly groupId: string | null } | null {
  return pathname === "/" ? { groupId: new URLSearchParams(search).get("group") } : null;
}

/** What a history entry keeps. */
function entryState(state: unknown): object {
  return typeof state === "object" && state !== null ? state : {};
}

/** The question named by an entry. Its identity survives history, permission to focus does not. */
export function focusedRequest(state: unknown): string | null {
  const entry = entryState(state);
  return "focusRequest" in entry && typeof entry.focusRequest === "string"
    ? entry.focusRequest
    : null;
}

/**
 * The choice that brought the person to Home to write, by New task or a question the Home asks,
 * rather than to look at the page beside it. Each choice is another one; what the page saves in
 * the same entry is none.
 */
export function homeChoice(state: unknown): number | null {
  const kept = entryState(state);
  return "homeChoice" in kept && typeof kept.homeChoice === "number" ? kept.homeChoice : null;
}

/** Each selection in Messages asks to see the words again, even at the same address. */
export function messageChoice(state: unknown): number | null {
  const kept = entryState(state);
  return "messageChoice" in kept && typeof kept.messageChoice === "number"
    ? kept.messageChoice
    : null;
}

/** The connected agent whose view a path shows, if it shows one. */
export function agentAt(pathname: string): string | null {
  const match = /^\/agents\/([^/]+)/u.exec(pathname);
  return match ? decodeURIComponent(match[1]!) : null;
}

/**
 * The task or connected agent a path shows, whose work the middle may show: a task's
 * conversation, or an agent's view. An id the address carries is checked before use.
 */
export function workOwnerAt(pathname: string): WorkOwner | null {
  const threadId = ThreadIdSchema.safeParse(taskAt(pathname));
  if (threadId.success) return { kind: "task", threadId: threadId.data };
  const connectionId = AgentConnectionIdSchema.safeParse(agentAt(pathname));
  return connectionId.success ? { kind: "agent", connectionId: connectionId.data } : null;
}

export function isSetupPath(pathname: string): boolean {
  return pathname === setupPath;
}

/** Whether the address is on Tasks; full-window and directory pages are not. */
export function workspaceSide(pathname: string): "tasks" | null {
  return pathname === "/" || /^\/(?:tasks|agents|automations|voice)(?:\/|$)/u.test(pathname)
    ? "tasks"
    : null;
}

export interface WorkspaceNavigation {
  /** Changes on a place choice, including reselecting the current tab. */
  readonly placeOpening: number;
  readonly pendingPlace: string | null;
  /** Where a conversation-area page is, keeping the place in the middle. */
  readonly conversationHref: (to: string) => To;
  /**
   * Goes to a conversation-area page — an automation, back from
   * an editor — keeping the place in the middle. Settings keep their own
   * full-page navigation and do not use this.
   */
  readonly openPage: (
    to: string,
    options?: { readonly replace?: boolean; readonly state?: unknown },
  ) => void;
  /** Closes Settings onto the conversation and place beneath it, or Home if it opened there. */
  readonly leaveSettings: () => void;
  /** Writes into the current entry's history state, keeping the rest of it and the address. */
  readonly mergeEntryState: (patch: Readonly<Record<string, unknown>>) => void;
  /** The path of a task: under /tasks. */
  readonly threadPath: (threadId: string) => string;
  /** Task row, task line, the menu under a name: the conversation only. */
  readonly openConversation: (
    path: string,
    options?: {
      /** The unsent task to open there. */
      readonly draftId?: string;
      /** Carry the keyboard from New task into the reply on this navigation only. */
      readonly focusReply?: boolean;
      readonly focusRequest?: string;
      /** Captured at activation if finding the conversation requires a later read. */
      readonly focusVersion?: number;
      readonly messageId?: string;
      readonly fromSearch?: boolean;
      /** A subagent of this conversation to open in its place, read-only. */
      readonly subagent?: string;
      /** Takes the current entry's place in history: a hop between siblings. */
      readonly replace?: boolean;
      /**
       * Watch: the middle opens beside it, fresh, where the app the task or connected agent the
       * path names is using shows. Only the place survives the hop otherwise.
       */
      readonly watch?: boolean;
    },
  ) => void;
  /** Includes synchronous choices made since the last render. */
  readonly address: () => Address;
  /** Only for the commit of a person's choice. Never replayed from history. */
  readonly wasChosen: (tabId: string) => boolean;
  readonly shouldFocusReply: (path: string) => boolean;
  readonly focusVersion: () => number;
  /** An explicit choice can move focus once, unless the person moved it meanwhile. */
  readonly takeQuestionFocus: (requestId: string) => boolean;
  /** Nobody chose this tab here, until something else is chosen: it leaves the keyboard alone. */
  readonly cameUnasked: (tabId: string) => boolean;
  /** Tab row, viewfinder, chip: the place only (opens Work from Talk). */
  readonly showPlace: (
    destination: SurfaceDestination,
    options?: {
      readonly replace?: boolean;
      readonly byPerson?: boolean;
      readonly unasked?: boolean;
      /** A browser went there by itself: Settings, open over the workspace, stays open. */
      readonly follows?: boolean;
    },
  ) => void;
  /** A mark on a tab: that place and that conversation, as one entry. */
  readonly showPlaceWithConversation: (destination: SurfaceDestination, path: string) => void;
  /** The start page, remembering the place it covers and optionally opening an address on arrival. */
  readonly showLauncher: (options?: {
    /** In place of a place that has gone (a closed view): nothing to return to. */
    readonly replace?: boolean;
    /** A web address to open through the start page with its default profile. */
    readonly address?: string;
    readonly open?: boolean;
  }) => void;
  /** Esc or × on the start page: the place it was opened from, else the conversation alone. */
  readonly leaveLauncher: (from: string | null) => void;
  /**
   * The place in the middle is no longer listed: its successor takes its
   * history entry, or, with none, the start page does, opened fresh. A choice
   * already made away from the ended place, not yet rendered, stands.
   */
  readonly succeedPlace: (
    successor: SurfaceDestination | null,
    ended?: SurfaceDestination,
    /** The person closed it here, so its successor is their choice. */
    byPerson?: boolean,
  ) => void;
  /** The monitor button: the last place chosen, or the launcher. */
  readonly showComputer: (available: (destination: SurfaceDestination) => boolean) => void;
  readonly hideComputer: () => void;
  /** The search a place selection would have, from the address being rendered. */
  readonly placeSearch: (destination: SurfaceDestination) => string;
  /**
   * Starts a choice whose place arrives later — a new tab, a started browser.
   * The returned function shows that place only if, by then, the person has
   * chosen no other place and started no newer such operation; it reads the
   * address as it is when the answer lands, so the conversation open then stays.
   */
  readonly beginPlaceOperation: (options?: {
    readonly address?: string;
    readonly byPerson?: boolean;
    /** The answer takes the start page's own history entry, as a new tab's page does. */
    readonly replace?: boolean;
  }) => ((destination: SurfaceDestination) => void) & {
    readonly launcher: (options: { address: string; open: boolean }) => void;
    /** Watch the app the task or connected agent the path names is using. */
    readonly watch: () => void;
    /** Whether the answer would still land: no newer choice, and the same conversation open. */
    readonly standing: () => boolean;
  };
}

interface Address {
  readonly pathname: string;
  readonly search: string;
  readonly hash?: string;
  /** The entry's history state, as the newest navigation left it. */
  readonly state?: unknown;
}

export function useWorkspaceNavigation(
  scope: PlaceMemoryScope,
  onReselectConversation?: () => void,
): WorkspaceNavigation {
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const location = useLocation();
  const routedType = useNavigationType();
  const layer = useContext(SettingsLayerContext);
  const navigationType = layer ? layer.navigationType.current : routedType;
  const settingsOpen = useRef(false);
  settingsOpen.current = layer?.open ?? false;
  const { search } = location;
  const { deploymentId, userId } = scope;
  const [pending, setPending] = useState<{
    address: string;
    operation: number;
    epoch: number;
  } | null>(null);
  const identity = useRef(scope);
  const placeEpoch = useRef(0);
  const operation = useRef(0);
  if (identity.current.deploymentId !== deploymentId || identity.current.userId !== userId) {
    placeEpoch.current += 1;
    identity.current = scope;
  }
  // Includes choices made synchronously since the last router render.
  const latest = useRef<Address>(location);
  const seen = useRef(location);
  // By entry and address, not identity: under Settings the address beneath is handed down afresh
  // each time Settings moves, and it has not moved. The key alone is not enough: every entry a
  // page pushes without the router's state (the desktop's menu bar opening a task, a reload's
  // first entry) shares the key "default", so two of them in a row differ only by address.
  if (
    seen.current.key !== location.key ||
    seen.current.pathname !== location.pathname ||
    seen.current.search !== location.search ||
    seen.current.hash !== location.hash
  ) {
    if (
      (latest.current.search !== location.search ||
        latest.current.pathname !== location.pathname ||
        navigationType === "POP") &&
      (placeOnly(seen.current.search).toString() !== placeOnly(search).toString() ||
        workspaceSide(seen.current.pathname) !== workspaceSide(location.pathname) ||
        navigationType === "POP")
    )
      placeEpoch.current += 1;
    seen.current = location;
    latest.current = location;
  }
  useEffect(
    () => () => {
      placeEpoch.current += 1;
    },
    [],
  );
  // An explicit choice of what is already shown adds no entry. Under Settings nothing of the
  // workspace is shown, so choosing even the address beneath it is a step of its own.
  const go = useCallback((to: Address, state?: unknown, replace = false) => {
    const current = latest.current;
    const same =
      !settingsOpen.current &&
      to.pathname === current.pathname &&
      to.search === current.search &&
      (to.hash ?? "") === (current.hash ?? "");
    if (same && state === undefined) return;
    if (workspaceSide(to.pathname) !== workspaceSide(current.pathname)) placeEpoch.current += 1;
    void navigateRef.current(to, {
      replace: same || replace,
      ...(state === undefined ? {} : { state }),
    });
    // Two choices in one event build on each other, not on the render before both.
    latest.current = { ...to, state };
  }, []);
  // The same address can be reached by a person, a restore or a background update.
  // A child can take an unclaimed keyboard during this navigation's layout effects.
  const choice = useRef<TabId | null>(null);
  const reply = useRef<string | null>(null);
  // A person may choose another control while the question or its owner is loading.
  const moves = useRef(0);
  const focusVersion = useCallback(() => moves.current, []);
  useLayoutEffect(() => {
    const moved = () => {
      moves.current += 1;
    };
    document.addEventListener("focusin", moved, true);
    return () => document.removeEventListener("focusin", moved, true);
  }, []);
  // A direct task link can already name a question on first mount. Subsequent
  // history entries can select a panel, but only a new choice can focus it.
  const initial = focusedRequest(location.state);
  const question = useRef<{ path: string; id: string; version: number } | null>(
    initial && taskAt(location.pathname)
      ? { path: location.pathname, id: initial, version: 0 }
      : null,
  );
  const takeQuestionFocus = useCallback((id: string) => {
    const wanted = question.current;
    if (wanted?.id !== id) return false;
    question.current = null;
    return wanted.version === moves.current;
  }, []);
  const shouldFocusReply = useCallback(
    (path: string) =>
      reply.current === path &&
      (document.activeElement === document.body ||
        document.activeElement?.matches("[data-composer-input]") === true),
    [],
  );
  const wasChosen = useCallback((tabId: string) => choice.current === tabId, []);
  useLayoutEffect(() => {
    choice.current = null;
    // The first task's editor may mount after the route, once its data arrives.
    // Leaving the task spends the intent, including on a later trip through history.
    if (reply.current !== location.pathname) reply.current = null;
    if (question.current?.path !== location.pathname) question.current = null;
  }, [location]);
  const unaskedTab = useRef<TabId | null>(null);
  const cameUnasked = useCallback((tabId: string) => unaskedTab.current === tabId, []);
  const choosePlace = useCallback(
    (
      selection: PlaceSelection,
      pathname?: string,
      options: {
        readonly replace?: boolean;
        readonly state?: unknown;
        readonly byPerson?: boolean;
        readonly unasked?: boolean;
      } = {},
    ) => {
      placeEpoch.current += 1;
      const currentScope = identity.current;
      if (selection.kind === "talk") rememberTalk(currentScope);
      else if (selection.kind === "launcher") rememberNewTab(currentScope);
      const current = latest.current;
      const path = pathname ?? current.pathname;
      // Changing conversation leaves its message anchor behind; the place keeps everything.
      const params =
        path === current.pathname ? new URLSearchParams(current.search) : placeOnly(current.search);
      unaskedTab.current =
        options.unasked && selection.kind === "place" ? selection.destination.tabId : null;
      choice.current =
        options.byPerson &&
        selection.kind === "place" &&
        params.get("tab") !== selection.destination.tabId
          ? selection.destination.tabId
          : null;
      writePlace(params, selection);
      go({ pathname: path, search: searchString(params) }, options.state, options.replace);
    },
    [go],
  );

  const placeQuery = placeOnly(search).toString();
  const nonPlaceQuery = nonPlaceOnly(search).toString();
  const threadPath = useCallback((threadId: string) => taskPath(threadId), []);
  const conversationHref = useCallback(
    (to: string): To => areaAddress(to, placeQuery),
    [placeQuery],
  );
  const openPage = useCallback<WorkspaceNavigation["openPage"]>(
    (to, options) => {
      const target = areaAddress(to, latest.current.search);
      go(target, options?.state, options?.replace);
    },
    [go],
  );
  const mergeEntryState = useCallback<WorkspaceNavigation["mergeEntryState"]>(
    (patch) => {
      const { pathname, search: current, hash, state } = latest.current;
      // Always in place: writing down what an entry did is never a step of its own, even under
      // Settings, where a push would close it.
      go({ pathname, search: current, hash: hash ?? "" }, { ...entryState(state), ...patch }, true);
    },
    [go],
  );
  // The workspace sees only the address beneath Settings, so that is where closing lands.
  const leaveSettings = useCallback<WorkspaceNavigation["leaveSettings"]>(() => {
    const { pathname, search: beneath, hash, state } = seen.current;
    void navigateRef.current({ pathname, search: beneath, hash }, { state });
  }, []);
  // A changed path opens the dock after navigation. Choosing the same conversation
  // from a notification, its row or its mark on a tab can leave the address unchanged.
  const revealIfCurrent = useCallback(
    (pathname: string) => {
      if (pathname === latest.current.pathname) onReselectConversation?.();
    },
    [onReselectConversation],
  );
  const openConversation = useCallback<WorkspaceNavigation["openConversation"]>(
    (path, options) => {
      reply.current = options?.focusReply ? path : null;
      // A path may carry its own query (All tasks' filter); the place shown stays beside it.
      const [pathname = path, query = ""] = path.split("?", 2);
      const queryParams = new URLSearchParams(query);
      // A linked request is read before the task can tell whether to open its panel or a receipt.
      const questionId = options?.focusRequest ?? queryParams.get("requestId");
      question.current =
        questionId &&
        !options?.replace &&
        !options?.watch &&
        (agentAt(pathname) || taskAt(pathname))
          ? {
              path: pathname,
              id: questionId,
              version: options?.focusVersion ?? moves.current,
            }
          : null;
      if (options?.watch) {
        // An entry of its own, even at the address already shown (a start page opened in this
        // task): the person's Watch always lands on the picture, never on that start page.
        choosePlace({ kind: "launcher" }, pathname, {
          replace: options.replace === true,
          state: {
            watch: true,
            ...(options.focusRequest ? { focusRequest: options.focusRequest } : {}),
          },
        });
        return;
      }
      if (!options?.replace) revealIfCurrent(pathname);
      const params = placeOnly(latest.current.search);
      for (const [key, value] of queryParams) params.set(key, value);
      if (options?.messageId) params.set("messageId", options.messageId);
      if (options?.draftId) params.set("draft", options.draftId);
      if (options?.subagent) params.set("subagent", options.subagent);
      const target = { pathname, search: searchString(params) };
      const choice =
        pathname === "/"
          ? { homeChoice: Date.now() }
          : options?.fromSearch && options.messageId
            ? { messageChoice: (messageChoice(latest.current.state) ?? 0) + 1 }
            : undefined;
      const sameConversation =
        latest.current.pathname === pathname &&
        (pathname === "/" || target.search === latest.current.search);
      // Keep New tab mounted with the address being typed. A link still waiting to open
      // belongs to its own entry. Keeping it mounted could open it here and again on Back.
      const startId = startPageOpening(latest.current.state);
      const opening =
        startId &&
        placeSelection(params).kind === "launcher" &&
        !startPageLink(latest.current.state)?.open
          ? { startId, startFrom: startPageOrigin(latest.current.state) }
          : undefined;
      let state: unknown = sameConversation ? undefined : opening;
      if (options?.focusRequest)
        state = { ...opening, focusRequest: options.focusRequest, ...choice };
      else if (options?.replace) state = latest.current.state;
      else if (choice)
        state = { ...(sameConversation ? entryState(latest.current.state) : opening), ...choice };
      go(target, state, options?.replace);
    },
    [choosePlace, go, revealIfCurrent],
  );
  const placeSearch = useCallback(
    (destination: SurfaceDestination) => {
      const params = new URLSearchParams(nonPlaceQuery);
      writePlace(params, { kind: "place", destination });
      return searchString(params);
    },
    [nonPlaceQuery],
  );
  const showPlace = useCallback<WorkspaceNavigation["showPlace"]>(
    (destination, options) =>
      choosePlace({ kind: "place", destination }, undefined, {
        unasked: options?.unasked === true,
        byPerson: options?.byPerson === true,
        // What replaces the entry beneath Settings leaves it open (useSettingsAddresses).
        replace: options?.replace === true || (options?.follows === true && settingsOpen.current),
      }),
    [choosePlace],
  );
  const showPlaceWithConversation = useCallback(
    (destination: SurfaceDestination, path: string) => {
      revealIfCurrent(path);
      choosePlace({ kind: "place", destination }, path, { byPerson: true });
    },
    [choosePlace, revealIfCurrent],
  );
  const showLauncher = useCallback<WorkspaceNavigation["showLauncher"]>(
    (options = {}) => {
      const covered = placeSelection(new URLSearchParams(latest.current.search));
      // A start page opened over another keeps covering what that one covered.
      const from = options.replace
        ? null
        : covered.kind === "place"
          ? placeOnly(latest.current.search).toString()
          : covered.kind === "launcher"
            ? startPageOrigin(seen.current.state)
            : null;
      openings += 1;
      choosePlace({ kind: "launcher" }, undefined, {
        replace: options.replace === true,
        state: {
          startFrom: from,
          startId: `${Date.now().toString(36)}-${openings}`,
          ...(options.address === undefined
            ? {}
            : { startAddress: options.address, startOpen: options.open ?? true }),
        },
      });
    },
    [choosePlace],
  );
  const leaveLauncher = useCallback(
    (from: string | null) => {
      const selection = from === null ? null : placeSelection(new URLSearchParams(from));
      choosePlace(selection?.kind === "place" ? selection : { kind: "talk" }, undefined, {
        byPerson: true,
        replace: true,
      });
    },
    [choosePlace],
  );
  const succeedPlace = useCallback(
    (successor: SurfaceDestination | null, ended?: SurfaceDestination, byPerson = false) => {
      if (ended && new URLSearchParams(latest.current.search).get("tab") !== ended.tabId) return;
      if (successor)
        choosePlace({ kind: "place", destination: successor }, undefined, {
          byPerson,
          replace: true,
          unasked: !byPerson,
        });
      else showLauncher({ replace: true });
    },
    [choosePlace, showLauncher],
  );
  const hideComputer = useCallback(() => choosePlace({ kind: "talk" }), [choosePlace]);
  const showComputer = useCallback(
    (available: (destination: SurfaceDestination) => boolean) => {
      const remembered = rememberedPlace(identity.current);
      choosePlace(
        remembered && available(remembered)
          ? { kind: "place", destination: remembered }
          : { kind: "launcher" },
        undefined,
        { byPerson: true },
      );
    },
    [choosePlace],
  );
  const beginPlaceOperation = useCallback<WorkspaceNavigation["beginPlaceOperation"]>(
    (options = {}) => {
      operation.current += 1;
      const mine = operation.current;
      if (options.address !== undefined) showLauncher({ address: options.address, open: false });
      const epoch = placeEpoch.current;
      setPending(
        options.address === undefined ? null : { address: options.address, operation: mine, epoch },
      );
      const current = () => operation.current === mine && placeEpoch.current === epoch;
      const pathname = latest.current.pathname;
      return Object.assign(
        (destination: SurfaceDestination) => {
          if (!current()) return;
          setPending(null);
          choosePlace({ kind: "place", destination }, undefined, {
            byPerson: options.byPerson === true,
            replace: options.address !== undefined || options.replace === true,
          });
        },
        {
          watch: () => {
            if (current())
              choosePlace({ kind: "launcher" }, undefined, {
                replace: true,
                state: { watch: true },
              });
          },
          launcher: (failure: { address: string; open: boolean }) => {
            if (!current()) return;
            setPending(null);
            showLauncher({ ...failure, replace: true });
          },
          standing: () => current() && latest.current.pathname === pathname,
        },
      );
    },
    [choosePlace, showLauncher],
  );
  const pendingPlace =
    pending?.operation === operation.current && pending.epoch === placeEpoch.current
      ? pending.address
      : null;

  const address = useCallback(() => latest.current, []);
  return useMemo(
    () => ({
      address,
      placeOpening: 0,
      wasChosen,
      shouldFocusReply,
      focusVersion,
      takeQuestionFocus,
      cameUnasked,
      pendingPlace,
      beginPlaceOperation,
      conversationHref,
      hideComputer,
      leaveLauncher,
      leaveSettings,
      mergeEntryState,
      openConversation,
      openPage,
      placeSearch,
      showComputer,
      showLauncher,
      showPlace,
      showPlaceWithConversation,
      succeedPlace,
      threadPath,
    }),
    [
      address,
      wasChosen,
      shouldFocusReply,
      focusVersion,
      takeQuestionFocus,
      cameUnasked,
      pendingPlace,
      beginPlaceOperation,
      conversationHref,
      hideComputer,
      leaveLauncher,
      leaveSettings,
      mergeEntryState,
      openConversation,
      openPage,
      placeSearch,
      showComputer,
      showLauncher,
      showPlace,
      showPlaceWithConversation,
      succeedPlace,
      threadPath,
    ],
  );
}

interface LocalOpening {
  readonly input: TabRegisterLocalInput;
  readonly deploymentId: string | null;
  readonly userId: string | null;
  readonly dispose: () => void;
  readonly discard: () => void;
  registration?: Promise<void>;
  ready?: Promise<void>;
  retryOpen?: () => void;
  sessionId?: BrowserSessionId;
  failed?: boolean;
  closed?: boolean;
  /** The person asked to close the tab, so its page ending closes it, pinned or not. */
  closing?: boolean;
  syncing?: Promise<void>;
  dirty?: boolean;
  retry?: ReturnType<typeof setTimeout>;
  nextUrl?: string;
  lastSynced?: string;
  settledUrl?: string;
  documentRevision?: number;
  previewTimer?: ReturnType<typeof setTimeout>;
  previewInFlight?: boolean;
  previewPending?: { readonly delayMs: number; readonly force: boolean };
  lastPreviewUrl?: string;
  lastPreviewRevision?: number;
  lastPreviewAt?: number;
}
interface LocalTabs {
  readonly bridge: DesktopBrowserPresentationBridge;
  readonly openings: Map<TabId, LocalOpening>;
  sync(opening: LocalOpening): Promise<void>;
  dispose(): void;
}
const localTabs = new WeakMap<HostClient, LocalTabs>();

const popupFollowers = new WeakMap<HostClient, (opener: TabId, popup: TabId) => void>();

export function followLocalPopups(client: HostClient, nav: WorkspaceNavigation) {
  const follow = (opener: TabId, popup: TabId) => {
    const shown = placeSelection(new URLSearchParams(nav.address().search));
    if (shown.kind === "place" && shown.destination.tabId === opener)
      nav.showPlace({ kind: "tab", tabId: popup }, { follows: true, unasked: true });
  };
  popupFollowers.set(client, follow);
  return () => {
    if (popupFollowers.get(client) === follow) popupFollowers.delete(client);
  };
}

// The preload validates each event once per listener. Keep one listener for
// the whole strip, including tabs without a mounted BrowserView.
function observeLocalTabs(client: HostClient, bridge: DesktopBrowserPresentationBridge): LocalTabs {
  const existing = localTabs.get(client);
  if (existing) return existing;
  const openings = new Map<TabId, LocalOpening>();
  const snapshot = client.getSnapshot();
  const { deploymentId } = snapshot;
  const userId = snapshot.user?.id;
  let connected = snapshot.connection === "connected";
  const unwatch = client.subscribe(() => {
    const next = client.getSnapshot();
    if (next.deploymentId !== deploymentId || next.user?.id !== userId) {
      for (const opening of openings.values()) opening.discard();
      return;
    }
    const online = next.connection === "connected";
    if (connected === online) return;
    connected = online;
    if (!online) return;
    for (const opening of openings.values()) {
      delete opening.lastSynced;
      syncOpening(client, opening);
    }
  });
  const unlisten = bridge.onEvent?.((event) => {
    if (event.type !== "local-tab" && event.type !== "local-tab-ended") return;
    const { tabId } = event;
    let opening = localOpening(client, tabId);
    const popup = !opening && event.type === "local-tab" && event.openerTabId;
    if (popup && event.type === "local-tab") {
      const opener = localOpening(client, popup);
      const parent = client.getSnapshot().tabs.get(popup);
      if (!opener || !parent || client.getSnapshot().tabs.get(tabId)) return;
      const url = PageOpenUrlSchema.safeParse(event.pendingUrl ?? event.url).data ?? "about:blank";
      opening = projectLocalPage(
        client,
        bridge,
        {
          runnerId: opener.input.runnerId,
          profileId: opener.input.profileId,
          tabId,
          openerTabId: popup,
          url,
          title: event.title || new URL(url).hostname || "New tab",
        },
        parent,
        event.sessionId,
      );
    }
    if (!opening || (opening.sessionId && event.sessionId !== opening.sessionId)) return;
    const { input } = opening;
    if (event.type === "local-tab-ended") {
      if (!opening.closing && keepPinnedTab(client, input.runnerId, tabId)) opening.dispose();
      else closeLocalTab(client, tabId);
      return;
    }
    const url = event.navigationError?.failedUrl ?? event.url;
    const committed =
      url && url !== "about:blank" && !url.startsWith("chrome-error:") ? url : input.url;
    client.patchLocalTab(tabId, {
      title: event.title || input.title,
      url: committed,
      loading: event.loading,
      pendingUrl: event.pendingUrl,
      navigationError: event.navigationError,
      residency:
        event.navigationError?.kind === "crashed"
          ? "crashed"
          : opening.sessionId
            ? "live"
            : "starting",
      security: deriveBrowserSecurityState(event.pendingUrl ?? committed, event.navigationError),
      ...(event.history !== undefined ? { history: event.history ?? undefined } : {}),
    });
    if (
      !event.loading &&
      !event.pendingUrl &&
      !event.navigationError &&
      /^https?:\/\//u.test(committed)
    ) {
      if (opening.settledUrl !== committed) {
        opening.documentRevision = (opening.documentRevision ?? 0) + 1;
        forgetLocalTabPreview(client, tabId);
      }
      opening.settledUrl = committed;
    } else {
      opening.documentRevision = (opening.documentRevision ?? 0) + 1;
      forgetLocalTabPreview(client, tabId);
      delete opening.settledUrl;
      delete opening.previewPending;
      clearTimeout(opening.previewTimer);
      delete opening.previewTimer;
    }
    if (opening.sessionId && (popup || !event.loading)) syncOpening(client, opening);
    if (popup && !event.background) popupFollowers.get(client)?.(popup, tabId);
  });
  const state = {
    bridge,
    openings,
    sync: localSyncQueue(client),
    dispose() {
      unwatch();
      unlisten?.();
      localTabs.delete(client);
    },
  };
  localTabs.set(client, state);
  return state;
}

/** Project synchronously, then let the Host bind that exact ID. A lost reply
 * can only ever register the same tab, never open a second page. */
export function beginLocalPage(
  client: HostClient,
  target: TabTarget,
  here: string | null,
): TabId | null {
  const bridge = desktopBridge()?.browserPresentation;
  if (!here || target.kind !== "page" || !bridge) return null;
  const snapshot = client.getSnapshot();
  const deployment = DeploymentIdSchema.safeParse(snapshot.deploymentId);
  if (!deployment.success || !snapshot.user) return null;
  // The desktop names this Mac by its Runner, which is not its device id.
  const machine = snapshot.machines.find(
    (candidate) => candidate.id === here || machineSelfRunnerId(candidate) === here,
  );
  const runnerId = machine && machineSelfRunnerId(machine);
  if (!machine || !runnerId) return null;
  const runtime = localDesktopRuntimeFor(deployment.data, runnerId);
  if (!runtime.available) return null;
  return workspaceBrowsers(client)
    .forTarget(target)
    .openLocal(
      target,
      {
        platform: "desktop",
        computerId: machine.id,
        runnerId,
        localProfileIds: runtime.profileIds,
      },
      (profile) => {
        const tabId = createLocalTabId();
        const input: TabRegisterLocalInput = {
          runnerId,
          tabId,
          profileId: "profileId" in target ? target.profileId : null,
          url: target.url,
          title: new URL(target.url).hostname || "New tab",
        };
        const opening = projectLocalPage(client, bridge, input, {
          profile: profile ? { profileId: profile.id, name: profile.name } : null,
          computer: { computerId: machine.id, name: machine.name },
        });
        const start = () => {
          if (bridge.update) {
            opening.ready = bridge
              .update({
                localPage: {
                  type: "open",
                  deploymentId: deployment.data,
                  runnerId,
                  profileId: input.profileId,
                  tabId,
                  url: target.url,
                },
              })
              .then(({ sessionId }) => {
                if (!sessionId) throw new Error("No local browser session.");
                opening.sessionId = sessionId;
                if (!localOpening(client, tabId)) {
                  void bridge
                    .update({ localPage: { type: "discard", tabId, sessionId } })
                    .catch(() => undefined);
                  return;
                }
                client.patchLocalTab(tabId, {
                  residency: "live",
                  updatedAt: new Date().toISOString(),
                });
              })
              .catch((error: unknown) => {
                if (!localOpening(client, tabId)) return;
                opening.failed = true;
                client.patchLocalTab(tabId, { loading: false, pendingUrl: null, progress: null });
                throw error;
              });
            void opening.ready.catch(() => undefined);
          }
          if (client.getSnapshot().connection === "connected")
            void registerOpening(client, tabId)?.catch(() => undefined);
        };
        opening.retryOpen = () => {
          if (!opening.failed || !localOpening(client, tabId)) return;
          delete opening.failed;
          client.patchLocalTab(tabId, { loading: true, pendingUrl: opening.nextUrl ?? input.url });
          start();
        };
        start();
        return tabId;
      },
    );
}

// The renderer already exists for a popup. It needs the same local lifetime
// and Host registration as a direct open, without issuing another native open.
function projectLocalPage(
  client: HostClient,
  bridge: DesktopBrowserPresentationBridge,
  input: TabRegisterLocalInput,
  placement: {
    profile?: { profileId: string; name: string } | null | undefined;
    computer: { computerId: string; name: string };
  },
  sessionId?: BrowserSessionId,
) {
  const { tabId } = input;
  const now = new Date().toISOString();
  const snapshot = client.getSnapshot();
  // The runtime publishes progress once bound. Keep temporary loading
  // fields out of Host metadata, which outlives this opening.
  const tab = TabSchema.parse({
    tabId,
    kind: "page",
    title: input.title,
    url: input.url,
    profile: placement.profile,
    computer: placement.computer,
    groupId: null,
    state: "open",
    openedBy: "person",
    usedBy: [],
    createdAt: now,
    updatedAt: now,
    loading: true,
    pendingUrl: input.url,
    progress: typeof bridge.update === "function" ? null : 0.15,
    residency: sessionId ? "live" : "starting",
    security: deriveBrowserSecurityState(input.url),
  });
  const state = observeLocalTabs(client, bridge);
  const { openings } = state;
  const dispose = () => {
    if (!openings.delete(tabId)) return;
    clearTimeout(opening.retry);
    clearTimeout(opening.previewTimer);
    delete opening.previewTimer;
    unsubscribe();
    if (!openings.size) state.dispose();
  };
  const opening: LocalOpening = {
    input,
    deploymentId: snapshot.deploymentId,
    userId: snapshot.user?.id ?? null,
    ...(sessionId ? { sessionId, ready: Promise.resolve() } : {}),
    dispose,
    discard() {
      dispose();
      if (opening.sessionId && !opening.closed)
        void bridge
          .update({ localPage: { type: "discard", tabId, sessionId: opening.sessionId } })
          .catch(() => undefined);
    },
  };
  const unsubscribe = snapshot.tabs.subscribeTab(tabId, () => {
    if (!snapshot.tabs.get(tabId)) opening.discard();
  });
  openings.set(tabId, opening);
  client.upsertLocalTab(tab, { afterTabId: input.openerTabId ?? undefined });
  return opening;
}

export function localOpening(client: HostClient, tabId: TabId) {
  const opening = localTabs.get(client)?.openings.get(tabId);
  if (!opening) return;
  const snapshot = client.getSnapshot();
  if (
    snapshot.deploymentId !== opening.deploymentId ||
    (snapshot.user?.id ?? null) !== opening.userId ||
    !snapshot.tabs.get(tabId)
  )
    return;
  return opening;
}

function descriptor(client: HostClient, opening: LocalOpening) {
  const row = client.getSnapshot().tabs.get(opening.input.tabId);
  if (!row || !opening.sessionId) return opening.input;
  return {
    ...opening.input,
    url: PageOpenUrlSchema.safeParse(row.url).data ?? opening.input.url,
    title: row.title,
    pendingUrl: row.pendingUrl,
    navigationError: row.navigationError,
    residency: row.residency,
  };
}

function syncFingerprint(entry: ReturnType<typeof descriptor>): string {
  const err = "navigationError" in entry ? entry.navigationError : undefined;
  return JSON.stringify([
    entry.url,
    entry.title,
    "pendingUrl" in entry ? (entry.pendingUrl ?? null) : null,
    "residency" in entry ? (entry.residency ?? null) : null,
    err ? [err.kind, err.code, err.failedUrl, err.detail ?? null] : null,
  ]);
}

export function registerOpening(client: HostClient, tabId: TabId) {
  const opening = localOpening(client, tabId);
  if (!opening) return;
  let sentFingerprint: string | undefined;
  const register = () => {
    if (!localOpening(client, tabId) || client.getSnapshot().connection !== "connected")
      throw new Error("This local tab is offline.");
    const next = descriptor(client, opening);
    sentFingerprint = syncFingerprint(next);
    return client.registerLocalTab(next);
  };
  return (opening.registration ??= (opening.ready ? opening.ready.then(register) : register()).then(
    (result) => {
      if (result.closeTabIds.includes(tabId) || !localOpening(client, tabId)) {
        opening.dispose();
        throw new Error("The tab has closed.");
      }
      if (sentFingerprint !== undefined) opening.lastSynced = sentFingerprint;
    },
    (error: unknown) => {
      delete opening.registration;
      delete opening.lastSynced;
      if (opening.sessionId) retrySync(client, opening);
      throw error;
    },
  ));
}

function retrySync(client: HostClient, opening: LocalOpening) {
  if (!localOpening(client, opening.input.tabId) || client.getSnapshot().connection !== "connected")
    return;
  clearTimeout(opening.retry);
  opening.retry = setTimeout(() => syncOpening(client, opening), 3000);
}

// Read descriptors at flush time so every reconnect and navigation burst sends
// only the newest state. Serialize the batches, including across the wire limit.
function localSyncQueue(client: HostClient) {
  const queued = new Map<LocalOpening, PromiseWithResolvers<void>>();
  let scheduled = false;
  const schedule = () => {
    if (scheduled || !queued.size) return;
    scheduled = true;
    setTimeout(() => void flush(), 75);
  };
  const flush = async () => {
    const groups = Map.groupBy(queued, ([opening]) => opening.input.runnerId);
    queued.clear();
    for (const [runnerId, group] of groups) {
      for (let offset = 0; offset < group.length; offset += tabsMaxPerMutation) {
        const batch = group.slice(offset, offset + tabsMaxPerMutation);
        try {
          if (client.getSnapshot().connection !== "connected")
            throw new Error("This local tab is offline.");
          const updates = batch.flatMap(([opening]) => {
            const { tabId } = opening.input;
            // A bound session publishes its own title and address through BrowserService.
            if (
              !localOpening(client, tabId) ||
              workspaceBrowsers(client).forTab(tabId).tabViewer(tabId)?.kind === "page"
            )
              return [];
            const next = descriptor(client, opening);
            const fingerprint = syncFingerprint(next);
            if (opening.lastSynced === fingerprint) return [];
            const { runnerId: _runner, ...tab } = next;
            return [{ opening, tab, fingerprint }];
          });
          if (updates.length) {
            await client.syncLocalTabs({ runnerId, tabs: updates.map(({ tab }) => tab) });
            for (const { opening, fingerprint } of updates) opening.lastSynced = fingerprint;
          }
          for (const [opening, done] of batch) {
            if (localOpening(client, opening.input.tabId)) done.resolve();
            else done.reject(new Error("The tab has closed."));
          }
        } catch (error) {
          for (const [, done] of batch) done.reject(error);
        }
      }
    }
    scheduled = false;
    schedule();
  };
  return (opening: LocalOpening) => {
    const done = Promise.withResolvers<void>();
    queued.set(opening, done);
    schedule();
    return done.promise;
  };
}

function syncOpening(client: HostClient, opening: LocalOpening) {
  const state = localTabs.get(client);
  const { tabId } = opening.input;
  if (!state || client.getSnapshot().connection !== "connected" || !localOpening(client, tabId))
    return;
  if (opening.syncing) {
    opening.dirty = true;
    return;
  }
  clearTimeout(opening.retry);
  // Activation and close must both observe an offline tab's first registration.
  const synced = Promise.resolve(opening.registration ?? opening.ready).then(() =>
    state.sync(opening),
  );
  opening.registration ??= synced;
  opening.syncing = synced;
  void synced
    .then(() => {
      if (opening.settledUrl && !opening.closed) scheduleLocalDesktopPreview(client, opening, 400);
    })
    .catch(() => {
      if (opening.registration === synced) delete opening.registration;
      delete opening.lastSynced;
      if (opening.sessionId) retrySync(client, opening);
    })
    .finally(() => {
      delete opening.syncing;
      if (opening.dirty) {
        delete opening.dirty;
        syncOpening(client, opening);
      }
    });
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function currentPreviewableDesktopRow(client: HostClient, opening: LocalOpening) {
  const { tabId, profileId } = opening.input;
  const settledUrl = opening.settledUrl;
  if (
    !profileId ||
    opening.closed ||
    !opening.sessionId ||
    !settledUrl ||
    localOpening(client, tabId) !== opening ||
    client.tabViewer(tabId)?.kind === "page"
  )
    return null;
  const snapshot = client.getSnapshot();
  if (
    snapshot.connection !== "connected" ||
    snapshot.session !== "authenticated" ||
    snapshot.deploymentId !== opening.deploymentId ||
    (snapshot.user?.id ?? null) !== opening.userId
  )
    return null;
  const row = snapshot.tabs.get(tabId);
  if (
    row?.kind !== "page" ||
    row.state === "unavailable" ||
    row.unavailableCode ||
    row.loading ||
    row.pendingUrl ||
    row.navigationError ||
    row.profile?.profileId !== profileId ||
    row.url !== settledUrl
  )
    return null;
  return { row, sessionId: opening.sessionId, tabId, url: settledUrl };
}

function scheduleLocalDesktopPreview(
  client: HostClient,
  opening: LocalOpening,
  delayMs: number,
  force = false,
): void {
  const state = localTabs.get(client);
  if (
    !state ||
    !opening.input.profileId ||
    typeof state.bridge.update !== "function" ||
    typeof client.uploadTabPreview !== "function"
  )
    return;
  if (opening.previewInFlight) {
    const existing = opening.previewPending;
    opening.previewPending = {
      delayMs: existing ? Math.min(existing.delayMs, delayMs) : delayMs,
      force: Boolean(existing?.force || force),
    };
    return;
  }
  clearTimeout(opening.previewTimer);
  delete opening.previewTimer;
  const run = async () => {
    delete opening.previewTimer;
    const ready = currentPreviewableDesktopRow(client, opening);
    if (!ready) return;
    const capturedUrl = ready.url;
    const capturedSessionId = ready.sessionId;
    const capturedGeneration = ready.row.generation;
    const capturedRevision = opening.documentRevision ?? 0;
    const now = Date.now();
    const minIntervalMs = force ? 500 : 3_000;
    if (
      opening.previewInFlight ||
      (opening.lastPreviewUrl === capturedUrl &&
        opening.lastPreviewRevision === capturedRevision &&
        opening.lastPreviewAt !== undefined &&
        now - opening.lastPreviewAt < minIntervalMs)
    )
      return;
    const stillCurrent = () => {
      const latest = currentPreviewableDesktopRow(client, opening);
      return (
        latest !== null &&
        latest.url === capturedUrl &&
        latest.sessionId === capturedSessionId &&
        latest.row.generation === capturedGeneration &&
        (opening.documentRevision ?? 0) === capturedRevision
      );
    };
    opening.previewInFlight = true;
    try {
      const response = await state.bridge.update!({
        localPage: {
          type: "capturePreview",
          sessionId: capturedSessionId,
          tabId: ready.tabId,
          url: capturedUrl,
        },
      });
      const preview = response?.preview ?? null;
      if (!preview || preview.url !== capturedUrl || !stillCurrent()) return;
      let origin: string | null = null;
      try {
        origin = new URL(capturedUrl).origin;
      } catch {
        return;
      }
      opening.lastPreviewUrl = capturedUrl;
      opening.lastPreviewRevision = capturedRevision;
      opening.lastPreviewAt = Date.now();
      const bytes = decodeBase64Bytes(preview.base64);
      const localCacheKey = rememberLocalTabPreview(client, ready.tabId, {
        uri: `data:image/jpeg;base64,${preview.base64}`,
        width: preview.width,
        height: preview.height,
        origin,
        url: capturedUrl,
        ...(capturedGeneration === undefined ? {} : { generation: capturedGeneration }),
        documentKey: `${capturedSessionId}:${capturedRevision}`,
      });
      if (!localCacheKey) return;
      let uploaded: Awaited<ReturnType<NonNullable<HostClient["uploadTabPreview"]>>> | null = null;
      try {
        uploaded =
          (await client.uploadTabPreview?.(ready.tabId, bytes, "image/jpeg", {
            ...(capturedGeneration === undefined ? {} : { generation: capturedGeneration }),
            url: capturedUrl,
          })) ?? null;
      } finally {
        if (uploaded && stillCurrent()) {
          bindLocalTabPreviewRef(client, ready.tabId, uploaded, localCacheKey);
        } else {
          releaseLocalTabPreviewUpload(client, ready.tabId, localCacheKey, uploaded?.ref ?? null);
        }
      }
    } catch {
      // Best-effort thumbnail upload; never disrupts local browsing.
    } finally {
      opening.previewInFlight = false;
      const next = opening.previewPending;
      delete opening.previewPending;
      if (next && !opening.closed && opening.settledUrl) {
        scheduleLocalDesktopPreview(client, opening, next.delayMs, next.force);
      }
    }
  };
  if (delayMs <= 0) {
    void run();
    return;
  }
  opening.previewTimer = setTimeout(() => void run(), delayMs);
}

/** Captures a fresh preview before leaving a live local Desktop tab. */
export function captureLocalDesktopPreview(client: HostClient, tabId: TabId): void {
  const opening = localOpening(client, tabId);
  if (!opening || !opening.settledUrl) return;
  scheduleLocalDesktopPreview(client, opening, 0, true);
}

export function closeLocalTab(client: HostClient, tabId: TabId) {
  const opening = localOpening(client, tabId);
  if (!opening || opening.closed) return;
  opening.closed = true;
  opening.dispose();
  // Of the page closed here: sent late, it says nothing of one opened again elsewhere since.
  const closed = { tabId, generation: client.getSnapshot().tabs.get(tabId)?.generation ?? 1 };
  client.markLocalClosed(tabId);
  // A close must be ordered after an outstanding registration, even if its
  // answer is lost. A tombstone contains no Guest history or address.
  void Promise.allSettled([opening.registration, opening.syncing]).then(() => {
    reconcileClose(client, opening, () =>
      client.syncLocalTabs({
        runnerId: opening.input.runnerId,
        tabs: [],
        closedTabs: [closed],
      }),
    );
  });
}

export function reconcileClose(
  client: HostClient,
  scope: PlaceMemoryScope,
  send: () => Promise<unknown>,
) {
  let pending = false;
  let disposed = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => {
    disposed = true;
    clearTimeout(timer);
    unsubscribe();
  };
  const flush = () => {
    const snapshot = client.getSnapshot();
    if (snapshot.deploymentId !== scope.deploymentId || snapshot.user?.id !== scope.userId)
      return dispose();
    if (disposed || pending || snapshot.connection !== "connected") return;
    pending = true;
    void send().then(dispose, (error: unknown) => {
      if (disposed) return;
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      const status = error && typeof error === "object" && "status" in error ? error.status : null;
      if (
        code === "not_found" ||
        code === "forbidden" ||
        (typeof status === "number" && status >= 400 && status < 500) ||
        retries >= 5
      )
        return dispose();
      timer = setTimeout(
        () => {
          pending = false;
          flush();
        },
        1000 * 2 ** retries++,
      );
    });
  };
  const unsubscribe = client.subscribe(flush);
  flush();
}

export function finishLocalOpening(client: HostClient, tabId: TabId) {
  const opening = localOpening(client, tabId);
  if (!opening) return;
  if (!opening.ready) {
    opening.dispose();
    return opening.nextUrl;
  }
  const url = opening.nextUrl;
  delete opening.nextUrl;
  return url;
}
