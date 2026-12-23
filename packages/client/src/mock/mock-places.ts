import { mockDeviceMachine } from "./mock-device-machine.js";
import { mockAgentPhoneRunnerId } from "./mock-integration-fixtures.js";
import type {
  MockBrowserSource as HostSnapshot,
  MockBrowserSession as BrowserSessionSummary,
} from "./mock-browser-source.js";
import type { PersonalTabLineage } from "../host/client.js";
import type { MockBrowserCatalog } from "./mock-browser-source.js";
import type { BrowserViewerSurface } from "@opensteer/protocol/browser-tabs";
import {
  BrowserProfileIdSchema,
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  RunIdSchema,
  ThreadIdSchema,
  nextMarkColor,
  type Tab,
  type ThreadId,
  type WorkOwner,
} from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import {
  BrowserContextCandidateSchema,
  BrowserHistoryUrlSchema,
  BrowserProfileSchema,
  BrowserSessionTabOpenCommandSchema,
  BrowserTabCloseResultSchema,
  BrowserTabIconInputSchema,
  BrowserTabIconResultSchema,
  BrowserTabStillInputSchema,
  BrowserTabStillResultSchema,
  type BrowserTabStillResult,
  BrowserTabOpenCommandSchema,
  BrowserTabOpenResultSchema,
  ComputerUseSessionSummarySchema,
  HostedBrowserSessionSchema,
  TabPlaceActivitySchema,
  PlaceIdentitySchema,
  computerAppIdentityKey,
  type PlaceIdentity,
  browserHistoryMaxEntries,
  browserHistoryRetentionMs,
  createBrowserSessionId,
  previousReleaseEligibility,
  type BrowserHistory,
  type BrowserTabOpenCommand,
  type BrowserTabOpenResult,
  type PlaceOccupant,
} from "@opensteer/protocol";
import type { BrowserWatchState } from "../host/browser-watch.js";
import { mockWindowId } from "./mock-computer-views.js";
import type { BrowserCommand, BrowserPictureGeometry } from "../host/client.js";
import { HostClientRequestError } from "../host/client.js";
import { PlaceActivityStore } from "../host/place-activity.js";
import { mockPlaceList as placeList } from "./mock-browser-source.js";
import { mockBrowserPageImage } from "./mock-browser-frames.js";
import { MockBrowserInput } from "./mock-browser-input.js";
import { MockSignInPage } from "./mock-sign-in-page.js";

/** The person's iPhone in the mock world: a device that holds browser profiles. */
export const mockIphoneRunnerId = "rnr_55555555-5555-4555-8555-555555555555";

const iconData =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAU0lEQVR42mNgoBW4WR7+//+HZ2AMYpOkEYaRDYBhojXjMgCnIeiK8BmA1RBsGtExTgOw2YzuArxewWUjIUw9Ayj2AsWBSJVopDghUSUpUyUzkQoAuzfTiPwBxfcAAAAASUVORK5CYII=";
const historyIconRef = "2640059609118b695c139804676372eca75c30d30e5906775902d13e44f5356c";
const emptyWatch: BrowserWatchState = { error: null, status: "unavailable" };
/** How long a mock page takes to load, long enough to see its tab's spinner. */
const mockPageLoadMs = 900;
/** The window each scripted task is working in, by app; every app has its own. */
const mockSessionWindows: Readonly<Record<string, string>> = {
  Keynote: "Q4 review",
  Notes: "Shopping list",
  Slack: "#launch",
};
/** Each fixture picture decoded once, not again for every picture. */
const decodedPages = new Map<string, Uint8Array<ArrayBuffer>>();
function decodedPageImage(title: string): Uint8Array<ArrayBuffer> {
  const base64 = mockBrowserPageImage(title);
  let bytes = decodedPages.get(base64);
  if (!bytes) {
    bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    decodedPages.set(base64, bytes);
  }
  return bytes;
}
/** The task a tab's occupant or a computer session works for; null for a connected agent. */
const taskOf = ({ owner }: { readonly owner: WorkOwner }): ThreadId | null =>
  owner.kind === "task" ? owner.threadId : null;
const sessionId = (index: number) =>
  `bsn_00000000-0000-4000-8000-${String(800 + index).padStart(12, "0")}`;
const sessionIdForBasicInput = sessionId(11);
/**
 * `busy` is the decisive world of the approved design: tabs over two
 * computers, two Work browsers and two separate Guest browsers. `stress`
 * adds one browser with 64 tabs, the bounded large case.
 */
