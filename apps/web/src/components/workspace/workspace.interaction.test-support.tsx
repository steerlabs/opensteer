import type { HostApiCommandInput } from "@opensteer/protocol";
import "fake-indexeddb/auto";
import { act, Fragment, StrictMode, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  MemoryRouter,
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
  type Navigator,
} from "react-router";
import { afterEach, beforeAll, vi } from "vitest";
import { MockHostClient, type MockHostClientOptions } from "@opensteer/client/mock";
import {
  disposeMessageOutbox,
  type HostClient,
  placeList,
  type PlaceItem,
} from "@opensteer/client/host";
import { mutateBrowserMessageRecord } from "../../host/message-outbox-records.js";
import { initializeBrowserMessageOutbox } from "../../host/message-outbox.js";
import { registerMediaPictureSource, type MediaPictureSource } from "../browser/browser-picture.js";
import { mockPictureSource } from "../browser/mock-picture-source.js";

import { AppRoutes } from "../../app-routes.js";
import type { AppShell } from "../app-shell.js";
import { PopUpProvider } from "../pop-up.js";
import { composerField, rewrite } from "../composer-editor.test-support.js";
import { loadTheRest } from "../later.js";

// What these tests are about comes after the first download.
beforeAll(loadTheRest);

/**
 * The workspace contract over the moving mock world: each selection action
 * changes exactly its axis with one history entry; Host events never
 * navigate; the middle and the conversation stay mounted; focus never drops
 * to the body; the draft's places follow, freeze and stick.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let client: MockHostClient;
let sessionClient: HostClient | null = null;
const messageRecords = new Map<string, string>();
interface Step {
  readonly type: string;
  readonly path: string;
  readonly search: string;
  readonly hash?: string;
}
let history: Step[] = [];
let historyState: unknown = null;
let historyKey = "";
/** The router's own navigate, for Back and Forward as a person's browser does them. */
let goTo: ReturnType<typeof useNavigate> | null = null;
/** The router's history itself, for entries a page writes without the router. */
let routerHistory: Navigator | null = null;
/** The window's width as media queries read it, changeable mid-test like a resize. */
const viewport = { queries: new Set<EventTarget>(), width: 1440 };
async function resize(width: number) {
  viewport.width = width;
  await act(async () => {
    // The queries that exist when the window changes; a listener may make new ones.
    for (const query of Array.from(viewport.queries)) query.dispatchEvent(new Event("change"));
  });
  await settle();
}

// Prime React and the shell outside an individual case's deadline. Each shard
// still executes the real mount and disposes all fixture state before its cases.
beforeAll(async () => {
  try {
    await mount("/");
  } finally {
    cleanupWorkspace();
  }
});

afterEach(cleanupWorkspace);

/**
 * Which test owns the page. A test that timed out keeps running in the
 * background; its next wait here never returns, so it cannot drive the page
 * the next test mounted into the same shared client and root.
 */
let generation = 0;
async function stillCurrent(started: number): Promise<void> {
  if (started !== generation) await new Promise<never>(() => undefined);
}

