import { releaseWorkspaceBrowsers } from "./browser-controller.js";
import { unwrapRpcResult, rpcErrorStatus, mutationIdempotencyKey } from "./rpc-result.js";
import { getAccess, setAccess } from "../access/client.js";
import { presenceSubject, sendWithPresence, type PresenceProver } from "./presence.js";

import { sameFields, transcriptWork } from "./thread-scope.js";
import { homeFailureText } from "./failure-text.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { deviceAllowed, unsupportedVersionCloseCode } from "@opensteer/protocol";
import type {
  PluginChange,
  PluginResourceCategory,
  RemovedDeviceSummary,
} from "@opensteer/protocol";
import { removedDeviceForEnvironment, removedDeviceLabel } from "./execution-computers.js";
import {
  clientLoginId,
  clientScopeKey,
  createConnectionController,
  type ClientScope,
  type ClientConnectionState,
  type ConnectionAttempt,
  type ConnectionController,
  type ConnectionLease,
  type ConnectionPresentation,
  probeAnsweredByFrames,
} from "../connections/connection-controller.js";
import {
  classifyClientFailure,
  ClientOperationError,
  unrefTimer,
} from "../connections/operation-error.js";
import { HostTransportError } from "../connections/host-transport-error.js";
import { HostResponseDeadline } from "../connections/host-response-deadline.js";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { assertMessageLogin, disposeMessageOutbox } from "./message-outbox.js";
import { nameConnectionFromHost } from "./host-connection.js";
import type { TranscriptItem } from "@opensteer/protocol/transcript";
import { MessageIdSchema, utf8ByteLength, type AuthSessionId } from "@opensteer/core";
import type { PersonalStreamCache } from "./personal-stream-cache.js";
import { needsYouEntryKey } from "./needs-you.js";
import { withThreadState } from "./optimistic-command-patches.js";
import { ScopedThreadReader, TranscriptBodies, transcriptBodyKey } from "./scoped-thread-reader.js";
import { nodeTranscriptCard, transcriptCard } from "./transcript-item-view.js";
import { displayedItemIds } from "./thread-transcript-store.js";
import {
  scopedPersonalApiVersion,
  personalDetailFrameMaxBytes,
  affectedPersonalSubscriptions,
  personalShellSettledTasks,
} from "@opensteer/protocol/personal-sync";
import { pluginCategoryResources, type PersonalResourceKind } from "@opensteer/protocol/resources";
import type { PersonalShellStore } from "./personal-shell-store.js";
import { PersonalResourceReads, type ResourceInterest } from "./personal-resource-reads.js";
import {
  savedStartWaitMs,
  ScopedPersonalStream,
  type SavedStartPolicy,
} from "./scoped-personal-stream.js";
import type { ClientCommandInput } from "./device-commands.js";
import type { HostClient } from "./client.js";
import {
  clientCommandSchema,
  deviceAccessCommand,
  type MachineAccessUpdateInput,
} from "./device-commands.js";
import { BrowserProfileIdSchema, DeviceIdSchema, RunnerIdSchema } from "@opensteer/core";
import { createIphoneSetupPort, type IphoneSetupPort } from "./iphone-setup.js";
import { clearRunPageViews } from "./run-page-memory.js";
import { clearRunPlacePictures } from "./run-place-picture.js";
import { ReferenceStore } from "../references/store.js";
import { TranscriptFileController } from "./transcript-files.js";
import { AssetUrlStore, type AssetRoute } from "./asset-urls.js";
import {
  isSettledInputMutationError,
  openWaitingMessageEditor,
  type WaitingMessageEditorPort,
} from "./waiting-message-editor.js";
import { familyAutomations } from "./task-family.js";
import { catalogModelDisplayName } from "./model-catalog.js";
import type { NodeDetailSubscription, NodeDetailSnapshot } from "./node-detail.js";
import { BrowserCursorStore } from "./browser-cursor.js";
import type { AgentConnectionId, AgentLive } from "@opensteer/core";
import type { PersonShowMessage, PluginEngineStateView } from "@opensteer/protocol";
import { sharedDisplayStreams } from "../integrations/phone-display-stream.js";
import { BrowserPasskeys, type BrowserPasskeyPort } from "./browser-passkeys.js";
import { BrowserEditingStore } from "./browser-editing.js";
import { BrowserPreferences } from "./browser-preferences.js";
import type { HostCapability as AuthorityHostCapability } from "@opensteer/deployment-authority";
import type { NativeViewerSource } from "./surfaces.js";
import { DeviceTabs, type SavedDeviceTabs } from "./device-tabs.js";
import { TabStore } from "./tab-store.js";
import { createTabsClient, type TabsClientPort } from "./tabs-client.js";
import { TabViewers } from "./tab-viewers.js";
import { BrowserSurfaceIdSchema, type Tab, type TabId } from "@opensteer/core";
import { BrowserHistoryClient } from "./browser-history.js";
import type { BrowserPreferencesStorage } from "./browser-preferences.js";
import { computerViewMethods } from "./computer-views.js";
import { OwnerViewRecords } from "./owner-view-records.js";
import { machineSelfRunnerId } from "./device-projection.js";
import { ViewerScope, viewerScopeOf } from "./viewer-scope.js";
import {
  ModelSelectionSchema,
  ExecutionNodeIdSchema,
  RequestIdSchema,
  type QuietTaskDays,
  type PersonName,
  RunIdSchema,
  SequenceSchema,
  TaskGroupIdSchema,
  normalizeTaskGroupName,
  ThreadIdSchema,
  ThreadTitleSchema,
  TimeZoneSchema,
  type MessageOrigin,
  defaultTaskSymbol,
  emptyExecutionPreferences,
  zeroSequence,
  idleTaskWork,
  taskWorkOutstanding,
  type AssignmentSummary,
  type AssignmentView,
  type Attachment,
  type ExecutionPreferences,
  type NotificationView,
  type RunId,
  type Sequence,
  type Thread,
  type ThreadAccessMode,
  type ThreadVisit,
  type IconName,
  type MessageRevisionView,
  archiveDownloadPresenceAction,
  presenceHeader,
  presenceRequiredReason,
} from "@opensteer/core";
import { hostApiVersions, setApiVersionQuery } from "@opensteer/deployment-authority";
import {
  DisplayProducerSourceSchema,
  HostApiErrorSchema,
  HostToClientMessageSchema,
  WorkspaceResultSchema,
  type WorkspaceRequest,
  type WorkspaceResult,
  browserUsageRunBatchSize,
  includeDeviceAccessRequests,
  type BrowserSessionUsageProjection,
  type HostApiClient,
  type BrowserTabStillResult,
  type HostApiCommand,
  type HostApiCommandInput,
  type HostApiCommandOutput,
  type HostToClientMessage,
  type RealtimeFrameDiagnostic,
} from "@opensteer/protocol";
import { BrowserWatchStore, browserCommandNeedsNoView } from "./browser-watch.js";
import type {
  BrowserCommand,
  BrowserFrameStore,
  BrowserSessionSummary,
  CreateThreadInput,
  BrowserProfileSummary,
  EnvironmentSummary,
  HarnessSummary,
  HostSnapshot,
  ComputerViewRemovedListener,
  MachineAccessHistoryPage,
  MachineAccessUpdateOutcome,
  HostClient as OwnerViewHostClient,
  TaskEntry,
  TaskListState,
  TaskGroupPlacement,
  TaskPlacement,
  ThreadSummary,
  WaitingMessageEditor,
} from "./client.js";
import {
  HostClientRequestError,
  mainDoneTasks,
  requestReviewRequired,
  resourceBackedFields,
  type RequestView,
} from "./client.js";
import { trackSnapshot, type SnapshotReader } from "./host-snapshot-store.js";
import { browserProfileHomeCommand } from "./browser-access.js";
import type { ExecutionChoice, ExecutionSelection } from "./execution-preferences.js";
import { createHttpHostApiClient, hostRpcGetRequest } from "./host-api-client.js";
import { threadInDirectory } from "./host-snapshot-selectors.js";
import { RunPlaceStore, type RunPlace } from "./run-place.js";
import { heldThread, taskList, taskPlacementNow } from "./task-list.js";
import {
  browserViewerGraceMs,
  type ClientLifecycle,
  type ClientNetworkState,
  type ClientVisibility,
  type RealtimeLiveness,
} from "./lifecycle.js";
import { PlaceActivityStore } from "./place-activity.js";
import { placeByKey } from "./places.js";
import { compareTaskOrder, mergeTaskEntries } from "./task-entries.js";
import { listRowId, TaskGroupChanges, type TaskGroupChange } from "./task-groups.js";
import { FencedReads, type FencedRead } from "./fenced-reads.js";
import { threadStopTarget } from "./thread-activity.js";
import { isThreadUnread } from "./thread-unread.js";
import { BrowserRestartUnavailable } from "./browser-sleep.js";
import { ThreadStateProjection, type CompactThreadFields } from "./thread-state.js";

type HostCapability = AuthorityHostCapability;

const defaultReconnectBaseDelayMs = 300;
const defaultReconnectMaxDelayMs = 12_000;

/** Notification ids remembered after delivery, enough to cover every socket's copy. */
const rememberedNotificationIds = 256;
const scopedRealtimeTypes = new Set([
  "host.snapshot",
  "host.changes",
  "host.synchronized",
  "host.removed",
  "host.resource",
  "host.live",
  "host.text",
]);

type Fetch = typeof globalThis.fetch;
/** Where tasks and groups were just put, by ID, in the order they were. */
type ShownPlacements = readonly (readonly [id: string, placement: TaskPlacement])[];
type Timer = ReturnType<typeof globalThis.setTimeout>;
const handshakeDiagnosticCooldownMs = 0;
const handshakeDiagnosticDeadlineMs = 5_000;
const realtimeAttachDeadlineMs = 15_000;

interface SocketEventMap {
  close: CloseEvent;
  error: Event;
  message: { readonly data: unknown };
  open: Event;
}

export interface WebSocketClient {
  binaryType: "arraybuffer" | "blob";
  readonly readyState: number;
  addEventListener<Type extends keyof SocketEventMap>(
    type: Type,
    listener: (event: SocketEventMap[Type]) => void,
    options?: AddEventListenerOptions,
  ): void;
  close(code?: number, reason?: string): void;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
}

/** Whom a realtime socket was opened for. */
interface SocketViewer {
  readonly deploymentId: string | null;
  readonly userId: string | null;
}

export type HostCapabilityReader = (options?: {
  readonly revalidate: boolean;
}) => Promise<readonly HostCapability[]>;

export interface HttpHostClientOptions {
  readonly presentation?: ConnectionPresentation;
  readonly connectionController?: ConnectionController;
  readonly clientScope?: () => ClientScope | null;
  readonly iphoneSetup?: import("@opensteer/protocol/desktop").DesktopIphoneSetupBridge;
  readonly assetRoute?: AssetRoute;
  readonly desktopMedia?: boolean;
  readonly streamCache?: PersonalStreamCache;
  /** Only use "immediate" with storage bound to the locally held login. Defaults to "after-confirmation". */
  readonly savedStart?: SavedStartPolicy;
  /**
   * Keeps the open tabs with the saved state, to list and use with no Host, and what is done to
   * them then. Only with an "immediate" start. The Runner this device is names its own profiles.
   */
  readonly savedTabs?: {
    readonly localRunnerId: () => string | null;
    readonly subscribe?: (listener: () => void) => () => void;
  };
  readonly cacheDeploymentId?: string;
  readonly passkeys?: BrowserPasskeyPort;
  /** How this device proves the person present when the Home asks (`presence.ts`). */
  readonly presence?: PresenceProver;
  /** The viewer's command platform for exact baseline shortcut projection. */
  readonly viewerPlatform?: "mac" | "pc";
  /** This app and device, stated with each message a person sends from it. */
  readonly origin?: Omit<MessageOrigin, "timeZone">;
  /** Verified by the connection owner for this client’s attachment. Null is unknown. */
  readonly capabilities?: readonly HostCapability[] | null | HostCapabilityReader;
  /** The current version from this attachment's last verified Home descriptor. */
  readonly currentApiVersion?: () => number | undefined;
  readonly browserPreferencesStorage?: BrowserPreferencesStorage;
  /** The Host said Opensteer moved to another computer: the app reads its account's list again. */
  readonly onMoved?: () => void;
  /** The Host's origin. There is no ambient default: a React Native bundle has
   * no document to read one from, and a renderer may address another Host. */
  readonly baseUrl: string | URL;
  readonly fetch?: Fetch;
  /** Synchronous read of the cached Authorization header for direct binary media (mobile). */
  readonly authorizationHeader?: () => string | null;
  /** Async refresh of the Authorization header when direct binary media hits a stale credential. */
  readonly refreshAuthorizationHeader?: () => Promise<string | null>;
  /** See `HttpHostApiClientOptions.pacedUploads`. */
  readonly pacedUploads?: boolean;
  /** Absent means the platform reports nothing, and the client never suspends. */
  readonly lifecycle?: ClientLifecycle;
  readonly random?: () => number;

  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  /** Opening and probe deadlines for this platform's realtime transport. */
  readonly realtimeLiveness?: RealtimeLiveness;
  /** Where a platform keeps a record of realtime frames this client could not read. */
  readonly reportRealtimeFrame?: (record: RealtimeFrameDiagnostic) => void;

  readonly prepareSocket?: () => Promise<unknown>;
  readonly webSocketFactory?: (url: string) => WebSocketClient;
}

// Keep thumbnails across remounts without retaining unbounded file bytes on phones.
const attachmentCacheByteBudget = 32 * 1024 * 1024;

type AttachmentRead = {
  readonly controller: AbortController;
  readonly promise: Promise<Blob>;
  callers: number;
};