export type MockPlacesWorld = "seeded" | "busy" | "stress";
export function seedMockPlaces(
  snapshot: HostSnapshot,
  now: Date,
  world: MockPlacesWorld = "seeded",
): HostSnapshot {
  const busy = world !== "seeded";
  const threads = snapshot.threads.filter((thread) => thread.listed && thread.purpose === "task");
  const first = threads.find((thread) => thread.status === "running") ?? threads[0];
  if (!first) return snapshot;
  const at = now.toISOString();
  const occupant = (id: string, acting = true): PlaceOccupant => {
    const thread = snapshot.threads.find((thread) => thread.id === id);
    const live = !thread || thread.status === "running" || thread.status === "waiting";
    return {
      owner: { kind: "task", threadId: ThreadIdSchema.parse(id) },
      holding: live,
      acting: acting && (!thread || thread.status === "running"),
      lastActiveAt: at,
    };
  };
  const sessions: BrowserSessionSummary[] = [];
  const browserUses: HostSnapshot["browserUses"][number][] = [];
  const add = (
    index: number,
    origin: BrowserSessionSummary["origin"],
    pages: readonly {
      title: string;
      site: string;
      occupants: PlaceOccupant[];
      openerIndex?: number;
    }[],
  ) => {
    const id = sessionId(index);
    const catalog: MockBrowserCatalog = {
      generation: 1,
      revision: 1,
      inventoryRevision: 1,
      tabs: pages.map((page, order) => ({
        id: BrowserSurfaceIdSchema.parse(`mock-tab-${index}-${order}`),
        title: page.title,
        site: page.site,
        order,
        iconRef: `icon-${index}-${order}`,
        openerId:
          page.openerIndex === undefined
            ? null
            : BrowserSurfaceIdSchema.parse(`mock-tab-${index}-${page.openerIndex}`),
        documentId: `mock-document-${index}-${order}-1`,
        availability: "ready",
        occupants: page.occupants,
      })),
    };
    browserUses.push(
      ...catalog.tabs.flatMap((tab) =>
        tab.occupants
          .filter((occupant) => occupant.acting)
          .flatMap((occupant) => {
            const threadId = taskOf(occupant);
            const run = snapshot.runQueue.find(
              (candidate) =>
                candidate.threadId === threadId &&
                (candidate.status === "running" || candidate.status === "waiting"),
            );
            return run && threadId
              ? [
                  {
                    sessionId: id,
                    threadId,
                    runId: run.id,
                    tabId: tab.id,
                    firstUsedAt: at,
                    lastUsedAt: at,
                    pageTitle: tab.title,
                    pageSite: tab.site,
                  },
                ]
              : [];
          }),
      ),
    );
    sessions.push({
      access: "read-write",
      acting: pages.some((page) => page.occupants.some((value) => value.acting)),
      attachedRunIds: [
        ...new Set(
          pages.flatMap((page) =>
            page.occupants
              .filter((occupant) => occupant.holding)
              .flatMap((occupant) =>
                snapshot.runQueue
                  .filter(
                    (run) =>
                      run.threadId === taskOf(occupant) &&
                      (run.status === "running" || run.status === "waiting"),
                  )
                  .map((run) => run.id),
              ),
          ),
        ),
      ],
      createdAt: new Date(now.getTime() - (20 - index) * 1000).toISOString(),
      dialog: null,
      error: null,
      id,
      origin,
      placement: {
        kind: "runner",
        runnerId: snapshot.machines[0]?.id ?? "rnr_11111111-1111-4111-8111-111111111111",
      },
      opener:
        origin === "trigger"
          ? { kind: "automation" }
          : index === 6
            ? { kind: "opensteer" }
            : origin === "person"
              ? { kind: "you" }
              : {
                  kind: "task",
                  threadId:
                    pages.flatMap((page) => page.occupants.map(taskOf)).find((id) => id !== null) ??
                    ThreadIdSchema.parse(first.id),
                },
      profileId:
        index === 0 || index === 1
          ? "bpr_00000000-0000-4000-8000-000000000001"
          : index === 2 || index === 6
            ? "bpr_00000000-0000-4000-8000-000000000002"
            : null,
      runtimeId: "mock-targeted-runtime",
      state: "ready",
      catalog: catalog,

      surfaces: catalog.tabs.map((tab, index) => ({
        active: index === 0,
        id: tab.id,
        title: tab.title,
        url: `${tab.site}/`,
        favicon: iconData,
      })),
      threadIds: [
        ...new Set(
          pages.flatMap((page) => page.occupants.flatMap((occupant) => taskOf(occupant) ?? [])),
        ),
      ],
      page: { title: pages[0]?.title ?? "New tab", url: pages[0]?.site ?? "about:blank" },
      viewerError: null,
      viewerState: "disconnected",
    });
  };
  add(0, "person", [
    { title: "Your reading list", site: "https://en.wikipedia.org", occupants: [] },
    { title: "Le Petit Jardin", site: "https://resy.com", occupants: [occupant(first.id)] },
    {
      title: "Confirm your reservation",
      site: "https://resy.com",
      occupants: [occupant(first.id, false)],
      openerIndex: 0,
    },
    ...(busy
      ? [
          { title: "Inbox (3) – Gmail", site: "https://mail.google.com", occupants: [] },
          { title: "Lisbon · Stays – Airbnb", site: "https://www.airbnb.com", occupants: [] },
          { title: "Nopa – Resy", site: "https://resy.com", occupants: [] },
        ]
      : []),
  ]);
  threads.slice(0, 4).forEach((thread, index) =>
    add(index + 1, "agent", [
      {
        title: ["Friday dinner", "storage documentation", "Launch brief", "Coffee shortlist"][
          index
        ]!,
        site: [
          "https://resy.com",
          "https://github.com",
          "https://docs.google.com",
          "https://maps.google.com",
        ][index]!,
        occupants: [occupant(thread.id, thread.status === "running")],
      },
      ...(busy && index < 2
        ? [
            {
              title: ["Nopa – OpenTable", "Q4 revenue model – Google Sheets"][index]!,
              site: ["https://www.opentable.com", "https://docs.google.com"][index]!,
              occupants: [occupant(thread.id, false)],
            },
          ]
        : []),
    ]),
  );
  const delegated = snapshot.threads.find((thread) => thread.title === "Book a table for Friday");
  if (delegated)
    add(13, "trigger", [
      {
        title: "Flight award alerts",
        site: "https://www.google.com",
        occupants: [occupant(delegated.id)],
      },
    ]);
  add(8, "person", [
    { title: "Q4 roadmap – Linear", site: "https://linear.app", occupants: [] },
    ...(busy
      ? [
          { title: "Pull requests · opensteer", site: "https://github.com", occupants: [] },
          { title: "Launch brief – Google Docs", site: "https://docs.google.com", occupants: [] },
          { title: "Q4 numbers – Notion", site: "https://www.notion.so", occupants: [] },
          { title: "Figma – Board deck", site: "https://www.figma.com", occupants: [] },
        ]
      : []),
  ]);
  sessions[sessions.length - 1] = {
    ...sessions[sessions.length - 1]!,
    profileId: "bpr_00000000-0000-4000-8000-000000000002",
    opener: { kind: "you" },
  };
  if (busy) {
    // A second Guest browser of the person's own, on the other computer.
    add(9, "person", [
      { title: "SFO → JFK · Google Flights", site: "https://www.google.com", occupants: [] },
      { title: "SFO to NYC – Kayak", site: "https://www.kayak.com", occupants: [] },
    ]);
    sessions[sessions.length - 1] = {
      ...sessions[sessions.length - 1]!,
      placement: { kind: "runner", runnerId: "rnr_88888888-8888-4888-8888-888888888888" },
    };
  }
  add(11, "person", [
    { title: "Running shoes – Allbirds", site: "https://www.allbirds.com", occupants: [] },
    ...(busy ? [{ title: "Cart – Target", site: "https://www.target.com", occupants: [] }] : []),
  ]);
  sessions[sessions.length - 1] = {
    ...sessions[sessions.length - 1]!,
    placement: { kind: "runner", runnerId: mockIphoneRunnerId },
    profileId: "bpr_00000000-0000-4000-8000-000000000003",
  };
  if (busy) {
    add(12, "person", [
      { title: "Lisbon itinerary – TripIt", site: "https://www.tripit.com", occupants: [] },
    ]);
    sessions[sessions.length - 1] = {
      ...sessions[sessions.length - 1]!,
      placement: { kind: "runner", runnerId: "rnr_44444444-4444-4444-8444-444444444444" },
      profileId: "bpr_00000000-0000-4000-8000-000000000005",
      state: "failed",
    };
  }
  if (world === "stress")
    add(
      10,
      "agent",
      Array.from({ length: 64 }, (_, order) => ({
        title: `Supplier ${order + 1} – Quote comparison`,
        site: `https://supplier-${order + 1}.example.com`,
        occupants: order === 0 ? [occupant(first.id)] : [],
      })),
    );
  const machines: MachineSummary[] = snapshot.machines.map((machine) => ({
    ...machine,
    computerUse: machine.computerUse
      ? {
          ...machine.computerUse,
          ...(machine.device?.form === "phone" ? {} : { ownerViewVersion: 3 }),
          ownerViews: [],
          sessions: machine.computerUse.sessions.map((session) => ({
            ...session,
            windows: session.apps.map((app) => ({
              appKey: app.bundleId.toLowerCase(),
              windowId: mockWindowId(machine.id, app.bundleId, 0),
              title: mockSessionWindows[app.displayName] ?? "Untitled",
            })),
            actingAppKeys: session.apps.map((app) => app.bundleId.toLowerCase()),
            actingDisplay: false,
            actor: session.owner,
          })),
        }
      : null,
  }));
  const mac = machines.find((machine) =>
    machine.computerUse?.sessions.some((session) => !session.display),
  );
  if (mac?.computerUse) {
    const second = threads[1] ?? first;
    const secondRun = snapshot.runQueue.find(
      (run) => run.threadId === second.id && (run.status === "running" || run.status === "waiting"),
    );
    if (secondRun)
      machines.push({
        ...mac,
        id: "rnr_88888888-8888-4888-8888-888888888888",
        name: "Studio Mac",
        kind: "computer",
        allowedModules: mac.allowedModules.filter((module) => module !== "agents"),
        ownership: "mine",
        computerUse: {
          ...mac.computerUse,
          sessions: [
            ComputerUseSessionSummarySchema.parse({
              actionCount: 3,
              apps: [{ bundleId: "com.apple.Keynote", displayName: "Keynote", teamId: null }],
              display: false,
              actingAppKeys: ["com.apple.keynote"],
              openedAt: at,
              runId: secondRun.id,
              sessionId: "cus_00000000-0000-4000-8000-000000000888",
              owner: { kind: "task", threadId: second.id },
              threadTitle: second.title,
              actor: { kind: "task", threadId: second.id },
            }),
          ],
        },
      });
  }
  const waitingThread = {
    ...first,
    id: "thr_00000000-0000-4000-8000-000000000902",
    title: "Prepare the weekly report",
    icon: "chart" as const,
    color: nextMarkColor(
      [...snapshot.threads].reverse().flatMap(({ color }) => (color === null ? [] : [color])),
    ),
    status: "waiting" as const,
    inputQueuePaused: true,
    pendingRequests: 0,
    unread: false,
    createdAt: at,
    updatedAt: at,
  };
  const phoneThread = {
    ...first,
    id: "thr_00000000-0000-4000-8000-000000000903",
    title: "Check the delivery ETA",
    icon: "truck" as const,
    color: nextMarkColor([
      waitingThread.color,
      ...[...snapshot.threads].reverse().flatMap(({ color }) => (color === null ? [] : [color])),
    ]),
    status: "running" as const,
    inputQueuePaused: false,
    pendingRequests: 0,
    unread: true,
    createdAt: at,
    updatedAt: at,
  };
  for (const machine of machines)
    if (machine.id === mockAgentPhoneRunnerId && machine.computerUse)
      machine.computerUse = {
        ...machine.computerUse,
        sessions: machine.computerUse.sessions.map((session) =>
          session.display
            ? {
                ...session,
                owner: { kind: "task" as const, threadId: ThreadIdSchema.parse(phoneThread.id) },
                threadTitle: phoneThread.title,
                actingDisplay: true,
                runId: RunIdSchema.parse("run_00000000-0000-4000-8000-000000000903"),
                actor: { kind: "task" as const, threadId: ThreadIdSchema.parse(phoneThread.id) },
              }
            : session,
        ),
      };
  // Every device can hold browsers: the person's iPhone too, while Opensteer is open on it.
  machines.push({
    access: {
      activeSessions: [],
      ownerReachAvailable: false,
      revision: 1,
      policy: {
        apps: true,
        browser: true,
        commands: false,
        forwarding: false,
        reach: "nobody",
        shares: [],
      },
    },
    apps: null,
    allowedModules: ["browser", "integrations"],
    detail: null,
    device: { form: "phone", platform: "ios", app: "opensteer" },
    kind: "phone",
    enrollmentId: "ren_runner_iphone",
    expiresAt: null,
    computerUse: null,
    fullDiskAccess: null,
    id: mockIphoneRunnerId,
    lastSeenAt: at,

    modules: {
      browser: { checkedAt: null, detail: null, readiness: "ready" },
      integrations: { checkedAt: null, detail: null, readiness: "ready" },
    },
    name: "Alex's iPhone",
    ownership: "mine",

    revocable: true,
    status: "online",
    runtimeVersion: null,
  });
  const main = mockDeviceMachine(machines[0]!).selfRunnerId!;
  const studio =
    machines.map(mockDeviceMachine).find((machine) => machine.name === "Studio Mac")
      ?.selfRunnerId ?? main;
  const profileHomes = machines
    .filter(
      (machine) =>
        machine.kind !== "agent-phone" &&
        (machine.allowedModules.includes("browser") || machine.device?.platform === "macos"),
    )
    .flatMap((machine) => {
      const runnerId = mockDeviceMachine(machine).selfRunnerId;
      return runnerId ? [runnerId] : [];
    });
  const profile = (id: number, name: string, homeRunnerId: string | null) =>
    BrowserProfileSchema.parse({
      homeRunnerId,
      id: `bpr_00000000-0000-4000-8000-00000000000${id}`,
      name,
    });
  return {
    ...snapshot,
    browserAvailable: true,
    browserProfileHomes: profileHomes,
    browserProfiles: [
      profile(1, "Personal", main),
      profile(2, "Work", main),
      profile(3, "Shopping", mockIphoneRunnerId),
      profile(4, "Design", studio),
      // A Mac that is asleep, with the profile that lives on it.
      profile(5, "Travel", "rnr_44444444-4444-4444-8444-444444444444"),
    ],
    browserPlacements: machines
      .filter(
        (machine) => machine.device?.platform === "macos" && machine.computerUse?.state === "ready",
      )
      .map(mockDeviceMachine)
      .flatMap((machine) =>
        machine.selfRunnerId
          ? [
              {
                kind: "runner" as const,
                runnerId: machine.selfRunnerId,
                label: machine.name,
                available: machine.status === "online",
                runtimeId: "mock-targeted-runtime",
                environmentIds: [],
              },
            ]
          : [],
      ),
    browserSessions: sessions,
    browserUses,
    machines,
    threads: [...snapshot.threads, waitingThread, phoneThread],
    transcripts: {
      ...snapshot.transcripts,
      [waitingThread.id]: [
        {
          createdAt: at,
          error: null,
          id: "run:run_00000000-0000-4000-8000-000000000902",
          kind: "run",
          replyMessageId: null,
          runId: "run_00000000-0000-4000-8000-000000000902",
          status: "waiting",
        },
      ],
      [phoneThread.id]: [
        {
          createdAt: at,
          error: null,
          id: "run:run_00000000-0000-4000-8000-000000000903",
          kind: "run",
          replyMessageId: null,
          runId: "run_00000000-0000-4000-8000-000000000903",
          status: "running",
        },
      ],
    },
    transcriptWindows: {
      ...snapshot.transcriptWindows,
      [waitingThread.id]: {
        byteCount: 0,
        hasMore: false,
        itemCount: 0,
        nextBefore: null,
        threadId: waitingThread.id,
        totalItems: 0,
      },
      [phoneThread.id]: {
        byteCount: 0,
        hasMore: false,
        itemCount: 0,
        nextBefore: null,
        threadId: phoneThread.id,
        totalItems: 0,
      },
    },
    runQueue: [
      ...snapshot.runQueue,
      {
        id: "run_00000000-0000-4000-8000-000000000902",
        threadId: waitingThread.id,
        status: "waiting",
        createdAt: at,
        runOrdinal: 1,
      },
      {
        id: "run_00000000-0000-4000-8000-000000000903",
        threadId: phoneThread.id,
        status: "running",
        createdAt: at,
        runOrdinal: 1,
      },
    ],
  };
}