function cleanupWorkspace() {
  generation += 1;
  act(() => root?.unmount());
  root = null;
  sessionClient?.dispose();
  sessionClient = null;
  client?.dispose();
  messageRecords.clear();
  history = [];
  goTo = null;
  routerHistory = null;
  viewport.queries.clear();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

function History() {
  const location = useLocation();
  historyState = location.state;
  historyKey = location.key;
  const type = useNavigationType();
  goTo = useNavigate();
  routerHistory = useContext(UNSAFE_NavigationContext).navigator;
  const last = history.at(-1);
  if (
    !last ||
    last.path !== location.pathname ||
    last.search !== location.search ||
    (last.hash ?? "") !== location.hash
  )
    history.push({
      path: location.pathname,
      search: location.search,
      ...(location.hash ? { hash: location.hash } : {}),
      type,
    });
  return null;
}

type Entry =
  string | { readonly pathname: string; readonly search?: string; readonly state?: unknown };

export function hostedDeploymentAccess(deploymentId: string) {
  return {
    // As main's snapshot always carries them: signed in, this Mac's Opensteer in the account.
    account: { available: true, status: "signed-in" },
    personalAccountLink: { status: "linked" },
    deployments: [],
    selectedDeploymentId: deploymentId,
    personalSetup: {
      deploymentId,
      environmentId: "env_00000000-0000-4000-8000-000000000001",
      components: { runner: { state: "ready" } },
      state: "ready",
    },
  } as unknown as NonNullable<Parameters<typeof AppShell>[0]["deploymentAccess"]>;
}

async function mount(
  path: Entry | ((client: MockHostClient) => Entry),
  options: {
    hostClient?: (source: MockHostClient) => HostClient;
    strict?: boolean;
    width?: number;
    /** A touch screen, where focusing a field brings up an on-screen keyboard. */
    touch?: boolean;
    now?: () => Date;
    /** The mock Host's pace, for a scripted run that must still be working when acted on. */
    latencyMs?: number;
    /** What else the mock Host starts with: plugins, say. */
    mock?: Omit<MockHostClientOptions, "latencyMs" | "now">;
    /** The Host the last mount drew, as a page reload finds it. */
    sameHost?: boolean;
    /** What draws browser pictures; by default the mock Home's, as the app's mock mode does. */
    pictures?: (mock: MockHostClient) => MediaPictureSource;
    shell?: Partial<
      Pick<
        Parameters<typeof AppShell>[0],
        "deploymentAccess" | "desktopBridge" | "desktopDeployment"
      >
    >;
  } = {},
) {
  stubLayout(options.width ?? 1440, options.touch);
  if (!options.sameHost) {
    client = new MockHostClient({
      ...options.mock,
      latencyMs: options.latencyMs ?? 0,
      ...(options.now ? { now: options.now } : {}),
    });
    await client.load();
  }
  const entry = typeof path === "function" ? path(client) : path;
  if (options.sameHost) disposeMessageOutbox(sessionClient ?? client);
  sessionClient = options.hostClient?.(client) ?? null;
  if (sessionClient) await sessionClient.load();
  initializeBrowserMessageOutbox(sessionClient ?? client, {
    read: async (key) => messageRecords.get(key) ?? null,
    write: async (key, value) => void messageRecords.set(key, value),
    remove: async (key) => void messageRecords.delete(key),
    // In one line with the drafts' own writes, as the browser's one database keeps them.
    mutate: async (key, change, consumedDraft) => {
      await mutateBrowserMessageRecord(
        key,
        () => {
          const next = change(messageRecords.get(key) ?? null);
          if (next === null) messageRecords.delete(key);
          else messageRecords.set(key, next);
          return next;
        },
        consumedDraft,
      );
    },
  });
  // As the app does in mock mode: the mock Home's pictures take the media viewer's path.
  registerMediaPictureSource(
    sessionClient ?? client,
    options.pictures?.(client) ?? mockPictureSource(client),
  );
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const Wrapper = options.strict ? StrictMode : Fragment;
  act(() =>
    root?.render(
      <Wrapper>
        <PopUpProvider>
          <MemoryRouter initialEntries={[entry]}>
            <History />
            <AppRoutes hostClient={sessionClient ?? client} {...options.shell} />
          </MemoryRouter>
        </PopUpProvider>
      </Wrapper>,
    ),
  );
  await settle();
  // A direct link to a Settings page may have started a section import on mount.
  if ((typeof entry === "string" ? entry : entry.pathname).startsWith("/settings/")) {
    await act(async () => vi.dynamicImportSettled());
  }
  return node;
}

/** Observers that never fire and media queries that answer to `viewport.width`. */
function stubLayout(width: number, touch = false) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  viewport.width = width;
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const max = /max-width:\s*(\d+)px/u.exec(query);
    const media = Object.assign(new EventTarget(), {
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
    });
    Object.defineProperty(media, "matches", {
      get: () =>
        max ? viewport.width <= Number(max[1]) : touch && query.includes("(pointer: coarse)"),
    });
    viewport.queries.add(media);
    return media as unknown as MediaQueryList;
  });
}

async function settle(ms = 30) {
  const started = generation;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  await stillCurrent(started);
}

/**
 * Waits until `check` passes, with React's pending work flushed before each try. A test waits for
 * what it is about, never a fixed time; a miss names what never happened. The deadline sits well
 * inside the 5 s test timeout.
 */