export class HttpHostClient {
  readonly #presence: PresenceProver | undefined;
  readonly browserPasskeys: BrowserPasskeys;
  readonly iphoneSetup: IphoneSetupPort | undefined;
  readonly browserHistory: BrowserHistoryClient;
  readonly browserPreferences: BrowserPreferences;
  readonly retainComputerView: OwnerViewHostClient["retainComputerView"];
  readonly #viewer = new ViewerScope();
  readonly #attachmentReads = new Map<string, AttachmentRead>();
  readonly #attachmentCache = new Map<string, Blob>();
  #attachmentCacheBytes = 0;
  readonly #ownerViews = new OwnerViewRecords();
  readonly #computerViewRemovedListeners = new Set<ComputerViewRemovedListener>();
  subscribeComputerViewRemoved = (listener: ComputerViewRemovedListener): (() => void) => {
    this.#computerViewRemovedListeners.add(listener);
    return () => this.#computerViewRemovedListeners.delete(listener);
  };
  #computerViews: { clear(): void; setConnected(connected: boolean): void } = {
    clear: () => undefined,
    setConnected: () => undefined,
  };
  readonly closeComputerView: OwnerViewHostClient["closeComputerView"];
  readonly renewComputerView: OwnerViewHostClient["renewComputerView"];
  readonly listComputerAppWindows: OwnerViewHostClient["listComputerAppWindows"];
  readonly listApprovedComputerApps: OwnerViewHostClient["listApprovedComputerApps"];
  readonly assetUrls: AssetUrlStore;
  readonly references: ReferenceStore;
  readonly transcriptFiles: TranscriptFileController;
  readonly rpc: HostApiClient;
  readonly #baseUrl: URL;
  readonly #stream: ScopedPersonalStream;
  readonly initialSavedState?: Promise<void>;
  readonly #prepareSocket: HttpHostClientOptions["prepareSocket"];
  readonly #currentApiVersion: HttpHostClientOptions["currentApiVersion"];
  #probe: { nonce: string; finish(): void; abort(): void } | undefined;
  #handshakeDiagnostic:
    { readonly controller: AbortController; readonly explicit: boolean } | undefined;
  #handshakeDiagnosticAfter = 0;
  readonly #realtimeLiveness: HttpHostClientOptions["realtimeLiveness"];
  #lastRealtimeFrameAt = 0;
  #attachDeadline: Timer | undefined;
  #openDeadline: Timer | undefined;
  readonly #reportRealtimeFrame: HttpHostClientOptions["reportRealtimeFrame"];
  #socket: WebSocketClient | null = null;
  readonly connection: ConnectionController;
  readonly #ownsConnection: boolean;
  readonly #clientScope: (() => ClientScope | null) | undefined;
  #connectionFailed: ((error: unknown) => void) | null = null;
  #connectionAdmit: (() => void) | null = null;
  #admittedSession: { readonly scopeKey: string; readonly sessionId: AuthSessionId } | null = null;
  #socketCloseReason: string | undefined;
  #backgroundShellGeneration: number | undefined;
  #load: Promise<void> | undefined;
  #resolveLoad: (() => void) | undefined;
  readonly #resources: PersonalResourceReads;
  readonly #environmentCatalogs = new Map<string, EnvironmentSummary["harnessCatalogs"]>();
  /**
   * Each task's reader, parked while the task is not shown and reused for as long as the stream
   * keeps the task's scope, so showing it again draws its rows in the first frame.
   */
  readonly #scopeReaders = new Map<string, ScopedThreadReader>();
  readonly #bodies = new TranscriptBodies();
  readonly #threadReaders = new Map<string, () => void>();
  readonly #shellEntries = new WeakMap<Parameters<typeof compactThread>[0], TaskEntry>();
  /** Task page reads, fenced by the viewer and the shell cut they extend. */
  readonly #taskReads = new FencedReads({
    epoch: () => `${this.#viewerGeneration}:${this.#shellCut}`,
  });
  /** Counts shell cuts: a repair or a new attach replaces the rows pages were read against. */
  #shellCut = 0;
  /** Open tasks read past the shell's settled window, the cut they extend, and where they go on. */
  #openPages: OpenTaskPages | undefined;
  /** Running and waiting tasks past the shell's active window, and where they go on. */
  #activePages: readonly TaskEntry[] = [];
  #activeCursor: string | null = null;
  /** Done as the Host counted it, read to `#doneDepth`, stamped with what it was read against. */
  #donePages:
    | {
        readonly stamp: string;
        readonly entries: readonly TaskEntry[];
        readonly window: TaskListState["window"];
      }
    | undefined;
  /** Settled open rows the person has asked to see; and Done rows (0 until Done opens). */
  #openDepth: number = personalShellSettledTasks;
  #doneDepth = 0;
  /** Counts pushes that may move Done membership: a Done read from before one is read again. */
  #doneCountTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Done's count, with the Host sequence it was read at. One rule sets it: a count from the Host
   * (a first page or the count-only read) replaces the held one when it was read at the same or
   * a later sequence. Nothing else can set it, so no arrival order can put an older count back.
   */
  #doneCount: { readonly count: number; readonly asOf: bigint } | undefined;
  /** The latest sequence at which a pushed change may have moved Done's membership. */
  #doneChangedAt = -1n;
  /** The held open and active lists, as last built, and what they were built from. */
  #openCache:
    | {
        readonly tasks: ReadonlyMap<string, unknown>;
        readonly openPages: unknown;
        readonly activePages: readonly TaskEntry[];
        readonly byId: Map<string, TaskEntry>;
        readonly open: readonly TaskEntry[];
        readonly active: readonly TaskEntry[];
      }
    | undefined;
  /** Counts the times a person opened Done; each reads it again from its first page. */
  #doneOpens = 0;
  /** Tasks the shell removed in this cut: a page read before cannot bring one back. */
  readonly #removedTasks = new Set<string>();
  #publishedShell: ReturnType<ScopedPersonalStream["shell"]["getSnapshot"]> | undefined;
  #syncedAttachment: number | undefined;
  readonly #fetch: Fetch;
  /** Each subscription is a reader: what its listener reads stays watched while it is subscribed. */
  readonly #listeners = new Map<() => void, ResourceInterest>();
  /** A task's assignment reads, fenced by its viewer and its synchronized detail. */
  readonly #assignmentReads = new FencedReads({ epoch: () => String(this.#viewerGeneration) });
  readonly #detailReadsWaiting: (() => void)[] = [];
  #detailReadsActive = 0;
  /** When each assignment was last pushed, by a counter a read notes as it begins. */
  readonly #assignmentPushes = new Map<string, number>();
  #assignmentPushCount = 0;
  readonly #automationReads = new Map<string, { again: boolean }>();
  /**
   * Per currently shown conversation whose browser usage has been freshly read
   * and not since invalidated, the Runs that read covered. Cleared whenever the
   * task is left, so revisiting always revalidates while `#browserUses` keeps
   * last known usage visible for first paint until the reader is swept.
   */
  readonly #browserUsageRead = new Map<string, Set<string>>();
  readonly #browserUsageReads = new Map<string, { again: "full" | "missing" | null }>();
  #browserUsageEpoch = 0;
  readonly #browserUsageStaleAt = new Map<string, number>();
  #browserUsageAllStaleAt = 0;
  readonly #browserUses = new Map<string, readonly BrowserSessionUsageProjection[]>();
  /**
   * The shape a conversation's Runs were last collected from: a streamed reply
   * changes none of it, so it is not walked again for each word.
   */
  readonly #browserUsageRunSources = new Map<string, readonly unknown[]>();
  /**
   * When each Mac session last had its presence patched, against a
   * counter a bootstrap notes before it reads: a bootstrap answer older than a
   * patch keeps the patch rather than putting the older page back.
   */
  readonly #presenceMarks = new Map<string, number>();
  #presenceCounter = 0;
  readonly #tabs = new TabStore();
  /** The page session each tab's viewer is bound to (from activation or open tab resource). */
  readonly #pageSessions = new Map<string, string>();
  /** Page sessions hinted by the catalog or an open command, invalidatable on a stale target. */
  readonly #resourceBoundPages = new Map<string, string>();
  /** Resource bindings rejected as stale (tabId -> rejected sessionIds) so in-flight reads cannot reinstall them. */
  readonly #rejectedResourceBindings = new Map<string, Set<string>>();
  /** Monotonic counter incremented when a tab resource read begins or a command binds a page. */
  #tabBindingEpoch = 0;
  /** Epoch at which the currently applying tab resource read began. */
  #currentTabReadEpoch = 0;
  /** Epoch of the latest command binding per page tab. */
  readonly #activatedPageEpoch = new Map<string, number>();
  readonly #viewers = new TabViewers();
  tabViewer(tabId: string) {
    return this.#viewers.get(tabId, this.#snapshot.machines);
  }
  invalidatePageBinding(tabId: string, expectedSessionId?: string): boolean {
    const rejectedSession = this.#resourceBoundPages.get(tabId);
    if (!rejectedSession) return false;
    if (expectedSessionId !== undefined && rejectedSession !== expectedSessionId) return false;
    this.#resourceBoundPages.delete(tabId);
    let rejected = this.#rejectedResourceBindings.get(tabId);
    if (!rejected) {
      rejected = new Set();
      this.#rejectedResourceBindings.set(tabId, rejected);
    }
    rejected.add(rejectedSession);
    if (this.#pageSessions.get(tabId) === rejectedSession) this.#pageSessions.delete(tabId);
    this.#viewers.delete(tabId);
    this.#update(this.#snapshot);
    return true;
  }
  #tabRows: ReadonlyMap<TabId, Tab> | null = null;
  #tabInventoryComplete = false;
  browserViewerSurface(sessionId: string, surfaceId: string) {
    return (
      this.#targetedControl.surface(sessionId, surfaceId) ??
      this.#targetedWatch.surface(sessionId, surfaceId)
    );
  }
  readonly #placeActivity = new PlaceActivityStore();
  readonly #runPlaces = new RunPlaceStore();
  readonly #targetedControl = new BrowserWatchStore(
    (sessionId, surfaceId, asleep) =>
      this.#targetedBrowserSocket(sessionId, surfaceId, "control", asleep),
    "control",
    (sessionId, message, surfaceId) => {
      this.#browserCursor.receive(sessionId, message);
      this.browserPasskeys.receive(sessionId, surfaceId, message);
      if (message.type === "browser.popup.opened") {
        const opener = message.openerSurfaceId ?? surfaceId;
        for (const listener of this.#browserPopups.get(`${sessionId}:${opener}`) ?? [])
          listener(message.surfaceId);
      }
      if (message.type === "browser.snapshot")
        this.#browserEditing.negotiate(
          sessionId,
          message.editingVersion,
          surfaceId,
          message.clipboard,
          message.basicInput,
        );
      else this.#browserEditing.receive(sessionId, message, surfaceId);
      if (message.type === "browser.surface") {
        if (
          this.#resourceBoundPages.get(surfaceId) === sessionId &&
          (message.surface === null || message.surface.state === "suspended")
        )
          this.invalidatePageBinding(surfaceId, sessionId);
        else this.#update(this.#snapshot);
      }
      if (message.type === "browser.snapshot" || message.type === "browser.dialog.changed")
        this.#patchBrowserSession(sessionId, { dialog: message.dialog });
    },
    (attempt, unreadableFrames) =>
      this.#reconnectDelay(attempt, unreadableFrames ? 5 * 60_000 : undefined),
    (sessionId, surfaceId, hadSurface) => {
      this.#browserEditing.disconnect(sessionId, surfaceId);
      this.browserPasskeys.disconnect(sessionId, surfaceId);
      if (hadSurface) this.#update(this.#snapshot);
    },
    (sessionId, surfaceId, code) => {
      // A stale resource-bound session/target can end with 4002 before browser.surface arrives;
      // drop that exact session's hint once so SelectedPlace falls back to activateTab (never on 4003).
      if (code === 4002 && this.#resourceBoundPages.get(surfaceId) === sessionId)
        this.invalidatePageBinding(surfaceId, sessionId);
    },
    () => this.#capabilities?.includes("browser-control-retarget-v1") === true,
  );
  readonly #targetedWatch = new BrowserWatchStore(
    (sessionId, surfaceId) => this.#targetedBrowserSocket(sessionId, surfaceId, "watch"),
    "watch",
    (_sessionId, message) => {
      if (message.type === "browser.surface") this.#update(this.#snapshot);
    },
    (attempt, unreadableFrames) =>
      this.#reconnectDelay(attempt, unreadableFrames ? 5 * 60_000 : undefined),
    (_sessionId, _surfaceId, hadSurface) => {
      if (hadSurface) this.#update(this.#snapshot);
    },
  );
  #targetedBrowserSocket(
    sessionId: string,
    surfaceId: string,
    mode: "control" | "watch",
    asleep = false,
  ): WebSocketClient {
    if (
      this.#disposed ||
      this.#snapshot.session !== "authenticated" ||
      !this.#browserTargetAllowed(sessionId, surfaceId, asleep)
    )
      throw new Error("The browser target is unavailable.");
    const url = new URL(
      this.#webSocketUrl(`/v1/browser-sessions/${encodeURIComponent(sessionId)}/connect`),
    );
    if (mode === "watch") url.searchParams.set("mode", mode);
    url.searchParams.set("mobileViewport", "1");
    const passkeys = this.browserPasskeys.optIn(this.#capabilities ?? undefined);
    if (mode === "control" && passkeys) url.searchParams.set("passkeys", passkeys);
    if (mode === "control") {
      url.searchParams.set("popups", "1");
      url.searchParams.set("basicInput", "1");
      // Person fill 2 adds offers to save a login the person typed.
      url.searchParams.set("autofill", "2");
    }
    url.searchParams.set("editing", "2");
    return this.#webSocketFactory(url.toString());
  }
  /** A page viewer may attach only to a listed page tab this device activated into that session. */
  #browserTargetAllowed(sessionId: string, surfaceId: string, asleep: boolean): boolean {
    const tab = this.#tabs.get(surfaceId as TabId);
    return (
      tab?.kind === "page" &&
      this.#pageSessions.get(surfaceId) === sessionId &&
      (tab.state === "open" || (asleep && tab.state === "asleep"))
    );
  }
  readonly #browserPopups = new Map<string, Set<(popupId: string) => void>>();
  readonly subscribeBrowserPopups = (
    sessionId: string,
    surfaceId: string,
    listener: (popupId: string) => void,
  ): (() => void) => {
    const key = `${sessionId}:${surfaceId}`;
    const listeners = this.#browserPopups.get(key) ?? new Set();
    listeners.add(listener);
    this.#browserPopups.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#browserPopups.delete(key);
    };
  };
  readonly mediaWebSocketUrl = (): string => this.#webSocketUrl("/v1/media");
  readonly connectComputerDisplay = (
    source: NativeViewerSource,
    options?: { readonly editing?: 1 },
  ): WebSocketClient => {
    if (this.#disposed) throw new Error("The Host client is disposed.");
    const ref = DisplayProducerSourceSchema.parse(source);
    const path =
      ref.kind === "task-session"
        ? `/v1/computer-use/sessions/${encodeURIComponent(ref.sessionId)}/display`
        : `/v1/computer-use/views/${encodeURIComponent(ref.viewId)}/${ref.generation}/display`;
    const url = new URL(this.#webSocketUrl(path));
    url.searchParams.set("sharedInput", "1");
    url.searchParams.set("phoneOwnerControl", "1");
    url.searchParams.set("displayWindow", "1");
    if (options?.editing === 1) {
      url.searchParams.set("editing", "1");
      url.searchParams.set("displayCut", "1");
    }
    if (ref.kind === "task-session" && ref.appKey !== undefined)
      url.searchParams.set("appKey", ref.appKey);
    return this.#webSocketFactory(url.toString());
  };
  readonly subscribeLifecycle = (
    listener: (event: "background" | "foreground" | "network") => void,
  ): (() => void) => {
    this.#lifecycleListeners.add(listener);
    if (this.#visibility === "background") listener("background");
    return () => this.#lifecycleListeners.delete(listener);
  };
  readonly placeActivity = this.#placeActivity.get;
  readonly subscribePlaceActivity = this.#placeActivity.subscribe;
  readonly runPlace = this.#runPlaces.get;
  readonly subscribeRunPlace = this.#runPlaces.subscribe;
  readonly browserWatchState = this.#targetedWatch.get;
  readonly browserViewerState = this.#targetedControl.status;
  readonly subscribeBrowserViewer = this.#targetedControl.subscribeStatus;
  readonly subscribeBrowserWatch = this.#targetedWatch.subscribe;
  async readBrowserContextCandidate(sessionId: string, tabId: string) {
    return unwrapRpcResult(await this.rpc["browser.contextCandidate.get"]({ sessionId, tabId }));
  }
  readonly #tabsClient = createTabsClient({
    store: this.#tabs,
    dispatch: async (command, signal) => {
      const viewer = this.#viewer.generation;
      const result = unwrapRpcResult(
        await this.rpc["commands.dispatch"](command, signal ? { signal } : undefined),
      );
      if (viewer !== this.#viewer.generation)
        throw new HostClientRequestError({
          code: "unauthorized",
          status: 401,
          message: "The signed-in account changed while the tab command was under way.",
        });
      return result as Awaited<ReturnType<TabsClientPort["dispatch"]>>;
    },
    activated: (tab, viewer, wake, source) => {
      // A tab the stream closed while its activation was answering stays closed;
      // one a still-loading list has not reached yet is bound as answered.
      if (this.#tabs.complete && !this.#tabs.get(tab.tabId)) return;
      if (source === "open" && viewer.kind === "page") {
        if (this.#rejectedResourceBindings.get(tab.tabId)?.has(viewer.sessionId)) return;
        this.#resourceBoundPages.set(tab.tabId, viewer.sessionId);
      } else {
        this.#resourceBoundPages.delete(tab.tabId);
        const rejected = this.#rejectedResourceBindings.get(tab.tabId);
        if (viewer.kind === "page" && rejected) {
          rejected.delete(viewer.sessionId);
          if (!rejected.size) this.#rejectedResourceBindings.delete(tab.tabId);
        }
      }
      if (viewer.kind === "page") this.#activatedPageEpoch.set(tab.tabId, ++this.#tabBindingEpoch);
      this.#viewers.set(tab.tabId, viewer, this.#snapshot.machines);
      if (viewer.kind === "page") this.#bindPage(tab, viewer.sessionId);
      else if (viewer.kind === "window" || viewer.kind === "phone")
        this.#acceptOwnerView(viewer.view, wake);
      else this.#update(this.#snapshot);
    },
  });
  readonly openTab = this.#tabsClient.openTab;
  readonly closeTabs = this.#tabsClient.closeTabs;
  readonly reopenTab = this.#tabsClient.reopenTab;
  readonly activateTab = this.#tabsClient.activateTab;
  readonly organizeTabs = this.#tabsClient.organizeTabs;
  readonly updateTabGroup = this.#tabsClient.updateTabGroup;
  readonly deleteTabGroup = this.#tabsClient.deleteTabGroup;
  readonly closeTabGroup = this.#tabsClient.closeTabGroup;
  readonly registerLocalTab = this.#tabsClient.registerLocalTab;
  readonly syncLocalTabs = this.#tabsClient.syncLocalTabs;
  readonly upsertLocalTab = this.#tabsClient.upsertLocalTab;
  readonly patchLocalTab = this.#tabsClient.patchLocalTab;
  readonly markLocalClosed = this.#tabsClient.markLocalClosed;
  /** A person's own view of a window or phone, opened by activating its tab. */
  #acceptOwnerView(view: import("@opensteer/protocol").ComputerView, wake: boolean): void {
    this.#update({
      ...this.#snapshot,
      machines: [...this.#ownerViews.accept(this.#snapshot.machines, view)],
    });
    // Only the person's explicit Open may wake a phone, and only once.
    if (
      wake &&
      view.target.kind === "phone" &&
      view.state === "ready" &&
      this.#snapshot.machines.some(
        (machine) =>
          machine.id === view.machineId &&
          machine.phoneDisplay?.wake === true &&
          machine.computerUse?.ownerViews?.some(
            (held) => held.viewId === view.viewId && held.generation === view.generation,
          ),
      )
    )
      sharedDisplayStreams(this).armAutoWake({
        kind: "owner-view",
        viewId: view.viewId,
        generation: view.generation,
      });
  }
  /**
   * The page session a tab's activation bound: viewers attach to it, and the
   * snapshot names it so the page's view can follow its dialog and viewer state.
   */
  #bindPage(tab: Tab, sessionId: string): void {
    this.#pageSessions.set(tab.tabId, sessionId);
    if (this.#snapshot.browserSessions.some((session) => session.id === sessionId)) {
      this.#update(this.#snapshot);
      return;
    }
    const session: BrowserSessionSummary = {
      id: sessionId,
      access: "read-write",
      attachedRunIds: [],
      dialog: null,
      error: null,
      origin: "person",
      placement: { kind: "runner", runnerId: tab.computer.computerId },
      profileId: tab.profile?.profileId ?? null,
      runtimeId: sessionId,
      state: "ready",
      viewerError: null,
      viewerState: "disconnected",
    };
    this.#update({
      ...this.#snapshot,
      browserSessions: [...this.#snapshot.browserSessions, session],
    });
  }
  async readBrowserTabIcon(tabId: string, iconRef: string): Promise<string | null> {
    return unwrapRpcResult(
      await this.rpc["browser.tabIcon.get"]({
        tabId: BrowserSurfaceIdSchema.parse(tabId),
        iconRef,
      }),
    ).favicon;
  }
  async readBrowserTabStill(tabId: string, have?: string): Promise<BrowserTabStillResult> {
    return unwrapRpcResult(
      await this.rpc["browser.tabStill.get"]({
        tabId: BrowserSurfaceIdSchema.parse(tabId),
        ...(have === undefined ? {} : { have }),
      }),
    );
  }
  tabPreviewSource(
    tabId: string,
    preview: import("@opensteer/core").TabPreview,
  ): import("./tab-preview.js").TabPreviewSource | null {
    if (this.#disposed) return null;
    const deploymentId = this.#snapshot.deploymentId;
    if (!deploymentId) return null;
    const uri = new URL(
      `/v1/tabs/${encodeURIComponent(tabId)}/preview/${encodeURIComponent(preview.ref)}`,
      this.#baseUrl,
    ).toString();
    let auth: string | null = null;
    try {
      auth = this.#authorizationHeader?.() ?? null;
    } catch {
      auth = null;
    }
    // Native images bypass the Host transport. A mobile route without a
    // verified, cached header cannot supply a preview yet.
    if (this.initialSavedState && !auth) return null;
    return {
      uri,
      ...(auth ? { headers: { Authorization: auth } } : {}),
      cacheKey: `${deploymentId}:${tabId}:${preview.ref}`,
      width: preview.width,
      height: preview.height,
    };
  }
  refreshTabPreviewAuth(): Promise<string | null> {
    if (this.#disposed || !this.#refreshAuthorizationHeader) return Promise.resolve(null);
    if (!this.#refreshingPreviewAuth) {
      this.#refreshingPreviewAuth = Promise.resolve()
        .then(() => this.#refreshAuthorizationHeader!())
        .catch(() => null)
        .finally(() => {
          this.#refreshingPreviewAuth = null;
        });
    }
    return this.#refreshingPreviewAuth;
  }
  async exportEverything(): Promise<{ readonly blob: Blob; readonly filename: string }> {
    const url = new URL("/maintenance/v1/archive", this.#baseUrl).toString();
    // It holds the credential key: the Home asks for the person present, proven as for a command.
    const subject = { type: archiveDownloadPresenceAction, input: {} };
    const response = await sendWithPresence({
      sessionId: this.#snapshot.sessionId ?? null,
      prover: this.#presence,
      subject: () => subject,
      send: async (presence) => {
        const sent = await this.#fetch(url, {
          method: "POST",
          ...(presence ? { headers: { [presenceHeader]: presence } } : {}),
        });
        if (sent.ok) return sent;
        const body = (await sent.json().catch(() => null)) as {
          readonly error?: { readonly reason?: unknown; readonly message?: unknown };
        } | null;
        throw new HostClientRequestError({
          code:
            sent.status === 403 ? "forbidden" : sent.status === 409 ? "conflict" : "unavailable",
          status: sent.status,
          ...(body?.error?.reason === presenceRequiredReason
            ? { reason: presenceRequiredReason }
            : {}),
          message:
            sent.status === 409 && typeof body?.error?.message === "string"
              ? body.error.message
              : "Couldn’t download everything. Try again in a moment.",
        });
      },
    });
    const disposition = response.headers.get("content-disposition") ?? "";
    const named = /filename="([^"]+)"/u.exec(disposition)?.[1];
    return {
      blob: await response.blob(),
      filename: named ?? `opensteer-${new Date().toISOString().slice(0, 10)}.tar.gz`,
    };
  }
  async uploadTabPreview(
    tabId: string,
    bytes: Uint8Array,
    mediaType: "image/webp" | "image/jpeg" | "image/png",
    options?: {
      readonly generation?: number;
      readonly url?: string;
      readonly documentId?: string;
    },
  ): Promise<import("@opensteer/core").TabPreview | null> {
    if (this.#disposed || this.#snapshot.session !== "authenticated") return null;
    const url = new URL(`/v1/tabs/${encodeURIComponent(tabId)}/preview`, this.#baseUrl).toString();
    const headers: Record<string, string> = { "content-type": mediaType };
    if (options?.generation !== undefined) headers["x-tab-generation"] = String(options.generation);
    if (options?.url !== undefined) headers["x-tab-url"] = options.url;
    if (options?.documentId !== undefined) headers["x-tab-document-id"] = options.documentId;
    const body =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? (bytes.buffer as ArrayBuffer)
        : (bytes.slice().buffer as ArrayBuffer);
    const response = await this.#fetch(url, {
      method: "PUT",
      headers,
      body,
    });
    if (response.status === 204) return null;
    if (!response.ok) return null;
    const json = (await response.json()) as {
      preview?: import("@opensteer/core").TabPreview | null;
    };
    return json.preview ?? null;
  }
  /** Holds on Threads observed beside the active one, counted per Thread. */
  readonly #observedThreads = new Map<string, number>();
  readonly #threadInputMutationKeys = new Map<string, string>();
  /** The edit leases this device holds, so its own edit never reads as another device's. */
  readonly #editLeases = new Set<string>();
  readonly #deniedAssignments = new Set<string>();
  readonly #threadDeployment = new Map<string, string>();
  #viewerGeneration = 0;
  #sessionGeneration = 0;
  readonly #notificationListeners = new Set<(notification: NotificationView) => void>();
  readonly #pluginChangeListeners = new Set<
    (message: { type: "host.plugins-changed" } & PluginChange) => void
  >();
  #pluginResourceReleases: (() => void)[] | null = null;
  #seenPluginResourceRevision: string | undefined;
  readonly #pluginEngineListeners = new Set<(engine: PluginEngineStateView) => void>();
  readonly #personalRemoteAccessListeners = new Set<() => void>();
  readonly #connectionsListeners = new Set<() => void>();
  readonly #personShowListeners = new Set<(message: PersonShowMessage) => void>();
  readonly #lifecycleListeners = new Set<
    (event: "background" | "foreground" | "network") => void
  >();

  readonly #deliveredNotifications = new Set<string>();
  /**
   * The Deployment, viewer and time zone last reported, or being reported.
   * Every bootstrap compares against it, so only a new viewer or a moved clock
   * sends again.
   */
  readonly #threadState = new ThreadStateProjection();
  readonly #threadRenames = new Map<string, { readonly title: string; readonly token: symbol }>();
  readonly #threadIcons = new Map<string, { readonly icon: IconName; readonly token: symbol }>();
  /**
   * Where the person just put tasks and groups, by ID and in the order they did. A task's is shown
   * until the shell carries the Home's answer to it (`answeredAt`), since a respace moves its
   * neighbours' keys too; a group's until the answer, which carries the groups; a refused one goes
   * at once.
   */
  readonly #taskPlacements = new Map<
    string,
    {
      readonly placement: TaskPlacement;
      readonly token: symbol;
      readonly answeredAt: bigint | null;
      /** It is over as soon as this says so, answered or not. */
      readonly until: (() => boolean) | undefined;
    }
  >();
  /** `#taskPlacements` as the snapshot shows them; a new map whenever they change. */
  #taskPlacementView: ReadonlyMap<string, TaskPlacement> | undefined;
  /**
   * Changes to where tasks and groups stand go out one at a time, in the order the person made
   * them: each is made beside the list the one before it left, so a later one must not reach the
   * Home first.
   */
  #arranging: Promise<unknown> = Promise.resolve();
  readonly #taskGroups = new TaskGroupChanges();

  #activeThreadId: string | null = null;
  readonly #random: () => number;
  readonly #reconnectBaseDelayMs: number;
  readonly #reconnectMaxDelayMs: number;
  readonly #webSocketFactory: (url: string) => WebSocketClient;
  readonly #lifecycleDisposers: (() => void)[] = [];
  #network: ClientNetworkState;
  #visibility: ClientVisibility;
  /**
   * The person cannot see this client and has not for `browserViewerGraceMs`: it is no longer a
   * browser viewer. Set only by the grace's timer; cleared the moment it is seen again.
   */
  #unseen = false;
  #unseenTimer: ReturnType<typeof setTimeout> | null = null;

  #disposed = false;
  #snapshot: HostSnapshot = emptySnapshot(this.#tabs);
  #remembering: Promise<unknown> = Promise.resolve();

  readonly #viewerPlatform: "mac" | "pc" | null;
  readonly #origin: Omit<MessageOrigin, "timeZone"> | undefined;
  readonly #authorizationHeader: (() => string | null) | undefined;
  readonly #refreshAuthorizationHeader: (() => Promise<string | null>) | undefined;
  #refreshingPreviewAuth: Promise<string | null> | null = null;
  constructor(options: HttpHostClientOptions) {
    this.#presence = options.presence;
    this.#origin = options.origin;
    this.#authorizationHeader = options.authorizationHeader;
    this.#refreshAuthorizationHeader = options.refreshAuthorizationHeader;
    this.#prepareSocket = options.prepareSocket;
    this.#currentApiVersion = options.currentApiVersion;
    this.#realtimeLiveness = options.realtimeLiveness;
    this.#reportRealtimeFrame = options.reportRealtimeFrame;
    this.#resources = new PersonalResourceReads({
      read: (kind, cursor, signal) => {
        if (kind === "tab" && !cursor) this.#currentTabReadEpoch = ++this.#tabBindingEpoch;
        return this.rpc["resources.detail.get"](
          { kind, ...(cursor ? { cursor } : {}) },
          { signal },
        );
      },
      apply: (pages, revision) => this.#applyResource(pages, revision),
      // Signed out, nothing can be read; signing in attaches, which reads what is watched.
      canRead: () =>
        this.#visibility !== "background" &&
        this.#snapshot.session !== "authentication-required" &&
        (options.savedStart !== "immediate" || this.#stream.ready),
      watchChanged: () => this.#stream.watchResources(),
      // Rows stay on screen; the inventory is only no longer known to be complete.
      behind: (kind) => kind === "tab" && this.#tabs.markInventoryStale(),
      unreadable: (kind, unreadable) => {
        const held = this.#snapshot.unreadableResources ?? [];
        if (held.includes(kind) === unreadable) return;
        this.#update({
          ...this.#snapshot,
          unreadableResources: unreadable ? [...held, kind] : held.filter((each) => each !== kind),
        });
      },
      loaded: (kind) => {
        if (this.#snapshot.loadedResources.includes(kind)) return;
        this.#update({
          ...this.#snapshot,
          loadedResources: [...this.#snapshot.loadedResources, kind],
        });
      },
    });
    const deviceTabs = options.savedTabs
      ? this.#tabs.attachDeviceTabs(new DeviceTabs())
      : undefined;
    if (deviceTabs && options.savedTabs) {
      deviceTabs.runnerId = options.savedTabs.localRunnerId();
      deviceTabs.subscribe(() => this.#stream.tabsChanged());
      if (options.savedTabs.subscribe)
        this.#lifecycleDisposers.push(
          options.savedTabs.subscribe(() => {
            deviceTabs.runnerId = options.savedTabs!.localRunnerId();
            this.#syncDeviceId(this.#snapshot);
            this.#stream.tabsChanged();
          }),
        );
    }
    this.#stream = new ScopedPersonalStream(
      options.streamCache,
      this.#resources,
      options.cacheDeploymentId,
      () => this.#sweepSoon(),
      () => this.#capabilities?.includes("transcript-deferred-work-v1") === true,
      undefined,
      options.savedStart,
      deviceTabs &&
        options.savedTabs && {
          saved: () => this.#savedTabs(options.savedTabs!.localRunnerId()),
          restore: ({ profiles, deviceId, ...tabs }) => {
            deviceTabs.deviceId ??= deviceId;
            this.#tabs.restoreDeviceTabs(tabs);
            if (!this.#snapshot.loadedResources.includes("browser-profile"))
              this.#update({ ...this.#snapshot, browserProfiles: profiles });
          },
        },
    );
    if (options.savedStart === "immediate") this.initialSavedState = this.#stream.restore();
    this.browserPasskeys = new BrowserPasskeys(options.passkeys);
    this.iphoneSetup = options.iphoneSetup
      ? createIphoneSetupPort(options.iphoneSetup, (command) => this.dispatch(command))
      : undefined;
    this.#viewerPlatform = options.viewerPlatform ?? null;
    this.#readCapabilities =
      typeof options.capabilities === "function" ? options.capabilities : null;
    this.#capabilities = Array.isArray(options.capabilities) ? [...options.capabilities] : null;
    this.#flags = capabilityFlags(this.#capabilities);
    this.browserPreferences = new BrowserPreferences(options.browserPreferencesStorage);
    this.browserHistory = new BrowserHistoryClient({
      get: async (profileId) =>
        unwrapRpcResult(
          await this.rpc["browser.history.get"](profileId === undefined ? {} : { profileId }),
        ),
      icons: async (profileId, iconRefs) =>
        unwrapRpcResult(await this.rpc["browser.history.icons.get"]({ profileId, iconRefs })),
      remove: async (profileId, url) => {
        await this.dispatch({
          type: "browser.history.remove",
          profileId,
          url,
          idempotencyKey: crypto.randomUUID(),
        });
      },
      clear: async (profileId) => {
        await this.dispatch({
          type: "browser.history.clear",
          profileId,
          idempotencyKey: crypto.randomUUID(),
        });
      },
    });
    this.#tabs.subscribe(() => {
      this.#stream.tabsChanged();
      this.#update(this.#snapshot);
    });
    this.#baseUrl = new URL(options.baseUrl);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    const rpcOrigins = new WeakMap<
      object,
      { readonly sessionGeneration: number; readonly sessionId: AuthSessionId | undefined }
    >();
    const isCurrentRpc = (source?: object): boolean => {
      const origin = source ? rpcOrigins.get(source) : undefined;
      return (
        origin === undefined ||
        (origin.sessionGeneration === this.#sessionGeneration &&
          // A local shell landing during a request cannot overrule a refusal from the Host.
          (origin.sessionId === this.#snapshot.sessionId ||
            (origin.sessionId === undefined && this.#stream.showingSavedStart)))
      );
    };
    this.rpc = createHttpHostApiClient({
      baseUrl: this.#baseUrl,
      fetch: async (input, init) => {
        const origin = {
          sessionGeneration: this.#sessionGeneration,
          sessionId: this.#snapshot.sessionId,
        };
        try {
          const response = await this.#fetch(input, init);
          rpcOrigins.set(response, origin);
          return response;
        } catch (error) {
          if (error && typeof error === "object") rpcOrigins.set(error, origin);
          throw error;
        }
      },
      personalVersion: hostApiVersions,
      supports: (capability) => this.#capabilities?.includes(capability) ?? null,
      ...(options.pacedUploads ? { pacedUploads: true } : {}),
      isResponseCurrent: (source) => isCurrentRpc(source),
      onSignedOut: () => this.#expireSession(),
      onAuthenticationRequired: () => {
        this.#expireSession();
        this.#reverifyCapabilities();
      },
      onVersionMismatch: () => this.#reverifyCapabilities(),
      ...(options.onMoved ? { onMoved: options.onMoved } : {}),
    });
    this.assetUrls = new AssetUrlStore(
      async (input, signal) =>
        unwrapRpcResult(await this.rpc["asset.urls"](input, signal ? { signal } : undefined)),
      options.assetRoute
        ? {
            origin: async (deploymentId) => {
              const { resolved } = await options.assetRoute!.current();
              if (resolved.deploymentId !== deploymentId)
                throw new Error("The image belongs to another Deployment.");
              return resolved.origin;
            },
            subscribe: (listener) => options.assetRoute!.onAttachmentInvalidated(listener),
          }
        : { origin: async () => this.#baseUrl.origin },
      options.desktopMedia,
    );
    this.transcriptFiles = new TranscriptFileController({
      images: { store: this.assetUrls, deploymentId: () => this.#snapshot.deploymentId },
      rpc: {
        openFile: async (input, signal) =>
          unwrapRpcResult(await this.rpc["file.open"](input, signal ? { signal } : undefined)),
        readFile: async (input, signal) =>
          unwrapRpcResult(await this.rpc["file.content"](input, signal ? { signal } : undefined)),
      },
    });
    const initialReferenceSnapshot = this.#snapshot;
    let referenceOwner = JSON.stringify([
      initialReferenceSnapshot.deploymentId,
      initialReferenceSnapshot.user?.id,
      initialReferenceSnapshot.sessionId,
      initialReferenceSnapshot.session,
    ]);
    this.references = new ReferenceStore({
      getSnapshot: () => this.#snapshot,
      resolveReferences: async (input, signal) =>
        unwrapRpcResult(
          await this.rpc["references.resolve"](input, signal ? { signal } : undefined),
        ),
      subscribe: (listener) =>
        this.subscribe(() => {
          const snapshot = this.#snapshot;
          const owner = JSON.stringify([
            snapshot.deploymentId,
            snapshot.user?.id,
            snapshot.sessionId,
            snapshot.session,
          ]);
          if (owner !== referenceOwner) {
            referenceOwner = owner;
            this.assetUrls.reset();
            this.transcriptFiles.reset();
          }
          listener();
        }),
    });
    this.#random = options.random ?? Math.random;
    this.#reconnectBaseDelayMs = Math.max(
      0,
      options.reconnectBaseDelayMs ?? defaultReconnectBaseDelayMs,
    );
    this.#reconnectMaxDelayMs = Math.max(
      this.#reconnectBaseDelayMs,
      options.reconnectMaxDelayMs ?? defaultReconnectMaxDelayMs,
    );
    this.#webSocketFactory = options.webSocketFactory ?? ((url) => new globalThis.WebSocket(url));
    this.#ownsConnection = !options.connectionController;
    this.#clientScope = options.clientScope;
    this.connection =
      options.connectionController ??
      createConnectionController({
        driver: { connect: (attempt) => this.openConnection(attempt) },
        ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
        ...(options.presentation ? { presentation: options.presentation } : {}),
        ...(options.realtimeLiveness ? { liveness: options.realtimeLiveness } : {}),
        idleProbes: options.realtimeLiveness !== undefined,
        random: this.#random,
        backoff: { baseMs: this.#reconnectBaseDelayMs, maximumMs: this.#reconnectMaxDelayMs },
      });
    const lifecycle = options.lifecycle?.getSnapshot();
    this.#network = lifecycle?.network ?? "unknown";
    this.#snapshot = {
      ...this.#snapshot,
      network: this.#network,
      ...this.#flags.snapshot,
    };
    this.#visibility = lifecycle?.visibility ?? "foreground";
    this.#stream.setBackground(this.#visibility === "background");
    this.#stream.shell.subscribe(() => this.#publishShell());
    // A client that starts hidden has shown no picture to keep: it is unseen from the start.
    this.#unseen = this.#visibility === "background";
    this.#seen(this.#visibility === "foreground");
    const platform = options.lifecycle;
    if (platform)
      this.#lifecycleDisposers.push(
        platform.onNetworkChange((state, path) => {
          if (state === "offline" || path !== "same")
            this.#resetHandshakeDiagnostic(path === "reachable" && state !== "offline");
        }),
      );
    if (platform?.onFreeze) this.#lifecycleDisposers.push(platform.onFreeze(() => this.#frozen()));
    if (platform?.onResume)
      this.#lifecycleDisposers.push(platform.onResume(() => this.#resumed(platform)));
    let observed = this.connection.getSnapshot();
    this.#lifecycleDisposers.push(
      this.connection.subscribe(() => {
        const state = this.connection.getSnapshot();
        const old = observed;
        observed = state;
        this.#connectionChanged(state, old);
      }),
    );
    const views = computerViewMethods(
      this.rpc,
      (view) =>
        this.#update({
          ...this.#snapshot,
          machines: [...this.#ownerViews.accept(this.#snapshot.machines, view)],
        }),
      () => this.#viewer.generation,
      (viewId) =>
        this.#snapshot.machines
          .flatMap((machine) => machine.computerUse?.ownerViews ?? [])
          .find((view) => view.viewId === viewId),
      () => this.#capabilities?.includes("ownerViewWindows") === true,
      (viewId, generation) =>
        sharedDisplayStreams(this).cancelAutoWake({ kind: "owner-view", viewId, generation }),
    );
    this.#computerViews = views;
    this.retainComputerView = views.retainComputerView;
    this.closeComputerView = (...args) => {
      sharedDisplayStreams(this).cancelAutoWake({
        kind: "owner-view",
        viewId: args[0],
        generation: args[1],
      });
      return views.closeComputerView(...args);
    };
    this.renewComputerView = views.renewComputerView;
    this.listApprovedComputerApps = views.listApprovedComputerApps;
    this.listComputerAppWindows = views.listComputerAppWindows;
  }

  #syncDeviceId({ machines, loadedResources }: HostSnapshot): void {
    const deviceTabs = this.#tabs.deviceTabs;
    if (!deviceTabs) return;
    const here =
      deviceTabs.runnerId &&
      machines.find((machine) => machineSelfRunnerId(machine) === deviceTabs.runnerId);
    if (here) deviceTabs.deviceId = DeviceIdSchema.parse(here.id);
    else if (loadedResources.includes("machine")) deviceTabs.deviceId = null;
  }

  /** Keep full addresses only for this phone. The Home names its device and profiles. */
  #savedTabs(runnerId: string | null): SavedDeviceTabs | null {
    const deviceTabs = this.#tabs.deviceTabs;
    const saved = deviceTabs?.saved();
    if (!deviceTabs || !saved) return null;
    const { browserProfiles, loadedResources } = this.#snapshot;
    const listed = loadedResources.includes("browser-profile");
    deviceTabs.runnerId = runnerId;
    this.#syncDeviceId(this.#snapshot);
    const deviceId = deviceTabs.deviceId;
    const profiles = browserProfiles.flatMap(({ id, name, homeRunnerId }) =>
      homeRunnerId !== null && (runnerId !== null ? homeRunnerId === runnerId : !listed)
        ? [
            {
              id: BrowserProfileIdSchema.parse(id),
              name,
              homeRunnerId: RunnerIdSchema.parse(homeRunnerId),
            },
          ]
        : [],
    );
    const local = new Set<string>(profiles.map((profile) => profile.id));
    return {
      ...saved,
      deviceId,
      profiles,
      tabs: saved.tabs.map((tab) => {
        const id = tab.computer.computerId;
        if (
          !tab.url ||
          id === runnerId ||
          id === deviceId ||
          (tab.profile && local.has(tab.profile.profileId))
        )
          return tab;
        return { ...tab, url: tab.url.replace(/[?#].*$/su, "") };
      }),
    };
  }

  readonly #views = new WeakMap<HostSnapshot, HostSnapshot>();
  /** The subscription whose listener is running: what it reads, it holds while subscribed. */
  #reading: ResourceInterest | undefined;
  /**
   * Reading a resource-backed field watches its kinds (`resourceBackedFields`): for the
   * subscription whose listener reads it, or else for a short lease renewed by every such read.
   * Mounted screens read through a selection's own reader (`snapshotReader`).
   */
  readonly getSnapshot = (): HostSnapshot =>
    trackSnapshot(this.#snapshot, this.#views, (field) => {
      const kinds = resourceKindsOf(field);
      if (!kinds) return;
      const reading = this.#reading;
      for (const kind of kinds) {
        if (reading) reading.hold(kind);
        else this.#resources.lease(kind);
      }
    });

  /** A reader of its own: kinds read through its view stay watched while it is open. */
  readonly snapshotReader = (): SnapshotReader => {
    const interest = this.#resources.interest();
    const views = new WeakMap<HostSnapshot, HostSnapshot>();
    const readKinds = new Set<PersonalResourceKind>();
    return {
      view: (snapshot) =>
        trackSnapshot(snapshot, views, (field) => {
          for (const kind of resourceKindsOf(field) ?? []) {
            readKinds.add(kind);
            interest.hold(kind);
          }
        }),
      open: () => {
        interest.open();
        for (const kind of readKinds) interest.hold(kind);
      },
      close: interest.close,
    };
  };

  readonly #browserCursor = new BrowserCursorStore();
  readonly #browserEditing = new BrowserEditingStore(
    (sessionId, surfaceId, command) => {
      if (this.#targetedControl.has(sessionId, surfaceId))
        this.#targetedControl.send(sessionId, surfaceId, command);
      else this.sendBrowserCommand(sessionId, command);
    },
    () => this.#viewerPlatform,
  );
  readonly #browserPresentationScope = {};
  readonly browserFrames: BrowserFrameStore = {
    mode: "control",
    invalidationKey: this.#targetedControl.invalidationKey,
    editing: this.#browserEditing,
    cursor: this.#browserCursor,
    scope: this.#browserPresentationScope,
    subscribe: (sessionId, listener, surfaceId) =>
      this.#targetedControl.subscribe(sessionId, surfaceId, listener),
  };
  readonly browserWatchFrames: BrowserFrameStore = {
    mode: "watch",
    invalidationKey: this.#targetedWatch.invalidationKey,
    scope: this.#browserPresentationScope,
    subscribe: (sessionId, listener, surfaceId) =>
      this.#targetedWatch.subscribe(sessionId, surfaceId, listener),
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    const interest = this.#listeners.get(listener) ?? this.#resources.interest();
    if (!this.#listeners.has(listener)) {
      interest.open();
      this.#listeners.set(listener, interest);
    }
    return () => {
      if (this.#listeners.get(listener) !== interest) return;
      this.#listeners.delete(listener);
      interest.close();
    };
  };

  /** Writes saved personal state now, for a page about to be hidden or unloaded. */
  flushSavedState() {
    this.#stream.flushCheckpoints();
  }

  /**
   * Sent only to a Home that reports this pooled browser; any other is refused here, and a
   * Home's own refusal reads as the same fixed refusal. Nothing changed in either case.
   */
  async restartPooledBrowser(computerId: string): Promise<void> {
    if (!this.#snapshot.browserPools?.some((pool) => pool.runnerId === computerId))
      throw new BrowserRestartUnavailable();
    try {
      await this.dispatch({
        type: "browser.pool.restart",
        runnerId: computerId,
        idempotencyKey: globalThis.crypto.randomUUID(),
      });
    } catch (error) {
      const { code } = classifyClientFailure(error);
      if (code === "not_found" || code === "forbidden") throw new BrowserRestartUnavailable();
      throw error;
    }
  }

  /**
   * The person was shown a pooled browser's note: the Home is told, so it leaves the report for
   * every client. Sent only for a note this Home's report carries; nothing otherwise.
   */
  async browserNoticeSeen(computerId: string, tabId: string, noticeId: string): Promise<void> {
    const carried = this.#snapshot.browserPools?.some(
      (pool) =>
        pool.runnerId === computerId &&
        pool.pages?.some((page) => page.surfaceId === tabId && page.noticeId === noticeId),
    );
    if (!carried) return;
    await this.dispatch({
      type: "browser.pool.notice.seen",
      surfaceId: tabId,
      noticeId,
      idempotencyKey: globalThis.crypto.randomUUID(),
    });
  }

  /**
   * W15: removes an unconfirmed-closing replaced-browser session from the person's list without
   * changing its closing state on the Home.
   */
  async dismissBrowserSession(sessionId: string): Promise<void> {
    await this.dispatch({
      type: "browser.session.dismiss",
      sessionId,
      idempotencyKey: globalThis.crypto.randomUUID(),
    });
    const browserSessions = this.#snapshot.browserSessions.filter(
      (session) => session.id !== sessionId,
    );
    const browserPools = this.#snapshot.browserPools?.map((pool) => {
      if (!pool.unconfirmedClosings?.some((entry) => entry.sessionId === sessionId)) return pool;
      const remaining = pool.unconfirmedClosings.filter((entry) => entry.sessionId !== sessionId);
      const { unconfirmedClosings: _dropped, ...rest } = pool;
      return remaining.length ? { ...rest, unconfirmedClosings: remaining } : rest;
    });
    this.#update({
      ...this.#snapshot,
      browserSessions,
      ...(browserPools ? { browserPools } : {}),
    });
  }

  async dispatch(
    command: ClientCommandInput,
    options?: { readonly preserveOrigin?: boolean; readonly expectedLogin?: ClientScope },
  ): Promise<HostApiCommandOutput> {
    // Only a command that creates a browser profile needs the Host's homes, to keep its chosen
    // home; it waits a bounded time for them. Every other command goes straight out.
    if (createsBrowserProfile(command))
      await this.#resources.current("browser-home", commandResourceBoundMs);
    const baseCommand = this.#withoutUnsupportedFields(
      browserProfileHomeCommand(command, this.#snapshot.browserProfileHomes),
    );
    const parsedCommand = clientCommandSchema.parse(
      options?.preserveOrigin ? baseCommand : this.#withOrigin(baseCommand),
    );
    if (
      (parsedCommand.type === "request.respond" ||
        parsedCommand.type === "browser.sign-in.respond" ||
        parsedCommand.type === "browser.password-sign-in.respond") &&
      parsedCommand.expectedRevision === undefined
    )
      throw requestReviewRequired();
    const needsDevices =
      parsedCommand.type === "machine.session.bind" ||
      (parsedCommand.type === "machine.access.update" &&
        (parsedCommand.policy.browser !== undefined || parsedCommand.policy.apps !== undefined)) ||
      ((parsedCommand.type === "runner.enrollment.createLocal" ||
        parsedCommand.type === "runner.enrollment.createPhone") &&
        parsedCommand.access !== undefined);
    if (needsDevices && !this.#capabilities?.includes("devices-v1"))
      throw new Error("Update this Opensteer to use device setup and access switches.");
    const login = options?.expectedLogin;
    const currentScope = this.connection.getSnapshot().scope;
    const admitted = this.#admittedSession;
    const expectedSessionId = login
      ? admitted &&
        admitted.sessionId === this.#snapshot.sessionId &&
        admitted.scopeKey === clientScopeKey(currentScope)
        ? admitted.sessionId
        : undefined
      : parsedCommand.type === "thread.create" || parsedCommand.type === "thread.sendMessage"
        ? this.#snapshot.sessionId
        : undefined;
    if (login) assertMessageLogin(login, expectedSessionId ? currentScope : null);
    try {
      if (parsedCommand.type === "thread.icon.set") {
        if (!this.#snapshot.taskMarksAvailable)
          throw new Error("This Host does not support task marks.");
        return await this.#setThreadIcon(parsedCommand, expectedSessionId);
      }
      return await this.#dispatchCommand(parsedCommand, expectedSessionId);
    } catch (error) {
      if (
        expectedSessionId !== undefined &&
        classifyClientFailure(error).reason === "session-changed" &&
        this.#snapshot.sessionId === expectedSessionId
      ) {
        this.#expireSession();
        if (this.#ownsConnection) void this.reauthenticate().catch(() => undefined);
      }
      throw error;
    }
  }

  /** The zone is read at send time: a phone that crossed zones says so on its next message. */
  messageOrigin(): MessageOrigin | undefined {
    if (!this.#origin || !this.#capabilities?.includes("message-origin-v1")) return undefined;
    const timeZone = TimeZoneSchema.safeParse(deviceTimeZone());
    return { ...this.#origin, ...(timeZone.success ? { timeZone: timeZone.data } : {}) };
  }

  #withOrigin(command: HostApiCommandInput): HostApiCommandInput {
    if (command.type !== "thread.sendMessage" || command.origin) return command;
    const origin = this.messageOrigin();
    return origin ? { ...command, origin } : command;
  }

  #withoutUnsupportedFields(command: HostApiCommandInput): HostApiCommandInput {
    // Only a message a 0.1.942 app saved carries it: a Host from before it would refuse it.
    if (
      command.type === "thread.sendMessage" &&
      command.taskModel &&
      !this.#capabilities?.includes("task-message-model-v1")
    ) {
      const { taskModel: _taskModel, ...rest } = command;
      return rest;
    }
    if (
      (command.type === "thread.create" || command.type === "thread.place") &&
      command.groupId !== undefined &&
      !this.#flags.snapshot.taskGroupsAvailable
    ) {
      const { groupId: _groupId, ...rest } = command;
      return rest;
    }
    if (!this.#capabilities?.includes("unified-phones-v1")) {
      // An older Home pairs an Android screen helper as a phone of its own and sets its access
      // with `integration.computer.setup.set` afterwards.
      if (command.type === "runner.enrollment.createPhone" && command.screen !== undefined) {
        const { screen: _screen, ...rest } = command;
        return rest;
      }
      if (command.type === "iphone.screen.attach" && command.screen !== undefined) {
        const { screen: _screen, ...rest } = command;
        return this.#withoutUnsupportedFields(rest);
      }
    }
    if (this.#capabilities?.includes("multi-mac-screen-drivers-v1")) return command;
    if (command.type === "iphone.screen.attach" && command.identityHash !== undefined) {
      const { identityHash: _identityHash, ...rest } = command;
      return rest;
    }
    if (command.type === "iphone.screen.detach" && command.driverRunnerId !== undefined) {
      const { driverRunnerId: _driverRunnerId, ...rest } = command;
      return rest;
    }
    return command;
  }

  #dispatchCommand(command: HostApiCommand, expectedSessionId?: AuthSessionId) {
    if (command.type === "request.respond")
      return this.#answerRequest(command.requestId, () =>
        this.#dispatchCommandNow(command, expectedSessionId),
      );
    return this.#dispatchCommandNow(command, expectedSessionId);
  }

  async #dispatchCommandNow(
    command: HostApiCommand,
    expectedSessionId?: AuthSessionId,
  ): Promise<HostApiCommandOutput> {
    const viewer = this.#viewerGeneration;
    const result = await this.#dispatch(command, expectedSessionId);
    if (viewer !== this.#viewerGeneration || this.#disposed) return result;
    if ("thread" in result && "asOfSequence" in result) {
      const thread = this.#threadState.reconcile(
        toThreadSummary(
          result.thread,
          this.#snapshot.environments,
          this.#snapshot.harnesses,
          this.#snapshot.removedDevices,
        ),
        result.asOfSequence,
      );
      this.#update({ ...this.#snapshot, threads: upsertThread(this.#snapshot.threads, thread) });
    }
    if (result.type === "execution.preferences.remember")
      this.#update({ ...this.#snapshot, executionPreferences: result.preferences });
    if (result.type === "assignment.cancel") {
      const assignments = mergeAssignments(this.#snapshot.assignments, [result.assignment]);
      if (assignments !== this.#snapshot.assignments)
        this.#update({ ...this.#snapshot, assignments });
    }
    if (result.type === "browser.profile.delete" && command.type === result.type)
      this.browserHistory.drop(command.profileId);
    if (
      "threadId" in command &&
      command.threadId !== undefined &&
      (command.type.startsWith("thread.input") || command.type === "thread.sendMessage")
    )
      this.#reloadInputQueue(command.threadId);
    return result;
  }

  async createAttachment(input: {
    readonly deploymentId: string;
    readonly name: string;
    readonly mediaType: string;
    readonly sizeBytes: number;
    readonly idempotencyKey: string;
  }): Promise<Attachment> {
    const result = await this.dispatch({ ...input, type: "attachment.upload.create" });
    if (result.type !== "attachment.upload.create")
      throw new Error("Attachment reservation response mismatch.");
    return result.attachment;
  }

  async uploadAttachment(input: {
    readonly attachmentId: string;
    readonly source: Blob;
    readonly signal?: AbortSignal;
  }): Promise<Attachment> {
    return unwrapRpcResult(
      await this.rpc["attachment.upload"](
        { attachmentId: input.attachmentId },
        { body: input.source, ...(input.signal ? { signal: input.signal } : {}) },
      ),
    );
  }

  async viewPluginPage(
    pluginId: string,
    theme: "light" | "dark",
    signal?: AbortSignal,
    path?: string,
  ) {
    const view = unwrapRpcResult(
      await this.rpc["plugins.page.view"](
        { pluginId, theme, ...(path === undefined ? {} : { path }) },
        signal ? { signal } : undefined,
      ),
    );
    return { title: view.title ?? pluginId, url: view.entryUrl ?? this.#url(view.path) };
  }

  async getAttachment(attachmentId: string): Promise<Attachment> {
    return unwrapRpcResult(await this.rpc["attachment.get"]({ attachmentId }));
  }

  async readAttachment(attachmentId: string, signal?: AbortSignal): Promise<Blob> {
    if (this.#disposed || signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const cached = this.#attachmentCache.get(attachmentId);
    if (cached) {
      this.#attachmentCache.delete(attachmentId);
      this.#attachmentCache.set(attachmentId, cached);
      return cached;
    }
    let read = this.#attachmentReads.get(attachmentId);
    if (!read) {
      const controller = new AbortController();
      const promise = this.rpc["attachment.content"](
        { attachmentId },
        { signal: controller.signal },
      )
        .then(unwrapRpcResult)
        .then((content) => new Blob([content.bytes], { type: content.metadata.contentType }));
      read = { controller, promise, callers: 0 };
      this.#attachmentReads.set(attachmentId, read);
      const current = read;
      void promise.then(
        (blob) => {
          if (this.#attachmentReads.get(attachmentId) !== current) return;
          this.#attachmentReads.delete(attachmentId);
          if (blob.size > attachmentCacheByteBudget) return;
          this.#attachmentCache.set(attachmentId, blob);
          this.#attachmentCacheBytes += blob.size;
          while (this.#attachmentCacheBytes > attachmentCacheByteBudget) {
            const oldest = this.#attachmentCache.keys().next().value!;
            this.#attachmentCacheBytes -= this.#attachmentCache.get(oldest)!.size;
            this.#attachmentCache.delete(oldest);
          }
        },
        () => {
          if (this.#attachmentReads.get(attachmentId) === current)
            this.#attachmentReads.delete(attachmentId);
        },
      );
    }
    const current = read;
    current.callers += 1;
    return new Promise<Blob>((resolve, reject) => {
      let attached = true;
      const detach = () => {
        if (!attached) return false;
        attached = false;
        signal?.removeEventListener("abort", abort);
        current.controller.signal.removeEventListener("abort", abort);
        current.callers -= 1;
        // React cleans up and mounts passive effects in the same commit.
        queueMicrotask(() => {
          if (current.callers !== 0 || this.#attachmentReads.get(attachmentId) !== current) return;
          this.#attachmentReads.delete(attachmentId);
          current.controller.abort();
        });
        return true;
      };
      const abort = () => {
        if (detach()) reject(new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      current.controller.signal.addEventListener("abort", abort, { once: true });
      void current.promise.then(
        (blob) => {
          if (detach()) resolve(blob);
        },
        (error: unknown) => {
          if (detach()) reject(error);
        },
      );
    });
  }

  #clearAttachmentReads(): void {
    const reads = [...this.#attachmentReads.values()];
    this.#attachmentReads.clear();
    this.#attachmentCache.clear();
    this.#attachmentCacheBytes = 0;
    for (const read of reads) read.controller.abort();
  }

  async discardAttachment(attachmentId: string): Promise<void> {
    const result = await this.dispatch({
      attachmentId,
      idempotencyKey: `attachment:discard:${attachmentId}`,
      type: "attachment.upload.discard",
    });
    if (result.type !== "attachment.upload.discard")
      throw new Error("Attachment discard response mismatch.");
  }

  activateThread(threadId: string): void {
    // A pane may briefly refocus after its Home has detached. Recreating
    // readers here would leave subscriptions on a permanently closed client.
    if (this.#disposed) return;
    const id = ThreadIdSchema.safeParse(threadId);
    if (!id.success) return;
    const previous = this.#activeThreadId;
    this.#activeThreadId = threadId;
    if (previous && previous !== threadId) this.#releaseDetail(previous);
    this.#watchDetail(threadId);
    this.#stream.select({ kind: "thread", threadId: id.data });
  }

  deactivateThread(threadId: string) {
    if (threadId !== this.#activeThreadId) return;
    this.#activeThreadId = null;
    this.#stream.select(undefined);
    this.#releaseDetail(threadId);
  }

  deploymentPosition(): Sequence | null {
    const state = this.#stream.shell.getSnapshot();
    return state.synchronized ? SequenceSchema.parse(state.through) : null;
  }

  observeThread(threadId: string): () => void {
    if (this.#disposed) return () => {};
    const id = ThreadIdSchema.safeParse(threadId);
    if (!id.success) return () => {};
    this.#watchDetail(threadId);
    this.#observedThreads.set(threadId, (this.#observedThreads.get(threadId) ?? 0) + 1);
    const release = this.#stream.observe({ kind: "thread", threadId: id.data });
    return () => {
      release();
      const count = this.#observedThreads.get(threadId) ?? 0;
      if (count <= 1) this.#observedThreads.delete(threadId);
      else this.#observedThreads.set(threadId, count - 1);
      this.#releaseDetail(threadId);
    };
  }

  warmThreadCheckpoint(threadId: string): void {
    if (this.#disposed) return;
    const id = ThreadIdSchema.safeParse(threadId);
    if (id.success) this.#stream.warmThreadCheckpoint({ kind: "thread", threadId: id.data });
  }

  getThreadTranscript(threadId: string) {
    return this.#reader(threadId);
  }

  getThreadItemText(threadId: string, nodeId?: string) {
    const scope = this.#detailScope(threadId, nodeId);
    return scope && this.#stream.peekDetail(scope)?.text;
  }

  getCachedTranscriptItem(threadId: string, itemId: string, nodeId?: string) {
    const scope = this.#detailScope(threadId, nodeId);
    const state = scope && this.#stream.peekDetail(scope)?.transcript.getSnapshot();
    const item = state?.items.get(itemId);
    if (!scope || !state?.synchronized || !item) return;
    return this.#bodies.peek(transcriptBodyKey(scope, state.generation, itemId), item.revision);
  }

  subscribeTranscriptBody(
    threadId: string,
    _itemId: string,
    nodeId: string | undefined,
    listener: () => void,
  ) {
    const scope = this.#detailScope(threadId, nodeId);
    const releaseScope = scope && this.#stream.peekDetail(scope)?.transcript.subscribe(listener);
    const releaseCache = this.#bodies.subscribe(listener);
    return () => {
      releaseScope?.();
      releaseCache();
    };
  }

  async readTranscriptItem(threadId: string, itemId: string, nodeId?: string) {
    if (!nodeId) return this.#reader(threadId)?.body(itemId);
    const scope = this.#detailScope(threadId, nodeId);
    const detail = scope && this.#stream.peekDetail(scope);
    if (!detail) return;
    const reader = new ScopedThreadReader(detail, this.rpc, this.#bodies, false);
    try {
      return await reader.body(itemId);
    } finally {
      reader.dispose();
    }
  }

  async loadMoreOverlays(threadId: string, kind: "requests" | "tools" | "nodes") {
    await this.#reader(threadId)?.loadMoreOverlays(kind);
  }

  loadEarlierTranscript(
    threadId: string,
    options?: { readonly throughItemId?: string | undefined },
  ): Promise<boolean> {
    return this.#reader(threadId)?.loadEarlier(options) ?? Promise.resolve(false);
  }

  loadDeferredWork(threadId: string, workAnchorId: string): Promise<boolean> {
    return this.#reader(threadId)?.loadDeferredWork(workAnchorId) ?? Promise.resolve(false);
  }

  loadThreadInputQueue(threadId: string) {
    const reader = this.#reader(threadId);
    return reader ? reader.queue() : Promise.reject(new Error("Conversation unavailable."));
  }

  #detailScope(threadId: string, nodeId?: string) {
    const thread = ThreadIdSchema.safeParse(threadId);
    if (!thread.success) return;
    if (!nodeId) return { kind: "thread", threadId: thread.data } as const;
    const node = ExecutionNodeIdSchema.safeParse(nodeId);
    return node.success
      ? ({ kind: "node", threadId: thread.data, nodeId: node.data } as const)
      : undefined;
  }

  /** The task's reader, while it still projects the scope the stream holds for the task. */
  #reader(threadId: string) {
    const scope = this.#detailScope(threadId);
    const reader = this.#scopeReaders.get(threadId);
    if (!scope || !reader || this.#stream.peekDetail(scope) !== reader.detail) return;
    return reader;
  }

  /** Disposes the parked readers whose scope the stream no longer keeps, and drops their browser usage. */
  #sweepDue = false;

  /** The stream let a scope go on its own (eviction, a forgotten task): sweep once it settles. */
  #sweepSoon() {
    if (this.#sweepDue) return;
    this.#sweepDue = true;
    queueMicrotask(() => {
      this.#sweepDue = false;
      if (!this.#disposed) this.#sweepReaders();
    });
  }

  #sweepReaders() {
    const dropped = new Set<string>();
    for (const [threadId, reader] of this.#scopeReaders) {
      if (this.#threadReaders.has(threadId) || this.#reader(threadId) === reader) continue;
      reader.dispose();
      this.#scopeReaders.delete(threadId);
      dropped.add(threadId);
    }
    for (const threadId of this.#browserUses.keys()) {
      if (!this.#showsThread(threadId) && !this.#scopeReaders.has(threadId)) dropped.add(threadId);
    }
    for (const threadId of Object.keys(this.#snapshot.browserUsage ?? {})) {
      if (!this.#showsThread(threadId) && !this.#scopeReaders.has(threadId)) dropped.add(threadId);
    }
    if (dropped.size) {
      const patch = this.#dropBrowserUsage(dropped);
      const assignments = this.#retainAssignments(this.#snapshot);
      if (patch || assignments !== this.#snapshot.assignments)
        this.#update({ ...this.#snapshot, ...patch, assignments });
    }
  }

  /** A parked transcript still needs its newest summaries, including a worker's last one. */
  #retainAssignments({ assignments: prior, waitingRequests }: HostSnapshot) {
    let referenced: Set<string> | undefined;
    const retained = (id: string) =>
      this.#threadDeployment.has(id) || this.#scopeReaders.has(id) || this.#showsThread(id);
    let assignments = prior;
    for (const id in prior) {
      const held = prior[id]!;
      if (held.status === "open" || retained(held.parentThreadId) || retained(held.workerThread.id))
        continue;
      if (!referenced) {
        referenced = new Set(waitingRequests.flatMap((row) => row.assignments.map(({ id }) => id)));
        for (const reader of this.#scopeReaders.values())
          for (const id of transcriptWork(reader.getSnapshot().entries).assignmentIds)
            referenced.add(id);
      }
      if (referenced.has(id)) continue;
      if (assignments === prior) assignments = { ...prior };
      delete assignments[id];
      this.#assignmentPushes.delete(id);
    }
    return assignments;
  }

  #watchDetail(threadId: string) {
    const scope = this.#detailScope(threadId);
    if (!scope || this.#threadReaders.has(threadId)) return;
    const detail = this.#stream.detail(scope);
    let reader = this.#reader(threadId);
    if (!reader) {
      this.#scopeReaders.get(threadId)?.dispose();
      reader = new ScopedThreadReader(detail, this.rpc, this.#bodies);
      this.#scopeReaders.set(threadId, reader);
    }
    let placeItems: ReturnType<typeof detail.transcript.getSnapshot>["items"] | undefined;
    let placeQueue: NonNullable<
      ReturnType<typeof detail.transcript.getSnapshot>["snapshot"]
    >["queue"];
    let placedRuns = new Set<RunId>();
    let previousThread:
      | NonNullable<ReturnType<typeof detail.transcript.getSnapshot>["snapshot"]>["thread"]
      | undefined;
    let subscribedGeneration = 0;
    let subscribedRepairs = 0;
    let previousAssignments:
      ReturnType<typeof detail.transcript.getSnapshot>["assignments"] | undefined;
    const clearPlaces = () => {
      for (const runId of placedRuns) this.#runPlaces.forget(runId);
      placedRuns.clear();
      placeItems = undefined;
      placeQueue = undefined;
      this.#runPlaces.flush();
    };
    const release = detail.transcript.subscribe(() => {
      const state = detail.transcript.getSnapshot();
      if (state.removed) {
        clearPlaces();
        this.#clearDetailReads(threadId, true);
        const threads = this.#snapshot.threads.filter(({ id }) => id !== threadId);
        const lookups = Object.entries(this.#snapshot.threadLookups)
          .filter(([id]) => id !== threadId)
          .slice(-127);
        this.#update({
          ...this.#snapshot,
          threads,
          threadLookups: { ...Object.fromEntries(lookups), [threadId]: "missing" },
        });
        return;
      }
      if (state.assignments !== previousAssignments) {
        const changed = [...state.assignments].filter(
          ([id, value]) => previousAssignments?.get(id) !== value,
        );
        previousAssignments = state.assignments;
        if (changed.length) {
          // Each pushed assignment is stamped, so a read begun before it never prunes it.
          for (const [id] of changed) this.#assignmentPushes.set(id, ++this.#assignmentPushCount);
          const assignments = mergeAssignments(
            this.#snapshot.assignments,
            changed.flatMap(([, value]) => value ?? []),
            changed.flatMap(([id, value]) => (value === null ? [id] : [])),
          );
          if (assignments !== this.#snapshot.assignments)
            this.#update({ ...this.#snapshot, assignments });
        }
      }
      const row = state.snapshot?.thread;
      if (row && row !== previousThread) {
        previousThread = row;
        // A detail row always carries its whole Thread, nested or listed: never a shell row's.
        const thread = this.#threadState.reconcile(
          {
            ...toThreadSummary(
              row.thread,
              this.#snapshot.environments,
              this.#snapshot.harnesses,
              this.#snapshot.removedDevices,
            ),
            revision: row.revision,
            work: row.work ?? idleTaskWork,
            endedOrigin: row.endedOrigin ?? null,
            ...(row.originConnectionId ? { originConnectionId: row.originConnectionId } : {}),
            ...(row.retry === undefined ? {} : { retry: row.retry }),
          },
          SequenceSchema.parse(row.revision),
          undefined,
          undefined,
          state.threadSequence ? SequenceSchema.parse(state.threadSequence) : undefined,
        );
        const threads = upsertThread(this.#snapshot.threads, thread);
        if (threads !== this.#snapshot.threads) this.#update({ ...this.#snapshot, threads });
      }
      if (!state.synchronized || !this.#showsThread(threadId)) return;
      const refresh =
        subscribedGeneration !== state.generation || subscribedRepairs !== state.repairs;
      if (refresh && this.#snapshot.session === "authenticated") {
        subscribedGeneration = state.generation;
        subscribedRepairs = state.repairs;
        // Side notices have their own revisions. Revalidate after synchronization even when
        // this cut resumed at the same cursor, keeping the old answers visible until then.
        this.#assignmentReads.stop(`assignments:${threadId}`);
        this.#automationReads.delete(threadId);
        this.#browserUsageReads.delete(threadId);
        this.#browserUsageRead.delete(threadId);
        this.#ensureAssignments(threadId);
        this.#ensureAutomations(threadId);
        this.#ensureBrowserUsage(threadId, "full");
      }
      if (placeItems !== state.items || placeQueue !== state.snapshot?.queue) {
        placeItems = state.items;
        placeQueue = state.snapshot?.queue;
        const runs = placeQueue?.runs ?? [];
        const runIds = new Set(runs.map(({ id }) => id));
        // Only the newest loaded place item of each queued Run; the queue rows carry the rest.
        const seen = new Set<RunId>();
        const transcript: RunPlace[] = [];
        for (let i = state.ids.length - 1; i >= 0 && seen.size < runIds.size; i--) {
          const item = state.items.get(state.ids[i]!);
          if (
            item?.kind !== "place" ||
            !item.place ||
            !item.runId ||
            !runIds.has(item.runId) ||
            seen.has(item.runId)
          )
            continue;
          seen.add(item.runId);
          transcript.push({
            runId: item.runId,
            sequence: SequenceSchema.parse(item.revision),
            data: item.place,
          });
        }
        const next = this.#runPlaces.syncTask(
          placedRuns,
          runs.map(({ id, revision, place }) => ({
            id,
            revision: SequenceSchema.parse(revision),
            place: place ?? null,
          })),
          transcript,
        ) as Set<RunId>;
        placedRuns = next;
        this.#runPlaces.flush();
      }

      if (this.#browserUsageRead.has(threadId)) this.#checkBrowserUsageRuns();
    });
    this.#threadReaders.set(threadId, () => {
      release();
      clearPlaces();
    });
  }

  #releaseDetail(threadId: string) {
    if (this.#showsThread(threadId)) return;
    this.#threadReaders.get(threadId)?.();
    this.#threadReaders.delete(threadId);
    this.#scopeReaders.get(threadId)?.park();
    this.#clearDetailReads(threadId);
  }

  #clearDetailReads(threadId: string, dropBrowserUsage = false) {
    this.#assignmentReads.stop(`assignments:${threadId}`);
    this.#automationReads.delete(threadId);
    this.#browserUsageRead.delete(threadId);
    this.#browserUsageReads.delete(threadId);
    this.#browserUsageRunSources.delete(threadId);
    this.#browserUsageStaleAt.delete(threadId);
    const { [threadId]: automationState, ...threadAutomations } = this.#snapshot.threadAutomations;
    let browserUsage = this.#snapshot.browserUsage;
    let browserUsageChanged = false;
    let browserUsesChanged = false;
    if (dropBrowserUsage) {
      browserUsesChanged = this.#browserUses.delete(threadId);
      if (browserUsage && threadId in browserUsage) {
        const { [threadId]: _dropped, ...rest } = browserUsage;
        browserUsage = rest;
        browserUsageChanged = true;
      }
    } else if (browserUsage?.[threadId]?.loading) {
      const { [threadId]: _abandoned, ...rest } = browserUsage;
      browserUsage = rest;
      browserUsageChanged = true;
    }
    if (browserUsageChanged || automationState || browserUsesChanged)
      this.#update({
        ...this.#snapshot,
        ...(browserUsage === undefined ? {} : { browserUsage }),
        threadAutomations,
        browserUses: browserUsesChanged
          ? [...this.#browserUses.values()].flat()
          : this.#snapshot.browserUses,
      });
  }

  #clearViewerReads() {
    // Every task's read stops, those still in flight as well as those that installed.
    this.#assignmentReads.stopAll();
    this.#assignmentPushes.clear();
    this.#automationReads.clear();
    this.#browserUsageRead.clear();
    this.#browserUsageReads.clear();
    this.#browserUsageRunSources.clear();
    this.#browserUsageStaleAt.clear();
    this.#browserUsageAllStaleAt = ++this.#browserUsageEpoch;
    this.#browserUses.clear();
    this.#deniedAssignments.clear();
    for (const key of ["open", "active", "done", "done-count"]) this.#taskReads.stop(key);
    if (this.#doneCountTimer) clearTimeout(this.#doneCountTimer);
    this.#doneCountTimer = undefined;
    this.#openPages = undefined;
    this.#activePages = [];
    this.#activeCursor = null;
    this.#donePages = undefined;
    this.#doneCount = undefined;
    this.#doneChangedAt = -1n;
    this.#openDepth = personalShellSettledTasks;
    this.#doneDepth = 0;
    this.#removedTasks.clear();
  }

  /**
   * Another viewer, session or history. Everything held for the one before goes in this one step,
   * together with what says it was read (the resource reader's installed revisions and loaded
   * flags, the tab store's confirmed layout and command overlay, the waiting Requests' stamp,
   * attention), so nothing cleared can look already read. A new history of the same viewer (a
   * restored or re-created Host) is cleared exactly like another viewer: its state is not the
   * old one's. Only the viewer's durable drafts and outbox, which live outside this client's
   * view state, survive it. This is the only place held data is cleared for a viewer.
   */
  #forgetViewer(keep: Partial<HostSnapshot>, sameSession = false) {
    releaseWorkspaceBrowsers(this);
    this.#viewerGeneration++;
    if (!sameSession) {
      this.#sessionGeneration++;
      this.#admittedSession = null;
      if (this.initialSavedState) this.connection.setLocalScope(null);
    }
    clearRunPageViews(this);
    clearRunPlacePictures(this);
    this.#runPlaces.clear();
    this.#targetedWatch.clear();
    this.#targetedControl.clear();
    this.#computerViews.clear();
    this.#ownerViews.clear();
    this.#pageSessions.clear();
    this.#resourceBoundPages.clear();
    this.#rejectedResourceBindings.clear();
    this.#viewers.clear();
    this.#tabs.clear();
    this.#threadState.clear();
    this.#threadRenames.clear();
    this.#threadIcons.clear();
    this.#taskPlacements.clear();
    this.#taskPlacementView = undefined;
    this.#taskGroups.clear();
    this.#environmentCatalogs.clear();
    this.#bodies.clear();
    this.#clearAttachmentReads();
    this.#threadDeployment.clear();
    this.#clearViewerReads();
    this.#invalidateAttention();
    this.#waitingRequestReads.stop("waiting-requests");
    this.#waitingRequestWanted = "";
    this.#waitingRequestInstalled = "";
    this.#answeredRequests.clear();
    this.#seenPluginResourceRevision = undefined;
    this.#resources.reset();
    this.#update({ ...emptySnapshot(this.#tabs), ...keep });
  }

  watchNode(threadId: string, nodeId: string): NodeDetailSubscription {
    const scope = this.#detailScope(threadId, nodeId);
    if (scope?.kind !== "node") throw new Error("Invalid subagent scope.");
    const detail = this.#stream.detail(scope);
    const reader = new ScopedThreadReader(detail, this.rpc, this.#bodies);
    const release = this.#stream.observe(scope);
    let previous: ReturnType<typeof detail.transcript.getSnapshot> | undefined;
    const cards = new WeakMap<TranscriptItem, ReturnType<typeof nodeTranscriptCard>>();
    const liveCards = new WeakMap<TranscriptItem, ReturnType<typeof nodeTranscriptCard>>();
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const listener of listeners) listener();
    };
    // Progress is not merged here: its leaf reads the item text store (`useLiveAgentCard`).
    const unsubscribe = detail.transcript.subscribe(notify);
    let released = false;
    let read:
      | {
          generation: number;
          mode: "earlier" | "latest";
          status: "loading" | "missing" | "error";
          error: string | null;
        }
      | undefined;
    let shownRead: typeof read;
    let view: NodeDetailSnapshot = {
      threadId,
      nodeId,
      node: null,
      status: "loading",
      entries: [],
      hasMore: false,
      error: null,
      loadingOlder: false,
    };
    const closed = { ...view, status: "closed" as const };
    const readHistory = async (mode: "earlier" | "latest") => {
      const { generation, synchronized } = detail.transcript.getSnapshot();
      if (
        released ||
        !synchronized ||
        (read?.generation === generation && read.status === "loading")
      )
        return;
      const pending = {
        generation,
        mode,
        status: "loading" as const,
        error: null,
      };
      read = pending;
      notify();
      try {
        if (mode === "earlier") await reader.loadEarlier();
        else
          unwrapRpcResult(
            await this.rpc["node.items.page"](
              { threadId, nodeId },
              detail.controller ? { signal: detail.controller.signal } : undefined,
            ),
          );
        if (read === pending) read = undefined;
      } catch (error) {
        if (read === pending && generation === detail.transcript.getSnapshot().generation) {
          const unavailable =
            error instanceof HostClientRequestError &&
            (error.status === 403 || error.status === 404);
          read = {
            generation,
            mode,
            status: unavailable ? "missing" : "error",
            error: unavailable ? null : "Could not load this subagent’s work.",
          };
        }
      } finally {
        if (!released) notify();
      }
    };
    return {
      getSnapshot: () => {
        if (released) return closed;
        const state = detail.transcript.getSnapshot();
        const page = read?.generation === state.generation ? read : undefined;
        if (previous === state && shownRead === page) return view;
        shownRead = page;
        const status =
          state.removed || page?.status === "missing"
            ? "missing"
            : page?.status === "error"
              ? "error"
              : state.synchronized
                ? "ready"
                : "loading";
        const structureChanged =
          previous?.items !== state.items ||
          previous.liveItems !== state.liveItems ||
          (view.status === "missing") !== (status === "missing");
        const subject = state.snapshot?.nodeSubject;
        const node =
          status === "missing"
            ? null
            : subject === previous?.snapshot?.nodeSubject && view.status !== "missing"
              ? view.node
              : subject
                ? transcriptCard(subject)!
                : null;
        const hasMore = status !== "missing" && state.snapshot?.nextBefore != null;
        const loadingOlder = page?.status === "loading" && page.mode === "earlier";
        const error = page?.error ?? null;
        previous = state;
        if (
          !structureChanged &&
          node === view.node &&
          status === view.status &&
          hasMore === view.hasMore &&
          loadingOlder === view.loadingOlder &&
          error === view.error &&
          state.generation === view.generation
        )
          return view;
        const entries =
          status === "missing"
            ? closed.entries
            : !structureChanged
              ? view.entries
              : displayedItemIds(state).flatMap((id) => {
                  const durable = state.items.get(id);
                  const item = durable ?? state.liveItems.get(id);
                  if (!item) return [];
                  const projected = durable ? cards : liveCards;
                  if (!projected.has(item)) projected.set(item, nodeTranscriptCard(item, !durable));
                  const card = projected.get(item);
                  return card ?? [];
                });
        view = {
          ...view,
          entries,
          status,
          hasMore,
          loadingOlder,
          error,
          generation: state.generation,
          node: node?.kind === "node" ? node : null,
        };
        return view;
      },
      subscribe: (listener) => {
        if (released) return () => {};
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      loadOlder: () => readHistory("earlier"),
      retry: () => {
        void readHistory(read?.mode ?? "latest");
      },
      release: () => {
        if (released) return;
        released = true;
        unsubscribe();
        reader.dispose();
        release();
        notify();
        listeners.clear();
      },
    };
  }

  readonly watchPersonalResource = (kind: PersonalResourceKind, listener: () => void) =>
    this.#resources.watch(kind, listener);

  #shellEntry(row: Parameters<typeof compactThread>[0]): TaskEntry {
    const cached = this.#shellEntries.get(row);
    if (cached) return cached;
    const workSequence = this.#stream.shell.taskSequence(row);
    const thread = this.#reconcilePageThread(
      compactThread(row),
      SequenceSchema.parse(row.revision),
      row,
      workSequence ? SequenceSchema.parse(workSequence) : undefined,
    );
    const entry = {
      thread,
      lastReply: row.lastReplyPreview,
      failure: row.failurePreview,
      failureCode: row.failureCode ?? null,
    };
    this.#shellEntries.set(row, entry);
    return entry;
  }

  #publishShell() {
    const state = this.#stream.shell.getSnapshot();
    const old = this.#publishedShell;
    this.#publishedShell = state;
    const shellAuthority = state.snapshot;
    let forgot = false;
    const sameSession =
      shellAuthority?.session !== undefined &&
      this.#snapshot.user !== null &&
      this.#snapshot.user.id === shellAuthority.viewerId &&
      this.#snapshot.deploymentId === shellAuthority.deploymentId &&
      this.#snapshot.sessionId === shellAuthority.session.sessionId;
    if (
      (old !== undefined && old.history !== state.history) ||
      (shellAuthority &&
        this.#snapshot.user &&
        (!sameSession || old?.snapshot?.epoch !== shellAuthority.epoch))
    ) {
      const { connection, connectionInterrupted, network } = this.#snapshot;
      this.#forgetViewer({ connection, connectionInterrupted, network }, sameSession);
      forgot = true;
    }
    const shell = state.snapshot;
    if (!shell || this.#disposed) return;
    // Only the socket moves the connection; a scope repair on an open socket leaves it alone.
    const attachment = this.#stream.ready ? this.#stream.attachment : undefined;
    const attached = attachment !== undefined && this.#syncedAttachment !== attachment;
    const reattached = attached && this.#syncedAttachment !== undefined;
    if (attached) this.#syncedAttachment = attachment;
    const connection = attached ? "connected" : this.#snapshot.connection;
    const session = shell.session;
    // A new shell cut replaces the lists; between cuts every row is applied where it is held.
    const replaced = old?.snapshot?.recentTaskIds !== shell.recentTaskIds;
    if (replaced) {
      // Pages were read against the old rows: they are read again, to the depth the person had
      // loaded, from the new cut's cursors. Until then the old pages stay on screen; where this
      // cut needs no page, nothing would replace them, so they go now.
      this.#shellCut++;
      this.#removedTasks.clear();
      if (!this.#needsOpenPage(undefined, shell)) this.#openPages = undefined;
      this.#activePages = [];
      this.#activeCursor = shell.activeNextBefore;
    }
    if ((replaced || attached) && this.#doneCount) {
      // A new cut (an attach, a repair, a history reset) may stand on a different history: the
      // held count keeps showing, but its horizon goes, so the Host's next count is always taken,
      // and that count is asked for now.
      this.#doneCount = { count: this.#doneCount.count, asOf: -1n };
      this.#doneChangedAt = state.through === null ? 0n : BigInt(state.through);
      this.#countDoneSoon();
    }
    const tasksChanged = replaced || old?.tasks !== state.tasks;
    const visitsChanged = old?.visits !== state.visits;
    const taskChanges = state.taskChanges.length > 0 && old?.taskChanges !== state.taskChanges;
    const doneMoves: DoneMove[] = [];
    // Held copies of a nested Thread whose task row now stands in the sidebar: promoted.
    const promoted = new Set(
      tasksChanged || taskChanges
        ? this.#snapshot.threads
            .filter((thread) => !thread.listed || thread.parentThreadId !== null)
            .flatMap(({ id }) => (state.tasks.has(id) ? [id] : []))
        : [],
    );
    const removedUsage = new Set<string>();
    if (replaced && old?.tasks) {
      for (const id of old.tasks.keys()) {
        if (!state.tasks.has(id) && !this.#showsThread(id)) removedUsage.add(id);
      }
    }
    if (taskChanges) {
      for (const row of state.taskChanges) {
        const held = heldThread(this.#snapshot, row.id);
        if (this.#donePages || this.#taskReads.busy("done")) {
          // What this client knew of the task's Done membership before the push, if anything.
          const prior = old?.tasks.get(row.id);
          const listed = this.#donePages?.entries.some(({ thread }) => thread.id === row.id);
          const was = listed
            ? true
            : held
              ? isDoneTask(held)
              : prior
                ? isDoneTask(prior)
                : undefined;
          doneMoves.push({ row, was, now: !("removed" in row) && isDoneTask(row) });
        }
        if ("removed" in row) {
          this.#removedTasks.add(row.id);
          removedUsage.add(row.id);
          continue;
        }
        const workSequence = this.#stream.shell.taskSequence(row);
        if (held)
          this.#threadState.reconcile(
            {
              ...held,
              revision: row.revision,
              title: row.title,
              ...(row.icon === undefined ? {} : { icon: row.icon }),
              ...(row.color === undefined ? {} : { color: row.color }),
              ...(row.folder === undefined ? {} : { folder: row.folder }),
              ...(row.pinned === undefined ? {} : { pinned: row.pinned }),
              ...(row.orderKey === undefined ? {} : { orderKey: row.orderKey }),
              ...(row.groupId === undefined ? {} : { groupId: row.groupId }),
              status: row.status,
              work: row.work ?? idleTaskWork,
              doneAt: row.doneAt,
              doneReason: row.doneReason,
              latestRunCompletedAt: row.latestRunCompletedAt,
              ...(row.latestDirectMessageAt === undefined
                ? {}
                : { latestDirectMessageAt: row.latestDirectMessageAt }),
              inputQueuePaused: row.inputQueuePaused ?? held.inputQueuePaused,
              runQueued: row.runQueued,
              runStartHoldReason: row.runStartHoldReason ?? null,
              failureCode: row.failureCode ?? null,
              failureProviderCode: row.failureProviderCode ?? null,
              usageLimitResetAt: row.usageLimitResetAt ?? null,
              limitRecovery: row.limitRecovery ?? null,
              ...(row.originConnectionId ? { originConnectionId: row.originConnectionId } : {}),
              ...(row.retry === undefined ? {} : { retry: row.retry }),
            },
            SequenceSchema.parse(row.revision),
            undefined,
            row,
            workSequence ? SequenceSchema.parse(workSequence) : undefined,
          );
      }
    }
    if (doneMoves.length) this.#moveDone(doneMoves, state.through);
    // Native avatar views fetch this URL directly, outside the Host transport.
    const user =
      this.#stream.showingSavedStart && session?.user.image
        ? { ...session.user, image: null }
        : session?.user;
    if (
      session &&
      user &&
      (this.#snapshot.user?.id !== user.id ||
        (this.initialSavedState && this.#snapshot.user.image !== user.image) ||
        this.#snapshot.sessionId !== session.sessionId ||
        this.#snapshot.role !== session.role ||
        !sameCapabilities(this.#snapshot.can, session.can))
    ) {
      const { role: _previousRole, ...withoutRole } = this.#snapshot;
      this.#update({
        ...withoutRole,
        ...(session.role ? { role: session.role } : {}),
        deploymentId: shell.deploymentId,
        deploymentShape: { kind: "personal" },
        user,
        can: session.can,
        session: "authenticated",
        sessionId: session.sessionId,
        sessionSurface: session.sessionSurface,
      });
      // Local storage can be opened before the Host answers. Only #connectionAdmit
      // records an admitted session and makes delivery possible.
      if (this.#stream.showingSavedStart && this.#clientScope)
        this.connection.setLocalScope(this.#clientScope());
    }
    const mainComputerChanged =
      JSON.stringify(this.#snapshot.mainComputer) !== JSON.stringify(shell.mainComputer);
    const attentionChanged =
      old?.attention !== state.attention ||
      old.snapshot?.counts.pendingRequestCount !== shell.counts.pendingRequestCount ||
      old.snapshot?.counts.needsYouCount !== shell.counts.needsYouCount;
    for (const id of removedUsage) {
      if (this.#showsThread(id)) continue;
      this.#scopeReaders.get(id)?.dispose();
      this.#scopeReaders.delete(id);
    }
    const browserUsageDrop = removedUsage.size ? this.#dropBrowserUsage(removedUsage) : undefined;
    if (
      tasksChanged ||
      taskChanges ||
      visitsChanged ||
      attentionChanged ||
      mainComputerChanged ||
      browserUsageDrop !== undefined ||
      connection !== this.#snapshot.connection
    ) {
      const taskLists =
        tasksChanged || taskChanges
          ? this.#taskLists(
              state,
              replaced ? undefined : { tasks: old?.tasks, changes: state.taskChanges },
            )
          : undefined;
      // The rows carrying the Home's answer and the placement they settle publish together.
      if (taskLists) this.#settleTaskPlacements(state.through);
      this.#update(
        {
          ...this.#snapshot,
          connection,
          connectionInterrupted: attached ? false : this.#snapshot.connectionInterrupted,
          ...taskLists,
          ...browserUsageDrop,
          ...(promoted.size
            ? {
                threads: this.#snapshot.threads.map((thread) =>
                  promoted.has(thread.id)
                    ? { ...thread, listed: true, parentThreadId: null }
                    : thread,
                ),
              }
            : {}),
          ...(attentionChanged
            ? {
                attentionSummaries: [...state.attention.values()],
                pendingRequestCount: shell.counts.pendingRequestCount,
                needsYouCount: shell.counts.needsYouCount,
              }
            : {}),
          ...(mainComputerChanged ? { mainComputer: shell.mainComputer } : {}),
          ...(visitsChanged
            ? {
                threadVisits: Object.fromEntries(
                  [...state.visits].map(([id, visit]) => [id, visit.lastVisitedAt]),
                ),
              }
            : {}),
        },
        taskChanges,
      );
    }
    if (state.synchronized && (tasksChanged || !old?.synchronized)) this.#requestTaskReads();
    if (attached) {
      this.#connectionAdmit?.();
      this.#finishLoad();
      this.references.reconnect();
      this.#invalidatePersonalRemoteAccess();
      // First attach reuses the fresh verification evidence that just authorized this client;
      // subsequent reattachments revalidate in case the Host upgraded across the gap.
      if (!this.#verifiedForAttach) {
        if (reattached) this.#reverifyCapabilities();
        else void this.#refreshCapabilities().catch(() => undefined);
      }
      this.#resources.resume();
      if (reattached) this.#noticesMissed();
    } else if (forgot) this.#resources.resume();
    if (
      state.synchronized &&
      (shell.counts.needsYouCount || this.#snapshot.needsYou) &&
      (attached || attentionChanged)
    )
      this.#invalidateAttention(true);
    if (state.synchronized) this.#syncWaitingRequests(attached ? "resume" : false);
  }

  /** The Host's pending Requests as the shell states them: their count and each row's revision. */
  /**
   * The pending count and the Host's `pendingRequestsRevision`, which moves exactly when the set
   * of pending Requests or what their list shows changes; `requests.list` returns the same
   * revision for the cut it read.
   */
  #requestStamp(): string | undefined {
    const state = this.#stream.shell.getSnapshot();
    if (!state.synchronized || !state.snapshot) return undefined;
    const { pendingRequestCount, pendingRequestsRevision } = state.snapshot.counts;
    return `${pendingRequestCount}|${pendingRequestsRevision}`;
  }

  /**
   * Brings `waitingRequests` to what the Host states now. There is one wanted stamp: a read is
   * asked for only when the stamp differs from the one last asked for, or on attach, a return to
   * the front or a local answer. A change while a read flies marks it to run once more when it
   * lands; it never adds another waiter. Unrelated shell frames leave the stamp, and the read,
   * alone. A count of zero needs no read.
   */
  #syncWaitingRequests(force: boolean | "resume" = false) {
    const stamp = this.#requestStamp();
    if (stamp === undefined || this.#disposed) return;
    this.#askWaitingRequests(stamp, force);
    this.#showWaitingRequests();
  }

  /**
   * Installs `waitingRequests`, and says whether the list held is the one the Home states now
   * (`waitingRequestsCurrent`): read at the stamp its shell gives.
   */
  #showWaitingRequests(waitingRequests = this.#snapshot.waitingRequests) {
    const stamp = this.#requestStamp();
    const current = stamp !== undefined && stamp === this.#waitingRequestInstalled;
    if (
      waitingRequests === this.#snapshot.waitingRequests &&
      current === this.#snapshot.waitingRequestsCurrent
    )
      return;
    this.#update({ ...this.#snapshot, waitingRequests, waitingRequestsCurrent: current });
  }

  #askWaitingRequests(stamp: string, force: boolean | "resume") {
    const key = "waiting-requests";
    // An answer not yet confirmed is never carried across a gap: what it hides shows again,
    // unless the Host's list, read now, omits it.
    if (force === "resume") {
      let unconfirmed = false;
      for (const [id, { confirmedAfterRun }] of this.#answeredRequests)
        if (confirmedAfterRun === null) {
          this.#answeredRequests.delete(id);
          unconfirmed = true;
        }
      if (unconfirmed) force = true;
    }
    // An attach or a return to the front asks again only when the Host's pending count or
    // Requests revision moved since the list held was read; the Host's revision is the whole news.
    if (
      force === "resume" &&
      stamp === this.#waitingRequestInstalled &&
      !this.#waitingRequestReads.busy(key)
    ) {
      this.#waitingRequestWanted = stamp;
      return;
    }
    if (stamp.startsWith("0|")) {
      this.#waitingRequestReads.stop(key);
      this.#waitingRequestWanted = stamp;
      this.#waitingRequestInstalled = stamp;
      if (this.#snapshot.waitingRequests.length) this.#showWaitingRequests([]);
      return;
    }
    if (!force && stamp === this.#waitingRequestWanted) return;
    // Behind, nothing is read; the return to the front asks again.
    if (this.#visibility === "background") return;
    this.#waitingRequestWanted = stamp;
    if (this.#waitingRequestReads.busy(key)) this.#waitingRequestReads.changed(key);
    else this.#readWaitingRequests();
  }

  /** The stamp the list was last asked to match; each run reads it as it starts. */
  #waitingRequestWanted = "";
  /** The stamp the installed list was read at; empty while none is held for this viewer. */
  #waitingRequestInstalled = "";
  /** Each run of the list read, counted, so an answer confirmed after a run began outlives it. */
  #waitingRequestRuns = 0;
  /** Requests answered here: hidden from any list read that began before the answer was confirmed. */
  readonly #answeredRequests = new Map<string, { confirmedAfterRun: number | null }>();
  readonly #waitingRequestReads = new FencedReads({ epoch: () => String(this.#viewerGeneration) });

  /** The person answered a Request here: it leaves the list now, and stays gone unless re-asked. */
  async #answerRequest(requestId: string, answer: () => Promise<HostApiCommandOutput>) {
    this.#answeredRequests.set(requestId, { confirmedAfterRun: null });
    const generation = this.#viewerGeneration;
    const index = this.#snapshot.waitingRequests.findIndex(
      ({ request }) => request.id === requestId,
    );
    const removed = index === -1 ? undefined : this.#snapshot.waitingRequests[index];
    const waitingRequests = this.#snapshot.waitingRequests.filter(
      ({ request }) => request.id !== requestId,
    );
    if (waitingRequests.length !== this.#snapshot.waitingRequests.length)
      this.#update({ ...this.#snapshot, waitingRequests });
    try {
      const result = await answer();
      const held = this.#answeredRequests.get(requestId);
      if (held) held.confirmedAfterRun = this.#waitingRequestRuns;
      return result;
    } catch (error) {
      // Rejected, failed or cancelled: the Request is back now, where it was, and the list held
      // no longer counts as current, so the next attach or return to the front reads it.
      this.#answeredRequests.delete(requestId);
      this.#waitingRequestInstalled = "";
      if (
        removed &&
        generation === this.#viewerGeneration &&
        !this.#snapshot.waitingRequests.some(({ request }) => request.id === requestId)
      ) {
        const restored = [...this.#snapshot.waitingRequests];
        restored.splice(Math.min(index, restored.length), 0, removed);
        this.#update({ ...this.#snapshot, waitingRequests: restored });
      }
      throw error;
    } finally {
      this.#syncWaitingRequests(true);
    }
  }

  /**
   * The pending Requests this person answers, with the work each holds up: every page, installed
   * together. A read in flight when something changes installs nothing and runs again; a failure
   * retries with backoff while the app is in front.
   */
  #readWaitingRequests() {
    void this.#waitingRequestReads
      .request(
        "waiting-requests",
        async (read) => {
          const run = ++this.#waitingRequestRuns;
          const asked = this.#waitingRequestWanted;
          const read_: HostSnapshot["waitingRequests"][number][] = [];
          const revisions = new Set<string>();
          let before: string | null = null;
          // Read to the end, as the list is the person's whole set of open asks; the Host keeps no
          // cap on it, so no page count is a bound it guarantees. Only a broken cursor stops the
          // read, as a failure that retries, never as a shorter list.
          const cursors = new Set<string>();
          for (;;) {
            const page: {
              requests: HostSnapshot["waitingRequests"];
              reviewedRevisions?: Readonly<Record<string, string>> | undefined;
              window: import("@opensteer/protocol").DurableWindow;
              pendingRequestsRevision: string;
            } = unwrapRpcResult(
              await this.rpc["requests.list"](
                { ...(before ? { before } : {}), limit: 100, ...includeDeviceAccessRequests },
                { signal: read.signal },
              ),
            );
            if (!read.current()) return;
            for (const entry of page.requests) {
              read_.push({
                ...entry,
                request: {
                  ...entry.request,
                  reviewedRevision: page.reviewedRevisions?.[entry.request.id],
                },
              });
            }
            revisions.add(page.pendingRequestsRevision);
            if (!page.window.hasMore) break;
            before = page.window.nextBefore ?? null;
            if (!before || cursors.has(before))
              throw Object.assign(new Error("The Host's waiting Requests list repeats a page."), {
                code: "conflict",
              });
            cursors.add(before);
          }
          if (!read.current()) return;
          // Pages read at different revisions are not one list: read it whole again.
          if (revisions.size !== 1) {
            queueMicrotask(() => this.#syncWaitingRequests(true));
            return;
          }
          // An answer confirmed before this run began is the Host's truth now: a Request it still
          // lists was asked again. One confirmed later, or not yet, stays hidden from this answer.
          for (const [id, { confirmedAfterRun }] of this.#answeredRequests)
            if (confirmedAfterRun !== null && confirmedAfterRun < run)
              this.#answeredRequests.delete(id);
          const waitingRequests = read_.filter(
            ({ request }) => !this.#answeredRequests.has(request.id),
          );
          // Read at the stamp it was asked for only when the Host's pages carry that revision.
          const [revision] = revisions;
          this.#waitingRequestInstalled = asked.endsWith(`|${revision}`) ? asked : "";
          this.#showWaitingRequests(waitingRequests);
        },
        { observed: () => !this.#disposed && this.#visibility !== "background" },
      )
      .catch(() => undefined);
  }

  #attentionRead: { controller: AbortController; promise: Promise<void> } | undefined;
  #attentionTarget = 0;

  #invalidateAttention(refresh = false) {
    this.#attentionRead?.controller.abort();
    this.#attentionRead = undefined;
    if (!refresh) {
      this.#attentionTarget = 0;
      if (this.#snapshot.needsYou) this.#update({ ...this.#snapshot, needsYou: null });
      return;
    }
    if (this.#attentionTarget) void this.#readAttention(true).catch(() => undefined);
  }

  /** A kind's complete inventory, every page of one read, installed as one change. */
  #applyResource(
    pages: readonly import("zod").infer<
      typeof import("@opensteer/protocol/resources").PersonalResourceDataSchema
    >[],
    revision: string,
  ) {
    const first = pages[0];
    if (!first) return;
    if (first.kind === "tab" || first.kind === "tab-layout") return this.#applyTabResource(pages);
    let snapshot = this.#snapshot;
    pages.forEach((data, index) => {
      snapshot = this.#resourcePage(snapshot, data, index > 0, revision);
    });
    if (first.kind === "harness-catalog")
      snapshot = {
        ...snapshot,
        environments: snapshot.environments.map((row) => this.#withEnvironmentCatalogs(row)),
      };
    if (first.kind === "machine") {
      // A list read can start before a switch's receipt. Keep the newer policy and
      // take live details, including sessions, from the list that just arrived.
      const previous = new Map(this.#snapshot.machines.map(({ id, access }) => [id, access]));
      const relabel = (thread: ThreadSummary): ThreadSummary => {
        if (snapshot.environments.some((env) => env.id === thread.environmentId)) return thread;
        const removed = removedDeviceForEnvironment(thread.environmentId, snapshot.removedDevices);
        if (!removed) return thread;
        const label = removedDeviceLabel(removed.name);
        return thread.runnerLabel === label ? thread : { ...thread, runnerLabel: label };
      };
      const threadsChanged = snapshot.threads.some((thread) => relabel(thread) !== thread);
      snapshot = {
        ...snapshot,
        machineRevision: this.#snapshot.machineRevision + 1,
        ...(threadsChanged ? { threads: snapshot.threads.map(relabel) } : {}),
        machines: snapshot.machines.map((machine) => {
          const access = previous.get(machine.id);
          if (!access || !machine.access || machine.access.revision >= access.revision)
            return machine;
          return {
            ...machine,
            access: { ...machine.access, revision: access.revision, policy: access.policy },
          };
        }),
      };
    }
    // A shell opened before provisioning can still carry the initial
    // capabilities. Ask the Host for a fresh cut once settings first arrive.
    const justOpened =
      first.kind === "settings" &&
      this.#snapshot.personalSettings === null &&
      snapshot.personalSettings !== null &&
      snapshot.can?.createTasks === false;
    if (snapshot !== this.#snapshot) this.#update(snapshot);
    // The person's groups arrive with their settings, and ask for more of the list (`#openTarget`).
    if (first.kind === "settings") this.#requestTaskReads();
    if (justOpened) this.#stream.repairShell();
  }

  /** The tab rows or layout of one read, replacing what the tab store holds in one step. */
  #applyTabResource(
    pages: readonly import("zod").infer<
      typeof import("@opensteer/protocol/resources").PersonalResourceDataSchema
    >[],
  ) {
    const tabEntries = pages.flatMap((data) => (data.kind === "tab" ? [data] : []));
    if (tabEntries.length) {
      const merged = mergeResourceRows(
        [],
        tabEntries.flatMap((page) => page.tabs.tabs),
        (tab) => tab.tabId,
      );
      const byId = new Map(merged.map((tab) => [tab.tabId, tab]));
      const addedSessions: BrowserSessionSummary[] = [];
      const knownSessions = new Set(this.#snapshot.browserSessions.map((session) => session.id));
      let bindingChanged = false;
      for (const page of tabEntries) {
        if (!page.pageSessions) continue;
        for (const [tabId, sessionId] of Object.entries(page.pageSessions)) {
          const tab = byId.get(tabId as TabId);
          if (!tab || tab.kind !== "page" || tab.state !== "open") continue;
          if (this.#rejectedResourceBindings.get(tabId)?.has(sessionId)) continue;
          const activatedEpoch = this.#activatedPageEpoch.get(tabId);
          if (activatedEpoch !== undefined && activatedEpoch > this.#currentTabReadEpoch) continue;
          if (activatedEpoch !== undefined) this.#activatedPageEpoch.delete(tabId);
          const existing = this.#viewers.get(tabId, this.#snapshot.machines);
          const same =
            existing?.kind === "page" &&
            existing.sessionId === sessionId &&
            existing.surfaceId === tabId;
          if (this.#pageSessions.get(tabId) !== sessionId) {
            this.#pageSessions.set(tabId, sessionId);
            bindingChanged = true;
          }
          if (!same) {
            this.#viewers.set(tabId, {
              kind: "page",
              sessionId,
              surfaceId: BrowserSurfaceIdSchema.parse(tabId),
            });
            this.#resourceBoundPages.set(tabId, sessionId);
            bindingChanged = true;
          }
          if (!knownSessions.has(sessionId)) {
            knownSessions.add(sessionId);
            addedSessions.push({
              id: sessionId,
              access: "read-write",
              attachedRunIds: [],
              dialog: null,
              error: null,
              origin: "person",
              placement: { kind: "runner", runnerId: tab.computer.computerId },
              profileId: tab.profile?.profileId ?? null,
              runtimeId: sessionId,
              state: "ready",
              viewerError: null,
              viewerState: "disconnected",
            });
          }
        }
      }
      if (tabEntries.at(-1)!.tabs.complete) {
        for (const tabId of this.#rejectedResourceBindings.keys())
          if (!byId.has(tabId as TabId)) this.#rejectedResourceBindings.delete(tabId);
        for (const tabId of this.#activatedPageEpoch.keys())
          if (!byId.has(tabId as TabId)) this.#activatedPageEpoch.delete(tabId);
      }
      this.#tabs.replaceRows(
        merged,
        // Each page says whether the rows end with it; the last one speaks for the whole read.
        tabEntries.at(-1)!.tabs.complete,
      );
      if (addedSessions.length || bindingChanged)
        this.#update(
          addedSessions.length
            ? {
                ...this.#snapshot,
                browserSessions: [...this.#snapshot.browserSessions, ...addedSessions],
              }
            : this.#snapshot,
        );
      return;
    }
    const layouts = pages.flatMap((data) => (data.kind === "tab-layout" ? [data.tabs.layout] : []));
    const last = layouts.at(-1);
    if (!last || layouts.some((layout) => layout.revision !== last.revision)) return;
    this.#tabs.replaceLayout({
      ...last,
      items: mergeResourceRows(
        [],
        layouts.flatMap((layout) => layout.items),
        (item) => (item.kind === "tab" ? item.tabId : item.group.groupId),
      ),
    });
  }

  /** One page of a read laid onto the snapshot being built; nothing is published here. */
  #resourcePage(
    snapshot: HostSnapshot,
    data: import("zod").infer<
      typeof import("@opensteer/protocol/resources").PersonalResourceDataSchema
    >,
    append: boolean,
    revision: string,
  ): HostSnapshot {
    switch (data.kind) {
      case "plugin-engine":
        for (const listener of this.#pluginEngineListeners) listener(data.engine);
        return snapshot;
      case "settings": {
        // A revision is the sequence the kind last changed at, with a boot's own count after it.
        const asOf = revision.split(".", 1)[0]!;
        const taskGroups = this.#taskGroups.read(data.taskGroups ?? null, asOf);
        this.#settleTaskPlacements(this.#stream.shell.getSnapshot().through);
        return {
          ...snapshot,
          personalSettings: data.settings,
          quietTaskDays: data.quietTaskDays,
          taskGroups,
          executionPreferences: data.executionPreferences,
          voiceThreadId: data.settings?.voiceThreadId ?? null,
        };
      }
      case "identity":
        return { ...snapshot, identityConfig: data.identity };
      case "owner-profile":
        return { ...snapshot, ownerProfile: data.ownerProfile };
      case "environment":
        return {
          ...snapshot,
          environments: mergeResourceRows(
            append ? snapshot.environments : [],
            data.environments.map((row) => this.#withEnvironmentCatalogs(row)),
            (row) => row.id,
          ),
        };
      case "harness-catalog":
        // Staged in the catalog map; the snapshot takes it once every page is in.
        if (!append) this.#environmentCatalogs.clear();
        for (const row of data.environments) {
          const held = this.#environmentCatalogs.get(row.id) ?? [];
          const page = row.harnessCatalogs.map((catalog) => {
            const previous = held.find(
              ({ harnessInstanceId }) => harnessInstanceId === catalog.harnessInstanceId,
            );
            return previous?.status === "ready" && catalog.status === "ready"
              ? { ...catalog, models: [...previous.models, ...catalog.models] }
              : catalog;
          });
          this.#environmentCatalogs.set(
            row.id,
            mergeResourceRows(held, page, (catalog) => catalog.harnessInstanceId),
          );
        }
        return snapshot;
      case "machine":
        return {
          ...snapshot,
          machines: mergeResourceRows(
            append ? snapshot.machines : [],
            data.machines,
            (row) => row.id,
          ),
          ...(!append && data.notices !== undefined
            ? { deviceConnectedNotices: data.notices }
            : {}),
          ...(!append && data.removedDevices !== undefined
            ? { removedDevices: data.removedDevices }
            : {}),
        };
      case "harness":
        return {
          ...snapshot,
          harnesses: mergeResourceRows(
            append ? snapshot.harnesses : [],
            data.harnesses.map(({ config, ...harness }) => ({
              ...harness,
              ...harnessEndpoint(config),
            })),
            (row) => row.id,
          ),
        };
      case "tab":
      case "tab-layout":
        return snapshot;
      case "browser-profile": {
        const personProfiles: BrowserProfileSummary[] = [];
        const engineProfiles: BrowserProfileSummary[] = [];
        for (const profile of data.profiles) {
          const summary: BrowserProfileSummary = {
            id: profile.id,
            name: profile.name,
            homeRunnerId: profile.homeRunnerId,
          };
          if (profile.purpose === "engine-sign-in") engineProfiles.push(summary);
          else personProfiles.push(summary);
        }
        return {
          ...snapshot,
          browserProfiles: mergeResourceRows(
            append ? snapshot.browserProfiles : [],
            personProfiles,
            (row) => row.id,
          ),
          engineSignInProfiles: mergeResourceRows(
            append ? (snapshot.engineSignInProfiles ?? []) : [],
            engineProfiles,
            (row) => row.id,
          ),
          browserProfileDeletions: mergeResourceRows(
            append ? (snapshot.browserProfileDeletions ?? []) : [],
            data.deletions ?? [],
            (row) => row.profileId,
          ),
        };
      }
      case "browser-placement":
        return {
          ...snapshot,
          browserExit: data.exit ?? (append ? snapshot.browserExit : undefined),
          browserPlacements: mergeResourceRows(
            append ? snapshot.browserPlacements : [],
            data.placements,
            (row) => row.runnerId,
          ),
          // A pooled browser's report, copied unchanged; absent from every other Home.
          ...(data.pools
            ? {
                browserPools: mergeResourceRows(
                  append ? (snapshot.browserPools ?? []) : [],
                  data.pools,
                  (row) => row.runnerId,
                ),
              }
            : append
              ? {}
              : { browserPools: undefined }),
        };
      case "browser-home":
        return {
          ...snapshot,
          browserProfileHomes: mergeResourceRows(
            append ? (snapshot.browserProfileHomes ?? []) : [],
            data.homes ?? [],
            (runnerId) => runnerId,
          ),
        };
      case "browser-availability":
        return { ...snapshot, browserAvailable: data.available };
    }
    return snapshot;
  }

  #withEnvironmentCatalogs(row: EnvironmentSummary): EnvironmentSummary {
    return { ...row, harnessCatalogs: this.#environmentCatalogs.get(row.id) ?? [] };
  }

  async getAssignment(assignmentId: string): Promise<AssignmentView> {
    const generation = this.#viewerGeneration;
    const userId = this.#snapshot.user?.id;
    try {
      return unwrapRpcResult(await this.rpc["assignment.get"]({ assignmentId }));
    } catch (error) {
      if (this.#viewerStillCurrent(generation, userId)) this.#denyOnRefusal(error, [assignmentId]);
      throw error;
    }
  }

  async cancelAssignment(assignmentId: string): Promise<AssignmentSummary> {
    const generation = this.#viewerGeneration;
    const userId = this.#snapshot.user?.id;
    try {
      const result = await this.dispatch({
        assignmentId,
        idempotencyKey: `assignment:cancel:${assignmentId}`,
        type: "assignment.cancel",
      });
      if (result.type !== "assignment.cancel") throw new Error("Assignment command mismatch.");
      return result.assignment;
    } catch (error) {
      if (this.#viewerStillCurrent(generation, userId)) this.#denyOnRefusal(error, [assignmentId]);
      throw error;
    }
  }

  /** A 403 or 404 is the Host saying this viewer may not see these tasks at all. */
  #denyOnRefusal(error: unknown, assignmentIds: readonly string[]): void {
    if (
      !(error instanceof HostClientRequestError) ||
      (error.status !== 403 && error.status !== 404)
    )
      return;
    if (assignmentIds.length === 0) return;
    for (const id of assignmentIds) this.#deniedAssignments.add(id);
    this.#update(this.#snapshot);
  }

  /** Every assignment this client holds for a worker Thread, from summaries and transcripts alike. */
  #assignmentsOfWorker(workerThreadId: string): string[] {
    const ids = new Set<string>();
    for (const summary of Object.values(this.#snapshot.assignments)) {
      if (summary.workerThread.id === workerThreadId) ids.add(summary.id);
    }
    for (const reader of this.#scopeReaders.values()) {
      const { entries } = reader.getSnapshot();
      for (const entry of entries) {
        if (entry.kind === "assignment" && entry.assignment.workerThread.id === workerThreadId)
          ids.add(entry.assignment.id);
      }
    }
    return [...ids];
  }

  #ensureAssignments(threadId: string): void {
    if (this.#disposed || this.#snapshot.session !== "authenticated") return;
    const key = `assignments:${threadId}`;
    void this.#assignmentReads
      .request(key, (read) => this.#readAssignments(threadId, read), {
        observed: () => this.#detailReadSignal(threadId) !== undefined,
      })
      .catch(() => undefined);
  }

  #detailReadSignal(threadId: string): AbortSignal | undefined {
    if (this.#disposed || !this.#stream.ready || !this.#showsThread(threadId)) return undefined;
    const scope = this.#detailScope(threadId);
    const detail = scope && this.#stream.peekDetail(scope);
    return detail?.transcript.getSnapshot().synchronized ? detail.controller?.signal : undefined;
  }

  async #readDetailSideChannel<Result>(signal: AbortSignal, read: () => Promise<Result>) {
    signal.throwIfAborted();
    if (this.#detailReadsActive < 2) this.#detailReadsActive++;
    else await new Promise<void>((resolve) => this.#detailReadsWaiting.push(resolve));
    try {
      signal.throwIfAborted();
      return await read();
    } finally {
      const next = this.#detailReadsWaiting.shift();
      if (next) next();
      else this.#detailReadsActive--;
    }
  }

  #ensureAutomations(threadId: string): void {
    if (this.#disposed || this.#snapshot.session !== "authenticated" || !this.#flags.taskFamily)
      return;
    const signal = this.#detailReadSignal(threadId);
    if (!signal) return;
    const pending = this.#automationReads.get(threadId);
    if (pending) {
      pending.again = true;
      return;
    }
    const read = { again: false };
    this.#automationReads.set(threadId, read);
    void this.#loadAutomations(threadId, read, signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.#automationReads.get(threadId) !== read) return;
        this.#automationReads.delete(threadId);
        if (read.again) this.#ensureAutomations(threadId);
      });
  }

  async #loadAutomations(
    threadId: string,
    read: { again: boolean },
    signal: AbortSignal,
  ): Promise<void> {
    const generation = this.#viewerGeneration;
    const userId = this.#snapshot.user?.id;
    try {
      const response = unwrapRpcResult(
        await this.#readDetailSideChannel(signal, () =>
          this.rpc["triggers.list"]({ anchorThreadId: threadId }, { signal }),
        ),
      );
      if (signal.aborted || !this.#viewerStillCurrent(generation, userId)) return;
      if (this.#automationReads.get(threadId) !== read) return;
      const automations = familyAutomations(response.triggers, threadId);
      const held = this.#snapshot.threadAutomations[threadId] ?? [];
      if (JSON.stringify(held) === JSON.stringify(automations)) return;
      this.#update({
        ...this.#snapshot,
        threadAutomations: { ...this.#snapshot.threadAutomations, [threadId]: automations },
      });
    } catch (error) {
      if (
        this.#viewerStillCurrent(generation, userId) &&
        this.#automationReads.get(threadId) === read &&
        error instanceof HostClientRequestError &&
        (error.status === 403 || error.status === 404)
      ) {
        const { [threadId]: _denied, ...threadAutomations } = this.#snapshot.threadAutomations;
        this.#update({ ...this.#snapshot, threadAutomations });
      }
      throw error;
    }
  }

  /**
   * The newest page, which is all the history a family shows, and, when that page is not the
   * whole family, every open Assignment however far back it was handed out, so work under way is
   * never missing. A Host without `task-family-v1` gives the newest page alone.
   */
  /**
   * Reads a task's assignments: its newest page and, when that left some out, every open one. The
   * result replaces what this client held for the task: an open assignment neither read returns
   * has finished, even when the feed's update for it was skipped by a repair.
   */
  async #readAssignments(threadId: string, read: FencedRead): Promise<void> {
    const detailSignal = this.#detailReadSignal(threadId);
    if (!detailSignal) return;
    const signal = AbortSignal.any([detailSignal, read.signal]);
    const startedAt = this.#assignmentPushCount;
    const list = async (open: boolean, before: string | null) => {
      try {
        const response = unwrapRpcResult(
          await this.#readDetailSideChannel(signal, () =>
            this.rpc["thread.assignments.list"](
              {
                ...includeDeviceAccessRequests,
                threadId,
                limit: 100,
                ...(open ? { open } : {}),
                ...(before === null ? {} : { before }),
              },
              { signal },
            ),
          ),
        );
        if (response.threadId !== threadId) throw new Error("Assignment page Thread mismatch.");
        return response;
      } catch (error) {
        if (!signal.aborted && read.current())
          this.#denyOnRefusal(error, this.#assignmentsOfWorker(threadId));
        throw error;
      }
    };
    const newest = await list(false, null);
    const found = [...newest.assignments];
    let complete = !newest.window.hasMore;
    if (newest.window.hasMore && this.#flags.taskFamily) {
      let before: string | null = null;
      do {
        const page = await list(true, before);
        found.push(...page.assignments);
        before = page.window.hasMore ? page.window.nextBefore : null;
      } while (before !== null);
      complete = true;
    }
    if (signal.aborted || !read.current()) return;
    const prior = this.#snapshot.assignments;
    let assignments = mergeAssignments(prior, found);
    if (complete) {
      const returned = new Set<string>(found.map(({ id }) => id));
      for (const [id, held] of Object.entries(assignments))
        if (
          held.parentThreadId === threadId &&
          held.status === "open" &&
          !returned.has(id) &&
          // Pushed after this read began: newer than what the read could have returned.
          (this.#assignmentPushes.get(id) ?? 0) <= startedAt
        ) {
          if (assignments === prior) assignments = { ...prior };
          delete assignments[id];
          this.#assignmentPushes.delete(id);
        }
    }
    if (assignments !== prior) this.#update({ ...this.#snapshot, assignments });
  }

  /** Every Run whose browser use this Thread shows: its own, and its tasks' workers'. */
  #browserUsageRunIds(threadId: string): ReadonlySet<string> {
    const runIds = new Set<string>();
    for (const entry of this.#reader(threadId)?.getSnapshot().entries ?? []) {
      if ("runId" in entry && entry.runId) runIds.add(entry.runId);
      if (entry.kind === "assignment") {
        runIds.add(entry.assignment.initialRunId);
        if (entry.assignment.currentRunId) runIds.add(entry.assignment.currentRunId);
      }
    }
    for (const assignment of Object.values(this.#snapshot.assignments)) {
      if (assignment.parentThreadId !== threadId) continue;
      runIds.add(assignment.initialRunId);
      if (assignment.currentRunId) runIds.add(assignment.currentRunId);
    }
    for (const run of this.#scopeReaders.get(threadId)?.getSnapshot().runQueue ?? [])
      runIds.add(run.id);
    return runIds;
  }

  #showsThread(threadId: string): boolean {
    return threadId === this.#activeThreadId || this.#observedThreads.has(threadId);
  }

  #triggersChanged(deploymentId: string): void {
    this.#refreshShownAutomations(deploymentId);
    this.#update({ ...this.#snapshot, triggerRevision: this.#snapshot.triggerRevision + 1 });
  }

  #refreshShownAutomations(deploymentId: string): void {
    for (const threadId of new Set([this.#activeThreadId, ...this.#observedThreads.keys()])) {
      if (threadId !== null && this.#threadDeployment.get(threadId) === deploymentId)
        this.#ensureAutomations(threadId);
    }
  }

  #browserUsageVersion(threadId: string): number {
    return Math.max(this.#browserUsageAllStaleAt, this.#browserUsageStaleAt.get(threadId) ?? 0);
  }

  #ensureBrowserUsage(threadId: string, mode: "full" | "missing"): void {
    if (
      this.#disposed ||
      this.#snapshot.session !== "authenticated" ||
      !ThreadIdSchema.safeParse(threadId).success ||
      !this.#showsThread(threadId)
    )
      return;
    // The Host's usage notices reach only a synchronized subscription, so a read starts only once
    // the task's is: one started earlier could miss a change announced before then. Nothing is
    // lost: each subscription's first synchronized state reads the task's usage whole.
    const signal = this.#detailReadSignal(threadId);
    if (!signal) return;
    const pending = this.#browserUsageReads.get(threadId);
    if (pending) {
      if (mode === "full") pending.again = "full";
      else pending.again ??= "missing";
      return;
    }
    const known = this.#browserUsageRead.get(threadId);
    const runIds = [...this.#browserUsageRunIds(threadId)].sort();
    const scope = mode === "full" || !known ? null : runIds.filter((runId) => !known.has(runId));
    if (scope?.length === 0) return;
    const read: { again: "full" | "missing" | null } = { again: null };
    const startedAt = this.#browserUsageVersion(threadId);
    this.#browserUsageReads.set(threadId, read);
    if (!this.#snapshot.browserUsage?.[threadId]) {
      this.#update({
        ...this.#snapshot,
        browserUsage: {
          ...this.#snapshot.browserUsage,
          [threadId]: { loading: true, error: null },
        },
      });
    }
    void this.#readBrowserUsage(threadId, scope ?? runIds, scope === null, read, startedAt, signal)
      .catch(() => false)
      .then((settled) => {
        if (this.#browserUsageReads.get(threadId) !== read) return;
        this.#browserUsageReads.delete(threadId);
        // A first read given up on, its conversation no longer shown, leaves
        // nothing loading; the conversation is read whole when next shown.
        const usage = this.#snapshot.browserUsage;
        if (!settled && usage?.[threadId]?.loading) {
          const { [threadId]: _abandoned, ...rest } = usage;
          this.#update({ ...this.#snapshot, browserUsage: rest });
        }
        if (read.again) this.#ensureBrowserUsage(threadId, read.again);
        else if (settled && this.#browserUsageRead.has(threadId)) this.#checkBrowserUsageRuns();
      });
  }

  /** The Host says these conversations' visible browser usage changed. */
  #browserUsageChanged(threadIds: readonly string[]): void {
    for (const threadId of threadIds) {
      if (!this.#showsThread(threadId)) continue;
      // Mark coverage stale the moment a notice lands (keeping data on screen);
      // only a read started after this notice may mark coverage fresh again.
      this.#browserUsageStaleAt.set(threadId, ++this.#browserUsageEpoch);
      this.#browserUsageRead.delete(threadId);
      this.#ensureBrowserUsage(threadId, "full");
    }
  }

  /** False when the read was given up on before it could answer anything. */
  async #readBrowserUsage(
    threadId: string,
    runIds: readonly string[],
    whole: boolean,
    read: { again: "full" | "missing" | null },
    startedAt: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const generation = this.#viewerGeneration;
    const userId = this.#snapshot.user?.id;
    const deploymentId = this.#snapshot.deploymentId;
    const current = () =>
      !signal.aborted &&
      this.#viewerStillCurrent(generation, userId) &&
      this.#snapshot.deploymentId === deploymentId &&
      this.#browserUsageReads.get(threadId) === read &&
      this.#showsThread(threadId);
    const uses = new Map<string, BrowserSessionUsageProjection>();
    const batches = Array.from(
      { length: Math.max(1, Math.ceil(runIds.length / browserUsageRunBatchSize)) },
      (_, index) =>
        runIds
          .slice(index * browserUsageRunBatchSize, (index + 1) * browserUsageRunBatchSize)
          .map((id) => RunIdSchema.parse(id)),
    );
    try {
      for (const batch of batches) {
        const response = unwrapRpcResult(
          await this.#readDetailSideChannel(signal, () =>
            this.rpc["thread.browserUsage.get"]({ threadId, runIds: batch }, { signal }),
          ),
        );
        if (!current()) return false;
        if (
          response.threadId !== threadId ||
          response.uses.some((use) => use.threadId !== threadId)
        )
          throw new Error("Browser usage Thread mismatch.");
        for (const use of response.uses) uses.set(browserUseKey(use.sessionId, use), use);
      }
    } catch (error) {
      if (!current()) return false;
      if (startedAt !== this.#browserUsageVersion(threadId)) return true;
      const message = homeFailureText(error, "Could not load this conversation’s browsers.");
      if (error instanceof HostClientRequestError && [403, 404].includes(error.status)) {
        this.#replaceBrowserUsage(threadId, [], { runIds: null }, message);
      } else {
        const existing = this.#snapshot.browserUsage?.[threadId];
        const nextStatus = { loading: false, error: existing?.loading === false ? null : message };
        if (existing?.loading !== nextStatus.loading || existing.error !== nextStatus.error) {
          this.#update({
            ...this.#snapshot,
            browserUsage: {
              ...this.#snapshot.browserUsage,
              // What was read before stays shown; only a first read can still be loading.
              [threadId]: nextStatus,
            },
          });
        }
      }
      return true;
    }
    if (!current()) return false;
    if (startedAt !== this.#browserUsageVersion(threadId)) return true;
    const known = whole ? new Set<string>() : new Set(this.#browserUsageRead.get(threadId));
    for (const runId of runIds) known.add(runId);
    this.#browserUsageRead.set(threadId, known);
    this.#replaceBrowserUsage(threadId, [...uses.values()], { runIds: whole ? null : runIds });
    return true;
  }

  /**
   * Replaces what a read answered for in one snapshot update: a whole read
   * replaces every use of the Thread; a read of some Runs replaces the Thread's
   * own uses and those Runs' while preserving other Runs' uses.
   */
  #replaceBrowserUsage(
    threadId: string,
    uses: readonly BrowserSessionUsageProjection[],
    scope: { readonly runIds: readonly string[] | null },
    error: string | null = null,
  ): void {
    const replaced = scope.runIds === null ? null : new Set(scope.runIds);
    const previousUses = this.#browserUses.get(threadId);
    const nextUses =
      replaced === null
        ? [...uses]
        : [
            ...(previousUses ?? []).filter((use) => use.runId !== null && !replaced.has(use.runId)),
            ...uses,
          ];
    const usesChanged =
      previousUses === undefined || JSON.stringify(previousUses) !== JSON.stringify(nextUses);
    // An unchanged read keeps the rows already published, so no later update redraws them.
    this.#browserUses.delete(threadId);
    this.#browserUses.set(threadId, usesChanged ? nextUses : previousUses);
    const previousStatus = this.#snapshot.browserUsage?.[threadId];
    const nextStatus = { loading: false, error } as const;
    const statusChanged =
      previousStatus?.loading !== nextStatus.loading || previousStatus.error !== nextStatus.error;
    if (!statusChanged && !usesChanged) return;
    this.#update({
      ...this.#snapshot,
      browserUsage: { ...this.#snapshot.browserUsage, [threadId]: nextStatus },
      browserUses: usesChanged
        ? [...this.#browserUses.values()].flat()
        : this.#snapshot.browserUses,
    });
  }

  #dropBrowserUsage(
    threadIds: Iterable<string>,
  ): Pick<HostSnapshot, "browserUsage" | "browserUses"> | undefined {
    let browserUsage = this.#snapshot.browserUsage;
    let browserUsageChanged = false;
    let browserUsesChanged = false;
    for (const threadId of threadIds) {
      this.#browserUsageRead.delete(threadId);
      this.#browserUsageReads.delete(threadId);
      this.#browserUsageRunSources.delete(threadId);
      this.#browserUsageStaleAt.delete(threadId);
      if (this.#browserUses.delete(threadId)) browserUsesChanged = true;
      if (browserUsage && threadId in browserUsage) {
        const { [threadId]: _dropped, ...rest } = browserUsage;
        browserUsage = rest;
        browserUsageChanged = true;
      }
    }
    if (!browserUsageChanged && !browserUsesChanged) return undefined;
    return {
      ...(browserUsage === undefined ? {} : { browserUsage }),
      browserUses: browserUsesChanged
        ? [...this.#browserUses.values()].flat()
        : this.#snapshot.browserUses,
    };
  }

  /**
   * Runs that appeared in a shown Thread since its usage was read. A Run
   * arrives as new entries, a history page, a task or a queued Run; a reply
   * streaming into its last entry adds none, so it is not walked for that.
   */
  #checkBrowserUsageRuns(): void {
    for (const threadId of [this.#activeThreadId, ...this.#observedThreads.keys()]) {
      if (!threadId || !this.#browserUsageRead.has(threadId)) continue;
      const transcript = this.#reader(threadId)?.getSnapshot().entries ?? [];
      const sources = [
        transcript.length,
        transcript[0]?.id,
        transcript.at(-1)?.id,
        this.#snapshot.assignments,
        this.#scopeReaders.get(threadId)?.getSnapshot().runQueue,
      ] as const;
      const checked = this.#browserUsageRunSources.get(threadId);
      if (checked && checked.every((source, index) => source === sources[index])) continue;
      this.#browserUsageRunSources.set(threadId, sources);
      this.#ensureBrowserUsage(threadId, "missing");
    }
  }

  /**
   * The socket that carried what agents do now has gone: with no word from the Home, nothing is
   * shown at work. Where each worked stays, for Watch, until the next socket says it again.
   */
  #quietLiveWork(): void {
    const current = this.#snapshot.agentLive;
    if (!current) return;
    let changed = false;
    const quiet: Record<string, AgentLive> = {};
    for (const [connectionId, live] of Object.entries(current)) {
      if (!live.acting && !live.operations.length && !live.connections) {
        quiet[connectionId] = live;
        continue;
      }
      changed = true;
      quiet[connectionId] = { ...live, acting: false, operations: [], connections: 0 };
    }
    if (changed) this.#update({ ...this.#snapshot, agentLive: quiet });
  }

  #dropLiveWork(): void {
    if (this.#snapshot.agentLive === undefined) return;
    const { agentLive: _dropped, ...snapshot } = this.#snapshot;
    this.#update(snapshot);
  }

  /** What a connected agent is doing now: each notice is its whole state, so it replaces the record. */
  #applyAgentLive(notice: AgentLive): void {
    const current = this.#snapshot.agentLive ?? {};
    const held = current[notice.connectionId];
    if (held && canonicalJson(held) === canonicalJson(notice)) return;
    this.#update({
      ...this.#snapshot,
      agentLive: { ...current, [notice.connectionId]: notice },
    });
  }

  /** Which apps an agent is acting in on the reader's Macs; patched in place. */
  #applyComputerPresence(
    sessions: readonly {
      readonly actingAppKeys: readonly string[];
      readonly actingDisplay?: boolean | undefined;
      readonly sessionId: string;
    }[],
  ): void {
    const byId = new Map(sessions.map((session) => [session.sessionId, session]));
    for (const sessionId of byId.keys())
      this.#presenceMarks.set(sessionId, ++this.#presenceCounter);
    let changed = false;
    const machines = this.#snapshot.machines.map((machine) => {
      const computerUse = machine.computerUse;
      if (!computerUse?.sessions.some((session) => byId.has(session.sessionId))) return machine;
      return {
        ...machine,
        computerUse: {
          ...computerUse,
          sessions: computerUse.sessions.map((session) => {
            const presence = byId.get(session.sessionId);
            const actingAppKeys = presence?.actingAppKeys;
            if (
              !actingAppKeys ||
              (sameKeys(session.actingAppKeys, actingAppKeys) &&
                presence?.actingDisplay === session.actingDisplay)
            )
              return session;
            changed = true;
            return {
              ...session,
              actingAppKeys: [...actingAppKeys],
              ...(presence?.actingDisplay === undefined
                ? {}
                : { actingDisplay: presence.actingDisplay }),
            };
          }),
        },
      };
    });
    if (changed) this.#update({ ...this.#snapshot, machines });
  }

  async load(): Promise<void> {
    if (this.#disposed) throw new Error("The Host client is closed.");
    if (this.#ownsConnection) this.connection.start();
    await this.#load;
  }

  async refresh(options?: {
    readonly retryConnection?: boolean;
    readonly resources?: readonly PersonalResourceKind[];
  }): Promise<void> {
    if (this.#disposed) return;
    if (options?.retryConnection || !this.#socket) {
      this.connection.retry();
      await this.#load;
    } else if (!options?.resources?.length) {
      this.#stream.repairShell();
    }
    if (!this.#disposed && options?.resources?.length)
      await Promise.all(
        options.resources.map((kind) => this.#resources.refresh(kind, commandResourceBoundMs)),
      );
  }

  async reauthenticate(): Promise<void> {
    if (this.#disposed) return;
    // The credential may have changed. A known viewer is judged against the next shell cut; what
    // was read before any viewer was known is read again under the new credential.
    if (this.#snapshot.user === null)
      this.#forgetViewer({
        identityConfig: this.#snapshot.identityConfig,
        connection: this.#snapshot.connection,
      });
    else this.#update({ ...this.#snapshot, session: "checking" });
    this.connection.retry();
    await this.#load;
  }

  async searchThreadMessages(input: { threadId: string; query: string; before?: string }) {
    return unwrapRpcResult(await this.rpc["thread.messages.list"]({ ...input, limit: 50 }));
  }

  subscribeNotifications(listener: (notification: NotificationView) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  subscribePluginsChanged(
    listener: (message: { type: "host.plugins-changed" } & PluginChange) => void,
  ): () => void {
    this.#pluginChangeListeners.add(listener);
    if (!this.#pluginResourceReleases) {
      this.#seenPluginResourceRevision = this.#resources.revision("plugin");
      const watchCategory = (kind: PersonalResourceKind, category: PluginResourceCategory) => {
        let seen = this.#resources.revision(kind);
        return this.#resources.watch(kind, () => {
          const revision = this.#resources.revision(kind);
          if (revision === undefined || revision === seen) return;
          seen = revision;
          const notice = { type: "host.plugins-changed" as const, categories: [category] };
          for (const held of this.#pluginChangeListeners) held(notice);
        });
      };
      this.#pluginResourceReleases = [
        // A plugin change the Host announces names its plugins in `host.plugins-changed`. The
        // `plugin` resource moves with a stored change that names none (such as a setting or an
        // outdated Runner), so it rereads every plugin.
        this.#resources.watch("plugin", () => {
          const revision = this.#resources.revision("plugin");
          if (revision === undefined) return;
          const previous = this.#seenPluginResourceRevision;
          if (revision === previous) return;
          this.#seenPluginResourceRevision = revision;
          // The first reply after watching establishes the baseline revision; mount already read.
          if (previous === undefined) return;
          this.#update({
            ...this.#snapshot,
            pluginsRevision: this.#snapshot.pluginsRevision + 1,
            pluginsResyncRevision: (this.#snapshot.pluginsResyncRevision ?? 0) + 1,
          });
          const notice = { type: "host.plugins-changed" as const };
          for (const held of this.#pluginChangeListeners) held(notice);
        }),
        ...Object.entries(pluginCategoryResources).map(([category, kind]) =>
          watchCategory(kind, category as PluginResourceCategory),
        ),
      ];
    }
    return () => {
      this.#pluginChangeListeners.delete(listener);
      if (this.#pluginChangeListeners.size === 0 && this.#pluginResourceReleases) {
        const releases = this.#pluginResourceReleases;
        this.#pluginResourceReleases = null;
        this.#seenPluginResourceRevision = undefined;
        for (const release of releases) release();
      }
    };
  }
  subscribePluginEngine(listener: (engine: PluginEngineStateView) => void): () => void {
    this.#pluginEngineListeners.add(listener);
    const release = this.watchPersonalResource("plugin-engine", () => {});
    return () => {
      this.#pluginEngineListeners.delete(listener);
      release();
      if (!this.#pluginEngineListeners.size) this.#resources.forget("plugin-engine");
    };
  }
  subscribePersonalRemoteAccess(listener: () => void): () => void {
    this.#personalRemoteAccessListeners.add(listener);
    return () => this.#personalRemoteAccessListeners.delete(listener);
  }

  /** Reads these kinds again, for a screen that said it could not load them. */
  retryResources(kinds: readonly PersonalResourceKind[]) {
    for (const kind of kinds) this.#resources.retry(kind);
  }

  subscribeConnectionsChanged(listener: () => void): () => void {
    this.#connectionsListeners.add(listener);
    return () => this.#connectionsListeners.delete(listener);
  }

  #invalidatePersonalRemoteAccess(): void {
    for (const listener of this.#personalRemoteAccessListeners) listener();
  }

  #workspace: {
    sessionId: string;
    handler: (request: WorkspaceRequest, signal: AbortSignal) => Promise<WorkspaceResult>;
  } | null = null;
  readonly #workspaceReads = new Set<AbortController>();

  #abortWorkspaceReads() {
    for (const read of this.#workspaceReads) read.abort();
    this.#workspaceReads.clear();
  }

  get workspaceAvailable() {
    return this.#capabilities?.includes("workspace-v1") === true;
  }

  #publishWorkspace() {
    if (!this.#capabilities?.includes("workspace-v1")) return;
    try {
      this.#stream.sendWorkspace({
        type: "client.workspace",
        sessionId: this.#workspace?.sessionId ?? null,
      });
    } catch {
      // A closing socket loses its binding. Attach publishes the current one again.
    }
  }

  bindWorkspace(
    sessionId: string,
    handler: (request: WorkspaceRequest, signal: AbortSignal) => Promise<WorkspaceResult>,
  ) {
    this.#abortWorkspaceReads();
    const binding = { sessionId, handler };
    this.#workspace = binding;
    this.#publishWorkspace();
    return () => {
      if (this.#workspace !== binding) return;
      this.#abortWorkspaceReads();
      this.#workspace = null;
      this.#publishWorkspace();
    };
  }

  async #handleWorkspace(request: WorkspaceRequest) {
    const binding = this.#workspace;
    if (!binding) return;
    const read = new AbortController();
    this.#workspaceReads.add(read);
    const timeout = setTimeout(() => read.abort(), 3_500);
    let result: WorkspaceResult = { status: "unavailable" };
    try {
      if (this.#visibility === "foreground" && this.#snapshot.session === "authenticated")
        result = WorkspaceResultSchema.parse(await binding.handler(request, read.signal));
    } catch {
      // Never forward the device exception, which can contain private UI state.
    } finally {
      clearTimeout(timeout);
      this.#workspaceReads.delete(read);
    }
    if (this.#workspace !== binding || read.signal.aborted) return;
    try {
      this.#stream.sendWorkspace({ type: "client.workspace.result", id: request.id, result });
    } catch {
      // No replay. The caller will receive an unconfirmed result.
    }
  }

  subscribePersonShow(listener: (message: PersonShowMessage) => void): () => void {
    this.#personShowListeners.add(listener);
    return () => this.#personShowListeners.delete(listener);
  }

  #mergeVisits(
    rows: readonly { readonly id: string; readonly lastVisitedAt: string | null }[],
  ): boolean {
    const current = this.#snapshot.threadVisits;
    let merged: Record<string, string> | null = null;
    for (const row of rows) {
      if (row.lastVisitedAt && row.lastVisitedAt > ((merged ?? current)[row.id] ?? "")) {
        merged ??= { ...current };
        merged[row.id] = row.lastVisitedAt;
      }
    }
    if (merged) this.#snapshot = { ...this.#snapshot, threadVisits: merged };
    return merged !== null;
  }

  #applyVisits(visits: readonly ThreadVisit[]): void {
    if (
      !this.#mergeVisits(
        visits.map((visit) => ({ id: visit.threadId, lastVisitedAt: visit.lastVisitedAt })),
      )
    )
      return;
    this.#update(this.#snapshot);
  }

  async visitThread(threadId: string, visitedAt: string): Promise<void> {
    const generation = this.#viewerGeneration;
    const userId = this.#snapshot.user?.id;
    if ((this.#snapshot.threadVisits[threadId] ?? "") >= visitedAt) return;
    const result = await this.dispatch({
      type: "thread.visit",
      idempotencyKey: mutationIdempotencyKey(`visit:${threadId}`),
      threadId,
      visitedAt,
    });
    if (result.type !== "thread.visit") throw new Error("Visit command mismatch.");
    if (this.#viewerStillCurrent(generation, userId)) this.#applyVisits([result]);
  }

  #capabilities: readonly HostCapability[] | null;
  #flags: ReturnType<typeof capabilityFlags>;
  readonly #readCapabilities: HostCapabilityReader | null;
  #capabilityReadGeneration = 0;
  readonly getAccess = getAccess.bind(this);
  readonly setAccess = setAccess.bind(this);
  readonly accessRulesAvailable = () => this.#capabilities?.includes("access-rules-v1") === true;
  readonly pluginAccountAccessAvailable = () =>
    this.#capabilities?.includes("plugin-account-access-v1") === true;
  readonly modelAccessAvailable = () => this.#capabilities?.includes("model-access-v1") === true;
  #verifiedForAttach = false;
  readonly automaticModelsAvailable = () =>
    this.#capabilities?.includes("automatic-models-v1") === true;
  readonly browserTargetControlAvailable = (): Promise<boolean | null> =>
    Promise.resolve(this.#capabilities?.includes("browser-target-control-v1") ?? null);

  readonly retainBrowserViewer = (
    sessionId: string,
    surfaceId: string,
    options?: {
      readonly asleep?: boolean;
      readonly selected?: boolean;
      readonly connect?: boolean;
    },
  ): (() => void) => this.#targetedControl.retain(sessionId, surfaceId, options);

  readonly retainBrowserWatch = (sessionId: string, surfaceId: string): (() => void) =>
    this.#targetedWatch.retain(sessionId, surfaceId);

  sendBrowserCommand(sessionId: string, command: BrowserCommand): void {
    if (
      command.type === "navigation.reload" &&
      command.ignoreCache !== undefined &&
      this.#snapshot.browserSessions.find((session) => session.id === sessionId)
        ?.navigationVersion !== 1
    )
      throw new Error("This browser does not support reloading without cache.");
    if (
      command.type === "stream.subscribe" &&
      !this.#capabilities?.includes("browser-control-retarget-v1")
    ) {
      const {
        subscriptionRevision: _subscriptionRevision,
        selected: _selected,
        ...legacy
      } = command;
      command = legacy;
    }
    if (
      "surfaceId" in command &&
      command.surfaceId &&
      this.#targetedControl.has(sessionId, command.surfaceId)
    ) {
      this.#targetedControl.send(sessionId, command.surfaceId, command);
      return;
    }
    if (browserCommandNeedsNoView(command)) return;
    throw new Error("The browser view is not synchronized.");
  }

  async createThread(
    input: CreateThreadInput,
    expectedLogin?: ClientScope,
  ): Promise<ThreadSummary> {
    const origin = {
      sessionGeneration: this.#sessionGeneration,
      sessionId: this.#snapshot.sessionId,
    };
    const result = await this.dispatch(
      {
        type: "thread.create",
        accessMode: input.accessMode,
        environmentId: input.environmentId,
        ...(input.folder ? { folder: input.folder } : {}),
        ...(input.groupId ? { groupId: TaskGroupIdSchema.parse(input.groupId) } : {}),
        harnessInstanceId: input.harnessInstanceId,
        idempotencyKey: input.idempotencyKey ?? mutationIdempotencyKey("thread"),
        modelSelection: input.modelSelection,
        ...(input.parentThreadId ? { parentThreadId: input.parentThreadId } : {}),
        ...(input.generateTitle ? { generateTitle: true } : {}),
        title: input.title?.trim() || "New task",
      },
      expectedLogin ? { expectedLogin } : undefined,
    );
    if (result.type !== "thread.create") throw new Error("Thread command mismatch.");
    // Not waited for: the new Thread is what the person is waiting to see.
    void this.#rememberQuietly(
      {
        accessMode: input.accessMode,
        selection: {
          environmentId: input.environmentId,
          harnessInstanceId: input.harnessInstanceId,
          modelSelection: input.modelSelection,
        },
      },
      origin,
    );
    return (
      this.#snapshot.threads.find(({ id }) => id === result.thread.id) ??
      toThreadSummary(
        result.thread,
        this.#snapshot.environments,
        this.#snapshot.harnesses,
        this.#snapshot.removedDevices,
      )
    );
  }

  rememberExecution(choice: ExecutionChoice): Promise<ExecutionPreferences> {
    return this.#rememberExecution(choice, {
      sessionGeneration: this.#sessionGeneration,
      sessionId: this.#snapshot.sessionId,
    });
  }

  #rememberExecution(
    choice: ExecutionChoice,
    origin: { readonly sessionGeneration: number; readonly sessionId: AuthSessionId | undefined },
  ): Promise<ExecutionPreferences> {
    // One at a time, in the order chosen: a remember nobody waits for, such
    // as a new Thread's, must not land after a later choice and take it back.
    const remembered = this.#remembering.then(async () => {
      if (
        this.#disposed ||
        origin.sessionGeneration !== this.#sessionGeneration ||
        origin.sessionId !== this.#snapshot.sessionId
      ) {
        throw new ClientOperationError("This request belongs to another sign-in.", "blocked", {
          kind: "session",
          reason: "session-changed",
          retryable: false,
        });
      }
      const command = clientCommandSchema.parse({
        ...(choice.allowedModels === undefined ? {} : { allowedModels: choice.allowedModels }),
        ...(choice.accessMode ? { accessMode: choice.accessMode } : {}),
        ...(choice.favorite ? { favorite: choice.favorite } : {}),
        ...(choice.hiddenModel ? { hiddenModel: choice.hiddenModel } : {}),
        idempotencyKey: mutationIdempotencyKey("execution-preferences"),
        ...(choice.selection ? { selection: choice.selection } : {}),
        type: "execution.preferences.remember",
      });
      const result = await this.#dispatchCommand(command, origin.sessionId);
      if (result.type !== "execution.preferences.remember") {
        throw new Error("Execution preferences command mismatch.");
      }
      return result.preferences;
    });
    this.#remembering = remembered.catch(() => undefined);
    return remembered;
  }

  async renameThread(threadId: string, title: string): Promise<ThreadSummary> {
    if (!this.#snapshot.threadRenameAvailable)
      throw new Error("This Host does not support task renaming.");
    const trimmed = ThreadTitleSchema.parse(title);
    const thread = threadInDirectory(threadId, this.#snapshot);
    if (thread) this.#threadState.reconcile(thread, zeroSequence);
    const generation = this.#viewerGeneration;
    const token = Symbol(threadId);
    this.#threadRenames.set(threadId, { title: trimmed, token });
    this.#update(this.#snapshot);
    let renamed: ThreadSummary;
    try {
      const result = await this.dispatch({
        type: "thread.rename",
        threadId,
        title: trimmed,
        idempotencyKey: mutationIdempotencyKey(`thread-rename:${threadId}`),
      });
      if (result.type !== "thread.rename") throw new Error("Thread command mismatch.");
      renamed = toThreadSummary(
        result.thread,
        this.#snapshot.environments,
        this.#snapshot.harnesses,
        this.#snapshot.removedDevices,
      );
      if (generation === this.#viewerGeneration)
        renamed = this.#threadState.reconcile(renamed, result.asOfSequence);
    } finally {
      if (
        generation === this.#viewerGeneration &&
        this.#threadRenames.get(threadId)?.token === token
      ) {
        this.#threadRenames.delete(threadId);
        if (!this.#disposed)
          this.#update(
            thread
              ? withThreadState(this.#snapshot, (current) =>
                  current.id === threadId ? this.#threadState.view(thread) : current,
                )
              : this.#snapshot,
          );
      }
    }
    return this.#snapshot.threads.find((item) => item.id === threadId) ?? renamed;
  }

  async #setThreadIcon(
    command: Extract<HostApiCommand, { type: "thread.icon.set" }>,
    expectedSessionId?: AuthSessionId,
  ): Promise<HostApiCommandOutput> {
    const { threadId } = command;
    const thread = threadInDirectory(threadId, this.#snapshot);
    if (thread) this.#threadState.reconcile(thread, zeroSequence);
    const generation = this.#viewerGeneration;
    const token = Symbol(threadId);
    this.#threadIcons.set(threadId, { icon: command.icon ?? defaultTaskSymbol, token });
    this.#update(this.#snapshot);
    try {
      return await this.#dispatchCommand(command, expectedSessionId);
    } finally {
      if (
        generation === this.#viewerGeneration &&
        this.#threadIcons.get(threadId)?.token === token
      ) {
        this.#threadIcons.delete(threadId);
        if (!this.#disposed) this.#update(this.#snapshot, true);
      }
    }
  }

  async updateThreadExecution(
    threadId: string,
    selection: Pick<ExecutionSelection, "harnessInstanceId" | "modelSelection">,
    continuation?: { expectedProviderSessionId: string | null },
  ): Promise<ThreadSummary> {
    const thread = this.#snapshot.threads.find((item) => item.id === threadId);
    if (!thread) throw new Error("Thread not found.");
    const origin = {
      sessionGeneration: this.#sessionGeneration,
      sessionId: this.#snapshot.sessionId,
    };
    const result = await this.dispatch({
      harnessInstanceId: selection.harnessInstanceId,
      ...(continuation ? { continuation } : {}),
      idempotencyKey: mutationIdempotencyKey(`thread-execution:${threadId}`),
      modelSelection: selection.modelSelection,
      threadId,
      type: "thread.execution.update",
    });
    if (result.type !== "thread.execution.update") throw new Error("Thread command mismatch.");
    const updated = toThreadSummary(
      result.thread,
      this.#snapshot.environments,
      this.#snapshot.harnesses,
      this.#snapshot.removedDevices,
    );
    {
      await this.#rememberQuietly(
        {
          selection: {
            environmentId: thread.environmentId,
            harnessInstanceId: selection.harnessInstanceId,
            modelSelection: selection.modelSelection,
          },
        },
        origin,
      );
    }
    return this.#snapshot.threads.find(({ id }) => id === threadId) ?? updated;
  }

  async updateThreadAccess(threadId: string, accessMode: ThreadAccessMode): Promise<ThreadSummary> {
    const thread = this.#snapshot.threads.find((item) => item.id === threadId);
    if (!thread) throw new Error("Thread not found.");
    const origin = {
      sessionGeneration: this.#sessionGeneration,
      sessionId: this.#snapshot.sessionId,
    };
    const result = await this.dispatch({
      accessMode,
      idempotencyKey: mutationIdempotencyKey(`thread-access:${threadId}`),
      threadId,
      type: "thread.access.update",
    });
    if (result.type !== "thread.access.update") throw new Error("Thread command mismatch.");
    const updated = toThreadSummary(
      result.thread,
      this.#snapshot.environments,
      this.#snapshot.harnesses,
      this.#snapshot.removedDevices,
    );
    await this.#rememberQuietly({ accessMode }, origin);
    return this.#snapshot.threads.find(({ id }) => id === threadId) ?? updated;
  }

  /**
   * The Thread mutation the person asked for already succeeded, so a refused
   * or unreachable remember is not theirs to see: the Host's next bootstrap
   * is the authority on what is remembered either way.
   */
  async #rememberQuietly(
    choice: ExecutionChoice,
    origin: { readonly sessionGeneration: number; readonly sessionId: AuthSessionId | undefined },
  ): Promise<void> {
    await this.#rememberExecution(choice, origin).catch(() => undefined);
  }

  async stopNode(threadId: string, nodeId: string): Promise<void> {
    const node = this.#reader(threadId)
      ?.getSnapshot()
      .entries.find((entry) => entry.kind === "node" && entry.nodeId === nodeId);
    if (
      node?.kind !== "node" ||
      !node.runId ||
      !node.stopSupported ||
      node.stopping ||
      node.status !== "running"
    )
      throw new Error("This subagent cannot be stopped.");
    await this.dispatch({
      type: "node.stop",
      nodeId: ExecutionNodeIdSchema.parse(nodeId),
      threadId,
      runId: RunIdSchema.parse(node.runId),
      idempotencyKey: mutationIdempotencyKey("node-stop"),
    });
  }

  async stopTask(threadId: string): Promise<void> {
    await this.dispatch({
      idempotencyKey: mutationIdempotencyKey("task-stop"),
      threadId,
      type: "thread.stop",
    });
  }

  async stopRun(threadId: string, expectedRunId?: string): Promise<void> {
    const thread = this.#snapshot.threads.find((item) => item.id === threadId);
    if (!thread) throw new Error("Thread not found.");
    const detail = this.#reader(threadId)?.getSnapshot();
    const run = threadStopTarget({ runQueue: detail?.synchronized ? detail.runQueue : [], thread });
    if (!run) {
      if (expectedRunId !== undefined) return;
      throw new Error("This Thread has nothing to stop.");
    }
    if (expectedRunId !== undefined && run.id !== expectedRunId) return;
    const result = await this.dispatch({
      idempotencyKey: mutationIdempotencyKey("interrupt"),
      runId: run.id,
      threadId,
      type: "run.interrupt",
    });
    if (result.type !== "run.interrupt") throw new Error("Interrupt command mismatch.");
  }

  async steerThreadInput(threadId: string, messageId: string): Promise<void> {
    const expectedRunId = this.#reader(threadId)?.getSnapshot().inputQueue?.steerRunId ?? null;
    if (expectedRunId === null) throw new Error("This message cannot be steered right now.");
    await this.#mutateThreadInput(
      threadId,
      "input-steer",
      messageId,
      `${messageId}:${expectedRunId}`,
      (idempotencyKey) => ({
        expectedRunId,
        idempotencyKey,
        messageId,
        threadId,
        type: "thread.input.steer",
      }),
    );
  }

  async cancelThreadInput(threadId: string, messageId: string): Promise<void> {
    await this.#mutateThreadInput(
      threadId,
      "input-cancel",
      messageId,
      messageId,
      (idempotencyKey) => ({
        idempotencyKey,
        messageId,
        threadId,
        type: "thread.input.cancel",
      }),
    );
  }

  editWaitingMessage(
    threadId: string,
    messageId: string,
    options?: { readonly takeOver?: boolean },
  ): Promise<WaitingMessageEditor> {
    return openWaitingMessageEditor(
      this.#waitingMessageEditorPort,
      threadId,
      messageId,
      options?.takeOver ?? false,
    );
  }

  async releaseWaitingMessage(threadId: string, messageId: string): Promise<void> {
    await this.dispatch({ messageId, threadId, type: "thread.input.lease.release" });
  }

  ownsEditLease(leaseId: string): boolean {
    return this.#editLeases.has(leaseId);
  }

  async listMessageRevisions(
    threadId: string,
    messageId: string,
    before?: number,
  ): Promise<{ readonly revisions: readonly MessageRevisionView[]; readonly hasMore: boolean }> {
    return unwrapRpcResult(
      await this.rpc["thread.message.revisions.list"]({
        messageId: MessageIdSchema.parse(messageId),
        threadId: ThreadIdSchema.parse(threadId),
        ...(before === undefined ? {} : { before }),
      }),
    );
  }

  readonly #waitingMessageEditorPort: WaitingMessageEditorPort = {
    dispatch: (command) => this.dispatch(command),
    leases: this.#editLeases,
    readRevision: async (threadId, messageId, expectedRevision, leaseId) => {
      const scope = this.#detailScope(threadId);
      const detail = scope && this.#stream.detail(scope);
      const signal = detail?.controller?.signal;
      if (!signal) throw new Error("This conversation is unavailable.");
      const page = unwrapRpcResult(
        await this.rpc["thread.message.revisions.list"](
          {
            threadId,
            messageId: MessageIdSchema.parse(messageId),
            expectedRevision,
            leaseId,
          },
          { signal },
        ),
      );
      signal.throwIfAborted();
      // The lease just taken is checked against the Host itself, not the feed racing behind it.
      const queue = unwrapRpcResult(
        await this.rpc["thread.inputQueue.get"](
          { threadId: ThreadIdSchema.parse(threadId) },
          { signal },
        ),
      );
      signal.throwIfAborted();
      const held = queue?.items.find(({ message }) => message.id === messageId);
      const current = page.revisions[0];
      if (
        !current ||
        current.revision !== expectedRevision ||
        !held?.lease?.ownedBySession ||
        Date.parse(held.lease.expiresAt) <= Date.now() ||
        held.message.revision !== expectedRevision
      )
        throw new HostClientRequestError({
          code: "conflict",
          message: "This waiting message changed.",
          status: 409,
        });
      return current.content;
    },
    now: () => Date.now(),
  };

  async resumeThreadInputQueue(threadId: string): Promise<void> {
    // Resume is idempotent on the Host, so a lost answer is simply asked again.
    await this.dispatch({
      idempotencyKey: mutationIdempotencyKey("input-queue-resume"),
      threadId,
      type: "thread.inputQueue.resume",
    });
  }

  async setThreadLimitRecovery(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly resetAt: string;
    readonly autoResume: boolean;
  }): Promise<ThreadSummary> {
    const generation = this.#viewerGeneration;
    const result = await this.dispatch({
      idempotencyKey: mutationIdempotencyKey(`limit-recovery:${input.threadId}`),
      threadId: input.threadId,
      runId: input.runId,
      resetAt: input.resetAt,
      autoResume: input.autoResume,
      type: "thread.limitRecovery.set",
    });
    if (result.type !== "thread.limitRecovery.set") {
      throw new Error(`Unexpected thread.limitRecovery.set response: ${result.type}`);
    }
    const summary = toThreadSummary(
      result.thread,
      this.#snapshot.environments,
      this.#snapshot.harnesses,
      this.#snapshot.removedDevices,
    );
    if (generation === this.#viewerGeneration) {
      const reconciled = this.#threadState.reconcile(summary, result.asOfSequence);
      this.#update({
        ...this.#snapshot,
        threads: this.#snapshot.threads.map((current) =>
          current.id === reconciled.id ? reconciled : current,
        ),
      });
      return reconciled;
    }
    return summary;
  }

  async recheckThreadStop(threadId: string): Promise<{ readonly proven: boolean }> {
    const result = await this.dispatch({
      idempotencyKey: mutationIdempotencyKey("thread-stop-recheck"),
      threadId,
      type: "thread.stop.recheck",
    });
    if (result.type !== "thread.stop.recheck") {
      throw new Error(`Unexpected thread.stop.recheck response: ${result.type}`);
    }
    return { proven: result.proven };
  }

  /**
   * Steer and cancel each consume one durable message, so the key of an
   * attempt is held until the Host has answered it: a lost answer is retried
   * as the same mutation, and only an answer, success or a refusal that
   * settles the matter, lets the next attempt be a new one. Any failure also
   * rereads the queue, since what it said could be done may no longer hold.
   */
  async #mutateThreadInput(
    threadId: string,
    prefix: "input-cancel" | "input-steer",
    messageId: string,
    identity: string,
    command: (idempotencyKey: string) => ClientCommandInput,
  ): Promise<void> {
    const key = `${prefix}:${identity}`;
    const held = this.#threadInputMutationKeys.get(key);
    if (held === undefined) {
      // A new attempt at this message retires any earlier one aimed at a Run
      // that has since ended; that key can never be replayed again.
      for (const stale of this.#threadInputMutationKeys.keys()) {
        if (stale.startsWith(`${prefix}:${messageId}`)) this.#threadInputMutationKeys.delete(stale);
      }
    }
    const idempotencyKey = held ?? mutationIdempotencyKey(prefix);
    this.#threadInputMutationKeys.set(key, idempotencyKey);
    try {
      await this.dispatch(command(idempotencyKey));
    } catch (error) {
      if (isSettledInputMutationError(error)) this.#threadInputMutationKeys.delete(key);
      this.#reloadInputQueue(threadId);
      throw error;
    }
    this.#threadInputMutationKeys.delete(key);
  }

  /**
   * Writes a computer's access policy against the revision this editor read.
   *
   * A successful write ends every session that computer was serving, so the
   * machines are read back rather than patched: `activeSessions` is the Host's
   * answer about live sessions and this client has no standing to guess it.
   */
  async bindDeviceSession(input: {
    readonly machineId: string;
    readonly proof: import("@opensteer/protocol").DeviceSessionBindingProof;
  }): Promise<void> {
    const result = await this.dispatch({
      ...input,
      idempotencyKey: globalThis.crypto.randomUUID(),
      type: "machine.session.bind",
    });
    if (result.type !== "machine.session.bind") throw new Error("Device binding command mismatch.");
  }

  async attachIphoneScreen(input: Parameters<HostClient["attachIphoneScreen"]>[0]) {
    const result = await this.dispatch({
      ...input,
      type: "iphone.screen.attach",
      idempotencyKey: input.idempotencyKey ?? mutationIdempotencyKey("iphone-attach"),
    });
    if (result.type !== "iphone.screen.attach") throw new Error("Screen attach command mismatch.");
    await this.refresh();
    return result;
  }

  async detachIphoneScreen(input: Parameters<HostClient["detachIphoneScreen"]>[0]) {
    const result = await this.dispatch({
      ...input,
      deviceId: DeviceIdSchema.parse(input.deviceId),
      ...(input.driverRunnerId
        ? { driverRunnerId: RunnerIdSchema.parse(input.driverRunnerId) }
        : {}),
      type: "iphone.screen.detach",
      idempotencyKey: input.idempotencyKey ?? mutationIdempotencyKey("iphone-detach"),
    });
    if (result.type !== "iphone.screen.detach") throw new Error("Screen detach command mismatch.");
    await this.refresh();
    return result;
  }

  async updateMachineAccess(input: MachineAccessUpdateInput): Promise<MachineAccessUpdateOutcome> {
    const command = deviceAccessCommand(input, mutationIdempotencyKey("machine-access"));
    const generation = this.#viewerGeneration;
    const userId = this.#snapshot.user?.id;
    const result = await this.dispatch(command);
    if (result.type !== "machine.access.update") {
      throw new Error("Access settings command mismatch.");
    }
    if (result.outcome === "conflict") return { outcome: "conflict" };
    if (this.#viewerStillCurrent(generation, userId)) {
      const snapshot = this.#snapshot;
      const existing = snapshot.machines.find(({ id }) => id === command.deviceId);
      const access = existing?.access;
      if (access?.revision === command.expectedRevision) {
        // As the Home stores it: a switch the change omits keeps its stored value.
        const previous = deviceAllowed(access.policy);
        const policy = {
          ...command.policy,
          use: command.policy.use ?? previous.use,
          browser: command.policy.browser ?? previous.browser,
          apps: command.policy.apps ?? previous.apps,
          agents: command.policy.agents ?? previous.agents,
        };
        this.#update({
          ...snapshot,
          machineRevision: snapshot.machineRevision + 1,
          machines: snapshot.machines.map((machine) =>
            machine === existing
              ? { ...machine, access: { ...access, policy, revision: result.revision } }
              : machine,
          ),
        });
      }
      await this.refresh();
    }
    return { outcome: "updated", revision: result.revision };
  }

  async stopMachineAccessSession(sessionId: string): Promise<boolean> {
    const result = await this.dispatch({
      idempotencyKey: mutationIdempotencyKey("machine-access-stop"),
      sessionId,
      type: "machine.access.session.stop",
    });
    if (result.type !== "machine.access.session.stop") {
      throw new Error("Stop session command mismatch.");
    }
    await this.refresh();
    return result.ended;
  }

  async loadMachineAccessHistory(input: {
    readonly before?: string;
    readonly limit: number;
    readonly runnerId: string;
  }): Promise<MachineAccessHistoryPage> {
    return unwrapRpcResult(
      await this.rpc["machine.access.history"]({
        ...(input.before === undefined ? {} : { before: input.before }),
        limit: input.limit,
        runnerId: input.runnerId,
      }),
    );
  }

  #reloadInputQueue(threadId: string) {
    if (this.#showsThread(threadId))
      void this.loadThreadInputQueue(threadId).catch(() => undefined);
  }

  async #dispatch(
    command: HostApiCommandInput,
    expectedSessionId?: AuthSessionId,
  ): Promise<HostApiCommandOutput> {
    // A command that needs the person present is proven here, and only here, when the Home asks.
    return sendWithPresence({
      sessionId: this.#snapshot.sessionId ?? null,
      prover: this.#presence,
      subject: () =>
        presenceSubject(
          command as HostApiCommandInput & Readonly<Record<string, unknown>>,
          (requestId) =>
            this.#snapshot.waitingRequests.find((waiting) => waiting.request.id === requestId)
              ?.request.command ?? null,
        ),
      deviceName: (deviceId) =>
        this.#snapshot.machines.find((machine) => machine.id === deviceId)?.name ?? null,
      send: async (presence) =>
        unwrapRpcResult(
          await this.rpc["commands.dispatch"](
            command,
            expectedSessionId || presence
              ? {
                  ...(expectedSessionId ? { expectedSessionId } : {}),
                  ...(presence ? { presence } : {}),
                }
              : undefined,
          ),
        ),
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    releaseWorkspaceBrowsers(this);
    this.#disposed = true;
    this.#activeThreadId = null;
    this.#observedThreads.clear();
    this.#resetHandshakeDiagnostic();
    if (this.#doneCountTimer) clearTimeout(this.#doneCountTimer);
    // Their retries are gated on observation already; this also lets their timers go now.
    this.#taskReads.dispose();
    this.#assignmentReads.dispose();
    this.#waitingRequestReads.dispose();
    disposeMessageOutbox(this);
    if (this.#ownsConnection) this.connection.dispose();
    this.#closeSocket();
    this.#stream.clear(false);
    this.#bodies.clear();
    for (const release of this.#threadReaders.values()) release();
    this.#threadReaders.clear();
    for (const reader of this.#scopeReaders.values()) reader.dispose();
    this.#scopeReaders.clear();
    this.#clearViewerReads();
    for (const release of this.#lifecycleDisposers) release();
    if (this.#unseenTimer) clearTimeout(this.#unseenTimer);
    this.#unseenTimer = null;
    clearRunPageViews(this);
    clearRunPlacePictures(this);
    this.#clearAttachmentReads();
    this.#computerViews.clear();
    this.#computerViewRemovedListeners.clear();
    this.#pluginChangeListeners.clear();
    if (this.#pluginResourceReleases) {
      for (const release of this.#pluginResourceReleases) release();
      this.#pluginResourceReleases = null;
    }
    this.#seenPluginResourceRevision = undefined;
    this.#placeActivity.dispose();
    this.#runPlaces.dispose();
    this.#targetedControl.dispose();
    this.#targetedWatch.dispose();
    this.#browserEditing.dispose();
    this.browserHistory.dispose();
    this.references.dispose();
    this.transcriptFiles.dispose();
    this.assetUrls.dispose();
    this.#listeners.clear();
    this.#resources.dispose();
  }

  loadEarlierNeedsYou(): Promise<void> {
    return this.#readAttention(false);
  }

  #readAttention(refresh: boolean): Promise<void> {
    if (this.#attentionRead) return this.#attentionRead.promise;
    const held = this.#snapshot.needsYou;
    const state = this.#stream.shell.getSnapshot();
    if (
      !state.synchronized ||
      this.#visibility === "background" ||
      (!refresh && held && (!held.window.hasMore || !held.window.nextBefore))
    )
      return Promise.resolve();
    const controller = new AbortController();
    const current = () => {
      const latest = this.#stream.shell.getSnapshot();
      return (
        !controller.signal.aborted &&
        latest.synchronized &&
        latest.generation === state.generation &&
        latest.attention === state.attention &&
        latest.snapshot?.counts.needsYouCount === state.snapshot?.counts.needsYouCount &&
        latest.snapshot?.counts.pendingRequestCount === state.snapshot?.counts.pendingRequestCount
      );
    };
    const read = async (before?: string) =>
      unwrapRpcResult(
        await this.rpc["needsYou.get"](
          { ...(before ? { before } : {}), limit: 50, ...includeDeviceAccessRequests },
          { signal: controller.signal },
        ),
      );
    const promise = (async () => {
      let page = await read(refresh ? undefined : (held?.window.nextBefore ?? undefined));
      if (!current()) return;
      const entries = new Map(
        (refresh ? [] : (held?.entries ?? [])).map((entry) => [needsYouEntryKey(entry), entry]),
      );
      let byteCount = 0;
      for (let pages = 0; ; pages++) {
        byteCount += page.window.byteCount;
        for (const entry of page.entries) entries.set(needsYouEntryKey(entry), entry);
        const cursor = page.window.nextBefore;
        if (
          !refresh ||
          pages >= 2 ||
          entries.size >= this.#attentionTarget ||
          !page.window.hasMore ||
          !cursor
        )
          break;
        page = await read(cursor);
        if (!current()) return;
        if (page.window.nextBefore === cursor)
          throw new Error("The Host returned the same Needs you cursor.");
      }
      const visible = [...entries.values()].slice(-150);
      this.#attentionTarget = visible.length || 1;
      this.#update({
        ...this.#snapshot,
        needsYou: {
          ...page,
          entries: visible,
          window: { ...page.window, byteCount, itemCount: visible.length },
        },
      });
    })()
      .catch((error: unknown) => {
        if (!controller.signal.aborted) throw error;
      })
      .finally(() => {
        if (this.#attentionRead?.controller === controller) this.#attentionRead = undefined;
      });
    this.#attentionRead = { controller, promise };
    return promise;
  }

  async readRequest(threadId: string, requestId: string): Promise<RequestView | null> {
    const generation = this.#viewerGeneration;
    const { requests, reviewedRevisions } = unwrapRpcResult(
      await this.rpc["thread.requests.list"]({
        ...includeDeviceAccessRequests,
        requestId: RequestIdSchema.parse(requestId),
        threadId: ThreadIdSchema.parse(threadId),
      }),
    );
    if (generation !== this.#viewerGeneration || this.#disposed) return null;
    const request = requests.find(
      ({ id, originatingThreadId }) => id === requestId && originatingThreadId === threadId,
    );
    if (!request) return null;
    return { ...request, reviewedRevision: reviewedRevisions?.[request.id] };
  }

  /** Opens Done: a person opening it sees it read again from its first page. */
  loadDoneTasks(): Promise<void> {
    this.#doneDepth = Math.max(this.#doneDepth, taskPageSize);
    this.#doneOpens++;
    return this.#requestDone();
  }

  loadEarlierDoneTasks(): Promise<void> {
    this.#doneDepth = Math.max(
      this.#doneDepth,
      (this.#donePages?.entries.length ?? 0) + taskPageSize,
    );
    return this.#requestDone();
  }

  async setIdleCompactionPolicy(
    policy: import("@opensteer/core").IdleCompactionPolicy,
  ): Promise<void> {
    const result = await this.#dispatch({
      type: "settings.idleCompaction.set",
      policy,
      idempotencyKey: mutationIdempotencyKey("idle-compaction"),
    });
    if (result.type === "settings.idleCompaction.set" && this.#snapshot.personalSettings)
      this.#update({
        ...this.#snapshot,
        personalSettings: {
          ...this.#snapshot.personalSettings,
          idleCompactionPolicy: result.policy,
        },
      });
  }
  async setUsageLimitRecoveryPolicy(
    policy: import("@opensteer/core").UsageLimitRecoveryPolicy,
  ): Promise<void> {
    const result = await this.#dispatch({
      type: "settings.usageLimitRecovery.set",
      policy,
      idempotencyKey: mutationIdempotencyKey("usage-limit-recovery"),
    });
    if (result.type === "settings.usageLimitRecovery.set" && this.#snapshot.personalSettings)
      this.#update({
        ...this.#snapshot,
        personalSettings: {
          ...this.#snapshot.personalSettings,
          usageLimitRecovery: result.policy,
        },
      });
  }
  async setOwnerName(
    name: PersonName | null,
    expectedVersion: string | null,
  ): Promise<{ readonly applied: boolean }> {
    const result = await this.#dispatch({
      idempotencyKey: mutationIdempotencyKey("owner-name"),
      name,
      expectedVersion,
      type: "viewer.name.update",
    });
    if (result.type !== "viewer.name.update") return { applied: false };
    this.#update({ ...this.#snapshot, ownerProfile: result.profile });
    return { applied: result.applied };
  }
  async setQuietTaskDays(days: QuietTaskDays): Promise<void> {
    const result = await this.#dispatch({
      idempotencyKey: mutationIdempotencyKey("quiet-tasks"),
      quietTaskDays: days,
      type: "viewer.quietTasks.update",
    });
    if (result.type === "viewer.quietTasks.update")
      this.#update({ ...this.#snapshot, quietTaskDays: result.quietTaskDays });
  }
  loadEarlierTasks(): Promise<void> {
    this.#openDepth = Math.max(
      this.#openDepth,
      settledEntries(this.#snapshot.tasks).length + taskPageSize,
    );
    return this.#requestOpen();
  }

  /** Task reads run while the socket is attached and the app is in front. */
  readonly #tasksObserved = () =>
    !this.#disposed && this.#stream.ready && this.#visibility !== "background";

  /**
   * How many settled open tasks the list reads. A group shows its own tasks from anywhere in the
   * person's order, so a person who has groups is read their whole open list, up to a bound only
   * a list nothing ever leaves would reach.
   */
  #openTarget() {
    return this.#snapshot.taskGroups?.length
      ? Math.max(this.#openDepth, groupedTaskDepth)
      : this.#openDepth;
  }

  /** Starts the task reads the lists still need; each is one fenced job that reads to its depth. */
  #requestTaskReads() {
    const { snapshot: shell, synchronized } = this.#stream.shell.getSnapshot();
    if (!shell || !synchronized || !this.#tasksObserved()) return;
    if (!this.#taskReads.busy("open") && this.#needsOpenPage(this.#pagesInCut(), shell))
      void this.#requestOpen().catch(() => undefined);
    if (this.#activeCursor !== null && !this.#taskReads.busy("active"))
      void this.#taskReads
        .request("active", (read) => this.#readActive(read), { observed: this.#tasksObserved })
        .catch(() => undefined);
    if (
      this.#doneDepth > 0 &&
      (this.#donePages?.stamp !== this.#doneStamp() ||
        (this.#donePages.window.hasMore &&
          this.#donePages.window.nextBefore !== null &&
          this.#donePages.entries.length < this.#doneDepth)) &&
      !this.#taskReads.busy("done")
    )
      void this.#requestDone().catch(() => undefined);
    // A count left stale (its read came while out of sight) is asked for again.
    else if (this.#doneCountStale() && this.#donePages && !this.#taskReads.busy("done-count"))
      this.#countDoneSoon();
  }

  #requestOpen() {
    return this.#taskReads.request("open", (read) => this.#readOpen(read), {
      observed: this.#tasksObserved,
    });
  }

  /**
   * Follows pushed moves in and out of Done. The loaded Done rows move at once where the client
   * can place the task (it knew it, the held list is the whole of Done, or its `doneAt` is newer
   * than every held one). The count does not: any push that can change Done's membership marks it
   * stale, and the count shown stays the Host's last answer until the count is read again, once
   * the pushes rest.
   */
  #moveDone(moves: readonly DoneMove[], through: string | null) {
    // Pushes that can touch Done: into it, out of it, or a task this client cannot place.
    const touching = moves.filter(({ was, now }) => now || was !== false);
    if (!touching.length) return;
    // The count is never worked out here: it is the Host's last answer. A change at this sequence
    // leaves it stale until a count read at or after it, asked for once the pushes rest.
    if (through !== null && BigInt(through) > this.#doneChangedAt)
      this.#doneChangedAt = BigInt(through);
    // A Done read in flight from before them is read again.
    if (this.#taskReads.busy("done")) this.#taskReads.changed("done");
    const pages = this.#donePages;
    if (!pages) return;
    // Rows the loaded Done page holds, or a task now Done newer than every held row, move at once.
    let entries = pages.entries;
    const oldest = entries.at(-1)?.thread.doneAt ?? null;
    for (const { row, was, now } of touching) {
      const before =
        was ??
        (!pages.window.hasMore ||
        (now && "doneAt" in row && oldest !== null && row.doneAt! > oldest)
          ? false
          : undefined);
      if (before === undefined || before === now) continue;
      entries = entries.filter(({ thread }) => thread.id !== row.id);
      if (now && !("removed" in row)) entries = [...entries, this.#shellEntry(row)];
    }
    if (entries !== pages.entries)
      this.#donePages = {
        ...pages,
        entries: [...entries].sort((left, right) => compareDoneOrder(left.thread, right.thread)),
      };
    this.#countDoneSoon();
  }

  /** Reads Done's count again once pushes have rested, so a burst of them costs one read. */
  #countDoneSoon() {
    if (this.#doneCountTimer) clearTimeout(this.#doneCountTimer);
    this.#doneCountTimer = setTimeout(() => {
      this.#doneCountTimer = undefined;
      if (!this.#donePages) return;
      void this.#taskReads
        .request("done-count", (read) => this.#readDoneCount(read), {
          observed: this.#tasksObserved,
        })
        .catch(() => undefined);
    }, doneCountRestMs);
  }

  async #readDoneCount(read: FencedRead) {
    const page = unwrapRpcResult(
      await this.rpc["tasks.page"]({ done: true, limit: 1 }, { signal: read.signal }),
    );
    if (!read.current() || page.window.totalItems === undefined) return;
    if (this.#offerDoneCount(page.window.totalItems, page.asOfSequence)) this.#publishTasks();
  }

  /** Takes a count from the Host if it was read at the held count's sequence or later. */
  #offerDoneCount(count: number, asOfSequence: string) {
    const asOf = BigInt(asOfSequence);
    if (this.#doneCount && asOf < this.#doneCount.asOf) return false;
    this.#doneCount = { count, asOf };
    return true;
  }

  /** Stale while a pushed change is newer than the count the Host last gave. */
  #doneCountStale() {
    return this.#doneChangedAt > (this.#doneCount?.asOf ?? -1n);
  }

  #requestDone() {
    return this.#taskReads.request("done", (read) => this.#readDone(read), {
      observed: this.#tasksObserved,
    });
  }

  #doneStamp() {
    return `${this.#viewerGeneration}:${this.#shellCut}:${this.#doneOpens}`;
  }

  /** Reads open tasks past the shell's settled window until `#openTarget` settled rows, or the end. */
  async #readOpen(read: FencedRead) {
    let pages = this.#pagesInCut();
    // An earlier cut's pages give way once this cut's are all read, so a long list never shrinks
    // and grows again; with none on screen, each page shows as it arrives.
    const replaces = pages === undefined && this.#openPages !== undefined;
    for (;;) {
      const { snapshot: shell } = this.#stream.shell.getSnapshot();
      const before = shell && this.#needsOpenPage(pages, shell);
      if (!before) break;
      const page = await this.#taskPage({ before }, read);
      if (!read.current()) return;
      pages = {
        cut: this.#shellCut,
        entries: mergeTaskEntries(pages?.entries ?? [], page.entries),
        window: { nextBefore: page.window.nextBefore, hasMore: page.window.hasMore },
      };
      if (!replaces) this.#showOpenPages(pages);
    }
    if (replaces && pages) this.#showOpenPages(pages);
  }

  #showOpenPages(pages: OpenTaskPages) {
    this.#openPages = pages;
    this.#publishTasks();
  }

  /** The open pages read against this cut. */
  #pagesInCut() {
    return this.#openPages?.cut === this.#shellCut ? this.#openPages : undefined;
  }

  /**
   * Where the next page of open tasks goes on from, after the shell's own rows and `pages` of its
   * cut; null where the list has what it needs, or the Home has no more.
   */
  #needsOpenPage(
    pages: OpenTaskPages | undefined,
    shell: { readonly nextBefore: string | null },
  ): string | null {
    const next = pages ? (pages.window.hasMore ? pages.window.nextBefore : null) : shell.nextBefore;
    return next !== null && this.#settledRows(pages) < this.#openTarget() ? next : null;
  }

  /** Settled open rows this cut holds: the shell's own and `pages` read against it. */
  #settledRows(pages: OpenTaskPages | undefined) {
    const state = this.#stream.shell.getSnapshot();
    const ids = new Set<string>();
    const settled = (thread: OpenTaskFacts) => isOpenTask(thread, "settled");
    for (const row of state.tasks.values()) if (settled(row)) ids.add(row.id);
    for (const { thread } of pages?.entries ?? [])
      if (!state.tasks.has(thread.id) && !this.#removedTasks.has(thread.id) && settled(thread))
        ids.add(thread.id);
    return ids.size;
  }

  /** Reads every running and waiting task past the shell's active window. */
  async #readActive(read: FencedRead) {
    while (this.#activeCursor !== null) {
      const page = await this.#taskPage({ active: true, before: this.#activeCursor }, read);
      if (!read.current()) return;
      this.#activePages = mergeTaskEntries(this.#activePages, page.entries);
      this.#activeCursor = page.window.hasMore ? page.window.nextBefore : null;
      this.#publishTasks();
    }
  }

  /**
   * Reads Done to `#doneDepth`. Pages read against the current stamp are continued; a push that
   * may move Done membership, or a new shell cut, starts it again from the first page.
   */
  async #readDone(read: FencedRead) {
    const stamp = this.#doneStamp();
    let held = this.#donePages?.stamp === stamp ? this.#donePages : undefined;
    for (;;) {
      if (
        held &&
        (!held.window.hasMore ||
          held.window.nextBefore === null ||
          held.entries.length >= this.#doneDepth)
      )
        return;
      const before = held?.window.nextBefore;
      const page = await this.#taskPage({ done: true, ...(before ? { before } : {}) }, read);
      if (!read.current()) return;
      held = {
        stamp,
        entries: mergeTaskEntries(held?.entries ?? [], page.entries).sort((left, right) =>
          compareDoneOrder(left.thread, right.thread),
        ),
        // The count shown is `#doneCount`, never a page's.
        window: { ...page.window, totalItems: 0 },
      };
      // A page that counts (only a first page does) offers its count, by its own sequence.
      if (page.window.totalItems !== undefined)
        this.#offerDoneCount(page.window.totalItems, page.asOfSequence);
      this.#donePages = held;
      this.#publishTasks();
    }
  }

  /** One page of tasks, as entries; a shell row newer than the page's cut stands for its own. */
  async #taskPage(
    input: { readonly done?: true; readonly active?: true; readonly before?: string },
    read: FencedRead,
  ) {
    const page = unwrapRpcResult(
      await this.rpc["tasks.page"]({ ...input, limit: taskPageSize }, { signal: read.signal }),
    );
    // A page from a cut since replaced touches nothing, the shared thread state included.
    if (!read.current())
      return { entries: [], window: page.window, asOfSequence: page.asOfSequence };
    const rows = this.#stream.shell.getSnapshot().tasks;
    const asOf = BigInt(page.asOfSequence);
    const entries = page.tasks.flatMap((entry): TaskEntry[] => {
      if (this.#removedTasks.has(entry.thread.id)) return [];
      const row = rows.get(entry.thread.id);
      if (row && BigInt(row.revision) > asOf) return [this.#shellEntry(row)];
      const { originConnectionId, work, ...task } = entry;
      const thread = {
        ...toThreadSummary(
          entry.thread,
          this.#snapshot.environments,
          this.#snapshot.harnesses,
          this.#snapshot.removedDevices,
        ),
        work: work ?? idleTaskWork,
        ...(originConnectionId ? { originConnectionId } : {}),
      };
      return [
        {
          ...task,
          thread: this.#reconcilePageThread(
            // The queued-account reason and active retry ride beside the Thread on the page, as on the shell row.
            entry.runQueued === undefined && entry.retry === undefined
              ? thread
              : {
                  ...thread,
                  ...(entry.runQueued === undefined ? {} : { runQueued: entry.runQueued }),
                  ...(entry.retry === undefined ? {} : { retry: entry.retry }),
                },
            page.asOfSequence,
            undefined,
            page.asOfSequence,
          ),
        },
      ];
    });
    return { entries, window: page.window, asOfSequence: page.asOfSequence };
  }

  #publishTasks() {
    const state = this.#stream.shell.getSnapshot();
    if (!state.snapshot) return;
    this.#update({ ...this.#snapshot, ...this.#taskLists(state) });
  }

  /**
   * The task lists: the shell's keyed rows, then the rows pages read past it. A row the shell
   * holds speaks for itself; a task the shell removed is gone. Done is what the Host counted at
   * its last read, less tasks a push has since reopened or removed; a push that may add one
   * reads Done again.
   */
  #taskLists(
    state: ReturnType<PersonalShellStore["getSnapshot"]>,
    delta?: {
      readonly tasks: ReadonlyMap<string, unknown> | undefined;
      readonly changes: readonly { readonly id: string }[];
    },
  ): Pick<HostSnapshot, "tasks" | "activeTasks" | "doneTasks"> {
    const shell = state.snapshot!;
    const { open, active } = this.#openLists(state, delta);
    const window = this.#pagesInCut()?.window ?? {
      nextBefore: shell.nextBefore,
      hasMore: shell.nextBefore !== null,
    };
    const done = this.#donePages;
    return {
      tasks: {
        entries: open,
        window: { ...window, totalItems: open.length, byteCount: 0, itemCount: open.length },
      },
      activeTasks: active,
      doneTasks: done
        ? {
            [mainDoneTasks]: {
              window: { ...done.window, totalItems: this.#doneCount?.count ?? 0 },
              entries: done.entries.flatMap((entry) => {
                if (this.#removedTasks.has(entry.thread.id)) return [];
                // A held row takes a pushed change through the thread state.
                return state.tasks.get(entry.thread.id)?.doneAt === null ? [] : [entry];
              }),
            },
          }
        : {},
    };
  }

  /**
   * The open and active lists, sorted. A publish that only changed some task rows (no page, no
   * shell replacement, no row the shell let go of on its own) moves just those rows, by binary
   * search, instead of rebuilding and re-sorting every held task.
   */
  #openLists(
    state: ReturnType<PersonalShellStore["getSnapshot"]>,
    delta?: {
      readonly tasks: ReadonlyMap<string, unknown> | undefined;
      readonly changes: readonly { readonly id: string }[];
    },
  ) {
    const cache = this.#openCache;
    const ids = delta ? new Set(delta.changes.map(({ id }) => id)) : undefined;
    let size = delta?.tasks?.size ?? -1;
    for (const id of ids ?? []) size += Number(state.tasks.has(id)) - Number(delta!.tasks!.has(id));
    if (
      cache &&
      ids &&
      delta!.tasks === cache.tasks &&
      cache.openPages === this.#openPages &&
      cache.activePages === this.#activePages &&
      size === state.tasks.size
    ) {
      const open = [...cache.open];
      const active = [...cache.active];
      for (const id of ids) {
        const before = cache.byId.get(id);
        if (before) {
          remove(open, before);
          remove(active, before);
          cache.byId.delete(id);
        }
        const row = state.tasks.get(id);
        const entry = row
          ? this.#shellEntry(row)
          : this.#removedTasks.has(id)
            ? undefined
            : [...(this.#openPages?.entries ?? []), ...this.#activePages].find(
                ({ thread }) => thread.id === id,
              );
        if (!entry) continue;
        cache.byId.set(id, entry);
        if (isOpenTask(entry.thread)) insert(open, entry);
        if (isActiveTask(entry)) insert(active, entry);
      }
      this.#openCache = { ...cache, tasks: state.tasks, open, active };
      return { open, active };
    }
    const paged = (entries: readonly TaskEntry[]) =>
      entries.filter(
        ({ thread }) => !state.tasks.has(thread.id) && !this.#removedTasks.has(thread.id),
      );
    const byId = new Map<string, TaskEntry>();
    for (const entry of [
      ...[...state.tasks.values()].map((row) => this.#shellEntry(row)),
      ...paged(this.#openPages?.entries ?? []),
      ...paged(this.#activePages),
    ])
      if (!byId.has(entry.thread.id)) byId.set(entry.thread.id, entry);
    const open = [...byId.values()]
      .filter(({ thread }) => isOpenTask(thread))
      .sort((left, right) => compareTaskOrder(left.thread, right.thread));
    const active = open.filter(isActiveTask);
    this.#openCache = {
      tasks: state.tasks,
      openPages: this.#openPages,
      activePages: this.#activePages,
      byId,
      open,
      active,
    };
    return { open, active };
  }

  #reconcilePageThread(
    thread: ThreadSummary,
    sequence: Sequence,
    compact?: CompactThreadFields,
    workSequence?: Sequence,
  ) {
    const reconciled = this.#threadState.reconcile(
      thread,
      sequence,
      undefined,
      compact,
      workSequence,
    );
    return reconciled.pendingRequests === thread.pendingRequests
      ? reconciled
      : { ...reconciled, pendingRequests: thread.pendingRequests };
  }

  async agentStop(connectionId: AgentConnectionId): Promise<boolean> {
    const result = await this.dispatch({
      type: "agent.stop",
      connectionId,
      idempotencyKey: mutationIdempotencyKey(`agent-stop:${connectionId}`),
    });
    if (result.type !== "agent.stop") throw new Error("Stop command mismatch.");
    return result.stopped;
  }

  async agentResume(connectionId: AgentConnectionId): Promise<boolean> {
    const result = await this.dispatch({
      type: "agent.resume",
      connectionId,
      idempotencyKey: mutationIdempotencyKey(`agent-resume:${connectionId}`),
    });
    if (result.type !== "agent.resume") throw new Error("Resume command mismatch.");
    return result.resumed;
  }

  async setTaskDone(threadId: string, done: boolean): Promise<void> {
    if (!ThreadIdSchema.safeParse(threadId).success) {
      throw new HostClientRequestError({
        code: "not_found",
        message: "Task not found",
        status: 404,
      });
    }
    const generation = this.#viewerGeneration;
    const result = await this.dispatch({
      done,
      idempotencyKey: mutationIdempotencyKey(`done:${threadId}`),
      threadId,
      type: "thread.done.set",
    });
    if (result.type !== "thread.done.set") throw new Error("Done command mismatch.");
    if (generation !== this.#viewerGeneration) return;
    this.#mergeVisits([result.thread]);
    const thread = this.#threadState.reconcile(
      toThreadSummary(
        result.thread,
        this.#snapshot.environments,
        this.#snapshot.harnesses,
        this.#snapshot.removedDevices,
      ),
      result.asOfSequence,
    );
    this.#update({
      ...this.#snapshot,
      threads: this.#snapshot.threads.map((current) =>
        current.id === thread.id ? thread : current,
      ),
    });
    if (this.#snapshot.doneTasks[mainDoneTasks]) await this.loadDoneTasks();
  }

  async placeTask(threadId: string, placement: TaskPlacement): Promise<void> {
    if (!this.#snapshot.taskArrangementAvailable)
      throw new Error("This Home does not support arranging tasks.");
    // Shown where the person put it at once, and kept there until the Home's keys arrive.
    const answer = this.#showPlacements([[threadId, placement]]);
    this.#update(this.#snapshot);
    let answeredAt: string | null = null;
    try {
      const result = await this.#inTurn({
        type: "thread.place",
        threadId: ThreadIdSchema.parse(threadId),
        pinned: placement.pinned,
        after: placement.after === null ? null : listRowId(placement.after),
        ...(placement.groupId === undefined
          ? {}
          : {
              groupId:
                placement.groupId === null ? null : TaskGroupIdSchema.parse(placement.groupId),
            }),
        idempotencyKey: mutationIdempotencyKey(`place:${threadId}`),
      });
      if (result.type !== "thread.place") throw new Error("Place command mismatch.");
      answeredAt = result.asOfSequence;
    } finally {
      if (answer(answeredAt)) this.#update(this.#snapshot);
    }
  }

  /** Sends a change to the person's list once every one before it has been answered. */
  #inTurn(command: ClientCommandInput): Promise<HostApiCommandOutput> {
    const generation = this.#viewerGeneration;
    const sent = this.#arranging.then(() => {
      this.#requireViewer(generation);
      return this.dispatch(command);
    });
    this.#arranging = sent.catch(() => undefined);
    return sent;
  }

  /** Refuses a change that waited its turn past the sign-in it was made in. */
  #requireViewer(generation: number): void {
    if (this.#disposed || generation !== this.#viewerGeneration)
      throw new ClientOperationError("This change belongs to another sign-in.", "blocked", {
        kind: "session",
        reason: "session-changed",
        retryable: false,
      });
  }

  async createTaskGroup(name: string, threadId?: string): Promise<string> {
    // Its task stays where it stands until the group is there: the Home's row can say it is in the
    // group before the groups do, and it would stand in neither Pinned nor the group meanwhile.
    const held =
      threadId === undefined ? null : taskPlacementNow(taskList(this.#snapshot), threadId);
    const groupNow = () => this.#stream.shell.getSnapshot().tasks.get(threadId!)?.groupId ?? null;
    const from = held && groupNow();
    const grouped = () => {
      const groupId = groupNow();
      return groupId !== from && this.#taskGroups.view()?.some(({ id }) => id === groupId) === true;
    };
    const result = await this.#changeTaskGroups(
      {
        type: "task.group.create",
        name,
        ...(threadId === undefined ? {} : { threadId: ThreadIdSchema.parse(threadId) }),
        idempotencyKey: mutationIdempotencyKey("task-group"),
      },
      // The group has no ID until the Home makes it.
      { placed: held ? [[threadId!, held]] : [], until: grouped },
    );
    if (result.type !== "task.group.create") throw new Error("Group command mismatch.");
    return result.group.id;
  }

  async renameTaskGroup(groupId: string, to: string): Promise<void> {
    const name = normalizeTaskGroupName(to);
    await this.#changeTaskGroups(
      {
        type: "task.group.rename",
        groupId: TaskGroupIdSchema.parse(groupId),
        name,
        idempotencyKey: mutationIdempotencyKey(`task-group:${groupId}`),
      },
      {
        change: (groups) =>
          groups.map((group) => (group.id === groupId ? { ...group, name } : group)),
      },
    );
  }

  async moveTaskGroup(groupId: string, place: TaskGroupPlacement): Promise<void> {
    const { pinned, after } = place;
    const pinsAvailable = this.#snapshot.taskGroupPinsAvailable === true;
    if (pinned && !pinsAvailable)
      throw new Error("This Home does not support pinning groups of tasks.");
    await this.#changeTaskGroups(
      {
        type: "task.group.move",
        groupId: TaskGroupIdSchema.parse(groupId),
        ...(pinsAvailable ? { pinned } : {}),
        after: after === null ? null : listRowId(after),
        idempotencyKey: mutationIdempotencyKey(`task-group:${groupId}`),
      },
      { placed: [[groupId, place]] },
    );
  }

  async deleteTaskGroup(groupId: string): Promise<void> {
    // Its tasks stay in their order, as the Home leaves them: where it stood, or, when that was
    // Pinned, atop the rest.
    const { groups, items } = taskList(this.#snapshot);
    const left = groups.find(({ id }) => id === groupId)?.rows.filter((row) => !row.done) ?? [];
    let after = items[items.findIndex(({ id }) => id === groupId) - 1]?.id ?? null;
    await this.#changeTaskGroups(
      {
        type: "task.group.delete",
        groupId: TaskGroupIdSchema.parse(groupId),
        idempotencyKey: mutationIdempotencyKey(`task-group:${groupId}`),
      },
      {
        change: (groups) => groups.filter((group) => group.id !== groupId),
        placed: left.map(({ threadId }) => {
          const placement = { pinned: false, groupId: null, after };
          after = threadId;
          return [threadId, placement];
        }),
      },
    );
  }

  /**
   * One change to the person's groups: shown at once, then made on the Home in turn. `placed` is
   * where it puts a group or tasks, until `until` when the Home says so before it answers.
   */
  async #changeTaskGroups(
    command: Extract<HostApiCommandInput, { type: `task.group.${string}` }>,
    {
      change = (groups) => groups,
      placed = [],
      until,
    }: {
      readonly change?: TaskGroupChange;
      readonly placed?: ShownPlacements;
      readonly until?: () => boolean;
    },
  ): Promise<HostApiCommandOutput> {
    if (!this.#snapshot.taskGroupsAvailable)
      throw new Error("This Home does not support groups of tasks.");
    const generation = this.#viewerGeneration;
    const answer = this.#showPlacements(placed, until);
    // The task a group is made from, and what was shown of where it stands until then.
    const madeFrom = command.type === "task.group.create" ? command.threadId : undefined;
    const shownBefore =
      madeFrom === undefined ? undefined : this.#taskPlacements.get(madeFrom)?.token;
    const show = () => {
      if (generation !== this.#viewerGeneration || this.#disposed) return;
      this.#update({ ...this.#snapshot, taskGroups: this.#taskGroups.view() });
      this.#requestTaskReads();
    };
    let answeredAt: string | null = null;
    try {
      const made = this.#taskGroups.make(change, async () => {
        const result = await this.#inTurn(command);
        if (!("taskGroups" in result)) throw new Error("Group command mismatch.");
        return result;
      });
      show();
      const result = await made;
      // A task's new key comes with the shell; a group's came with this answer.
      if (command.type !== "task.group.move") answeredAt = result.asOfSequence;
      // A group and the task it was made from show together, unless the person has put the task
      // somewhere since: that newer place, sent after this, stands until its own answer.
      if (
        result.type === "task.group.create" &&
        madeFrom !== undefined &&
        generation === this.#viewerGeneration &&
        this.#taskPlacements.get(madeFrom)?.token === shownBefore
      )
        this.#showPlacements([
          [madeFrom, { pinned: false, groupId: result.group.id, after: null }],
        ])(answeredAt);
      return result;
    } finally {
      answer(answeredAt);
      show();
    }
  }

  /**
   * Shows where the person just put tasks and groups, over the Home's order. Its answer says until
   * when: through the sequence that carries their new keys, or no longer, for null. True when that
   * changed what is shown. `until` can end it sooner.
   */
  #showPlacements(
    placements: ShownPlacements,
    until?: () => boolean,
  ): (answeredAt: string | null) => boolean {
    const token = Symbol("placement");
    for (const [id, placement] of placements) {
      // The last one made is applied last.
      this.#taskPlacements.delete(id);
      this.#taskPlacements.set(id, { placement, token, answeredAt: null, until });
    }
    if (placements.length > 0) this.#viewTaskPlacements();
    return (answeredAt) => {
      const before = this.#taskPlacementView;
      for (const [id] of placements) {
        const pending = this.#taskPlacements.get(id);
        // Placed again since, or another viewer's.
        if (pending?.token !== token) continue;
        if (answeredAt === null) this.#taskPlacements.delete(id);
        else this.#taskPlacements.set(id, { ...pending, answeredAt: BigInt(answeredAt) });
        this.#viewTaskPlacements();
      }
      this.#settleTaskPlacements(this.#stream.shell.getSnapshot().through);
      return this.#taskPlacementView !== before;
    };
  }

  /** Drops each placement whose answer the shell now carries, through `through`, or that is over. */
  #settleTaskPlacements(through: string | null): void {
    if (through === null || this.#taskPlacements.size === 0) return;
    const reached = BigInt(through);
    let settled = false;
    for (const [threadId, { answeredAt, until }] of this.#taskPlacements)
      if ((answeredAt !== null && answeredAt <= reached) || until?.()) {
        this.#taskPlacements.delete(threadId);
        settled = true;
      }
    if (settled) this.#viewTaskPlacements();
  }

  #viewTaskPlacements(): void {
    this.#taskPlacementView =
      this.#taskPlacements.size === 0
        ? undefined
        : new Map([...this.#taskPlacements].map(([id, { placement }]) => [id, placement]));
  }

  #reverifyCapabilities(): void {
    void this.#refreshCapabilities({ revalidate: true }).catch(() => undefined);
  }

  async #refreshCapabilities(options?: { readonly revalidate: boolean }): Promise<void> {
    if (!this.#readCapabilities || this.#disposed) return;
    const generation = this.#viewerGeneration;
    const read = ++this.#capabilityReadGeneration;
    const capabilities = await this.#readCapabilities(options);
    if (
      generation !== this.#viewerGeneration ||
      read !== this.#capabilityReadGeneration ||
      this.#disposed
    )
      return;
    const changed =
      this.#capabilities === null ||
      capabilities.length !== this.#capabilities.length ||
      capabilities.some((capability) => !this.#capabilities?.includes(capability));
    if (!changed) return;
    const workspaceAvailable = this.#capabilities?.includes("workspace-v1");
    this.#capabilities = [...capabilities];
    this.#flags = capabilityFlags(this.#capabilities);
    if (this.#workspace && !workspaceAvailable) this.#publishWorkspace();
    this.#update(this.#snapshot);
    this.#targetedControl.capabilitiesChanged();
    this.#targetedWatch.capabilitiesChanged();
  }

  #connectionChanged(state: ClientConnectionState, old: ClientConnectionState) {
    this.#network = state.network;
    this.#visibility = state.visibility;
    if (
      state.visibility !== old.visibility ||
      state.route !== old.route ||
      state.network === "offline" ||
      state.phase === "ready" ||
      state.phase === "idle"
    )
      this.#resetHandshakeDiagnostic();
    else if (old.network === "offline") this.#resetHandshakeDiagnostic(true);
    else if (state.phase === "blocked") this.#handshakeDiagnostic?.controller.abort();
    if (state.visibility === "background" && old.visibility !== "background") {
      this.#abortWorkspaceReads();
      this.#backgroundShellGeneration = this.#stream.shell.getSnapshot().generation;
      this.#stream.setBackground(true);
      this.#invalidateAttention();
      this.#resources.abort();
    }
    this.#seen(state.visibility === "foreground");
    if (state.pathRevision !== old.pathRevision) {
      this.#targetedControl.reconnect();
      this.#targetedWatch.reconnect();
    }
    const connection =
      state.phase === "ready"
        ? "connected"
        : state.phase === "blocked" && state.issue?.code === "sign-in"
          ? "connected"
          : state.network === "offline" || state.phase === "recovering"
            ? "offline"
            : "connecting";
    if (
      state.phase === "blocked" &&
      state.issue?.code === "access-lost" &&
      old.phase !== "blocked"
    ) {
      this.#stream.clear(true);
      this.#forgetViewer({ connection });
    }
    if (
      connection !== this.#snapshot.connection ||
      state.showInterruption !== this.#snapshot.connectionInterrupted ||
      state.network !== this.#snapshot.network
    ) {
      this.#update({
        ...this.#snapshot,
        connection,
        connectionInterrupted: state.showInterruption,
      });
    }
    if (state.visibility !== old.visibility)
      for (const listener of this.#lifecycleListeners) listener(state.visibility);
    if (state.network !== old.network || state.pathRevision !== old.pathRevision)
      for (const listener of this.#lifecycleListeners) listener("network");
  }

  /**
   * A client is a browser viewer only while the person can see the picture. Hidden, it keeps its
   * viewer sockets for `browserViewerGraceMs`, so flipping between tabs does not reconnect, then
   * lets go of every one, a control socket without a picture too: the Home counts each as a
   * viewer, which keeps the browser awake. Seen again, it takes them at once. Only the viewers:
   * the realtime connection, the tab list and the task stream follow the lifecycle as before.
   * Offline, every socket is gone already, so they are let go at once.
   */
  #seen(seen: boolean): void {
    if (seen) {
      if (this.#unseenTimer) clearTimeout(this.#unseenTimer);
      this.#unseenTimer = null;
      this.#unseen = false;
    } else if (!this.#unseen && !this.#unseenTimer && !this.#disposed) {
      // The grace runs from when the picture was last seen, whatever happens to the sockets.
      this.#unseenTimer = setTimeout(() => {
        this.#unseenTimer = null;
        this.#unseen = true;
        this.#applyViewerPresence();
      }, browserViewerGraceMs);
      unrefTimer(this.#unseenTimer);
    }
    this.#applyViewerPresence();
  }

  /**
   * The platform stops this page's timers (the web's Page Lifecycle `freeze`; a phone app the
   * system may suspend): the grace's timer would never fire, while the platform may keep the
   * sockets answering the Home. So the client lets go now, and is unseen until it is seen again.
   */
  #frozen(): void {
    if (this.#unseenTimer) clearTimeout(this.#unseenTimer);
    this.#unseenTimer = null;
    this.#unseen = true;
    this.#applyViewerPresence();
  }

  /** Running again: seen or not as the platform says now; a hidden page stays unseen. */
  #resumed(lifecycle: ClientLifecycle): void {
    if (lifecycle.getSnapshot().visibility === "foreground") this.#seen(true);
  }

  /**
   * Seen: sockets open as views hold them. Hidden inside the grace: those already open stay, and
   * nothing opens, not even a reconnect or a new hold, so a hidden client never wakes a browser.
   * Unseen past the grace, frozen or offline: none.
   */
  #applyViewerPresence(): void {
    const mode =
      this.#unseen || this.#network === "offline"
        ? "closed"
        : this.#visibility === "background"
          ? "keep"
          : "open";
    this.#targetedControl.presence(mode);
    this.#targetedWatch.presence(mode);
  }

  openConnection(attempt: ConnectionAttempt): Promise<ConnectionLease> {
    if (attempt.intent === "explicit") this.#resetHandshakeDiagnostic();
    const ready = Promise.withResolvers<ConnectionLease>();
    const closed = Promise.withResolvers<ReturnType<typeof classifyClientFailure>>();
    const loaded = Promise.withResolvers<void>();
    this.#load = loaded.promise;
    this.#resolveLoad = loaded.resolve;
    const close = () => {
      if (this.#connectionFailed !== fail) return;
      this.#connectionFailed = null;
      this.#connectionAdmit = null;
      attempt.signal.removeEventListener("abort", abort);
      this.#closeSocket(this.#socketCloseReason);
    };
    const fail = (error: unknown) => {
      if (this.#connectionFailed !== fail) return;
      close();
      const failure = classifyClientFailure(error);
      attempt.fail?.(failure);
      closed.resolve(failure);
      ready.reject(error);
    };
    const abort = () => fail(attempt.signal.reason);
    const lease: ConnectionLease = {
      closed: closed.promise,
      ...(this.#realtimeLiveness ? { liveness: this.#realtimeLiveness } : {}),
      close,
      lastProgressAt: () => this.#lastRealtimeFrameAt,
      reconnectOnForeground: () =>
        this.#backgroundShellGeneration !== this.#stream.shell.getSnapshot().generation,
      probe: async (signal) => {
        // Frames that arrive while the pong is slow prove the socket alive just as the pong does.
        await this.#probeSocket(signal).catch((error: unknown) => {
          if (!probeAnsweredByFrames(signal)) throw error;
        });
        if (signal.aborted && !probeAnsweredByFrames(signal)) signal.throwIfAborted();
        if (this.#visibility === "foreground" && this.#backgroundShellGeneration !== undefined) {
          this.#resumeForeground();
          this.#requestTaskReads();
          if (this.#snapshot.needsYouCount || this.#snapshot.needsYou)
            this.#invalidateAttention(true);
          this.#resources.resume();
          // A list read given up in the background, or a change heard there, is read now.
          this.#syncWaitingRequests("resume");
        }
      },
    };
    this.#connectionFailed = fail;
    this.#connectionAdmit = () => {
      const scope = this.#clientScope ? this.#clientScope() : this.#localScope();
      const scopeKey = clientScopeKey(scope);
      const sessionId = this.#snapshot.sessionId;
      if (scope && scopeKey && sessionId) {
        this.#admittedSession = { scopeKey, sessionId };
        attempt.acceptScope(scope);
      } else if (this.initialSavedState) this.connection.setLocalScope(null);
      if (attempt.signal.aborted) return;
      attempt.admit?.(lease);
      ready.resolve(lease);
    };
    attempt.signal.addEventListener("abort", abort, { once: true });
    void this.#open(attempt).catch(fail);
    return ready.promise;
  }

  #localScope(): ClientScope | null {
    const { deploymentId, user, sessionId } = this.#snapshot;
    return deploymentId && user && sessionId
      ? {
          authorityKey: this.#baseUrl.origin,
          deploymentId,
          viewerId: user.id,
          loginId: clientLoginId(sessionId),
        }
      : null;
  }

  #probeSocket(signal: AbortSignal): Promise<void> {
    const socket = this.#socket;
    if (!socket || socket.readyState !== 1)
      return Promise.reject(new HostTransportError("unreachable"));
    const nonce = crypto.randomUUID();
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        if (this.#probe?.nonce === nonce) this.#probe = undefined;
        if (signal.reason instanceof HostTransportError && signal.reason.code === "timed-out")
          this.#socketCloseReason = "Liveness probe unanswered";
        reject(signal.reason);
      };
      const finish = () => {
        signal.removeEventListener("abort", abort);
        this.#probe = undefined;
        resolve();
      };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      this.#probe = { nonce, finish, abort };
      try {
        socket.send(JSON.stringify({ type: "client.ping", nonce }));
      } catch (error) {
        signal.removeEventListener("abort", abort);
        this.#probe = undefined;
        reject(new HostTransportError("unreachable", { cause: error }));
      }
    });
  }

  #resetHandshakeDiagnostic(keepExplicit = false) {
    if (keepExplicit && this.#handshakeDiagnostic?.explicit) return;
    this.#handshakeDiagnosticAfter = 0;
    this.#handshakeDiagnostic?.controller.abort();
    this.#handshakeDiagnostic = undefined;
  }

  async #diagnoseVersionRefusal(): Promise<HostClientRequestError> {
    // An HTTP refusal can precede client.attach. The descriptor names the side
    // whose window is behind, even when the HTTP response has no body.
    try {
      await this.#refreshCapabilities({ revalidate: true });
    } catch (error) {
      if (classifyClientFailure(error).reason === "host-too-old")
        return new HostClientRequestError({
          code: "bad_request",
          reason: "host-too-old",
          status: 426,
          retryable: false,
          message: "Update Opensteer on the computer your agents run on.",
        });
    }
    return updateRequired();
  }

  async #diagnoseHandshake(signal?: AbortSignal): Promise<HostClientRequestError | undefined> {
    if (this.#handshakeDiagnostic || Date.now() < this.#handshakeDiagnosticAfter) return undefined;
    const cooldownMs =
      this.#realtimeLiveness?.diagnosticCooldownMs ?? handshakeDiagnosticCooldownMs;
    const diagnostic = { controller: new AbortController(), explicit: signal !== undefined };
    this.#handshakeDiagnostic = diagnostic;
    this.#handshakeDiagnosticAfter = Date.now() + cooldownMs;
    const generation = this.#sessionGeneration;
    const deadline = new HostResponseDeadline(
      signal
        ? AbortSignal.any([signal, diagnostic.controller.signal])
        : diagnostic.controller.signal,
    );
    deadline.reset(handshakeDiagnosticDeadlineMs);
    let resetCooldown = false;
    try {
      // This probe only needs refusal headers or a version error envelope. Its verdict is
      // fenced by the connection before it may affect the session.
      const { headers, url } = hostRpcGetRequest(this.#baseUrl, "personal.shell.get", {});
      const response = await deadline.wait(
        this.#fetch(url, {
          credentials: "include",
          headers,
          method: "GET",
          signal: deadline.controller.signal,
        }),
      );
      if (generation !== this.#sessionGeneration || deadline.controller.signal.aborted)
        return undefined;
      if (response.status === 401 || response.status === 403 || response.status === 426) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 426) return await deadline.wait(this.#diagnoseVersionRefusal());
        return sessionRefusal(response.status);
      }
      if (response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const bytes = await deadline.wait(
        readBoundedResponse(response, {
          maximumBytes: 96 * 1024,
          signal: deadline.controller.signal,
          sizeError: () => new HostTransportError("response-too-large"),
        }),
      );
      if (generation !== this.#sessionGeneration || deadline.controller.signal.aborted)
        return undefined;
      const body = JSON.parse(new TextDecoder().decode(bytes)) as {
        readonly error?: unknown;
      } | null;
      const error = HostApiErrorSchema.safeParse(body?.error);
      if (
        error.success &&
        ["unsupported-version", "api-version-mismatch"].includes(error.data.reason ?? "")
      )
        return await deadline.wait(this.#diagnoseVersionRefusal());
    } catch (error) {
      // A replaced attachment should be diagnosed promptly on the next attempt;
      // an ordinary unreachable error on the same attachment keeps its cooldown.
      if (
        this.#handshakeDiagnostic === diagnostic &&
        error instanceof HostTransportError &&
        error.code === "deployment-changed"
      )
        resetCooldown = true;
    } finally {
      deadline.dispose();
      if (this.#handshakeDiagnostic === diagnostic) {
        this.#handshakeDiagnostic = undefined;
        this.#handshakeDiagnosticAfter = resetCooldown ? 0 : Date.now() + cooldownMs;
      }
    }
    return undefined;
  }

  #resumeForeground() {
    this.#backgroundShellGeneration = undefined;
    this.#stream.setBackground(false);
  }

  async #open(attempt: ConnectionAttempt, verifiedRetry = false) {
    attempt.signal.throwIfAborted();
    if (this.#visibility === "foreground") this.#resumeForeground();
    await this.#prepareSocket?.();
    attempt.signal.throwIfAborted();
    // Join the construction-time read, or start it now for clients that wait for confirmation.
    // Past a short wait the socket attaches without a cursor. A late local cut can
    // still be shown if the socket disconnects before confirming a viewer.
    const restored = this.#stream.restore().catch(() => undefined);
    let handshakeFailed = false;
    const failed = (error = new HostTransportError("unreachable"), reason?: string) => {
      if (this.#stream.ready) {
        this.#socketFailed(error, reason);
        return;
      }
      if (handshakeFailed || attempt.signal.aborted) return;
      handshakeFailed = true;
      this.#clearSocketDeadlines();
      if (
        attempt.intent === "explicit" &&
        !(error instanceof HostTransportError && error.code === "timed-out")
      ) {
        void this.#diagnoseHandshake(attempt.signal).then((diagnosis) => {
          if (attempt.signal.aborted) return;
          this.#socketFailed(diagnosis ?? error, reason);
          if (diagnosis?.code === "unauthorized") this.#expireSession();
        });
      } else {
        const diagnosis = this.#diagnoseHandshake();
        this.#socketFailed(error, reason);
        void diagnosis.then((diagnosis) => {
          if (!diagnosis) return;
          if (
            attempt.failWhileRecovering?.(classifyClientFailure(diagnosis)) &&
            diagnosis.code === "unauthorized"
          )
            this.#expireSession();
        });
      }
    };
    let socket: WebSocketClient;
    try {
      socket = this.#webSocketFactory(this.#webSocketUrl("/v1/realtime"));
    } catch {
      failed();
      return;
    }
    if (attempt.signal.aborted) {
      socket.close();
      attempt.signal.throwIfAborted();
    }
    this.#socket = socket;
    this.#lastRealtimeFrameAt = Date.now();
    const liveness = this.#realtimeLiveness;
    const attachDeadlineMs = liveness
      ? Math.min(realtimeAttachDeadlineMs, liveness.idleMs + liveness.deadlineMs)
      : realtimeAttachDeadlineMs;
    const openDeadlineMs =
      liveness?.openDeadlineMs !== undefined
        ? Math.min(
            Math.max(liveness.openDeadlineMs, 25_000),
            liveness.openDeadlineMs * 2 ** Math.min(attempt.attempt, 3),
          )
        : attachDeadlineMs;
    const maxAttachDurationMs = attachDeadlineMs * 2;
    let attachStartedAt = 0;
    const armAttachDeadline = () => {
      clearTimeout(this.#attachDeadline);
      const remaining = Math.min(
        attachDeadlineMs,
        attachStartedAt + maxAttachDurationMs - Date.now(),
      );
      if (remaining <= 0) {
        if (this.#socket === socket)
          failed(new HostTransportError("timed-out"), "Realtime channel silent");
        return;
      }
      this.#attachDeadline = setTimeout(() => {
        if (this.#socket === socket)
          failed(new HostTransportError("timed-out"), "Realtime channel silent");
      }, remaining);
      unrefTimer(this.#attachDeadline);
    };
    this.#openDeadline = setTimeout(() => {
      if (this.#socket === socket)
        failed(new HostTransportError("timed-out"), "Realtime socket did not open");
    }, openDeadlineMs);
    unrefTimer(this.#openDeadline);
    socket.addEventListener("open", () => {
      if (this.#socket !== socket || handshakeFailed) return;
      clearTimeout(this.#openDeadline);
      this.#openDeadline = undefined;
      attachStartedAt = Date.now();
      armAttachDeadline();
      let waited: ReturnType<typeof setTimeout> | undefined;
      const ready = new Promise<void>((resolve) => {
        waited = setTimeout(resolve, savedStartWaitMs);
        void restored.then(resolve);
      });
      void ready.then(() => {
        clearTimeout(waited);
        if (this.#socket !== socket || handshakeFailed) return;
        try {
          // Where agents work is told again on this socket as it attaches: nothing older is kept.
          this.#dropLiveWork();
          this.#verifiedForAttach = verifiedRetry;
          this.#stream.attach(
            (message) => socket.send(JSON.stringify(message)),
            this.#currentApiVersion?.(),
          );
          if (this.#workspace) this.#publishWorkspace();
        } catch {
          failed();
        }
      });
    });
    socket.addEventListener("message", ({ data }) => {
      if (this.#socket !== socket || handshakeFailed || typeof data !== "string") return;
      if (this.#realtimeLiveness) this.#lastRealtimeFrameAt = Date.now();
      const wireBytes = utf8ByteLength(data);
      if (wireBytes > personalDetailFrameMaxBytes) {
        this.#frameRejected("frame", wireBytes);
        this.#socketFailed(
          new HostTransportError("unreachable", {
            reason: "unreadable-frame",
            kind: "protocol",
            provenance: "protocol",
          }),
          "Invalid Host protocol frame",
        );
        return;
      }
      let parsed = false;
      try {
        const message: unknown = JSON.parse(data);
        parsed = true;
        if (this.#stream.receive(message, wireBytes)) {
          if (!this.#stream.ready && this.#attachDeadline !== undefined) armAttachDeadline();
          return;
        }
        if (
          message &&
          typeof message === "object" &&
          "type" in message &&
          typeof message.type === "string" &&
          scopedRealtimeTypes.has(message.type)
        )
          throw new Error("Invalid personal scope frame.");
        const notice = HostToClientMessageSchema.safeParse(message);
        if (notice.success) {
          if (!this.#stream.ready && this.#attachDeadline !== undefined) armAttachDeadline();
          this.#applyNotice(notice.data);
        }
      } catch {
        this.#frameRejected(parsed ? "schema" : "json", wireBytes);
        this.#socketFailed(
          new HostTransportError("unreachable", {
            reason: "unreadable-frame",
            kind: "protocol",
            provenance: "protocol",
          }),
          "Invalid Host protocol frame",
        );
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.#socket !== socket) return;
      this.#quietLiveWork();
      if (event.code === 4401 || (event.code === 4003 && event.reason === "Session ended"))
        this.#expireSession();
      else if (event.code === 4403) this.#socketFailed(sessionRefusal(403));
      else {
        const affected = affectedPersonalSubscriptions(event.reason ?? "");
        if (affected !== null) {
          if (affected.length === 0 || affected.includes("shell")) {
            this.#stream.clear(true);
            this.#forgetViewer({ connection: "connecting" });
          } else {
            for (const scope of this.#stream.revokeDetails(affected)) {
              if (scope.kind !== "thread") continue;
              const id = scope.threadId;
              this.#threadDeployment.delete(id);
              this.#threadState.forget(id);
              this.#clearDetailReads(id, true);
            }
          }
          this.#bodies.clear();
          this.#clearAttachmentReads();
        }
        if (event.code !== unsupportedVersionCloseCode) {
          failed();
          return;
        }
        if (verifiedRetry || !this.#readCapabilities || this.#stream.ready) {
          this.#socketFailed(updateRequired());
          return;
        }
        // Retry within this connection attempt. A new attempt, sign-out or
        // disposal must win over a descriptor that arrives late.
        handshakeFailed = true;
        this.#clearSocketDeadlines();
        this.#socket = null;
        this.#stream.disconnect();
        const fail = this.#connectionFailed;
        void this.#refreshCapabilities({ revalidate: true })
          .then(() => {
            if (attempt.signal.aborted || this.#disposed || this.#connectionFailed !== fail) return;
            return this.#open(attempt, true);
          })
          .catch((error) => fail?.(error));
      }
    });
    socket.addEventListener("error", () => {
      if (this.#socket !== socket) return;
      failed();
    });
  }

  #frameRejected(category: RealtimeFrameDiagnostic["category"], bytes: number) {
    this.#reportRealtimeFrame?.({
      apiEpoch: scopedPersonalApiVersion,
      bytes,
      category,
      envelopeType: "personal",
      event: "host.realtime.frame-rejected",
      issuePaths: [],
    });
  }

  #socketFailed(error: unknown = new HostTransportError("unreachable"), reason?: string) {
    this.#socketCloseReason = reason;
    this.#connectionFailed?.(error);
  }

  #closeSocket(reason = "Client closed") {
    this.#socketCloseReason = undefined;
    this.#probe?.abort();
    const socket = this.#socket;
    this.#socket = null;
    this.#abortWorkspaceReads();
    this.#quietLiveWork();
    this.#stream.disconnect();
    this.#invalidateAttention();
    this.#resources.abort();
    this.#taskReads.stopAll();
    this.#waitingRequestReads.stop("waiting-requests");
    this.#finishLoad();
    socket?.close(1000, reason);
  }

  #clearSocketDeadlines() {
    clearTimeout(this.#openDeadline);
    clearTimeout(this.#attachDeadline);
    this.#openDeadline = undefined;
    this.#attachDeadline = undefined;
  }

  #finishLoad() {
    this.#clearSocketDeadlines();
    this.#resolveLoad?.();
    this.#resolveLoad = undefined;
    this.#load = undefined;
  }

  /**
   * The Host's notices are not replayed. After a gap, notice-fed plugin lists (`pluginsRevision`:
   * `PluginsList`) and per-plugin records (`pluginsResyncRevision`: `usePlugin`) each read again.
   * Every other notice-fed reader already rereads on reattach on its own, and is not touched here
   * so one reattach costs one read: schedules, automations and connected agents are `ClientRead`s,
   * which reread on the connection's new ready revision; an open plugin view re-keys on its
   * connection; browser usage and thread automations reread with the thread's new detail
   * subscription; browser history, references and remote access on reconnect; resource kinds
   * compare revisions.
   */
  #noticesMissed() {
    this.#browserUsageAllStaleAt = ++this.#browserUsageEpoch;
    this.#browserUsageRead.clear();
    this.#update({
      ...this.#snapshot,
      pluginsRevision: this.#snapshot.pluginsRevision + 1,
      pluginsResyncRevision: (this.#snapshot.pluginsResyncRevision ?? 0) + 1,
    });
  }

  #applyNotice(message: HostToClientMessage) {
    const deploymentId = this.#snapshot.deploymentId;
    switch (message.type) {
      case "host.pong":
        if (message.nonce === this.#probe?.nonce) this.#probe.finish();
        break;
      case "host.error":
        if (!message.error.retryable && message.error.code === "forbidden") this.#expireSession();
        else {
          const { reason, ...error } = message.error;
          this.#socketFailed(
            new HostClientRequestError({
              ...error,
              ...(reason === undefined ? {} : { reason }),
              status: rpcErrorStatus(error.code),
            }),
          );
        }
        break;
      case "host.workspace":
        void this.#handleWorkspace(message);
        break;
      case "host.show":
        if (this.#visibility === "foreground" && this.#snapshot.session === "authenticated")
          for (const listener of this.#personShowListeners) listener(message);
        break;
      case "host.notification":
        this.#deliverNotification(message.notification, {
          deploymentId,
          userId: this.#snapshot.user?.id ?? null,
        });
        break;
      case "host.triggers-changed":
        if (deploymentId) this.#triggersChanged(deploymentId);
        break;
      case "host.browser-history-changed":
        this.browserHistory.changed(message.profileId);
        break;
      case "host.plugins-changed": {
        // A data notice says only "read again": no list, record or page frame moves for it.
        if (message.dataPluginIds?.length) {
          const pluginDataVersions = { ...this.#snapshot.pluginDataVersions };
          for (const pluginId of message.dataPluginIds)
            pluginDataVersions[pluginId] = (pluginDataVersions[pluginId] ?? 0) + 1;
          this.#update({ ...this.#snapshot, pluginDataVersions });
        }
        if (
          message.dataPluginIds !== undefined &&
          message.pluginIds === undefined &&
          message.viewPluginIds === undefined &&
          message.categories === undefined
        )
          break;
        // Every ID in `pluginIds` refreshes its record (`usePlugin`, `PluginsList`); omitting
        // `pluginIds` resyncs every mounted record. Only `viewPluginIds` reloads open plugin views
        // (`useAppView`), so hosted deploy progress, share links, and renames never flicker a frame.
        const pluginRecordVersions = { ...this.#snapshot.pluginRecordVersions };
        if (message.pluginIds !== undefined) {
          for (const pluginId of message.pluginIds) {
            pluginRecordVersions[pluginId] = (pluginRecordVersions[pluginId] ?? 0) + 1;
          }
        }
        const viewIds = message.viewPluginIds ?? [];
        let pluginViewVersions = this.#snapshot.pluginViewVersions;
        if (viewIds.length > 0) {
          const nextViewVersions = { ...this.#snapshot.pluginViewVersions };
          for (const pluginId of viewIds) {
            nextViewVersions[pluginId] = (nextViewVersions[pluginId] ?? 0) + 1;
          }
          pluginViewVersions = nextViewVersions;
        }
        this.#update({
          ...this.#snapshot,
          pluginsRevision: this.#snapshot.pluginsRevision + 1,
          ...(message.pluginIds === undefined
            ? { pluginsResyncRevision: (this.#snapshot.pluginsResyncRevision ?? 0) + 1 }
            : {}),
          pluginRecordVersions,
          ...(pluginViewVersions ? { pluginViewVersions } : {}),
        });
        for (const listener of this.#pluginChangeListeners) listener(message);
        break;
      }
      case "host.place-activity":
      case "host.place-activity-cleared":
        this.#placeActivity.apply(message);
        break;
      case "host.browser-usage-changed":
        this.#browserUsageChanged(message.threadIds);
        break;
      case "host.computer-presence":
        this.#applyComputerPresence(message.sessions);
        break;
      case "host.agent-live": {
        const { type: _type, ...notice } = message;
        this.#applyAgentLive(notice);
        break;
      }
      case "host.computer-view.changed":
        this.#update({
          ...this.#snapshot,
          machines: [...this.#ownerViews.accept(this.#snapshot.machines, message.view)],
        });
        break;
      case "host.computer-view.removed":
        for (const listener of this.#computerViewRemovedListeners) listener(message);
        this.#update({
          ...this.#snapshot,
          machines: [...this.#ownerViews.remove(this.#snapshot.machines, message)],
        });
        break;
      case "host.personal-remote-access-changed":
        this.#invalidatePersonalRemoteAccess();
        break;
      case "host.connections-changed":
        for (const listener of this.#connectionsListeners) listener();
        break;
    }
  }

  #reconnectDelay(attempt: number, maxDelayMs = this.#reconnectMaxDelayMs): number {
    const ceiling = Math.min(maxDelayMs, this.#reconnectBaseDelayMs * 2 ** Math.min(attempt, 16));
    return Math.min(maxDelayMs, Math.round(ceiling * (0.8 + this.#random() * 0.2)));
  }

  #patchBrowserSession(sessionId: string, patch: Partial<BrowserSessionSummary>): void {
    const browserSessions = this.#snapshot.browserSessions.map((session) =>
      session.id === sessionId ? { ...session, ...patch } : session,
    );
    if (
      browserSessions.some((session, index) => session !== this.#snapshot.browserSessions[index])
    ) {
      this.#update({ ...this.#snapshot, browserSessions });
    }
  }

  #expireSession() {
    if (this.#disposed || this.#snapshot.session === "authentication-required") return;
    if (this.connection.getSnapshot().issue?.code !== "sign-in") this.connection.invalidateScope();
    this.#closeSocket();
    this.#stream.clear(true);
    this.#forgetViewer({
      identityConfig: this.#snapshot.identityConfig,
      connection: "connected",
      session: "authentication-required",
    });
    const generation = this.#viewerGeneration;
    void this.rpc["auth.config"]({})
      .then((result) => {
        if (
          result.ok &&
          !this.#disposed &&
          this.#viewerGeneration === generation &&
          this.#snapshot.session === "authentication-required"
        )
          this.#update({ ...this.#snapshot, identityConfig: result.data });
      })
      .catch(() => undefined);
  }

  #viewerStillCurrent(generation: number, userId: string | undefined): boolean {
    return (
      !this.#disposed &&
      generation === this.#viewerGeneration &&
      this.#snapshot.session === "authenticated" &&
      this.#snapshot.user?.id === userId
    );
  }

  /** A listed page tab, still bound to that session on this device. */
  #browserTargetAuthorized(sessionId: string, surfaceId: string): boolean {
    return (
      this.#tabs.get(surfaceId as TabId)?.kind === "page" &&
      this.#pageSessions.get(surfaceId) === sessionId
    );
  }

  #url(path: string): string {
    return new URL(path, this.#baseUrl).toString();
  }

  #webSocketUrl(path: string): string {
    const url = new URL(path, this.#baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return setApiVersionQuery(url).toString();
  }

  /**
   * Hands one notification to listeners, once. The Host decided whom it is
   * for when it sent it; a socket that outlived that viewer or Deployment is
   * no longer theirs, so its copy is dropped rather than shown to someone else.
   */
  #deliverNotification(notification: NotificationView, viewer: SocketViewer): void {
    if (
      this.#disposed ||
      this.#snapshot.session !== "authenticated" ||
      viewer.userId === null ||
      this.#snapshot.user?.id !== viewer.userId ||
      this.#snapshot.deploymentId !== viewer.deploymentId
    )
      return;
    if (this.#deliveredNotifications.has(notification.id)) return;
    this.#deliveredNotifications.add(notification.id);
    if (this.#deliveredNotifications.size > rememberedNotificationIds) {
      const oldest = this.#deliveredNotifications.values().next().value;
      if (oldest !== undefined) this.#deliveredNotifications.delete(oldest);
    }
    for (const listener of this.#notificationListeners) {
      try {
        listener(notification);
      } catch (error) {
        // Raised outside the frame handler, which would otherwise close a
        // socket over a listener's fault; nothing replays a notification.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  #update(snapshot: HostSnapshot, projectThreadState = false): void {
    if (this.#disposed) return;

    if (!this.#flags.taskFamily && Object.keys(snapshot.threadAutomations).length > 0)
      snapshot = { ...snapshot, threadAutomations: {} };
    const tabRows = this.#tabs.rows;
    const tabsChanged = tabRows !== this.#tabRows;
    const inventoryCompleted = this.#tabs.complete && !this.#tabInventoryComplete;
    this.#tabRows = tabRows;
    this.#tabInventoryComplete = this.#tabs.complete;
    if (this.#tabs.complete && (tabsChanged || inventoryCompleted)) {
      // A page binding lasts while its tab is listed; a closed tab's session is no longer this device's.
      for (const tabId of this.#pageSessions.keys())
        if (!tabRows.has(tabId as TabId)) {
          this.#pageSessions.delete(tabId);
          this.#resourceBoundPages.delete(tabId);
          this.#rejectedResourceBindings.delete(tabId);
        }
      for (const tabId of this.#rejectedResourceBindings.keys())
        if (!tabRows.has(tabId as TabId)) this.#rejectedResourceBindings.delete(tabId);
      this.#viewers.retain(tabRows as ReadonlyMap<string, Tab>);
      const bound = new Set(this.#pageSessions.values());
      if (snapshot.browserSessions.some((session) => !bound.has(session.id)))
        snapshot = {
          ...snapshot,
          browserSessions: snapshot.browserSessions.filter((session) => bound.has(session.id)),
        };
    }
    const scope = viewerScopeOf(snapshot);
    // Fences answers asked under another scope. What is held is cleared only by `#forgetViewer`:
    // a viewer becoming known adopts what was read for it, and every other viewer has gone through
    // `#forgetViewer` before its first cut is applied.
    this.#viewer.change(scope);
    // A dropped connection pauses the views being watched; it does not end them.
    this.#computerViews.setConnected(scope !== null && snapshot.connection === "connected");
    this.browserHistory.setScope(scope);
    if (this.#snapshot.browserProfiles !== snapshot.browserProfiles) {
      const current = new Set(snapshot.browserProfiles.map((profile) => profile.id));
      for (const profile of this.#snapshot.browserProfiles)
        if (!current.has(profile.id)) this.browserHistory.drop(profile.id);
      this.#stream.tabsChanged();
    }
    if (snapshot.machines !== this.#snapshot.machines) {
      this.#syncDeviceId(snapshot);
      this.#stream.tabsChanged();
    }
    this.browserPreferences.setScope(scope);
    let reconcileBrowserTargets: (() => void) | undefined;
    if (snapshot.session !== "authenticated") {
      this.#placeActivity.clear();
      this.#runPlaces.clear();
      this.#targetedWatch.clear();
      this.#targetedControl.clear();
    } else {
      // Activity arrives only over realtime, so none of it stands through a reconnect; the Home
      // tells what is unexpired again as the socket attaches.
      if (snapshot.connection !== "connected") this.#placeActivity.clear();
      if (
        snapshot.browserSessions !== this.#snapshot.browserSessions ||
        snapshot.machines !== this.#snapshot.machines ||
        snapshot.connection !== this.#snapshot.connection ||
        tabsChanged ||
        snapshot.browserPlacements !== this.#snapshot.browserPlacements ||
        snapshot.browserProfiles !== this.#snapshot.browserProfiles
      ) {
        const authorized = (sessionId: string, surfaceId: string) =>
          this.#browserTargetAuthorized(sessionId, surfaceId);
        const allowed = (sessionId: string, surfaceId: string, asleep: boolean) =>
          this.#browserTargetAllowed(sessionId, surfaceId, asleep);
        reconcileBrowserTargets = () => {
          if (this.#snapshot.connection === "connected")
            // A notice for a tab the list has not caught up with is held, not discarded.
            this.#placeActivity.reconcile((key) => {
              const place = placeByKey(this.#snapshot, key);
              return place ? place.availability === "ready" : undefined;
            });
          this.#targetedWatch.reconcile(allowed, authorized);
          this.#targetedControl.reconcile(allowed, authorized);
        };
      }
    }
    if (
      projectThreadState ||
      snapshot.threads !== this.#snapshot.threads ||
      snapshot.tasks !== this.#snapshot.tasks ||
      snapshot.activeTasks !== this.#snapshot.activeTasks ||
      snapshot.doneTasks !== this.#snapshot.doneTasks ||
      snapshot.threadVisits !== this.#snapshot.threadVisits ||
      snapshot.deploymentId !== this.#snapshot.deploymentId ||
      this.#threadRenames.size !== 0 ||
      this.#threadIcons.size !== 0
    ) {
      this.#threadDeployment.clear();
      for (const thread of snapshot.threads)
        this.#threadDeployment.set(thread.id, snapshot.deploymentId!);
      for (const { thread } of snapshot.activeTasks)
        this.#threadDeployment.set(thread.id, snapshot.deploymentId!);
      for (const list of [snapshot.tasks, ...Object.values(snapshot.doneTasks)])
        for (const { thread } of list?.entries ?? [])
          this.#threadDeployment.set(thread.id, snapshot.deploymentId!);
      const assignments = this.#retainAssignments(snapshot);
      if (assignments !== snapshot.assignments) snapshot = { ...snapshot, assignments };
      const hiddenAssignments = new Set(this.#deniedAssignments);
      if (hiddenAssignments.size > 0) snapshot = withoutAssignments(snapshot, hiddenAssignments);
      const incoming = [
        ...snapshot.threads,
        ...(snapshot.tasks?.entries ?? []).map((entry) => entry.thread),
        ...snapshot.activeTasks.map((entry) => entry.thread),
        ...Object.values(snapshot.doneTasks).flatMap((list) =>
          list.entries.map((entry) => entry.thread),
        ),
      ];
      const previousVisits =
        snapshot.sessionId === this.#snapshot.sessionId &&
        snapshot.deploymentId === this.#snapshot.deploymentId
          ? this.#snapshot.threadVisits
          : snapshot.threadVisits;
      let visits = previousVisits;
      for (const [id, at] of [
        ...Object.entries(snapshot.threadVisits),
        ...incoming.flatMap((row) =>
          row.lastVisitedAt ? [[row.id, row.lastVisitedAt] as const] : [],
        ),
      ]) {
        if (at <= (visits[id] ?? "")) continue;
        if (visits === previousVisits) visits = { ...visits };
        visits[id] = at;
      }
      const keptVisits = Object.entries(visits).filter(
        ([id]) => this.#threadDeployment.has(id) || this.#showsThread(id),
      );
      snapshot = {
        ...snapshot,
        threadVisits:
          keptVisits.length === Object.keys(visits).length
            ? visits
            : Object.fromEntries(keptVisits),
      };
      this.#threadState.retainLoaded(incoming);
      snapshot = withThreadState(snapshot, (thread) => ({
        ...this.#threadState.view(thread),
        lastVisitedAt: snapshot.threadVisits[thread.id] ?? thread.lastVisitedAt,
        ...(this.#threadRenames.has(thread.id)
          ? { title: this.#threadRenames.get(thread.id)!.title }
          : {}),
        ...(this.#threadIcons.has(thread.id)
          ? { icon: this.#threadIcons.get(thread.id)!.icon }
          : {}),
      }));
      let changed = false;
      const threads = snapshot.threads.map((thread) => {
        const unread = isThreadUnread(thread);
        if (thread.unread === unread) return thread;
        changed = true;
        return { ...thread, unread };
      });
      if (changed) snapshot = { ...snapshot, threads };
    }
    this.#snapshot = {
      ...snapshot,
      taskPlacements: this.#taskPlacementView,
      ...this.#flags.snapshot,
      network: this.#network,
      revision: this.#snapshot.revision + 1,
    };
    this.#runPlaces.flush();
    reconcileBrowserTargets?.();
    this.browserHistory.setConnected(this.#snapshot.connection === "connected");
    if (this.connection) nameConnectionFromHost(this.connection, this.#snapshot);
    for (const [listener, interest] of this.#listeners) {
      const outer = this.#reading;
      this.#reading = interest;
      try {
        listener();
      } finally {
        this.#reading = outer;
      }
    }
    this.#checkBrowserUsageRuns();
  }
}

function capabilityFlags(capabilities: readonly HostCapability[] | null) {
  const available = new Set(capabilities);
  return {
    taskFamily: available.has("task-family-v1"),
    snapshot: {
      threadRenameAvailable: available.has("thread-titles-v1"),
      taskMarksAvailable: available.has("task-marks-v1"),
      integrationAppFinishAvailable: available.has("integration-app-finish-v1"),
      integrationAppReturnPortAvailable: available.has("integration-app-return-port-v1"),

      quietTasksAvailable: available.has("quiet-tasks-v1"),
      taskArrangementAvailable: available.has("task-arrangement-v1"),
      taskGroupsAvailable: available.has("task-group-order-v1"),
      taskGroupPinsAvailable: available.has("task-group-pins-v1"),
      harnessUpdateAvailable: available.has("harness-update-v1"),
      agentImagesAvailable: available.has("agent-images-v1"),
      transcriptMediaAvailable: available.has("transcript-media-v1"),
      tabReopenAvailable: available.has("tab-reopen-v1"),
      tabPinsAvailable: available.has("tab-pins-v1"),
      tabCloseGenerationAvailable: available.has("tab-close-generation-v1"),
      browserProfileManageAvailable: available.has("browser-profile-manage-v1"),
      programmableAppsAvailable: available.has("programmable-apps-v1"),
      searchSuggestionsAvailable: available.has("browser-search-suggestions-v1"),
      iphoneAppsAvailable: available.has("iphone-apps-v1"),
      devicesAvailable: available.has("devices-v1"),
      multiMacScreenDriversAvailable: available.has("multi-mac-screen-drivers-v1"),
      // Not known until the Home's capabilities are read: a phone can't tell yet whether that Home
      // keeps it when its app leaves, and must not act as if it doesn't.
      ...(capabilities === null
        ? {}
        : { unifiedPhonesAvailable: available.has("unified-phones-v1") }),
      voiceAvailable: available.has("voice-run-v1"),
      ownerViewWindowsAvailable: available.has("ownerViewWindows"),
    },
  };
}

function sameAssignment(a: AssignmentSummary, b: AssignmentSummary) {
  // A worker's title, mark or pending requests can change at the same assignment revision.
  if (!sameFields(a.workerThread, b.workerThread)) return false;
  for (const key of Object.keys(a) as (keyof AssignmentSummary)[])
    if (key !== "workerThread" && a[key] !== b[key]) return false;
  return true;
}

function mergeAssignments(
  prior: HostSnapshot["assignments"],
  incoming: readonly AssignmentSummary[],
  removed?: readonly string[],
): HostSnapshot["assignments"] {
  let merged = prior;
  for (const assignment of incoming) {
    const existing = merged[assignment.id];
    if (
      existing === assignment ||
      (existing &&
        (assignment.revision < existing.revision ||
          (assignment.revision === existing.revision && sameAssignment(assignment, existing))))
    )
      continue;
    if (merged === prior) merged = { ...prior };
    merged[assignment.id] = assignment;
  }
  if (removed)
    for (const id of removed) {
      if (!merged[id]) continue;
      if (merged === prior) merged = { ...prior };
      delete merged[id];
    }
  return merged;
}

/** The snapshot without these assignments' summaries, cards or return rows. */
function withoutAssignments(snapshot: HostSnapshot, hidden: ReadonlySet<string>): HostSnapshot {
  return {
    ...snapshot,
    assignments: Object.fromEntries(
      Object.entries(snapshot.assignments).filter(([id]) => !hidden.has(id)),
    ),
  };
}

function emptySnapshot(tabs: TabStore): HostSnapshot {
  return {
    tabs,
    pluginsRevision: 0,
    pluginsResyncRevision: 0,
    pluginRecordVersions: {},
    pluginViewVersions: {},
    pluginDataVersions: {},
    personalSettings: null,
    can: null,
    needsYou: null,
    threadRenameAvailable: false,
    taskMarksAvailable: false,

    quietTasksAvailable: false,
    taskArrangementAvailable: false,
    taskGroupsAvailable: false,
    taskGroupPinsAvailable: false,
    harnessUpdateAvailable: false,
    agentImagesAvailable: false,
    iphoneAppsAvailable: false,
    assignments: {},
    threadAutomations: {},
    waitingRequests: [],
    waitingRequestsCurrent: false,
    loadedResources: [],
    runQueue: [],

    browserAvailable: false,
    browserPlacements: [],
    browserProfiles: [],
    browserSessions: [],
    browserUses: [],
    connection: "connecting",
    connectionInterrupted: false,
    network: "unknown",
    deploymentShape: null,
    deploymentId: null,
    environments: [],
    executionPreferences: emptyExecutionPreferences,
    harnesses: [],

    voiceThreadId: null,

    threadVisits: {},
    publishedReplyAt: {},
    tasks: null,
    activeTasks: [],

    doneTasks: {},
    quietTaskDays: null,
    taskGroups: null,
    identityConfig: null,
    machines: [],
    deviceConnectedNotices: [],
    removedDevices: [],
    ownerProfile: null,
    revision: 0,
    session: "checking",
    sessionSurface: null,
    machineRevision: 0,
    triggerRevision: 0,
    threadLookups: {},
    threads: [],
    user: null,
  };
}

/** The wire record carries the driver configuration; the snapshot holds only
 * the fields the UI renders, so the config never reaches component state. */
/**
 * The endpoint an account's config names, and nothing else from it: the rest
 * of a driver's config is the Host's and the Runner's business.
 */
function harnessEndpoint(config: unknown): Pick<HarnessSummary, "endpoint"> {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return {};
  const { baseUrl, runtime } = config as { readonly baseUrl?: unknown; readonly runtime?: unknown };
  if (typeof baseUrl !== "string") return {};
  return { endpoint: typeof runtime === "string" ? { baseUrl, runtime } : { baseUrl } };
}

/** One use of a browser within a conversation, by session, Run and page. */
function browserUseKey(
  sessionId: string,
  use: { readonly runId: string | null; readonly tabId?: string | null | undefined },
): string {
  return JSON.stringify([sessionId, use.runId, use.tabId ?? null]);
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

const unknownModelSelection = ModelSelectionSchema.parse({
  providerId: "unknown",
  modelId: "unknown",
  options: {},
});

function mergeResourceRows<T>(held: readonly T[], page: readonly T[], id: (row: T) => string): T[] {
  const rows = new Map(held.map((row) => [id(row), row]));
  for (const row of page) rows.set(id(row), row);
  return [...rows.values()];
}

/**
 * A shell task row as a Thread. The shell carries only sidebar tasks, and a sidebar task is a
 * parentless `task` Thread, so `listed` and `parentThreadId` hold by contract.
 */
function compactThread(
  row: NonNullable<ReturnType<PersonalShellStore["getSnapshot"]>["snapshot"]>["tasks"][number],
): ThreadSummary {
  return {
    id: row.id,
    revision: row.revision,
    title: row.title,
    askedAt: row.askedAt,
    createdAt: row.askedAt,
    updatedAt: row.askedAt,
    doneAt: row.doneAt,
    doneReason: row.doneReason,
    latestRunCompletedAt: row.latestRunCompletedAt,
    ...(row.latestDirectMessageAt === undefined
      ? {}
      : { latestDirectMessageAt: row.latestDirectMessageAt }),
    lastVisitedAt: null,
    status: row.status,
    work: row.work ?? idleTaskWork,
    purpose: row.purpose,
    pendingRequests: row.pendingRequestCount,
    listed: true,
    unread: false,
    inputQueuePaused: row.inputQueuePaused ?? false,
    accessMode: "approval-required",
    continuationIdentity: null,
    providerSessionId: null,
    environmentId: row.environmentId,
    harnessInstanceId: row.harnessInstanceId,
    runQueued: row.runQueued,
    runStartHoldReason: row.runStartHoldReason ?? null,
    failureCode: row.failureCode ?? null,
    failureProviderCode: row.failureProviderCode ?? null,
    usageLimitResetAt: row.usageLimitResetAt ?? null,
    limitRecovery: row.limitRecovery ?? null,
    ...(row.originConnectionId ? { originConnectionId: row.originConnectionId } : {}),
    ...(row.retry === undefined ? {} : { retry: row.retry }),
    modelSelection: unknownModelSelection,
    harnessLabel: "",
    modelLabel: "",
    runnerLabel: "",
    parentThreadId: null,
    icon: row.icon ?? null,
    color: row.color ?? null,
    ...(row.pinned === undefined ? {} : { pinned: row.pinned }),
    ...(row.orderKey === undefined ? {} : { orderKey: row.orderKey }),
    ...(row.groupId === undefined ? {} : { groupId: row.groupId }),
    ...(row.folder ? { folder: row.folder } : {}),
  };
}

function toThreadSummary(
  thread: Thread,
  environments: readonly EnvironmentSummary[],
  harnesses: readonly HarnessSummary[],
  removedDevices?: readonly RemovedDeviceSummary[],
): ThreadSummary {
  const environment = environments.find((item) => item.id === thread.environmentId);
  const removed = environment
    ? null
    : removedDeviceForEnvironment(thread.environmentId, removedDevices);
  const harness = harnesses.find((item) => item.id === thread.harnessInstanceId);
  return {
    returnHint: thread.returnHint,
    doneAt: thread.doneAt,
    doneReason: thread.doneReason,
    accessMode: thread.accessMode,
    continuationIdentity: thread.continuationIdentity,
    providerSessionId: thread.providerSessionId,
    lastVisitedAt: thread.lastVisitedAt,
    latestRunCompletedAt: thread.latestRunCompletedAt,
    ...(thread.latestDirectMessageAt === undefined
      ? {}
      : { latestDirectMessageAt: thread.latestDirectMessageAt }),
    ...(thread.usageLimitResetAt === undefined
      ? {}
      : { usageLimitResetAt: thread.usageLimitResetAt }),
    ...(thread.failureProviderCode === undefined
      ? {}
      : { failureProviderCode: thread.failureProviderCode }),
    ...(thread.limitRecovery === undefined ? {} : { limitRecovery: thread.limitRecovery }),
    askedAt: thread.askedAt ?? thread.createdAt,
    createdAt: thread.createdAt,
    environmentId: thread.environmentId,
    harnessInstanceId: thread.harnessInstanceId,
    harnessLabel: harness?.name ?? "Unavailable harness",
    id: thread.id,
    inputQueuePaused: thread.inputQueuePaused,
    listed: thread.listed,
    modelLabel: modelLabel(thread.modelSelection, environments),
    modelSelection: thread.modelSelection,
    parentThreadId: thread.parentThreadId,
    pendingRequests: thread.pendingRequests,
    purpose: thread.purpose,
    runnerLabel:
      environment?.name ??
      (removed ? removedDeviceLabel(removed.name) : "Unavailable work location"),
    ...(thread.startedByOther ? { startedByOther: true } : {}),
    status: thread.status,
    work: idleTaskWork,
    title: thread.title,
    icon: thread.icon ?? null,
    color: thread.color ?? null,
    ...(thread.pinned === undefined ? {} : { pinned: thread.pinned }),
    ...(thread.orderKey === undefined ? {} : { orderKey: thread.orderKey }),
    ...(thread.groupId === undefined ? {} : { groupId: thread.groupId }),
    ...(thread.folder ? { folder: thread.folder } : {}),
    unread: false,
    updatedAt: thread.updatedAt,
  };
}

/** Pages in a freshly read prefix share their continuation; newer Thread data wins duplicates. */
/** The recent window holds open tasks with no active work. */
function settledEntries(list: TaskListState | null) {
  return (list?.entries ?? []).filter(({ thread }) => isOpenTask(thread, "settled"));
}

/** Rows a task page asks for: the Host's page size, within its response budget. */
const taskPageSize = 50;
/** How many settled open tasks a person with groups is read (`#openTarget`). */
const groupedTaskDepth = 1_000;
/** Open tasks read past the shell's settled window, the shell cut they extend, and where they go on. */
interface OpenTaskPages {
  readonly cut: number;
  readonly entries: readonly TaskEntry[];
  readonly window: { readonly nextBefore: string | null; readonly hasMore: boolean };
}
type OpenTaskFacts = Pick<ThreadSummary, "doneAt" | "status"> & {
  readonly work?: ThreadSummary["work"] | undefined;
};

function isOpenTask(thread: OpenTaskFacts, window: "all" | "settled" = "all") {
  return (
    thread.doneAt === null &&
    thread.status !== "archived" &&
    (window === "all" || !hasActiveTaskWork(thread))
  );
}

function hasActiveTaskWork(thread: OpenTaskFacts) {
  return (
    thread.status === "running" ||
    thread.status === "waiting" ||
    taskWorkOutstanding(thread.work ?? idleTaskWork)
  );
}

function isActiveTask({ thread }: TaskEntry) {
  return isOpenTask(thread) && hasActiveTaskWork(thread);
}

/** Where `entry` belongs in a list sorted by task order. */
function taskIndex(list: readonly TaskEntry[], entry: TaskEntry) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compareTaskOrder(list[middle]!.thread, entry.thread) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function insert(list: TaskEntry[], entry: TaskEntry) {
  list.splice(taskIndex(list, entry), 0, entry);
}

function remove(list: TaskEntry[], entry: TaskEntry) {
  const at = taskIndex(list, entry);
  if (list[at]?.thread.id === entry.thread.id) list.splice(at, 1);
}

/** How long pushes must rest before Done's count is read again for moves the client cannot see. */
const doneCountRestMs = 1_000;

interface DoneMove {
  readonly row: ReturnType<PersonalShellStore["getSnapshot"]>["taskChanges"][number];
  /** In Done before the push: unknown when this client held nothing of the task. */
  readonly was: boolean | undefined;
  readonly now: boolean;
}

/** In Done, as the Host's Done list counts it: settled with a `doneAt`, and not archived. */
function isDoneTask(task: { readonly doneAt: string | null; readonly status: string }) {
  return task.doneAt !== null && task.status !== "archived";
}

/** Done's own order, as the Host pages it: most recently done first. */
function compareDoneOrder(
  left: { readonly doneAt: string | null; readonly id: string },
  right: { readonly doneAt: string | null; readonly id: string },
) {
  return (right.doneAt ?? "").localeCompare(left.doneAt ?? "") || right.id.localeCompare(left.id);
}

function modelLabel(
  selection: Thread["modelSelection"],
  environments: readonly EnvironmentSummary[],
): string {
  return (
    catalogModelDisplayName(selection.modelId, environments, selection.providerId) ??
    selection.modelId
  );
}

/** The IANA zone this device's clock is set to; nothing where `Intl` cannot say. */
function deviceTimeZone(): string | undefined {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function upsertThread(threads: ThreadSummary[], thread: ThreadSummary): ThreadSummary[] {
  const index = threads.findIndex(({ id }) => id === thread.id);
  if (index < 0) return [...threads.slice(-35), thread];
  if (threads[index] === thread) return threads;
  return threads.map((value, at) => (at === index ? thread : value));
}

export { unwrapRpcResult, rpcErrorStatus, mutationIdempotencyKey } from "./rpc-result.js";

export async function removeOtherDevice(
  hostClient: Pick<HostClient, "dispatch">,
  machineId: string,
): Promise<void> {
  const result = await hostClient.dispatch({
    idempotencyKey: mutationIdempotencyKey(`device-remove:${machineId}`),
    machineId: DeviceIdSchema.parse(machineId),
    type: "machine.revoke",
  });
  if (result.type !== "machine.revoke") throw new Error("Removing it didn’t finish.");
}

export async function dismissDeviceConnectedNotice(
  hostClient: Pick<HostClient, "dispatch">,
  machineId: string,
): Promise<void> {
  const result = await hostClient.dispatch({
    idempotencyKey: mutationIdempotencyKey(`device-notice-dismiss:${machineId}`),
    machineId: DeviceIdSchema.parse(machineId),
    type: "machine.notice.dismiss",
  });
  if (result.type !== "machine.notice.dismiss")
    throw new Error("Dismissing the notice didn’t finish.");
}

export { HostClientRequestError as HostHttpError } from "./client.js";

export type { HostToClientMessage };

function updateRequired(): HostClientRequestError {
  return new HostClientRequestError({
    code: "bad_request",
    message: "Update Opensteer to connect to this Host.",
    reason: "unsupported-version",
    retryable: false,
    status: 426,
  });
}

function sessionRefusal(status: 401 | 403): HostClientRequestError {
  return new HostClientRequestError({
    code: status === 401 ? "unauthorized" : "forbidden",
    message: status === 401 ? "Sign in to continue." : "You no longer have access to this Host.",
    status,
  });
}

/** How long a command waits for a resource it needs before failing with a clear error. */
const commandResourceBoundMs = 10_000;

/** Whether a command creates a browser profile, directly or by approving a Request that asks to. */
function createsBrowserProfile(command: ClientCommandInput): boolean {
  if (command.type === "browser.profile.create") return true;
  if (command.type !== "request.respond" || command.response.kind !== "external") return false;
  const value = command.response.value as Record<string, unknown> | null | undefined;
  return value?.["decision"] === "fulfilled" && value["createProfile"] !== undefined;
}

function resourceKindsOf(field: PropertyKey): readonly PersonalResourceKind[] | undefined {
  return typeof field === "string" && Object.hasOwn(resourceBackedFields, field)
    ? resourceBackedFields[field as keyof typeof resourceBackedFields]
    : undefined;
}

/** Each shell cut parses its capabilities afresh; only a changed value is news. */
function sameCapabilities(
  held: Readonly<Record<string, boolean>> | null | undefined,
  next: Readonly<Record<string, boolean>> | null | undefined,
): boolean {
  if (held === next) return true;
  if (!held || !next) return false;
  const keys = new Set([...Object.keys(held), ...Object.keys(next)]);
  for (const key of keys) if (held[key] !== next[key]) return false;
  return true;
}