/**
 * What the mock world's media link would draw for a page: its fixture image and the geometry the
 * image stands for. A new value means a new picture (another page, size or crop).
 */
export interface MockPagePicture {
  readonly image: Uint8Array<ArrayBuffer>;
  readonly geometry: BrowserPictureGeometry;
}

export interface MockPlaceScript {
  /** Applies a Host place notice as the Host's client would receive it. */
  apply(notice: unknown): void;
  /** Crops a page's picture to a region of its view, or shows all of it again. */
  crop(
    sessionId: string,
    surfaceId: string,
    region: { readonly width: number; readonly height: number } | null,
  ): void;
}

/**
 * Where the mock world says a Run began acting: its place as the world knows
 * it, which the mock Host records as that place's tab.
 */
export interface MockPlaceEntry {
  readonly place: PlaceIdentity;
  readonly title: string;
  readonly site: string | null;
}

/** All animation derives from elapsed injected-clock time and stable fixture IDs. */
export class MockPlaceWorld {
  readonly input = new MockBrowserInput((sessionId, command) => this.command(sessionId, command));
  readonly #signInPage = new MockSignInPage(this.input.editing);
  readonly #history = new Map<string, BrowserHistory>();
  readonly #historyChanged: (profileId: string) => void;
  readonly #entered: (runId: string, threadId: string, data: MockPlaceEntry) => void;
  readonly #historyOwner: string | undefined;
  readonly activity: PlaceActivityStore;
  readonly #watches = new Map<
    string,
    { holds: number; state: BrowserWatchState; picture: MockPagePicture | null }
  >();
  readonly #identityOpens = new Map<
    string,
    { fingerprint: string; result: Promise<BrowserTabOpenResult> }
  >();
  readonly #rememberedPlacements = new Map<string, string>();
  readonly #profileHolders = new Map<string, { runnerId: string }>();
  readonly #openedTabs = new Map<string, { fingerprint: string; result: BrowserTabOpenResult }>();
  readonly #nativeReferences = new Set<string>();
  readonly #watchListeners = new Map<string, Set<() => void>>();
  readonly #snapshot: () => HostSnapshot;
  readonly #update: (snapshot: HostSnapshot) => void;
  readonly #now: () => Date;
  readonly #started: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  readonly #loads = new Map<string, { sessionId: string; surfaceId: string; at: number }>();
  #loadTimer: ReturnType<typeof setTimeout> | null = null;
  /** The size each targeted page was last given, and how many times it changed. */
  readonly #viewports = new Map<
    string,
    {
      readonly width: number;
      readonly height: number;
      readonly revision: number;
      readonly mobile: boolean;
    }
  >();
  /** The region a scripted page's picture shows, as a native page's stage crops it. */
  readonly #crops = new Map<
    string,
    { readonly width: number; readonly height: number; readonly revision: number }
  >();
  readonly #restoreUrls = new Map<string, string>();
  #scripted = false;
  #seq = 0;
  /** Counts crops, so each region names its own capture revision. */
  #cropRevisions = 0;
  #order = 0;
  #catalogTick = 0;
  #ready = false;
  constructor(
    snapshot: () => HostSnapshot,
    update: (snapshot: HostSnapshot) => void,
    now: () => Date,
    historyChanged: (profileId: string) => void = () => undefined,
    /** As the Host records it: a Run began acting in a tab. */
    entered: (runId: string, threadId: string, data: MockPlaceEntry) => void = () => undefined,
  ) {
    this.#snapshot = snapshot;
    this.#historyChanged = historyChanged;
    this.#entered = entered;
    this.#historyOwner = snapshot().user?.id;
    this.#update = update;
    this.#now = now;
    this.activity = new PlaceActivityStore();
    this.#started = now().getTime();
    this.#rememberProfileHolders(this.#snapshot());
    this.#tick();
  }
  #rememberProfileHolders(snapshot: HostSnapshot): void {
    for (const session of snapshot.browserSessions) {
      if (!session.profileId || !["ready", "starting", "closing"].includes(session.state)) continue;
      this.#profileHolders.set(session.profileId, {
        runnerId: session.placement.runnerId,
      });
    }
  }

  reconcile(): void {
    const snapshot = this.#snapshot();
    this.#rememberProfileHolders(snapshot);
    const liveThreads = new Set(
      snapshot.threads
        .filter((thread) => thread.status === "running" || thread.status === "waiting")
        .map((thread) => thread.id),
    );
    const liveRuns = new Set(
      snapshot.runQueue
        .filter((run) => run.status === "running" || run.status === "waiting")
        .map((run) => run.id),
    );
    // A Run that ended takes its cursors with it at once, as the Host's clear does.
    for (const place of placeList(snapshot))
      for (const record of this.activity.get(place.key))
        if (!liveRuns.has(record.runId))
          this.activity.apply({
            type: "host.place-activity-cleared",
            tabId: record.tabId,
            runId: record.runId,
            generation: record.generation,
            seq: record.seq + 1,
          });
    let changed = false;
    const browserSessions = snapshot.browserSessions.map((session) => {
      if (
        !session.catalog ||
        !session.catalog.tabs.some((tab) =>
          tab.occupants.some((occupant) => {
            const threadId = taskOf(occupant);
            return threadId !== null && !liveThreads.has(threadId);
          }),
        )
      )
        return session;
      changed = true;
      const tabs = session.catalog.tabs.map((tab) => ({
        ...tab,
        occupants: tab.occupants.filter((occupant) => {
          const threadId = taskOf(occupant);
          return threadId === null || liveThreads.has(threadId);
        }),
      }));
      const activeRunIds = new Set(snapshot.runQueue.map(({ id }) => id));
      return {
        ...session,
        attachedRunIds: session.attachedRunIds.filter((id) => activeRunIds.has(id)),
        catalog: { ...session.catalog, revision: session.catalog.revision + 1, tabs },
      };
    });
    const machines = snapshot.machines.map((machine) => {
      const computerUse = machine.computerUse;
      // A connected agent's session is its own: only a task's ends with the task's work.
      const stays = (session: { readonly owner: WorkOwner }) => {
        const threadId = taskOf(session);
        return threadId === null || liveThreads.has(threadId);
      };
      if (computerUse?.sessions.every(stays) !== false) return machine;
      changed = true;
      return {
        ...machine,
        computerUse: {
          ...computerUse,
          sessions: computerUse.sessions.filter(stays),
        },
      };
    });
    if (changed) {
      this.#update({ ...snapshot, browserSessions, machines });
      return;
    }
    if (snapshot.session !== "authenticated" || snapshot.connection !== "connected") {
      this.#ready = false;
      this.activity.clear();
      if (snapshot.session !== "authenticated") {
        this.#nativeReferences.clear();
      }
      for (const [key, watch] of this.#watches) {
        watch.state = emptyWatch;
        watch.picture = null;
        this.#notify(key);
      }
      return;
    }
    if (!this.#ready) {
      this.#ready = true;
      this.#tick();
    }
    this.activity.reconcile(
      new Set(
        placeList(snapshot)
          .filter((place) => place.availability === "ready")
          .map(({ key }) => key),
      ),
    );
    this.#views();
  }
  start(): void {
    if (this.#timer === null && !this.#scripted) this.#timer = setInterval(() => this.#tick(), 250);
  }
  /**
   * For journeys: the world stops moving on its own, so cursors move only for
   * the Host notices applied here and a picture is cropped only when told.
   */
  script(): MockPlaceScript {
    if (!this.#scripted) {
      this.#scripted = true;
      if (this.#timer !== null) clearInterval(this.#timer);
      this.#timer = null;
      this.activity.clear();
    }
    return {
      apply: (notice) => this.activity.apply(notice),
      crop: (sessionId, surfaceId, region) => {
        const key = this.#key(sessionId, surfaceId);
        if (region) this.#crops.set(key, { ...region, revision: ++this.#cropRevisions });
        else this.#crops.delete(key);
        // Another region is another layout: its pictures carry a new geometry revision,
        // as the Runtime's do, so a viewer takes them over the region before.
        const size = this.#viewports.get(key);
        this.#viewports.set(key, {
          mobile: size?.mobile ?? false,
          width: size?.width ?? 960,
          height: size?.height ?? 600,
          revision: (size?.revision ?? 0) + 1,
        });
        this.#views(key);
      },
    };
  }
  /**
   * As the Host does for a window or phone: the Run's activity in that exact
   * tab, which also enters it as the Run's place. It stays until the Run lets go.
   */
  actInNativeTab(runId: string, threadId: string, tabId: string): void {
    const at = this.#now().getTime();
    this.activity.apply({
      type: "host.place-activity",
      activity: TabPlaceActivitySchema.parse({
        tabId,
        threadId,
        runId,
        generation: 1,
        seq: ++this.#seq,
        order: ++this.#order,
        at,
        expiresAt: at + 15000,
        pointer: null,
        geometryRevision: 0,
      }),
    });
  }
  actInPlace(threadId: string, placeKey: string): void {
    const snapshot = this.#snapshot();
    const place = placeList(snapshot).find((item) => item.key === placeKey);
    const run = snapshot.runQueue.find(
      (candidate) =>
        candidate.threadId === threadId &&
        (candidate.status === "running" || candidate.status === "waiting"),
    );
    const tabId = place?.key;
    const sessionId = tabId ? pageSessionOf(snapshot, tabId) : null;
    if (!run || place?.kind !== "page" || place.availability !== "ready" || !sessionId || !tabId)
      throw new Error("The Run cannot act in this page.");
    const at = this.#now().toISOString();
    const browserSessions = snapshot.browserSessions.map((session) => {
      if (!session.catalog) return session;
      let changed = false;
      const tabs = session.catalog.tabs.map((tab) => {
        const target = session.id === sessionId && tab.id === tabId;
        const present = tab.occupants.some((occupant) => taskOf(occupant) === threadId);
        if (!target && !present) return tab;
        changed = true;
        const occupants = tab.occupants
          .filter((occupant) => !target || taskOf(occupant) !== threadId)
          .map((occupant) =>
            taskOf(occupant) === threadId ? { ...occupant, acting: false } : occupant,
          );
        if (target)
          occupants.push({
            owner: { kind: "task", threadId: ThreadIdSchema.parse(threadId) },
            holding: true,
            acting: true,
            lastActiveAt: at,
          });
        return { ...tab, occupants };
      });
      if (!changed) return session;
      return {
        ...session,
        attachedRunIds:
          session.id === sessionId && !session.attachedRunIds.includes(run.id)
            ? [...session.attachedRunIds, run.id]
            : session.attachedRunIds,
        ...(session.id === sessionId
          ? { threadIds: [...new Set([...(session.threadIds ?? []), threadId])] }
          : {}),
        catalog: { ...session.catalog, revision: session.catalog.revision + 1, tabs },
      };
    });
    this.#update({ ...snapshot, browserSessions });
    const tab = snapshot.browserSessions
      .find((session) => session.id === sessionId)
      ?.surfaces.find((candidate) => candidate.id === tabId);
    this.#entered(run.id, threadId, {
      place: {
        kind: "browser",
        sessionId: BrowserSessionIdSchema.parse(sessionId),
        surfaceId: BrowserSurfaceIdSchema.parse(tabId),
      },
      title: place.title.slice(0, 256),
      site: tab?.url ? originOf(tab.url) : null,
    });
    this.#tick();
  }
  subscribeActivity = (key: string, listener: () => void): (() => void) => {
    this.start();
    return this.activity.subscribe(key, listener);
  };
  subscribeAnyActivity = (listener: () => void): (() => void) => {
    this.start();
    return this.activity.subscribeAny(listener);
  };
  #key(sessionId: string, surfaceId: string): string {
    return JSON.stringify([sessionId, surfaceId]);
  }
  watchState = (sessionId: string, surfaceId: string): BrowserWatchState =>
    this.#watches.get(this.#key(sessionId, surfaceId))?.state ?? emptyWatch;
  /** The picture the mock media link would draw for a watched page, or none. */
  picture = (sessionId: string, surfaceId: string): MockPagePicture | null =>
    this.#watches.get(this.#key(sessionId, surfaceId))?.picture ?? null;
  subscribeWatch = (sessionId: string, surfaceId: string, listener: () => void): (() => void) => {
    this.start();
    const key = this.#key(sessionId, surfaceId);
    const listeners = this.#watchListeners.get(key) ?? new Set();
    listeners.add(listener);
    this.#watchListeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#watchListeners.delete(key);
    };
  };
  viewerSurface(sessionId: string, surfaceId: string): BrowserViewerSurface | undefined {
    if (!this.#watches.has(this.#key(sessionId, surfaceId))) return undefined;
    const session = this.#snapshot().browserSessions.find((s) => s.id === sessionId);
    const tab = session?.surfaces.find((t) => t.id === surfaceId);
    if (!tab || session?.state !== "ready") return undefined;
    const held = session.catalog?.tabs.find((candidate) => candidate.id === surfaceId);
    const size = this.#viewports.get(this.#key(sessionId, surfaceId));
    return {
      // A Runtime that does not say keeps both directions offered.
      canGoBack: held?.canGoBack ?? true,
      canGoForward: held?.canGoForward ?? true,
      id: tab.id,
      state: "live",
      title: tab.title,
      url: tab.url,
      // The document the page's context reads name, so a chip and its read agree.
      documentId: tab.documentId ?? held?.documentId ?? `document-${tab.id}`,
      geometryRevision: (size?.revision ?? 0) + 1,
      loading: tab.loading ?? false,
      navigationFailed: false,
      sizedByAgent: tab.sizedByAgent ?? false,
      mobileViewport: size?.mobile ?? false,
      sizeOwner: size?.revision ? "self" : "none",
      ...(tab.reopenedAt ? { reopenedAt: tab.reopenedAt } : {}),
      favicon: tab.favicon ?? null,
    };
  }
  retain(sessionId: string, surfaceId: string): () => void {
    if (sessionId === sessionIdForBasicInput) this.input.retain(sessionId, surfaceId);
    const key = this.#key(sessionId, surfaceId);
    const watch = this.#watches.get(key) ?? { holds: 0, state: emptyWatch, picture: null };
    watch.holds++;
    this.#watches.set(key, watch);
    this.start();
    this.#views();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--watch.holds > 0) return;
      this.#watches.delete(key);
      this.#notify(key);
    };
  }
  activeSurface(sessionId: string): string | null {
    return (
      this.#snapshot()
        .browserSessions.find((session) => session.id === sessionId)
        ?.surfaces.find((tab) => tab.active)?.id ?? null
    );
  }
  command(sessionId: string, command: BrowserCommand): void {
    const snapshot = this.#snapshot();
    const session = snapshot.browserSessions.find((session) => session.id === sessionId);
    const surfaceId = "surfaceId" in command ? command.surfaceId : undefined;
    if (
      this.#signInPage.command(
        sessionId,
        command,
        session?.surfaces.find((tab) => tab.id === surfaceId)?.title,
      )
    )
      return;
    if (!session?.catalog || session.state !== "ready") {
      // As the Host client: a view's cleanup after its browser has gone needs no error.
      if (
        command.type === "stream.unsubscribe" ||
        command.type === "viewport.follow" ||
        command.type === "input.cancel"
      )
        return;
      throw new Error("The browser is unavailable.");
    }
    if (
      sessionId === sessionIdForBasicInput &&
      (command.type.startsWith("input.") || command.type.startsWith("clipboard."))
    ) {
      this.input.command(sessionId, command);
      return;
    }
    if (command.type === "surface.close") {
      void this.close(
        sessionId,
        command.surfaceId,
        session.catalog.inventoryRevision ?? session.catalog.revision,
      );
      return;
    }
    let tabs = session.catalog.tabs;
    let surfaces = session.surfaces;
    if (command.type === "surface.open") {
      void this.open(sessionId, command, crypto.randomUUID(), true);
      return;
    } else if (command.type === "viewport.follow" || command.type === "viewport.set") {
      // A page takes the size it is given; an identical size changes nothing, and a
      // new one restarts its picture at that size, as a runtime's cast does.
      const key = this.#key(sessionId, command.surfaceId);
      const held = this.#viewports.get(key);
      const mobile = command.mobile === true;
      if (
        held?.revision &&
        held.width === command.width &&
        held.height === command.height &&
        held.mobile === mobile
      )
        return;
      this.#viewports.set(key, {
        mobile,
        width: command.width,
        height: command.height,
        revision: (held?.revision ?? 0) + 1,
      });
      this.#views(key);
      return;
    } else if (command.type === "surface.activate") {
      surfaces = surfaces.map((tab) => ({ ...tab, active: tab.id === command.surfaceId }));
    } else if (
      command.type === "navigation.go" ||
      command.type === "navigation.reload" ||
      command.type === "navigation.stop"
    ) {
      const surfaceId = command.surfaceId ?? this.activeSurface(sessionId);
      // A page loads for a moment, as a real one does; Stop ends that at once.
      const loading = command.type !== "navigation.stop";
      if (surfaceId) this.#loading(sessionId, surfaceId, loading);
      surfaces = surfaces.map((tab) =>
        tab.id !== surfaceId
          ? tab
          : {
              ...tab,
              ...(command.type === "navigation.go"
                ? {
                    url: new URL(command.url).href,
                    title: new URL(command.url).hostname || "New tab",
                  }
                : {}),
              loading,
            },
      );
      tabs = tabs.map((tab) => {
        const surface = surfaces.find((surface) => surface.id === tab.id);
        return tab.id === surfaceId && surface
          ? {
              ...tab,
              title: surface.title,
              site: surface.url.startsWith("http") ? new URL(surface.url).origin : "about:blank",
              // As the runtime does, a new document has no icon until its page
              // has loaded far enough for the browser to fetch one.
              ...(loading
                ? {
                    documentId: `${tab.id}-document-${session.catalog!.revision + 1}`,
                    iconRef: null,
                  }
                : { iconRef: tab.iconRef ?? `${tab.id}-icon-${session.catalog!.revision + 1}` }),
              loading,
            }
          : tab;
      });
    } else return;
    const updated = {
      ...snapshot,
      browserSessions: snapshot.browserSessions.map((value) =>
        value.id === sessionId
          ? {
              ...value,
              surfaces,
              catalog: {
                ...session.catalog!,
                revision: session.catalog!.revision + 1,
                tabs,
              },
            }
          : value,
      ),
    };
    this.#update(updated);
    const committed = updated.browserSessions.find((value) => value.id === sessionId)!;
    if (command.type === "navigation.go") {
      const surfaceId = command.surfaceId ?? this.activeSurface(sessionId);
      if (surfaceId) this.#recordVisit(committed, surfaceId, command.typed === true);
    }
    this.#retainHistoryIcons(updated);
    this.#views();
  }
  #loading(sessionId: string, surfaceId: string, loading: boolean): void {
    const key = this.#key(sessionId, surfaceId);
    this.#loads.delete(key);
    if (loading) this.#loads.set(key, { sessionId, surfaceId, at: Date.now() + mockPageLoadMs });
    this.#scheduleLoads();
  }
  #scheduleLoads(): void {
    if (this.#loadTimer !== null) clearTimeout(this.#loadTimer);
    this.#loadTimer = null;
    if (!this.#loads.size) return;
    const next = Math.min(...[...this.#loads.values()].map((load) => load.at));
    this.#loadTimer = setTimeout(() => this.#finishLoads(), Math.max(0, next - Date.now()));
  }
  #finishLoads(): void {
    this.#loadTimer = null;
    const due = new Map<string, Set<string>>();
    const now = Date.now();
    for (const [key, load] of this.#loads) {
      if (load.at > now) continue;
      this.#loads.delete(key);
      let ids = due.get(load.sessionId);
      if (!ids) due.set(load.sessionId, (ids = new Set()));
      ids.add(load.surfaceId);
    }
    const snapshot = this.#snapshot();
    let changed = false;
    const browserSessions = snapshot.browserSessions.map((session) => {
      const ids = due.get(session.id);
      if (!ids || session.state !== "ready" || !session.catalog) return session;
      if (!session.catalog.tabs.some((tab) => ids.has(tab.id) && tab.loading)) return session;
      changed = true;
      return {
        ...session,
        surfaces: session.surfaces.map((tab) =>
          ids.has(tab.id) ? { ...tab, loading: false } : tab,
        ),
        catalog: {
          ...session.catalog,
          revision: session.catalog.revision + 1,
          tabs: session.catalog.tabs.map((tab) =>
            ids.has(tab.id)
              ? {
                  ...tab,
                  loading: false,
                  iconRef: tab.iconRef ?? `${tab.id}-icon-${session.catalog!.revision + 1}`,
                }
              : tab,
          ),
        },
      };
    });
    // Pages finishing together publish once, rather than one full view per timer.
    if (changed) {
      const updated = { ...snapshot, browserSessions };
      this.#update(updated);
      this.#retainHistoryIcons(updated);
      this.#views();
    }
    this.#scheduleLoads();
  }
  async candidate(sessionId: string, tabId: string) {
    const session = this.#snapshot().browserSessions.find((session) => session.id === sessionId);
    const tab = session?.catalog?.tabs.find((tab) => tab.id === tabId);
    if (!tab || !tab.documentId || session?.state !== "ready")
      throw new HostClientRequestError({
        code: "not_found",
        status: 404,
        message: "This page is unavailable.",
      });
    return BrowserContextCandidateSchema.parse({
      sessionId,
      tabId,
      documentId: tab.documentId,
      title: tab.title,
      url: session.surfaces.find((surface) => surface.id === tabId)?.url ?? tab.site,
      ...previousReleaseEligibility(this.#now()),
    });
  }
  async openTarget(input: BrowserTabOpenCommand): Promise<BrowserTabOpenResult> {
    const command = BrowserTabOpenCommandSchema.parse(input);
    const snapshot = this.#snapshot();
    if (snapshot.session !== "authenticated" || !snapshot.user)
      throw new HostClientRequestError({
        code: "unauthorized",
        status: 401,
        message: "Sign in to open a browser.",
      });
    const key = `${snapshot.user.id}:${command.idempotencyKey}`;
    const fingerprint = JSON.stringify(command);
    const previous = this.#identityOpens.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new HostClientRequestError({
          code: "conflict",
          status: 409,
          message: "Idempotency key already used.",
        });
      return previous.result;
    }
    const result = this.#resolveOpen(command);
    this.#identityOpens.set(key, { fingerprint, result });
    return result;
  }
  async #resolveOpen(command: BrowserTabOpenCommand): Promise<BrowserTabOpenResult> {
    if (command.sessionId !== undefined)
      return this.open(command.sessionId, { ...command }, command.idempotencyKey);
    const snapshot = this.#snapshot();
    const identity = command.identity!;
    if (
      identity.kind === "profile" &&
      !snapshot.browserProfiles.some((profile) => profile.id === identity.profileId)
    )
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        reason: "browser-profile-unavailable",
        message: "This profile is unavailable.",
      });
    const profileId = identity.kind === "profile" ? identity.profileId : null;
    this.#rememberProfileHolders(snapshot);
    const holder = profileId ? this.#profileHolders.get(profileId) : undefined;
    const rememberedKey = JSON.stringify([snapshot.user?.id, profileId]);
    const exact = command.placement?.runnerId;
    if (holder && exact && holder.runnerId !== exact)
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        reason: "browser-placement-unavailable",
        message: "The selected computer does not hold this live profile.",
      });
    // A profile opens only on the device it lives on, never anywhere else.
    const home = profileId
      ? (snapshot.browserProfiles.find(({ id }) => id === profileId)?.homeRunnerId ?? null)
      : null;
    if (home && exact && home !== exact)
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        reason: "browser-placement-unavailable",
        message: "This profile lives on another computer.",
      });
    const desired =
      exact ?? home ?? holder?.runnerId ?? this.#rememberedPlacements.get(rememberedKey);
    const eligible = snapshot.browserPlacements.filter((placement) => placement.available);
    const homeMachine = snapshot.machines.find((machine) => machine.id === desired);
    const placement = desired
      ? (snapshot.browserPlacements.find((placement) => placement.runnerId === desired) ??
        (homeMachine && {
          kind: "runner" as const,
          runnerId: homeMachine.id,
          label: homeMachine.name,
          available: homeMachine.status === "online",
          runtimeId: "mock-targeted-runtime",
          environmentIds: [],
        }))
      : eligible.length === 1
        ? eligible[0]
        : undefined;
    // As the Host refuses a profile whose device is away: by name, never elsewhere.
    if (home && placement && !placement.available)
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        reason: "browser-profile-home-unavailable",
        message: `${snapshot.browserProfiles.find(({ id }) => id === profileId)?.name ?? "This profile"} is on ${placement.label}, which is offline.`,
      });
    if (!placement?.available)
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        reason:
          desired || eligible.length === 0
            ? "browser-placement-unavailable"
            : "browser-placement-ambiguous",
        message: desired
          ? "The browser's computer is unavailable."
          : "Choose a computer to browse on.",
      });
    const reused = snapshot.browserSessions
      .filter(
        (session) =>
          session.opener?.kind === "you" &&
          session.origin === "person" &&
          session.profileId === profileId &&
          session.placement.runnerId === placement.runnerId &&
          session.state === "ready",
      )
      .sort(
        (a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id),
      )[0];
    this.#rememberedPlacements.set(rememberedKey, placement.runnerId);
    if (reused) return this.open(reused.id, command, command.idempotencyKey);
    const id = createBrowserSessionId();
    const at = this.#now().toISOString();
    const session: BrowserSessionSummary = {
      id,
      access: "read-write",
      opener: { kind: "you" },
      origin: "person",
      profileId,
      placement: { kind: "runner", runnerId: placement.runnerId },
      runtimeId: placement.runtimeId ?? "mock-targeted-runtime",
      state: "ready",
      createdAt: at,
      attachedRunIds: [],
      dialog: null,
      error: null,

      surfaces: [],
      catalog: { generation: 1, revision: 0, tabs: [] },
      viewerError: null,
      viewerState: "disconnected",
    };
    this.#update({ ...snapshot, browserSessions: [...snapshot.browserSessions, session] });
    const opened = await this.open(id, command, command.idempotencyKey);
    return { ...opened, browserStarted: true };
  }
  async open(
    sessionId: string,
    options: Pick<BrowserTabOpenCommand, "url" | "typed" | "viewport">,
    idempotencyKey: string,
    activate = false,
  ) {
    const command = BrowserSessionTabOpenCommandSchema.parse({
      type: "browser.tab.open",
      sessionId,
      ...(options.url === undefined ? {} : { url: options.url }),
      ...(options.viewport ? { viewport: options.viewport } : {}),
      ...(options.typed === undefined ? {} : { typed: options.typed }),
      idempotencyKey,
    });
    const snapshot = this.#snapshot();
    const session = snapshot.browserSessions.find((session) => session.id === sessionId);
    if (!session)
      throw new HostClientRequestError({
        code: "not_found",
        status: 404,
        message: "Browser session not found.",
      });
    const fingerprint = JSON.stringify({
      sessionId,
      url: command.url,
      typed: command.typed,
      viewport: command.viewport,
    });
    const previous = this.#openedTabs.get(idempotencyKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new HostClientRequestError({
          code: "conflict",
          status: 409,
          message: "Idempotency key already used.",
        });
      return previous.result;
    }
    if (session.state === "closed" || session.state === "closing" || session.state === "failed")
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        reason: "browser-session-closed",
        message: "The browser session has ended. Open a new browser.",
      });
    if (!session.catalog || session.state !== "ready")
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        message: "The browser is unavailable.",
      });
    if (command.url !== undefined) {
      const url = new URL(command.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
        throw new HostClientRequestError({
          code: "forbidden",
          status: 403,
          message: "Only HTTP and HTTPS URLs without credentials are allowed.",
        });
    }
    const id = BrowserSurfaceIdSchema.parse(`${sessionId}-tab-${session.catalog.revision + 1}`);
    const url = command.url ? new URL(command.url).href : "about:blank";
    const tab = {
      id,
      title: command.url ?? "New tab",
      site: command.url ? new URL(command.url).origin : "about:blank",
      loading: command.url !== undefined,
      order: Math.max(-1, ...session.catalog.tabs.map((tab) => tab.order)) + 1,
      openerId: null,
      occupants: [],
      iconRef: null,
      documentId: `${id}-document-1`,
      availability: "ready" as const,
    };
    const catalog = {
      ...session.catalog,
      revision: session.catalog.revision + 1,
      inventoryRevision: (session.catalog.inventoryRevision ?? 0) + 1,
      tabs: [...session.catalog.tabs, tab],
    };
    const updated = {
      ...snapshot,
      browserSessions: snapshot.browserSessions.map((value) =>
        value.id === sessionId
          ? {
              ...value,
              catalog: catalog,
              surfaces: [
                ...value.surfaces.map((surface) =>
                  activate ? { ...surface, active: false } : surface,
                ),
                { id, active: activate, title: tab.title, url, loading: tab.loading },
              ],
            }
          : value,
      ),
    };
    const result = BrowserTabOpenResultSchema.parse({
      type: "browser.tab.open",
      browserStarted: false,
      session: HostedBrowserSessionSchema.parse({
        ...session,
        createdAt: session.createdAt ?? this.#now().toISOString(),
        updatedAt: this.#now().toISOString(),
      }),
      sessionId,
      tabId: id,
    });
    this.#openedTabs.set(idempotencyKey, { fingerprint, result });
    // The opening size applies before navigation. Ownership starts only with a viewer command.
    if (command.viewport)
      this.#viewports.set(this.#key(sessionId, id), {
        ...command.viewport,
        revision: 0,
        mobile: false,
      });
    this.#update(updated);
    if (command.url)
      this.#recordVisit(
        updated.browserSessions.find((value) => value.id === sessionId)!,
        id,
        command.typed === true,
      );
    if (tab.loading) this.#loading(sessionId, id, true);
    this.#views();
    return result;
  }
  /** Restores a sleeping page into its browser, as activating its tab does. */
  restorePage(tabId: string) {
    const snapshot = this.#snapshot();
    const lineage = snapshot.browserGroups?.find((group) =>
      group.tabs?.some((tab) => tab.id === tabId),
    );
    const tab = lineage?.tabs?.find((tab) => tab.id === tabId);
    const session = snapshot.browserSessions.find((session) => session.id === lineage?.session.id);
    if (!lineage || !tab || !session?.catalog) throw new Error("Browser tab not found.");
    const url = this.#restoreUrls.get(tabId) ?? tab.site;
    const catalog = {
      ...session.catalog,
      revision: session.catalog.revision + 1,
      tabs: [
        ...session.catalog.tabs.filter((held) => held.id !== tabId),
        session.catalog.tabs.find((held) => held.id === tabId) ?? {
          id: tab.id,
          title: tab.title,
          site: tab.site,
          order: tab.order,
          openerId: tab.openerId,
          occupants: [],
          iconRef: tab.iconRef ?? null,
          documentId: `${tabId}-document-1`,
          availability: "ready" as const,
        },
      ],
    };
    const updated = {
      ...session,
      state: "ready" as const,
      catalog: catalog,
      surfaces: [
        ...session.surfaces.filter((held) => held.id !== tabId),
        {
          ...(session.surfaces.find((held) => held.id === tabId) ?? {
            id: tab.id,
            title: tab.title,
            url,
          }),
          active: true,
        },
      ],
    };
    this.#update({
      ...snapshot,
      browserSessions: snapshot.browserSessions.map((held) =>
        held.id === session.id ? updated : held,
      ),
    });
    this.#views();
    return { session: updated };
  }
  async close(sessionId: string, surfaceId: string, inventoryRevision: number) {
    const snapshot = this.#snapshot();
    const session = snapshot.browserSessions.find((session) => session.id === sessionId);
    const catalog = session?.catalog;
    if (!catalog || inventoryRevision !== (catalog.inventoryRevision ?? catalog.revision))
      throw new HostClientRequestError({
        code: "conflict",
        reason: "stale-tab-inventory",
        status: 409,
        message: "The browser tabs changed. Try again.",
      });
    if (!catalog.tabs.some((tab) => tab.id === surfaceId))
      throw new HostClientRequestError({
        code: "not_found",
        status: 404,
        message: "The tab is no longer open.",
      });
    const tabs = catalog.tabs
      .filter((tab) => tab.id !== surfaceId)
      .map((tab) => (tab.openerId === surfaceId ? { ...tab, openerId: null } : tab));
    const next = {
      ...catalog,
      revision: catalog.revision + 1,
      inventoryRevision: (catalog.inventoryRevision ?? 0) + 1,
      tabs,
    };
    const ended = tabs.length === 0;
    this.#viewports.delete(this.#key(sessionId, surfaceId));
    const updated = {
      ...snapshot,
      browserSessions: snapshot.browserSessions.map((value) =>
        value.id === sessionId
          ? {
              ...value,
              catalog: next,
              surfaces: value.surfaces.filter((tab) => tab.id !== surfaceId),
              state: ended ? ("closed" as const) : value.state,
              attachedRunIds: ended ? [] : value.attachedRunIds,
            }
          : value,
      ),
    };
    this.#update(updated);
    this.activity.reconcile(
      new Set(
        placeList(updated)
          .filter((place) => place.availability === "ready")
          .map(({ key }) => key),
      ),
    );
    this.#views();
    return BrowserTabCloseResultSchema.parse({
      type: "browser.tab.close",
      sessionId,
      outcome: ended ? "session-closed" : "tab-closed",
    });
  }
  #requireHistoryOwner(profileId?: string): void {
    const snapshot = this.#snapshot();
    if (snapshot.session !== "authenticated" || !snapshot.user)
      throw new HostClientRequestError({
        code: "unauthorized",
        status: 401,
        message: "Sign in to read history.",
      });
    if (
      snapshot.user.id !== this.#historyOwner ||
      (profileId !== undefined &&
        !snapshot.browserProfiles.some((profile) => profile.id === profileId))
    )
      throw new HostClientRequestError({
        code: "not_found",
        status: 404,
        message: "Profile not found.",
      });
  }
  /** As the Host keeps it: one profile's history, retention and bound applied. */
  #profileHistory(profileId: string): BrowserHistory {
    const value = this.#history.get(profileId) ?? { entries: [], icons: [] };
    const cutoff = this.#now().getTime() - browserHistoryRetentionMs;
    const entries = value.entries
      .filter((entry) => Date.parse(entry.lastVisitAt) > cutoff)
      .slice(0, browserHistoryMaxEntries);
    const origins = new Set(entries.map((entry) => new URL(entry.url).origin));
    const bounded = { entries, icons: value.icons.filter((icon) => origins.has(icon.origin)) };
    this.#history.set(profileId, bounded);
    return bounded;
  }
  /** As the Host serves it: one profile's history, or every profile the viewer owns. */
  history(profileId?: string): BrowserHistory {
    this.#requireHistoryOwner(profileId);
    if (profileId !== undefined) return structuredClone(this.#profileHistory(profileId));
    const held = this.#snapshot().browserProfiles.map(({ id }) => this.#profileHistory(id));
    const entries = held
      .flatMap((value) => value.entries)
      .sort(
        (a, b) =>
          b.lastVisitAt.localeCompare(a.lastVisitAt) ||
          (a.profileId ?? "").localeCompare(b.profileId ?? "") ||
          a.url.localeCompare(b.url),
      )
      .slice(0, browserHistoryMaxEntries);
    const sites = new Set(
      entries.map((entry) => `${entry.profileId}\n${new URL(entry.url).origin}`),
    );
    return structuredClone({
      entries,
      icons: held
        .flatMap((value) => value.icons)
        .filter((icon) => sites.has(`${icon.profileId}\n${icon.origin}`)),
    });
  }
  historyIcons(profileId: string, refs: readonly string[]) {
    const retained = new Set(this.history(profileId).icons.map((icon) => icon.iconRef));
    return {
      icons: [...new Set(refs)].flatMap((iconRef) =>
        retained.has(iconRef) ? [{ iconRef, favicon: iconData }] : [],
      ),
    };
  }
  removeHistory(profileId: string, url?: string): void {
    const value = this.history(profileId);
    this.#history.set(
      profileId,
      url === undefined
        ? { entries: [], icons: [] }
        : { ...value, entries: value.entries.filter((entry) => entry.url !== url) },
    );
    this.history(profileId);
    this.#historyChanged(profileId);
  }
  deleteHistory(profileId: string): void {
    this.#history.delete(profileId);
  }
  #recordVisit(session: BrowserSessionSummary, surfaceId: string, typed: boolean): void {
    const profileId = session.profileId;
    const tab = session.surfaces.find((tab) => tab.id === surfaceId);
    if (!profileId || !tab || !BrowserHistoryUrlSchema.safeParse(tab.url).success) return;
    try {
      const value = this.history(profileId);
      const previous = value.entries.find((entry) => entry.url === tab.url);
      this.#history.set(profileId, {
        ...value,
        entries: [
          {
            profileId: BrowserProfileIdSchema.parse(profileId),
            url: tab.url,
            title: tab.title.slice(0, 200),
            typedCount: Math.min(
              Number.MAX_SAFE_INTEGER,
              (previous?.typedCount ?? 0) + Number(typed),
            ),
            visitCount: Math.min(Number.MAX_SAFE_INTEGER, (previous?.visitCount ?? 0) + 1),
            lastVisitAt: this.#now().toISOString(),
          },
          ...value.entries.filter((entry) => entry.url !== tab.url),
        ].slice(0, browserHistoryMaxEntries),
      });
      this.history(profileId);
      this.#historyChanged(profileId);
    } catch {
      /* Guest and other people's profiles keep no history for this viewer. */
    }
  }
  #retainHistoryIcons(snapshot: HostSnapshot): void {
    for (const session of snapshot.browserSessions) {
      if (!session.profileId || !this.#history.has(session.profileId)) continue;
      const value = this.#history.get(session.profileId)!;
      for (const tab of session.catalog?.tabs ?? []) {
        if (!tab.iconRef || !value.entries.some((entry) => new URL(entry.url).origin === tab.site))
          continue;
        if (value.icons.some((icon) => icon.origin === tab.site && icon.iconRef === historyIconRef))
          continue;
        value.icons = [
          ...value.icons.filter((icon) => icon.origin !== tab.site),
          {
            profileId: BrowserProfileIdSchema.parse(session.profileId),
            origin: tab.site,
            iconRef: historyIconRef,
          },
        ];
        this.#historyChanged(session.profileId);
      }
    }
  }
  /** As the Host serves it: a listed page tab's stored icon, awake or not. */
  async icon(tabId: string, iconRef: string, row: Tab | undefined): Promise<string | null> {
    BrowserTabIconInputSchema.parse({ tabId, iconRef });
    const stored = row?.kind === "page" && row.iconRef === iconRef;
    return BrowserTabIconResultSchema.parse({ favicon: stored ? iconData : null }).favicon;
  }
  /**
   * A listed page or window tab's still, as served by the Host.
   * The mock has carried every one that can be shown, and none of one that cannot. A phone's
   * screen is not on the media plane, and the Home keeps no still of it.
   */
  async still(
    tabId: string,
    have: string | undefined,
    row: Tab | undefined,
  ): Promise<BrowserTabStillResult> {
    BrowserTabStillInputSchema.parse({ tabId, ...(have === undefined ? {} : { have }) });
    if (!row || (row.kind !== "page" && row.kind !== "window") || row.state === "unavailable")
      return { still: null };
    const revision = `mock:${row.title}`;
    if (have === revision) return { still: null, unchanged: true };
    return BrowserTabStillResultSchema.parse({
      still: {
        height: 600,
        image: `data:image/png;base64,${mockBrowserPageImage(row.title)}`,
        revision,
        width: 960,
      },
    });
  }
  readonly #displayPictures = new Map<string, MockPagePicture>();
  /**
   * What the mock media link draws for a window tab's own subscription
   * (`{ kind: "display", source: { kind: "tab" } }`): its live picture while the tab is open, and
   * none while it sleeps (the Home then says asleep and serves its still) or is unavailable. As
   * the Home refuses it, a phone tab has none: its screen shows on the display socket.
   */
  displayPicture(row: Tab | undefined): MockPagePicture | null {
    if (row?.kind !== "window" || row.state !== "open") return null;
    const image = decodedPageImage(row.title);
    const held = this.#displayPictures.get(row.tabId);
    if (held?.image === image) return held;
    const picture: MockPagePicture = {
      image,
      geometry: {
        rasterWidth: 960,
        rasterHeight: 600,
        surfaceId: BrowserSurfaceIdSchema.parse(row.tabId),
        viewportWidth: 960,
        viewportHeight: 600,
        geometryRevision: (held?.geometry.geometryRevision ?? 0) + 1,
      },
    };
    this.#displayPictures.set(row.tabId, picture);
    return picture;
  }
  #notify(key: string): void {
    for (const listener of this.#watchListeners.get(key) ?? []) listener();
  }
  /**
   * Each watched tab's control state and picture, or one tab's: a resized page restarts only its
   * own picture.
   */
  #views(only?: string): void {
    const snapshot = this.#snapshot();
    for (const [key, watch] of this.#watches) {
      if (only !== undefined && key !== only) continue;
      const [sessionId, surfaceId] = JSON.parse(key) as [string, string];
      const session = snapshot.browserSessions.find((session) => session.id === sessionId);
      const tab =
        session?.state === "ready" && session.catalog?.tabs.some((tab) => tab.id === surfaceId)
          ? session.surfaces.find((tab) => tab.id === surfaceId)
          : undefined;
      // A Cloud Computer's pooled browser admits no viewer while it wakes, starts or fails.
      const pool = snapshot.browserPools?.find(
        (report) => report.runnerId === session?.placement.runnerId,
      );
      const waking = pool !== undefined && !["running", "preparing", "parked"].includes(pool.phase);
      if (
        !tab ||
        waking ||
        snapshot.connection !== "connected" ||
        snapshot.session !== "authenticated"
      ) {
        const recoverable =
          snapshot.session === "authenticated" &&
          (tab !== undefined || snapshot.connection !== "connected");
        const status = recoverable ? "connecting" : "unavailable";
        if (watch.state.status !== status) {
          watch.state = { ...emptyWatch, status };
          watch.picture = null;
          this.#notify(key);
        }
        continue;
      }
      const size = this.#viewports.get(key);
      const capture = this.#crops.get(key);
      const geometry: BrowserPictureGeometry = {
        // The fixture is one 960×600 picture: drawn at the page's width, never stretched.
        rasterWidth: 960,
        rasterHeight: 600,
        surfaceId: BrowserSurfaceIdSchema.parse(surfaceId),
        viewportWidth: size?.width ?? 960,
        viewportHeight: size?.height ?? 600,
        geometryRevision: (size?.revision ?? 0) + 1,
        ...(capture ? { capture } : {}),
      };
      const image = decodedPageImage(tab.title);
      const held = watch.picture;
      const samePicture =
        held !== null &&
        held.image === image &&
        held.geometry.viewportWidth === geometry.viewportWidth &&
        held.geometry.viewportHeight === geometry.viewportHeight &&
        held.geometry.geometryRevision === geometry.geometryRevision &&
        held.geometry.capture?.revision === geometry.capture?.revision;
      const input = sessionId === sessionIdForBasicInput ? ("basic" as const) : undefined;
      if (samePicture && watch.state.status === "live" && watch.state.input === input) continue;
      watch.state = { ...(input ? { input } : {}), admitted: true, status: "live", error: null };
      if (!samePicture) watch.picture = { image, geometry };
      this.#notify(key);
    }
  }
  #tick(): void {
    const snapshot = this.#snapshot();
    if (
      this.#scripted ||
      snapshot.session !== "authenticated" ||
      snapshot.connection !== "connected"
    )
      return;
    const now = this.#now().getTime();
    const tick = Math.floor((now - this.#started) / 8000);
    if (tick !== this.#catalogTick) {
      this.#catalogTick = tick;
      const browserSessions = snapshot.browserSessions.map((session) => {
        if (session.id !== sessionId(0) || session.state !== "ready" || !session.catalog)
          return session;
        const tabs = session.catalog.tabs.filter((tab) => tab.id !== "mock-changing-tab");
        if (tick % 2 === 1)
          tabs.push({
            ...tabs[0]!,
            id: BrowserSurfaceIdSchema.parse("mock-changing-tab"),
            title: "Fresh restaurant suggestions",
            documentId: `mock-changing-document-${tick}`,
            order: 100,
            openerId: null,
          });
        return {
          ...session,
          catalog: {
            ...session.catalog,
            revision: session.catalog.revision + 1,
            inventoryRevision: (session.catalog.inventoryRevision ?? 0) + 1,
            tabs,
          },
          surfaces: tabs.map(
            (tab, index) =>
              session.surfaces.find((surface) => surface.id === tab.id) ?? {
                active: index === 0,
                id: tab.id,
                title: tab.title,
                url: `${tab.site}/recommendations`,
              },
          ),
        };
      });
      const updated = { ...snapshot, browserSessions };
      this.#update(updated);
    }
    const current = this.#snapshot();
    const liveRuns = new Map(
      current.runQueue
        .filter((run) => run.status === "running" || run.status === "waiting")
        .map((run) => [run.threadId, run.id]),
    );
    let recorded = false;
    const uses = [...current.browserUses];
    for (const session of current.browserSessions) {
      if (session.state !== "ready") continue;
      for (const tab of session.catalog?.tabs ?? [])
        for (const occupant of tab.occupants) {
          const threadId = taskOf(occupant);
          const runId = occupant.acting && threadId ? liveRuns.get(threadId) : undefined;
          if (
            !threadId ||
            !runId ||
            uses.some(
              (use) => use.sessionId === session.id && use.runId === runId && use.tabId === tab.id,
            )
          )
            continue;
          recorded = true;
          const at = this.#now().toISOString();
          uses.push({
            sessionId: session.id,
            threadId,
            runId,
            tabId: tab.id,
            firstUsedAt: at,
            lastUsedAt: at,
            pageTitle: tab.title,
            pageSite: tab.site,
          });
        }
    }
    if (recorded) this.#update({ ...current, browserUses: uses });
    this.#seq++;
    const animatedRuns = new Set<string>();
    for (const session of this.#snapshot().browserSessions) {
      if (session.state !== "ready" || !session.catalog) continue;
      for (const tab of session.catalog.tabs) {
        if (tab.availability !== "ready") continue;
        for (const occupant of tab.occupants.filter((occupant) => occupant.acting)) {
          const threadId = taskOf(occupant);
          const runId = threadId ? liveRuns.get(threadId) : undefined;
          if (!threadId || !runId || animatedRuns.has(runId)) continue;
          animatedRuns.add(runId);
          const phase = (now - this.#started) / 2000 + tab.title.length;
          // As the runtime does, a pointer is labelled with the page's current geometry.
          const geometry = this.#viewports.get(this.#key(session.id, tab.id));
          const activity = TabPlaceActivitySchema.parse({
            tabId: tab.id,
            threadId,
            runId: RunIdSchema.parse(runId),
            generation: 1,
            seq: this.#seq,
            order: ++this.#order,
            at: now,
            expiresAt: now + 15000,
            pointer: { x: 0.5 + Math.sin(phase) * 0.25, y: 0.5 + Math.cos(phase * 0.7) * 0.25 },
            geometryRevision: (geometry?.revision ?? 0) + 1,
          });
          this.activity.apply({ type: "host.place-activity", activity });
          if (!this.#nativeReferences.has(runId)) {
            this.#nativeReferences.add(runId);
            this.#entered(runId, threadId, {
              place: PlaceIdentitySchema.parse({
                kind: "browser",
                sessionId: session.id,
                surfaceId: tab.id,
              }),
              title: tab.title,
              site: originOf(tab.site),
            });
          }
        }
      }
    }
    // A task working on a phone or a Mac app has entered that place, as the Host records it.
    for (const machine of current.machines)
      for (const held of machine.computerUse?.sessions ?? []) {
        const heldThread = taskOf(held);
        const runId = heldThread ? liveRuns.get(heldThread) : undefined;
        const app = held.apps.find((candidate) =>
          held.actingAppKeys.includes(computerAppIdentityKey(candidate)),
        );
        // Only work acting there now has entered it; a Run acting in a page is there instead.
        if (
          !heldThread ||
          !runId ||
          animatedRuns.has(runId) ||
          (held.display ? !held.actingDisplay : !app)
        )
          continue;
        const reference = `${heldThread}:${runId}:${machine.id}:${held.display ? "phone" : "app"}`;
        if (this.#nativeReferences.has(reference)) continue;
        this.#nativeReferences.add(reference);
        this.#entered(runId, heldThread, {
          place: PlaceIdentitySchema.parse(
            held.display || !app
              ? { kind: "phone", machineId: machine.id, display: "main" }
              : { kind: "app", machineId: machine.id, appKey: computerAppIdentityKey(app) },
          ),
          title: held.display || !app ? machine.name : app.displayName,
          site: null,
        });
      }
    this.#views();
  }
  dispose(): void {
    this.input.dispose();
    if (this.#timer !== null) clearInterval(this.#timer);
    if (this.#loadTimer !== null) clearTimeout(this.#loadTimer);
    this.#loadTimer = null;
    this.#loads.clear();
    this.activity.dispose();
    this.#nativeReferences.clear();
    this.#watches.clear();
    this.#watchListeners.clear();
  }
}

/** A page's origin, as the Host records a place's site; null for one with none. */
function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** The world session a page tab lives in now, by its surface. */
function pageSessionOf(
  snapshot: { readonly browserGroups?: readonly PersonalTabLineage[] | undefined },
  tabId: string,
): string | null {
  return (
    snapshot.browserGroups?.find((group) => group.tabs?.some((tab) => tab.id === tabId))?.session
      .id ?? null
  );
}