async function until<T>(never: string, check: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(
    async () => {
      await act(async () => {});
      try {
        return await check();
      } catch (error) {
        throw new Error(`${never}: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
    },
    { timeout: 2_000, interval: 5 },
  );
}

/**
 * Lets work that uses no timer run to its end: every microtask queued before a macrotask runs
 * ahead of it. Only for proving something did not happen, after the one answer that could have
 * made it happen and whose handling is a promise chain with no timer.
 */
async function microtasksDrained() {
  await act(() => new Promise<void>((resolve) => setImmediate(resolve)));
}

function element<T extends Element>(selector: string, scope: ParentNode = document): T {
  const match = scope.querySelector<T>(selector);
  if (!match) throw new Error(`Missing ${selector}`);
  return match;
}

async function click(target: Element) {
  const started = generation;
  await act(async () => {
    (target as HTMLElement).click();
  });
  await stillCurrent(started);
  await settle();
}

function placeParams(search: string): string {
  const params = new URLSearchParams(search);
  return ["panel", "tab"].map((name) => `${name}=${params.get(name) ?? ""}`).join("&");
}

/** A page tab whose browser is running now, so it shows without waking. */
function isMockPage(item: PlaceItem): boolean {
  return item.kind === "page" && item.tab.state === "open";
}

function pageTab(source: MockHostClient = client) {
  const place = placeList(source.getSnapshot()).find(
    (item) => isMockPage(item) && item.occupants.length > 0,
  );
  if (!place) throw new Error("Missing page tab");
  return place;
}

function tabSearch(place: Pick<PlaceItem, "key">) {
  return `?panel=browser&tab=${place.key}`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settled) => {
    resolve = settled;
  });
  return { promise, resolve };
}

/** Replaces what a field holds: a textarea's value, or a composer's words. */
async function write(field: HTMLElement | { readonly element: HTMLElement }, text: string) {
  const target = "element" in field ? field.element : field;
  await act(async () => {
    if (target instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        target,
        text,
      );
      target.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    rewrite(target.closest(".composer-editor__field") ?? composerField(target), text);
  });
}

async function typeInto(field: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(target: Element) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
    );
  });
  await settle();
}

/** New tab's section under the name `name`: Pinned, Recent, or Apps and devices. */
function startShelf(name: string): HTMLElement {
  const heading = [...document.querySelectorAll<HTMLElement>(".start-shelf__heading")].find(
    (candidate) => candidate.textContent === name,
  );
  if (!heading) throw new Error(`New tab has no ${name} section`);
  return heading.closest<HTMLElement>("section")!;
}

/** New tab's places in order, each as a screen reader hears it: its name, then how many or why. */
function startPlaces(): string[] {
  return [...document.querySelectorAll<HTMLElement>(".start-place")].map((tab) =>
    tab.getAttribute("aria-label")!,
  );
}

/** Chooses New tab's place named `name` (Your apps, a computer, Phones) and gives what it holds. */
async function startPlace(name: string): Promise<HTMLElement> {
  const tab = await until(`New tab never listed ${name}`, () => {
    const found = [...document.querySelectorAll<HTMLButtonElement>(".start-place")].find((each) =>
      each.getAttribute("aria-label")!.startsWith(`${name}, `),
    );
    if (!found) throw new Error(`No ${name} among ${startPlaces().join(" | ")}`);
    return found;
  });
  if (tab.getAttribute("aria-selected") !== "true") await click(tab);
  const panel = document.getElementById(tab.getAttribute("aria-controls")!);
  if (!panel) throw new Error(`${name} shows nothing`);
  return panel;
}

/**
 * A New tab tile whose name starts with `label`: in the place named `place` once it is chosen, or
 * else anywhere on the page (Pinned, Recent, the place already chosen).
 */
async function startTile(label: string, place?: string): Promise<HTMLButtonElement> {
  const scope = place === undefined ? document : await startPlace(place);
  return until(`New tab never showed ${label}`, () => {
    const found = scope.querySelector<HTMLButtonElement>(`.start-tile[aria-label^='${label}']`);
    if (!found) throw new Error(`No ${label} tile`);
    return found;
  });
}

function firstTaskId() {
  const row = document.querySelector<HTMLElement>(".side-task[data-thread-id]");
  if (!row?.dataset.threadId) throw new Error("Missing task row");
  return row.dataset.threadId;
}

export {
  root,
  client,
  sessionClient,
  history,
  historyState,
  historyKey,
  goTo,
  resize,
  type Entry,
  mount,
  stubLayout,
  settle,
  until,
  microtasksDrained,
  element,
  click,
  placeParams,
  isMockPage,
  pageTab,
  tabSearch,
  deferred,
  write,
  typeInto,
  pressEnter,
  startShelf,
  startPlaces,
  startPlace,
  startTile,
  firstTaskId,
};

/**
 * An address pushed the way the desktop's menu bar opens a task, `history.pushState(null, …)`:
 * without the router's state, the router names that entry "default", as it names a window's
 * first entry.
 */
export async function pushWithoutRouterState(pathname: string): Promise<void> {
  const entry: Location = { pathname, search: "", hash: "", state: null, key: "default" };
  if (!routerHistory) throw new Error("Nothing is mounted");
  const target = routerHistory;
  await act(async () => target.push(entry, null));
  await settle();
}

/** The new tasks this page asks the Home to start from here on, each answered by `answer` if given. */
export function watchStarts(answer?: () => Promise<never>) {
  const started =
    vi.fn<(command: Extract<HostApiCommandInput, { type: "thread.start" }>) => void>();
  const dispatch = client.dispatch.bind(client);
  vi.spyOn(client, "dispatch").mockImplementation(((
    ...args: Parameters<typeof client.dispatch>
  ) => {
    if (args[0].type !== "thread.start") return dispatch(...args);
    started(args[0]);
    return answer ? answer() : dispatch(...args);
  }) as typeof client.dispatch);
  return started;
}

/** The outbox records this page has saved, as stored: a reload reads exactly these. */
export function storedMessageRecords(): readonly string[] {
  return [...messageRecords.values()];
}

/** Another window settled everything this page had saved to send. */
export function forgetMessageRecords(): void {
  messageRecords.clear();
}

export function setRoot(value: Root | null) {
  root = value;
}
export function resetHistory() {
  history = [];
}
export function setClient(value: MockHostClient) {
  client = value;
}
