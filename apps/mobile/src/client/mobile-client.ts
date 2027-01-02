import { flushQuietNow } from "../platform/scroll-activity.js";
import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import {
  clearBrowserPreferences,
  connectionName,
  createMessageOutboxStorage,
  disposeMessageOutbox,
  homeFailureText,
  initializeMessageOutbox,
  nameConnectionFromHost,
  realtimeIdleProbeDeadlineMs,
  realtimeIdleProbeMs,
  writtenForComputer,
  type BrowserPreferencesStorage,
  type ClearedOutboxMessage,
  type MessageOutboxScope,
  type MessageOutboxStorage,
  type MessageOutboxReview,
} from "@opensteer/client/host";
import {
  clientLoginId,
  createConnectionController,
  type ConnectionAttempt,
  type ConnectionController,
  type ClientScope,
} from "@opensteer/client/connections";
import {
  AccountCloudComputerClient,
  type CloudComputerAccount,
} from "@opensteer/client/connections";
import {
  companyGateReason,
  type HostApiCommandInput,
  type HostApiCommandOutput,
} from "@opensteer/protocol";
import { delay } from "@opensteer/shared/delay";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { newTaskDraftId } from "../home/home-draft.js";
import type { LocalAttachmentDraftScope } from "../platform/attachment-draft-scope.js";
import type { NotificationPreviews } from "../notifications/notification-preview.js";
import type { HostCapability } from "@opensteer/deployment-authority";
import { hostKeyFingerprint, isSameHost } from "@opensteer/deployment-authority";
import type { ClientLifecycle } from "@opensteer/client/host";
import {
  AccountBrokeredHostSessions,
  HostSessionExchange,
  HostSessionExchangeError,
  NativeOAuthManager,
  askSignInStands,
  type HostSessionExchangeFailure,
  type HostOAuthState,
  type NativeOAuthIdentity,
  type ProtectedAuthStore,
  type SelectedAttachment,
} from "@opensteer/client/auth";
import {
  AccountDeploymentDirectoryService,
  AccountDirectoryRefreshService,
  DeploymentCatalogStore,
  HostAttachmentFence,
  HostTransportError,
  ClientOperationError,
  CapabilityVerificationError,
  emptyDeploymentCatalog,
  resolveConnection,
  usesHostNativeOAuth,
  destinationComputer,
  type AccountDeploymentDirectoryUnavailable,
  type AccountDestination,
  type DeploymentCatalog,
  type DeploymentConnection,
  type DeploymentConnectionInput,
  type DesktopUpdates,
  type ListingPrivateFilesystem,
} from "@opensteer/client/connections";
import {
  PluginSignInDismissed,
  waitForPluginAuthorization,
  type PluginOAuthStatus,
  type PluginSignInSurface,
} from "@opensteer/client/plugins";
import {
  authorizationLaunchUrl,
  authorizationStatusReturned,
  authorizationTerminalStatuses,
  createUsageNoticeDismissals,
  HostClientRequestError,
  mutationIdempotencyKey,
  isHostRefusal,
  unwrapRpcResult,
  type HostClient,
  type UsageNoticeDismissals,
} from "@opensteer/client/host";
import {
  parseNativeIntegrationAuthorizationCallback,
  IntegrationAuthorizationAttempts,
  IntegrationAuthorizationCancelledError,
  type NativeIntegrationAuthorizationCallback,
} from "@opensteer/client/integrations";
import {
  AccountSignInProviderSchema,
  DeploymentIdSchema,
  type AccountSignInProvider,
  type DeploymentId,
} from "@opensteer/core";
import {
  AccountSignInChoiceSchema,
  type AccountSignInChoice,
  type DesktopAccountAuthState,
} from "@opensteer/protocol/desktop";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { createHostAuthorization, type HostFetch } from "../platform/host-network.js";
import {
  describeDeploymentRow,
  homeUpdateDetail,
  phoneUpdateDetail,
  type DeploymentAttachment,
  type DeploymentRow,
  type HostVerification,
} from "./deployment-rows.js";
import type { HostEpochAgreement, MobileHostPort, MobileHostPortFactory } from "./host-port.js";
import {
  createPersonalSessionStore,
  personalSessionFrom,
  type PersonalSessionStore,
} from "./personal-session-store.js";
import { checkpointDenials, type CurrentCheckpointSession } from "./personal-checkpoint-files.js";
import { createCollapsedTaskGroups } from "./collapsed-task-groups.js";
import { createQuietSeen, type QuietSeen } from "./quiet-seen-file.js";
import { createUsageNoticesFile } from "./usage-notices-file.js";
import { createSelectionFile, type SelectionFile } from "./selection-file.js";
import { createSignInHintFile, type SignInHintFile } from "./sign-in-hint-file.js";
import { createSignedOutFile, type SignedOutFile } from "./signed-out-file.js";
import { createThreadDraftStore, type ThreadDraftStore } from "./thread-drafts.js";
import type { SecureRecordStore } from "../platform/secure-record-store.js";
import { createSecureAuthStore } from "../platform/secure-auth-store.js";
import type {
  IphoneAppsOwner,
  IphoneAppsStopped,
  IphoneLeaveOutcome,
} from "../iphone-apps/owner.js";

/**
 * The selected Deployment. A client is available once verified or while it
 * shows an authenticated saved shell. Check the connection for readiness.
 */
export interface MobileSelection {
  readonly session?: import("@opensteer/client/connections").ClientSession | null;
  readonly connection: DeploymentConnection | null;
  readonly deploymentId: DeploymentId | null;
  readonly hostClient: HostClient | null;
  readonly row: DeploymentRow | null;
  /** A null id is meaningful only after startup has settled the saved choice. */
  readonly status: "loading" | "ready";
}

/**
 * What signing out of the account takes from this phone: the account's Opensteer this phone is a
 * device of. Its app leaves there, and the leave erases the browser profiles this phone keeps for
 * it, on an iPhone and on Android alike.
 */
export interface AccountSignOutRemoval {
  readonly deploymentId: DeploymentId;
  readonly name: string;
  /**
   * That Opensteer keeps this phone, with screen control only; absent until its list of devices
   * says.
   */
  readonly screen?: boolean;
}

export interface PendingComputer {
  readonly deploymentId: DeploymentId;
  /** `empty-account`: the signed-in account has no Opensteer at all; its own screen says so. */
  readonly status:
    "needs-sign-in" | "finding" | "not-listed" | "empty-account" | "offline" | "error";
}

export interface MobileClientState {
  readonly pendingComputer: PendingComputer | null;
  readonly account: DesktopAccountAuthState;
  /**
   * The account sign-in under way, whichever screen started it, with what the person
   * chose (null for the page that offers every choice); null when none is. Every screen that
   * offers a sign-in reads it, so none offers a second one meanwhile.
   */
  readonly accountSignIn: { readonly provider: AccountSignInChoice | null } | null;
  readonly catalog: DeploymentCatalog;
  readonly directory: MobileDirectoryState;
  readonly rows: readonly DeploymentRow[];
  readonly selection: MobileSelection;
  /** Remembered sign-in provider hint from a Mac QR link; advice only, never identity. */
  readonly signInHint: AccountSignInProvider | null;
  /** The last write to this device's own storage that did not land. */
  readonly storageFailure: Error | null;
}

export interface MobileDirectoryState {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly detail: string | null;
  readonly unavailable: readonly AccountDeploymentDirectoryUnavailable[];
  /**
   * Where the account's list sends the person, by the rule every app shares; absent until the
   * list is read.
   */
  readonly destination?: AccountDestination;
}

/** A person's own Cancel, which an app-link delivery ends on without reporting a failure. */
class IntegrationAuthorizationCancelledByPerson extends IntegrationAuthorizationCancelledError {}

/**
 * Sends a command that must not outlive its deadline or its caller. Racing
 * `dispatch` would stop only the waiter: a request still loading credentials goes
 * out once they arrive, so ending the wait has to end the request too.
 */
async function dispatchWithin(
  client: HostClient,
  command: HostApiCommandInput,
  milliseconds: number,
  signal?: AbortSignal,
): Promise<HostApiCommandOutput> {
  const request = new AbortController();
  const stop = () => request.abort(signal?.reason);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await withTimeout(
      client.rpc["commands.dispatch"](command, { signal: request.signal }).then(unwrapRpcResult),
      milliseconds,
      { ...(signal ? { signal } : {}), timeoutError: () => new HostTransportError("timed-out") },
    );
  } finally {
    signal?.removeEventListener("abort", stop);
    request.abort();
  }
}

export interface UnsentCounts {
  readonly review?: MessageOutboxReview | null;
  readonly messages: number | null;
  readonly drafts: number | null;
  /** Of those messages, how many wait for an Opensteer that isn't the one open now. */
  readonly elsewhere?: number;
  readonly keptDeployments?: ReadonlySet<string>;
}

export interface MobileClientOptions {
  readonly backgroundSend?: (active: boolean) => void;
  readonly browsingChoiceStorage?: BrowserPreferencesStorage;
  readonly clearPhoneBrowser?: (id: DeploymentId) => void;
  readonly afterMessageSent?: () => void;
  readonly forgetMessageFiles?: (
    scope: LocalAttachmentDraftScope,
    uris: readonly (string | null)[],
  ) => void | Promise<void>;
  readonly notificationPreviews?: NotificationPreviews | null;
  readonly lifecycle?: ClientLifecycle;
  readonly accountOrigin: string | null;
  readonly portalOrigin?: string | null;
  /** The person's Cloud Computers; mock mode passes its own Account, a build its real one. */
  readonly cloudComputers?: CloudComputerAccount;
  readonly catalogFilePath: string;
  readonly quietSeenFilePath: string;
  readonly draftsFilePath: string;
  /** Removes a new-task draft's local attachment copies once the draft is gone. */
  readonly forgetDraftFiles?: Parameters<typeof createThreadDraftStore>[0]["forgetDraftFiles"];
  /** Where a file's private copy, saved with a draft or a message, is now. */
  readonly currentCopy?: (saved: string) => string;
  readonly usageNoticesFilePath: string;
  readonly fetch: HostFetch;
  /** Everything that reaches a Host: what to present, what to attach, what epoch. */
  readonly hostPort: MobileHostPortFactory;
  /**
   * This iPhone's own apps, which stop with the Deployment that holds them: on
   * signing out of it, removing it, an Account sign-out that takes it away,
   * or any catalog change that drops it.
   */
  readonly iphoneApps?: IphoneAppsOwner;
  readonly now?: () => Date;
  readonly oauthIdentity: NativeOAuthIdentity;
  readonly openAuthorization: (url: string, callback?: string) => Promise<void>;
  readonly openIntegrationAuthorization: (url: string, signal?: AbortSignal) => Promise<string>;
  readonly privateFiles: ListingPrivateFilesystem;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly records: SecureRecordStore;
  /**
   * Connections the catalog is given once, if it is empty. Mock mode's single
   * row arrives this way so it is seeded inside `initialize`, after protected
   * storage is ready, rather than racing it from the app root.
   */
  readonly seed?: readonly DeploymentConnectionInput[];
  readonly selectionFilePath: string;
  readonly signInHintFilePath?: string;
  readonly signedOutFilePath: string;
}

/**
 * Everything the phone knows about where work runs, assembled once.
 *
 * There is exactly one Host client, for the one Deployment the person is
 * looking at, and it is created and disposed here — switching Deployments
 * disposes the old one before the new one exists, so two Hosts are never
 * subscribed at the same time. The single exception is signing out of a
 * Deployment that is not the selected one, which opens a client for exactly one
 * command and closes it again; it opens no socket. No screen may construct a
 * client, open a socket, or read a credential: screens read this object's
 * snapshot and call its methods.
 *
 * Which route and which credential an attachment may use is not decided here
 * either. `HostAttachmentFence` is the one resolver every Opensteer client
 * shares, and its monotone generation is what every operation compares itself
 * against across an `await`: a value that still equals `fence.generation`
 * afterwards means the route did not move while the operation was in flight.
 */
export class MobileClient {
  readonly #backgroundSend: MobileClientOptions["backgroundSend"];
  activity = () => this.#connection?.activity?.();
  readonly portalOrigin: string | null;
  /** A build with an account service opens nothing until the phone is signed in to it. */
  readonly signInRequired: boolean;
  #pendingComputer: PendingComputer | null = null;
  #pendingGeneration = 0;
  #pendingAccount: string | null = null;
  /** Account sign-outs under way; a link waits for their outcome. */
  #accountSignOuts = 0;
  #directoryIds: readonly DeploymentId[] = [];

  readonly #notificationPreviews: NotificationPreviews | null;
  readonly #lifecycle: ClientLifecycle | undefined;
  readonly accountDirectory: AccountDeploymentDirectoryService;
  readonly cloudComputers: CloudComputerAccount;
  readonly catalog: DeploymentCatalogStore;
  readonly directoryRefresh: AccountDirectoryRefreshService<void>;
  readonly collapsedTaskGroups: ReturnType<typeof createCollapsedTaskGroups>;
  /** The quiet moves to Done this phone has shown, behind the sidebar's "+N". */
  readonly quietSeen: QuietSeen;
  /** Usage-limit notices dismissed on this phone, shared by every composer. */
  readonly usageNotices: UsageNoticeDismissals;
  /** Unsent message text, per Thread, kept where a killed app cannot lose it. */
  readonly drafts: ThreadDraftStore;
  readonly #messageStorage: MessageOutboxStorage;
  readonly oauth: NativeOAuthManager;
  readonly sessionExchange: HostSessionExchange;
  readonly sessions: PersonalSessionStore;

  // A wipe hides the old attachment immediately. Only a fresh, verified
  // attachment after the login operation settles (or its failure handler)
  // may lift the hide. Reconnecting the old route never does.
  readonly #changingLogins = new Set<string>();
  #route: MobileRoute | null = null;
  #cacheIdentityFailureAttempt: number | null = null;
  readonly #authStore: ProtectedAuthStore;
  readonly #fence: HostAttachmentFence;
  readonly #fetch: HostFetch;
  readonly #host: MobileHostPort;
  readonly #denials: ReturnType<typeof checkpointDenials> | undefined;
  readonly #desktopUpdates = new Map<DeploymentId, DesktopUpdates>();
  readonly #iphoneApps: IphoneAppsOwner | null;
  readonly #integrationAttempts: IntegrationAuthorizationAttempts;
  readonly #openIntegrationAuthorization: (url: string, signal?: AbortSignal) => Promise<string>;
  readonly #listeners = new Set<() => void>();
  /** Selection, reconciliation and sign-out, one at a time and in the order asked. */
  readonly #operations = new MutationQueue();
  readonly #seed: readonly DeploymentConnectionInput[];
  readonly #selectionFile: SelectionFile;
  readonly #signInHintFile: SignInHintFile;
  readonly #signedOutFile: SignedOutFile;
  /** The last automatic session-exchange answer for each selected route. */
  readonly #sessionFailures = new Map<string, HostSessionExchangeFailure>();
  /** Explicit sign-out suppresses silent Connect re-entry until a person clears it. */
  readonly #signedOut = new Set<string>();
  /**
   * Opensteers whose computer refused the sign-in this phone holds, or is another one than it was
   * made at. Until that computer says that nobody ended it, this phone signs in there only when the
   * person does (`askSignInStands`).
   */
  readonly #refused = new Set<string>();
  /** What a live verification of each Deployment's resolved route found. */
  readonly #verification = new Map<string, HostVerification>();
  readonly #detach: (() => void)[] = [];

  #accountSubject: string | null = null;
  /** Invalidates authorization work before queued credential cleanup can begin. */
  #authorizationEpoch = 0;
  readonly #integrationReturnControllers = new Map<
    AbortController,
    { readonly attemptId: string; readonly client: HostClient | null }
  >();
  #directoryGeneration = 0;
  /** Incremented after each completed Account directory sync. */
  #directoryReadRevision = 0;
  /**
   * Once a connection has come up, a stale `mainComputerAsleep` saved from an
   * earlier directory read must not be re-applied until a newer read completes.
   */
  #asleepClearedAtDirectoryRevision: {
    readonly deploymentId: DeploymentId;
    readonly revision: number;
  } | null = null;
  #directoryState: MobileDirectoryState = idleDirectoryState();
  #attachedDeploymentId: DeploymentId | null = null;
  /** Reuse the local startup selection when attachment begins outside the mutation queue. */
  #locallyActivatedAttempt: number | null = null;
  /** Pending first-attempt promise for the active `#connection`, if still settling. */
  #initialAttachment: {
    readonly attempt: number;
    readonly promise: Promise<AttachmentOutcome>;
    readonly signingIn?: DeploymentConnection["source"];
  } | null = null;
  #initialShell: PromiseWithResolvers<void> | undefined;
  /** The fence generation the open attachment was made against. */
  #attachmentGeneration = -1;
  #credentialRevision = 0;
  /**
   * Whether the attached Host refused this phone's credential. A credential
   * this device still holds is not a credential the Host still accepts — a
   * session revoked from a browser leaves the record on the phone untouched —
   * so the Host's own answer overrides the record when the row is drawn.
   */
  #attachmentRefused = false;
  /** What the open attachment is doing, in the word the row shows. */
  #attachmentState: DeploymentAttachment | null = null;
  /** Whether this attachment has ever been connected, which is what "again" means. */
  #attachmentConnected = false;
  /** Invalidates attachment work that crossed an await before a newer local choice. */
  #attachmentAttempt = 0;
  #disposed = false;
  #initialized = false;
  #initialization: Promise<void> | undefined;
  #publication: Promise<void> | undefined;
  #publishNeeded = false;
  #catalogGeneration = 1;
  #loadedCatalogGeneration = 0;
  #catalogLoaded = false;
  #accountGeneration = 1;
  #loadedAccountGeneration = 0;
  #credentialsGeneration = 1;
  #loadedCredentialsGeneration = 0;
  readonly #credentialsHeld = new Map<DeploymentId, boolean | null>();
  #selectionFileLoaded = false;
  #selectionReady = false;
  /** `undefined` is the one-time, first-launch auto-selection opportunity. */
  #selectionPreference: DeploymentId | null | undefined;
  #hostClient: HostClient | null = null;
  #connection: ConnectionController | null = null;
  get lifecycle(): ClientLifecycle | undefined {
    return this.#lifecycle;
  }
  #hostClientDetach: (() => void) | null = null;
  #storageFailure: Error | null = null;
  #signInHint: AccountSignInProvider | null = null;
  #signInHintUpdated = false;
  #accountSignIn: MobileClientState["accountSignIn"] = null;
  #accountSignInAttempt = 0;
  #state: MobileClientState = {
    pendingComputer: null,
    account: signedOutAccountState(),
    accountSignIn: null,
    catalog: emptyDeploymentCatalog(),
    directory: idleDirectoryState(),
    rows: [],
    selection: detachedSelection("loading"),
    signInHint: null,
    storageFailure: null,
  };

  readonly #browsingChoiceStorage: BrowserPreferencesStorage | undefined;
  readonly #clearPhoneBrowser: MobileClientOptions["clearPhoneBrowser"];
  readonly #afterMessageSent: MobileClientOptions["afterMessageSent"];
  readonly #forgetMessageFiles: MobileClientOptions["forgetMessageFiles"];
  constructor(options: MobileClientOptions) {
    this.#browsingChoiceStorage = options.browsingChoiceStorage;
    this.#clearPhoneBrowser = options.clearPhoneBrowser;
    this.#afterMessageSent = options.afterMessageSent;
    this.#forgetMessageFiles = options.forgetMessageFiles;
    this.portalOrigin = options.portalOrigin ?? null;
    this.signInRequired = options.accountOrigin !== null;
    this.#notificationPreviews = options.notificationPreviews ?? null;
    this.#backgroundSend = options.backgroundSend;
    this.#lifecycle = options.lifecycle;
    this.#seed = options.seed ?? [];
    this.#iphoneApps = options.iphoneApps ?? null;
    const detachRemoved = this.#iphoneApps?.onRemoved((id) => void this.markRemoved(id));
    if (detachRemoved !== undefined) this.#detach.push(detachRemoved);
    this.#openIntegrationAuthorization = options.openIntegrationAuthorization;
    this.#integrationAttempts = new IntegrationAuthorizationAttempts({
      now: () => (options.now?.() ?? new Date()).getTime(),
      store: {
        read: async () => {
          const stored = await options.records.read("integration-authorization-attempts");
          if (stored === null) return null;
          try {
            return JSON.parse(stored) as unknown;
          } catch {
            return null;
          }
        },
        write: async (entries) => {
          if (entries.length === 0)
            await options.records.remove("integration-authorization-attempts");
          else
            await options.records.write(
              "integration-authorization-attempts",
              JSON.stringify(entries),
            );
        },
      },
    });
    const outboxDirectory = `${options.draftsFilePath.slice(0, options.draftsFilePath.lastIndexOf("/"))}/message-outbox`;
    this.#messageStorage = createMessageOutboxStorage(
      {
        read: async (key) => {
          const bytes = await options.privateFiles.readFile(
            `${outboxDirectory}/${key}.json`,
            20 * 1024 * 1024,
          );
          return bytes === null ? null : new TextDecoder().decode(bytes);
        },
        write: async (key, value) => {
          await options.privateFiles.ensureDirectory(outboxDirectory);
          await options.privateFiles.writeFileAtomic(`${outboxDirectory}/${key}.json`, value);
        },
        remove: async (key) => {
          await options.privateFiles.removeFile(`${outboxDirectory}/${key}.json`);
        },
        keys: async () =>
          (await options.privateFiles.listFiles(outboxDirectory)).flatMap((name) =>
            name.endsWith(".json") ? [name.slice(0, -".json".length)] : [],
          ),
      },
      options.currentCopy,
    );
    this.drafts = createThreadDraftStore({
      filePath: options.draftsFilePath,
      ...(options.forgetDraftFiles ? { forgetDraftFiles: options.forgetDraftFiles } : {}),
      ...(options.currentCopy ? { currentCopy: options.currentCopy } : {}),
      now: options.now ?? (() => new Date()),
      privateFiles: options.privateFiles,
    });
    if (options.lifecycle) {
      let flushing = false;
      const flush = () => {
        // Mobile reports background and freeze together.
        if (flushing) return;
        flushing = true;
        queueMicrotask(() => {
          flushing = false;
        });
        void this.drafts.flush().catch(noop);
        const host = this.#hostClient;
        if (host && "flushSavedState" in host && typeof host.flushSavedState === "function")
          host.flushSavedState();
        flushQuietNow();
      };
      this.#detach.push(options.lifecycle.onBackground(flush));
      if (options.lifecycle.onFreeze) this.#detach.push(options.lifecycle.onFreeze(flush));
      if (options.lifecycle.onInactive) this.#detach.push(options.lifecycle.onInactive(flush));
    }
    this.#authStore = createSecureAuthStore(options.records, (error) =>
      this.#recordLoginIdFailure(error),
    );
    this.sessions = createPersonalSessionStore(options.records, {
      beforeChange: async (id) => {
        await Promise.all([this.#clearPrivateState(id), this.#notificationPreviews?.clear(id)]);
      },
      willChange: (id, nextLoginId) => {
        this.#credentialsGeneration += 1;
        if (
          id !== this.#attachedDeploymentId ||
          (nextLoginId && nextLoginId === this.#route?.loginId)
        )
          return;
        this.#credentialRevision++;
        if (this.#hostClient) this.#connection?.invalidateScope();
      },
      changed: (session) => {
        this.#credentialsGeneration += 1;
        if (
          this.#hostClient !== null &&
          session.deploymentId === this.#attachedDeploymentId &&
          session.viewLoginId !== this.#route?.loginId
        ) {
          void this.#replaceCredentialAttachment(session.deploymentId);
        }
      },
    });
    this.collapsedTaskGroups = createCollapsedTaskGroups(
      options.privateFiles,
      `${options.selectionFilePath}.collapsed-task-groups.json`,
    );
    this.quietSeen = createQuietSeen({
      filePath: options.quietSeenFilePath,
      privateFiles: options.privateFiles,
    });
    this.usageNotices = createUsageNoticeDismissals(
      createUsageNoticesFile({
        filePath: options.usageNoticesFilePath,
        privateFiles: options.privateFiles,
      }),
    );
    this.#selectionFile = createSelectionFile({
      filePath: options.selectionFilePath,
      privateFiles: options.privateFiles,
    });
    this.#signInHintFile = createSignInHintFile({
      filePath: options.signInHintFilePath ?? `${options.selectionFilePath}.sign-in-hint.json`,
      privateFiles: options.privateFiles,
    });
    this.#signedOutFile = createSignedOutFile({
      filePath: options.signedOutFilePath,
      privateFiles: options.privateFiles,
    });
    this.catalog = new DeploymentCatalogStore({
      filePath: options.catalogFilePath,
      privateFiles: options.privateFiles,
    });
    const accountSessions = new AccountBrokeredHostSessions({
      catalog: this.catalog,
      authorization: (id) => this.sessions.authorization(id, options.now?.() ?? new Date()),
      fetch: async (id, input, init) => {
        // Account cleanup sends its own PersonalRemote header, outside the selected client.
        const connection = this.#requireConnection(
          DeploymentIdSchema.parse(id),
          await this.catalog.load(),
        );
        const resolved = resolveConnection(connection, null, { authorization: null });
        if (resolved.origin !== new URL(input instanceof Request ? input.url : input).origin)
          throw new HostTransportError("deployment-changed");
        const agreement = await this.#host.verifyEpoch(
          resolved,
          connection,
          init?.signal ? { signal: init.signal } : undefined,
        );
        if (typeof agreement === "string") throw new CapabilityVerificationError(agreement);
        init?.signal?.throwIfAborted();
        return options.fetch(input, init);
      },
      clearDeploymentSession: async (deploymentId) => {
        await this.sessions.clear(DeploymentIdSchema.parse(deploymentId));
        this.#credentialsGeneration += 1;
      },
    });
    this.oauth = new NativeOAuthManager({
      // Previews end with the login itself (sign-out, removal, a replaced session),
      // not when a sign-in flow starts: a cancelled flow keeps the live login.
      beforeAccountIdentityChange: (next) => this.#leaveAccountIphoneApps(next),
      // A sign-in, sign-out or expiry detaches the account's Opensteers here, before the account
      // changes.
      beforeAccountChange: () => this.#clearAccountPrivateState(),
      beforeHostChange: (connection) =>
        this.#clearPrivateState(connection.authority.document.deploymentId),
      accountOrigin: options.accountOrigin,
      accountSessions,
      catalog: this.catalog,
      fetch: (input, init) => options.fetch(input, init),
      oauth: options.oauthIdentity,
      openExternal: options.openAuthorization,
      randomBytes: options.randomBytes,
      store: this.#authStore,
    });
    this.accountDirectory = new AccountDeploymentDirectoryService({
      wakesHome: process.env.EXPO_PUBLIC_OPENSTEER_HOME_WAKE === "1",
      accountOrigin: options.accountOrigin,
      authorization: this.oauth,
      catalog: this.catalog,
      fetch: (input, init) => options.fetch(input, init),
    });
    this.cloudComputers =
      options.cloudComputers ??
      new AccountCloudComputerClient({
        transport: options.accountOrigin ? this.accountDirectory : null,
      });
    this.sessionExchange = new HostSessionExchange({
      account: this.accountDirectory,
      application: options.oauthIdentity.application,
      fetch: (_deploymentId, input, init) => options.fetch(input, init),
    });
    this.directoryRefresh = new AccountDirectoryRefreshService<void>({
      eligible: async () =>
        this.accountDirectory.accountOrigin !== null &&
        (await this.oauth.state()).account.status === "signed-in",
    });
    this.#fetch = (input, init) => options.fetch(input, init);
    this.#host = options.hostPort({
      oauth: this.oauth,
      sessions: this.sessions,
      // The account's list names the computer Opensteer moved to; the catalog follows it.
      onMoved: () => void this.directoryRefresh.request("host-moved").catch(() => undefined),
    });
    if (this.#host.clearPersonalStreamCache) {
      this.#denials = checkpointDenials(options.privateFiles, this.#host.clearPersonalStreamCache);
    }
    this.#fence = new HostAttachmentFence({
      catalog: this.catalog,
      // Resolve identity and routing before credential refresh can contact a
      // Host. Credentials are requested only after live verification below.
      // A phone never runs the Personal Host it is talking to: the owner arm
      // belongs to the computer at the keyboard.
      localRuntime: { current: async () => null },
    });
    this.#detach.push(
      // The fence decides when a route stopped being the route. Anything held
      // against the old one is released here, before any observer can be handed
      // a request bound to an address that is gone.
      this.#fence.onInvalidated(() => {
        if (!this.#hostClient) return;
        this.#disposeHostClient();
        void this.#reconcileAttachment();
      }),
      this.catalog.subscribe(() => {
        this.#catalogGeneration += 1;
        this.#credentialsGeneration += 1;
        // Every revision is a chance that the place this phone is talking to
        // moved: a rotated Connect route, a Deployment removed, an Account
        // sign-out taking its rows with it.
        void this.#reconcileAttachment();
      }),
      this.oauth.subscribe((state) => {
        this.#accountGeneration += 1;
        this.#credentialsGeneration += 1;
        const identity = this.oauth.accountIdentity();
        const key = identity === null ? null : `${identity.issuer}/${identity.subject}`;
        if (this.#pendingAccount !== null && this.#pendingAccount !== key)
          this.cancelOpenComputer();
        const id = this.#attachedDeploymentId;
        if (
          id !== null &&
          state.account.status === "signed-in" &&
          this.#changingLogins.has(id) &&
          this.#state.catalog.deployments.some(
            ({ authority, source }) =>
              authority.document.deploymentId === id && source.kind === "account",
          )
        ) {
          void this.#replaceCredentialAttachment(id);
        }
        void this.#republish();
        if (
          this.#selectionReady &&
          this.#pendingComputer?.status === "needs-sign-in" &&
          state.account.status === "signed-in"
        ) {
          void this.retryOpenComputer();
        }
      }),
      this.oauth.subscribeHostCredentials((state) => {
        this.#credentialsGeneration += 1;
        void this.#hostCredentialChanged(state);
      }),
      this.directoryRefresh.attach(async () => {
        await this.#syncDirectory();
      }),
    );
    if (this.#lifecycle) {
      let lastNetwork = this.#lifecycle.getSnapshot().network;
      this.#detach.push(
        this.#lifecycle.onNetworkChange((network, path) => {
          const previous = lastNetwork;
          lastNetwork = network;
          if (network === "offline" || !this.#initialized || this.#disposed) return;
          const regained = previous === "offline" || path === "changed" || path === "reachable";
          if (!regained) return;
          const needsDirectory =
            this.#directoryState.status !== "ready" ||
            (this.#attachedDeploymentId !== null &&
              this.#connection?.getSnapshot().phase !== "ready");
          if (needsDirectory) {
            const restored =
              process.env.EXPO_PUBLIC_OPENSTEER_HOME_WAKE === "1" &&
              network === "online" &&
              (previous !== "online" || path === "reachable");
            void this.directoryRefresh
              .request(restored ? "network-restored" : "network-online")
              .catch(noop);
          }
        }),
      );
    }
  }

  getSnapshot = (): MobileClientState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  openComputer(deploymentId: DeploymentId | string, signInProvider?: AccountSignInProvider): void {
    const id = DeploymentIdSchema.parse(deploymentId);
    const parsedHint = AccountSignInProviderSchema.safeParse(signInProvider);
    // The hint belongs to this link: a link without one replaces an earlier link's.
    this.#setSignInHint(parsedHint.success ? parsedHint.data : null);
    this.#pendingGeneration += 1;
    this.#pendingAccount = null;
    this.#pendingComputer = {
      deploymentId: id,
      status: "needs-sign-in",
    };
    this.#publishPending();
    if (this.#selectionReady) void this.retryOpenComputer();
  }

  cancelOpenComputer(): void {
    this.#setSignInHint(null);
    this.#dropPendingComputer();
  }

  /** Keeps the link through an account sign-out, ending whatever it looked up under that account. */
  #holdOpenComputer(): void {
    this.#pendingGeneration += 1;
    this.#pendingAccount = null;
  }

  #dropPendingComputer(): void {
    this.#pendingGeneration += 1;
    this.#pendingAccount = null;
    this.#pendingComputer = null;
    this.#publishPending();
  }

  /**
   * The provider a Mac's link hinted lasts as long as that link: until it is replaced,
   * cancelled, or opened, or an account sign-out ends it. It is kept across a relaunch meanwhile.
   */
  #setSignInHint(hint: AccountSignInProvider | null): void {
    if (this.#signInHintUpdated && this.#signInHint === hint) return;
    this.#signInHint = hint;
    this.#signInHintUpdated = true;
    void this.#signInHintFile.write(hint).catch(noop);
  }

  #publishPending(): void {
    if (
      this.#state.pendingComputer === this.#pendingComputer &&
      this.#state.signInHint === this.#signInHint
    )
      return;
    this.#state = {
      ...this.#state,
      pendingComputer: this.#pendingComputer,
      signInHint: this.#signInHint,
    };
    for (const listener of this.#listeners) listener();
  }

  async retryOpenComputer(): Promise<void> {
    const pending = this.#pendingComputer;
    if (pending === null || this.#disposed) return;
    if (this.#accountSignOuts > 0) {
      // The account is signing out: the link waits for that outcome, never looked up under it.
      this.#pendingGeneration += 1;
      this.#pendingAccount = null;
      if (pending.status !== "finding") {
        this.#pendingComputer = { ...pending, status: "finding" };
        this.#publishPending();
      }
      return;
    }
    const generation = ++this.#pendingGeneration;
    const epoch = this.#authorizationEpoch;
    const identity = this.oauth.accountIdentity();
    this.#pendingAccount = identity === null ? null : `${identity.issuer}/${identity.subject}`;
    const selection = this.#attachedDeploymentId;
    // The link, the Account and the authorization it was resolved under.
    const sameIntent = (): boolean =>
      !this.#disposed &&
      generation === this.#pendingGeneration &&
      epoch === this.#authorizationEpoch &&
      identity?.issuer === this.oauth.accountIdentity()?.issuer &&
      identity?.subject === this.oauth.accountIdentity()?.subject;
    const current = (): boolean => sameIntent() && this.#attachedDeploymentId === selection;
    // A selection that lands mid-lookup was started before this link, so the
    // link starts over from it instead of waiting on a lookup nobody will finish.
    const restart = (): Promise<void> | undefined =>
      sameIntent() ? this.retryOpenComputer() : undefined;
    const status = (value: PendingComputer["status"]): void => {
      if (!sameIntent()) return;
      this.#pendingComputer = { ...pending, status: value };
      this.#publishPending();
    };
    if (identity === null) {
      status("needs-sign-in");
      return;
    }
    status("finding");
    try {
      await this.directoryRefresh.refreshNow("renderer");
      if (!current()) return await restart();
      const catalog = await this.catalog.load();
      if (!current()) return await restart();
      if (this.#directoryState.status !== "ready") {
        status("error");
        return;
      }
      const unavailable = this.#directoryState.unavailable.find(
        (entry) => entry.deploymentId === pending.deploymentId,
      );
      if (unavailable) {
        status(unavailable.reason === "host-unavailable" ? "offline" : "error");
        return;
      }
      const entry = catalog.deployments.find(
        (connection) =>
          connection.authority.document.deploymentId === pending.deploymentId &&
          connection.source.kind === "account" &&
          connection.source.issuer === identity.issuer &&
          connection.source.subject === identity.subject,
      );
      if (!entry || !this.#directoryIds.includes(pending.deploymentId)) {
        status(
          this.#directoryIds.length === 0 && this.#directoryState.unavailable.length === 0
            ? "empty-account"
            : "not-listed",
        );
        return;
      }
      if (entry.reachability === "routed" && entry.personalAccessRoute === null) {
        status("offline");
        return;
      }
      let moved = false;
      await this.#operations.run(async () => {
        if (!current()) {
          moved = true;
          return;
        }
        const attempt = await this.#selectLocallyNow(pending.deploymentId, false, current);
        if (!sameIntent()) return;
        if (this.#attachedDeploymentId !== pending.deploymentId) {
          moved = true;
          return;
        }
        this.#pendingComputer = null;
        this.#pendingAccount = null;
        this.#setSignInHint(null);
        this.#publishPending();
        if (attempt !== null) void this.#attachSelection(pending.deploymentId, attempt).catch(noop);
      });
      if (moved) await restart();
    } catch {
      status("error");
    }
  }

  /** Loads what is on the device and attaches to the Deployment last used. */
  initialize(): Promise<void> {
    return (this.#initialization ??= this.#initialize().catch((error: unknown) => {
      this.#initialization = undefined;
      throw error;
    }));
  }

  /** Give Home one short chance to show local tasks without waiting for a network response. */
  async waitForInitialShell(): Promise<void> {
    if (!this.#initialShell) return;
    const { promise, resolve } = this.#initialShell;
    const timer = setTimeout(resolve, 150);
    try {
      await promise;
    } finally {
      clearTimeout(timer);
    }
  }

  async #initialize(): Promise<void> {
    const [, remembered, rememberedHint, signedOut, , catalog] = await Promise.all([
      this.drafts.load(),
      this.#selectionFile.read(),
      this.#signInHintFile.read(),
      this.#signedOutFile.read(),
      this.oauth.initialize(),
      this.catalog.load(),
    ]);
    if (!this.#signInHintUpdated && rememberedHint !== null) {
      this.#signInHint = rememberedHint;
    }
    for (const deploymentId of signedOut) this.#signedOut.add(deploymentId);
    // Another owner's Opensteer an older catalog kept goes with its login on this phone.
    for (const deploymentId of this.catalog.memberDeploymentIdsLeftOut())
      await this.sessions.clear(deploymentId);
    // Removed while the app was not running: its login and what it saved go before anything opens.
    const removed = this.#iphoneApps?.removedDeploymentId?.();
    if (removed) await this.markRemoved(removed);
    this.#selectionPreference = remembered;
    this.#selectionFileLoaded = true;
    if (this.#seed.length > 0 && catalog.deployments.length === 0) {
      for (const connection of this.#seed) await this.catalog.upsertAndSelect(connection);
    }
    await this.oauth.reconcileCatalog();
    // Signed out, nothing saved opens: signing in is how this phone reaches an Opensteer.
    const signedIn = !this.signInRequired || this.oauth.accountIdentity() !== null;
    if (signedIn && remembered !== null && remembered !== undefined) {
      // A Deployment this phone no longer holds is an ordinary thing to have
      // remembered — it was removed here, or dropped from the Account — and
      // forgetting it is the answer, not refusing to start.
      const listed = (await this.catalog.load()).deployments.some(
        (connection) => connection.authority.document.deploymentId === remembered,
      );
      if (listed) {
        await this.#operations.run(() => this.#activateSelectionLocally(remembered, false));
      } else {
        await this.deselect();
      }
    }
    if (signedIn && this.#attachedDeploymentId === null && this.#pendingComputer === null) {
      await this.#operations.run(async () => {
        if (this.#attachedDeploymentId !== null || this.#pendingComputer !== null) return;
        const catalog = await this.catalog.load();
        const personal = catalog.deployments;
        if (personal.length === 1) {
          await this.#activateSelectionLocally(
            personal[0]!.authority.document.deploymentId,
            true,
            () => this.#pendingComputer === null,
          );
        } else if (remembered === undefined && personal.length > 1) {
          await this.#selectionFile.write(null);
          this.#selectionPreference = null;
        }
      });
    }
    this.#initialized = true;
    this.#selectionReady = true;
    await this.#republish();
    const selected = this.#attachedDeploymentId;
    if (selected !== null) {
      const shell = (this.#initialShell = Promise.withResolvers<void>());
      void this.#startSelection(selected, false).catch(() => shell.resolve());
    }
    // Startup waits only for local hydration. An Account directory or Host that
    // is offline is represented in the snapshot; it never holds the splash.
    void this.directoryRefresh.request("account-state");
    if (this.#pendingComputer !== null) void this.retryOpenComputer();
  }

  /**
   * Attaches to one Deployment. The previous client is disposed first, so the
   * old Host's sockets are closed before the new one's are opened.
   */
  async select(deploymentId: DeploymentId | string): Promise<void> {
    const id = DeploymentIdSchema.parse(deploymentId);
    this.cancelOpenComputer();
    await this.#startSelection(id, false);
  }

  /** Opens a computer and retries its Account-grant exchange after an explicit tap. */
  async openDeployment(deploymentId: DeploymentId | string): Promise<void> {
    const id = DeploymentIdSchema.parse(deploymentId);
    this.cancelOpenComputer();
    this.#requireConnection(id, await this.catalog.load());
    const row = this.#state.rows.find((candidate) => candidate.deploymentId === id);
    const force =
      this.#refused.has(id) ||
      this.#attachedDeploymentId !== id ||
      row === undefined ||
      (row.status !== "connected" && row.status !== "connecting" && row.status !== "reconnecting");
    const outcome = await this.#startSelection(id, force, {
      establishPersonal: row?.signIn === "account-grant" || this.#refused.has(id),
    });
    if (outcome.kind === "session-failed") throw outcome.error;
  }

  /** Re-resolves and rebuilds the selected attachment after an explicit retry. */
  async retrySelection(): Promise<void> {
    const selection = await this.#operations.run(async () => {
      const id = this.#attachedDeploymentId;
      if (id === null) return null;
      const attempt = await this.#selectLocallyNow(id, true);
      return attempt === null ? null : { attempt, id };
    });
    if (selection !== null) await this.#attachSelection(selection.id, selection.attempt);
  }

  /** Returns to the list, releasing the attachment. */
  deselect(): Promise<void> {
    return this.#operations.run(() => this.#deselectNow());
  }

  /**
   * Signs this phone in to one Deployment, by whichever door that Deployment
   * has, and attaches once the credential is held.
   *
   * A Home at its own address runs its own authorization server: signing in
   * hands the person to the system browser and the credential arrives through
   * the registered callback. A Personal computer reached over Opensteer Connect
   * needs nobody at the keyboard: the Account signs a grant for this route and
   * the Host exchanges it for the session this phone keeps. A Personal computer
   * on its own private route needs a pairing code only the operator can carry,
   * which is a different door and not this one.
   */
  async signIn(deploymentId: DeploymentId | string): Promise<void> {
    const id = DeploymentIdSchema.parse(deploymentId);
    const connection = this.#requireConnection(id, await this.catalog.load());
    if (usesHostNativeOAuth(connection)) {
      await this.#operations.run(() => this.#clearSignOutSuppressionNow(id));
      this.#sessionFailures.delete(id);
      await this.oauth.signInHome(connection);
      return;
    }
    const verification = this.#verification.get(id);
    if (verification !== undefined) throw new Error(verificationFailureDetail(verification));
    this.#sessionFailures.delete(id);
    const resolved = resolveConnection(connection, null, { authorization: null });
    if (resolved.access !== "connect" || !this.sessionExchange.supports(resolved)) {
      throw new Error("This Opensteer has no address this phone can sign in to.");
    }
    const outcome = await this.#startSelection(id, true, { establishPersonal: true });
    if (outcome.kind === "session-failed") throw outcome.error;
  }

  /**
   * Signs this phone out of one Deployment, keeping the Deployment itself.
   *
   * The credential is ended where it lives before it is dropped here: a
   * Personal Deployment's header-delivered session is its own session on that
   * Host and is revoked through the Host's own command. The row comes back
   * saying "Needs sign-in", which is the true state — not "Unavailable", and
   * not a Deployment this phone has forgotten.
   *
   * A revocation that did not happen is not a sign-out. If the Host refuses or
   * cannot be reached the credential stays exactly where it was and the failure
   * is the caller's to show: dropping the record anyway would leave a
   * credential this phone can no longer revoke and that Host still honours.
   */
  async signOut(
    deploymentId: DeploymentId | string,
    review?: MessageOutboxReview | null,
  ): Promise<void> {
    const id = DeploymentIdSchema.parse(deploymentId);
    this.#authorizationEpoch += 1;
    this.cancelOpenComputer();
    await this.#endLogin(
      id,
      () => this.#stopIphoneApps(id),
      async ({ stopped }) => {
        const leave = await this.#tellHostIphoneStopped(stopped);
        await this.#signOutNow(id, {
          review,
          revoke: leave === "removed" || stopped?.sessionBound !== true,
          removed: leave === "removed",
        });
      },
    );
  }

  /**
   * The Host removed this phone from a Deployment. Its session there is
   * already gone with the device. Clear the local session, cached tasks,
   * transcripts and preview keys. Only Set up again may sign this phone back in.
   */
  markRemoved(deploymentId: DeploymentId | string): Promise<void> {
    const id = DeploymentIdSchema.parse(deploymentId);
    this.#authorizationEpoch += 1;
    this.#markSignedOut(id);
    const previewCleanup = this.#notificationPreviews?.clear(id);
    const invalidation = this.#clearPrivateState(id);
    return this.#operations.run(async () => {
      await previewCleanup;
      await invalidation;
      const { deployments } = await this.catalog.load();
      if (!deployments.some(({ authority }) => authority.document.deploymentId === id)) {
        await this.#signedOutFile.write(this.#signedOutIds());
        return;
      }
      await this.#signOutNow(id, { revoke: false, removed: true, waitForRevoke: false }).catch(() =>
        this.#republish(),
      );
    });
  }

  /** The pull-to-refresh action: project the Account directory again. */
  async refreshDirectory(): Promise<void> {
    await this.directoryRefresh.refreshNow("renderer");
  }

  /**
   * The app came back to the foreground. A Deployment created on the web or on
   * another device only reaches this phone through a directory sync, and the
   * refresh service's own cooldown is what keeps this from becoming a fetch per
   * app switch.
   */
  async foregrounded(): Promise<void> {
    this.#connection?.wake();
    void this.#notificationPreviews?.reconcile().catch(noop);
    await Promise.all([this.#denials?.retry(), this.directoryRefresh.request("app-focus")]);
  }

  /**
   * A plugin sign-in from this phone: the system's authorization sheet opens the
   * Host's launch address and hands the fixed app return straight back, whose
   * proof goes to the Host before the sign-in reads how it ended. Closing that
   * sheet ends the sign-in; leaving the screen that started it does not.
   */
  pluginSignInSurface(): PluginSignInSurface {
    return {
      surface: "native",
      open: () => {
        const deploymentId = this.#attachedDeploymentId;
        const client = this.#hostClient;
        const origin = this.#route?.selected?.resolved.origin ?? null;
        const epoch = this.#authorizationEpoch;
        const userId = client?.getSnapshot().user?.id;
        return {
          route: async () => ({ finish: "app", returnPath: "/" }),
          launch: async (started) => {
            if (deploymentId === null || client === null || origin === null)
              throw new Error("Reconnect to this computer before signing in.");
            if (
              this.#authorizationEpoch !== epoch ||
              this.#hostClient !== client ||
              this.#attachedDeploymentId !== deploymentId
            )
              throw new Error("The selected computer changed during sign-in.");
            const attempt = {
              deploymentId,
              attemptId: started.attemptId,
              expiresAt: started.expiresAt,
              ...(userId ? { userId } : {}),
            };
            await this.#integrationAttempts.register(attempt);
            let callback: string;
            try {
              callback = await this.#openIntegrationAuthorization(
                authorizationLaunchUrl(origin, started),
              );
            } catch (error) {
              await this.#integrationAttempts.forget(attempt);
              if (error instanceof IntegrationAuthorizationCancelledError)
                throw new PluginSignInDismissed();
              throw error;
            }
            const returned = parseNativeIntegrationAuthorizationCallback(callback);
            if (
              returned === null ||
              returned.deploymentId !== deploymentId ||
              returned.attemptId !== started.attemptId
            )
              throw new Error("The sign-in browser returned a different sign-in.");
            // The sign-in reads the Host's answer, so a lost delivery here only means it waits.
            await this.#deliverIntegrationAuthorizationReturn(returned).catch(noop);
          },
          abandon: () => {},
        };
      },
    };
  }

  /** Check local authority before a callback can select a Deployment or contact a Host. */
  async handleIntegrationAuthorizationCallback(rawUrl: string): Promise<PluginOAuthStatus | null> {
    const callback = parseNativeIntegrationAuthorizationCallback(rawUrl);
    if (callback === null) return null;
    return this.#deliverIntegrationAuthorizationReturn(callback).catch((error: unknown) => {
      if (error instanceof IntegrationAuthorizationCancelledByPerson) return null;
      throw error;
    });
  }

  #deliverIntegrationAuthorizationReturn(
    callback: NativeIntegrationAuthorizationCallback,
    signal?: AbortSignal,
  ): Promise<PluginOAuthStatus | null> {
    const epoch = this.#authorizationEpoch;
    const attemptId = callback.attemptId;
    return this.#integrationAttempts.deliver<PluginOAuthStatus>(callback, async (entry) => {
      let client: HostClient | null = null;
      let selecting = true;
      const controller = new AbortController();
      const abort = () => controller.abort(new IntegrationAuthorizationCancelledError());
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      this.#integrationReturnControllers.set(controller, { attemptId, client: null });
      const assertAttached = () => {
        if (controller.signal.reason instanceof IntegrationAuthorizationCancelledByPerson)
          throw controller.signal.reason;
        if (controller.signal.aborted || epoch !== this.#authorizationEpoch)
          throw new IntegrationAuthorizationCancelledError();
        if (
          !selecting &&
          ((client !== null && client !== this.#hostClient) ||
            this.#attachedDeploymentId !== callback.deploymentId)
        )
          throw new Error("Reconnect to that deployment to finish integration authorization.");
      };
      const remaining = () => Math.max(0, Date.parse(entry.expiresAt) - Date.now());
      try {
        // A cancel can land between admission and this line, before anything could abort.
        if (this.#integrationAttempts.find(entry) === null)
          throw new IntegrationAuthorizationCancelledByPerson();
        const catalog = await this.catalog.load();
        if (
          !catalog.deployments.some(
            ({ authority }) => authority.document.deploymentId === callback.deploymentId,
          )
        ) {
          throw new Error("That integration attempt belongs to an unknown deployment.");
        }
        assertAttached();
        const assertOwner = () => {
          assertAttached();
          const user = client?.getSnapshot().user;
          if (user && entry.userId !== undefined && entry.userId !== user.id)
            throw new Error("That sign-in belongs to a different user.");
        };
        const command =
          callback.returnProof === null
            ? null
            : {
                type: "plugin.authorization.return" as const,
                attemptId: callback.attemptId,
                returnProof: callback.returnProof,
                idempotencyKey: `plugin-auth-return:${callback.attemptId}`,
              };
        let backoff = 1_000;
        while (true) {
          assertOwner();
          if (remaining() === 0)
            return {
              attemptId: callback.attemptId,
              connection: "",
              account: null,
              status: "expired",
              failureCode: null,
              expiresAt: entry.expiresAt,
            };
          let status;
          try {
            if (client === null) {
              if (
                this.#hostClient === null ||
                this.#attachedDeploymentId !== callback.deploymentId
              ) {
                this.cancelOpenComputer();
                try {
                  const outcome = await withTimeout(
                    this.#startSelection(callback.deploymentId, true),
                    Math.min(20_000, remaining()),
                    {
                      signal: controller.signal,
                      timeoutError: () => new HostTransportError("timed-out"),
                    },
                  );
                  if (outcome.kind === "session-failed") throw outcome.error;
                  if (outcome.kind === "verification-failed")
                    throw new ClientOperationError(
                      verificationFailureDetail(outcome.verification),
                      "blocked",
                    );
                } finally {
                  selecting = false;
                }
              } else selecting = false;
              assertAttached();
              if (!this.#route?.evidence || !this.#hostClient)
                throw new HostTransportError("unreachable");
              client = this.#hostClient;
              this.#integrationReturnControllers.set(controller, { attemptId, client });
            }
            if (client.getSnapshot().user === null) {
              await withTimeout(client.load(), Math.min(20_000, remaining()), {
                signal: controller.signal,
                timeoutError: () => new HostTransportError("timed-out"),
              });
            }
            assertOwner();
            if (client.getSnapshot().user === null) throw new HostTransportError("timed-out");
            if (command === null) break;
            status = await dispatchWithin(
              client,
              command,
              Math.min(20_000, remaining()),
              controller.signal,
            );
          } catch (error) {
            assertOwner();
            if (
              (error instanceof ClientOperationError && error.classification === "blocked") ||
              isHostRefusal(error)
            ) {
              await this.#integrationAttempts.forget(entry);
              throw error;
            }
            // Retain the proof across selection, bootstrap and transport failures.
            const wait = Math.min(backoff, remaining());
            if (client === null || client.getSnapshot().user === null) {
              const deadline = new Error("Retry integration authentication.");
              let detach = () => {};
              try {
                await withTimeout(
                  new Promise<void>((resolve) => {
                    const ready = () => {
                      if (
                        epoch !== this.#authorizationEpoch ||
                        this.#attachedDeploymentId !== callback.deploymentId ||
                        (client === null
                          ? !!this.#route?.evidence
                          : client.getSnapshot().user !== null)
                      )
                        resolve();
                    };
                    if (client === null) detach = this.subscribe(ready);
                    else {
                      const releaseHost = client.subscribe(ready),
                        releaseConnection = client.connection.subscribe(ready);
                      detach = () => {
                        releaseHost();
                        releaseConnection();
                      };
                    }
                    ready();
                  }),
                  wait,
                  { signal: controller.signal, timeoutError: () => deadline },
                ).catch((reason: unknown) => {
                  if (reason !== deadline) throw reason;
                });
              } finally {
                detach();
              }
            } else await delay(wait, controller.signal);
            backoff = Math.min(backoff * 2, 30_000);
            continue;
          }
          assertOwner();
          if (status.type !== command.type) throw new Error("Sign-in command mismatch.");
          const { type: _type, ...returned } = status;
          // Wakes a plugin sign-in waiting on this attempt with the Host's answer.
          authorizationStatusReturned(client, callback.attemptId, returned);
          if (authorizationTerminalStatuses.has(status.status)) return returned;
          break;
        }
        return await waitForPluginAuthorization({
          attemptId: callback.attemptId,
          client,
          expiresAt: entry.expiresAt,
          signal: controller.signal,
        });
      } finally {
        signal?.removeEventListener("abort", abort);
        this.#integrationReturnControllers.delete(controller);
      }
    });
  }

  /**
   * Adds the attached computer to this phone's Account, signing in first when
   * needed. With `activating`, finishes the link the computer already holds:
   * a fresh link would be refused.
   */
  async linkSelectedPersonalAccount(
    options: { readonly activating?: boolean } = {},
  ): Promise<void> {
    const hostClient = this.#hostClient;
    const deploymentId = this.#attachedDeploymentId;
    if (!hostClient || !deploymentId) throw new Error("Connect to the computer first.");
    const host = await import("@opensteer/client/host");
    if (options.activating) {
      await host.resumePersonalHostAccountLink(hostClient);
      return;
    }
    const connection = this.#requireConnection(deploymentId);
    if ((await this.oauth.state()).account.status !== "signed-in") await this.signInAccount();
    await host.linkPersonalHostAccount(
      hostClient,
      this.accountDirectory,
      connection.authority,
      hostClient.getSnapshot().identityConfig?.deployment.name ?? "Opensteer",
    );
  }

  async removeHostSession(
    session: import("@opensteer/core").AuthSessionSummary,
    review?: MessageOutboxReview | null,
  ): Promise<void> {
    if (!this.#hostClient || !this.#attachedDeploymentId)
      throw new Error("Connect to the computer first.");
    if (session.current) {
      await this.signOut(this.#attachedDeploymentId, review);
      return;
    }
    await (await import("@opensteer/client/host")).removeHostSession(this.#hostClient, session.id);
  }

  /**
   * Signs this phone in to the Opensteer account in the system browser.
   *
   * `provider` is what the person chose here ("Continue with Apple", "Use your company
   * sign-in"): the account's sign-in page goes straight on to it. `providerHint` only advises the page which to show first, and
   * without one the hint this phone remembers from a Mac's link does.
   */
  async signInAccount(options?: {
    readonly provider?: AccountSignInChoice;
    readonly providerHint?: AccountSignInProvider;
  }): Promise<void> {
    const chosen = AccountSignInChoiceSchema.safeParse(options?.provider);
    const hinted = AccountSignInProviderSchema.safeParse(options?.providerHint);
    const loginHint = hinted.success ? hinted.data : (this.#signInHint ?? undefined);
    // Under way from the first tap, before anything awaits, until it ends either way.
    const attempt = ++this.#accountSignInAttempt;
    this.#publishAccountSignIn({ provider: chosen.success ? chosen.data : null });
    try {
      // A sign-in this phone couldn't read may simply be back, with no browser to open.
      if (
        this.oauth.credentialStorageFailure() &&
        (await this.oauth.state()).account.status === "signed-in"
      )
        return;
      const result = await this.oauth.beginAccountSignIn({
        ...(loginHint ? { loginHint } : {}),
        ...(chosen.success ? { provider: chosen.data } : {}),
      });
      if (result.account.status !== "signed-in" || result.account.identity === null) {
        // Signed in at the account, but this phone couldn't keep it: that, in its own words.
        throw (
          this.oauth.accountSignInStorageFailure() ??
          new Error(result.account.detail ?? "Opensteer account sign-in did not complete.")
        );
      }
    } finally {
      // A newer sign-in replaced this one, and that one is still under way.
      if (attempt === this.#accountSignInAttempt) this.#publishAccountSignIn(null);
    }
  }

  #publishAccountSignIn(next: MobileClientState["accountSignIn"]): void {
    const previous = this.#state.accountSignIn;
    if (
      previous === next ||
      (previous !== null && next !== null && previous.provider === next.provider)
    ) {
      this.#accountSignIn = previous;
      return;
    }
    this.#accountSignIn = next;
    this.#state = { ...this.#state, accountSignIn: next };
    for (const listener of this.#listeners) listener();
  }

  readonly #accountPhoneLeaves: IphoneAppsStopped[] = [];
  #queueAccountIphoneLeave(next: DeploymentConnection["source"] | null = null): void {
    const stopped = this.#stopAccountIphoneApps(next);
    if (stopped) this.#accountPhoneLeaves.push(stopped);
  }

  async #leaveAccountIphoneApps(next: DeploymentConnection["source"] | null = null): Promise<void> {
    this.#queueAccountIphoneLeave(next);
    const leaving = this.#accountPhoneLeaves.splice(0);
    for (const stopped of leaving) await this.#iphoneApps?.tellHost(stopped);
    if (next === null || next.kind !== "account") return;
    const catalog = await this.catalog.load();
    const kept = this.#keptDeployments(catalog, next);
    const current = this.#state.account.account.identity;
    const switched =
      catalog.deployments.length > kept.size ||
      (this.#accountSubject !== null && this.#accountSubject !== next.subject) ||
      (current !== null && (current.subject !== next.subject || current.issuer !== next.issuer));
    if (!switched) return;
    if (this.#attachedDeploymentId !== null && !kept.has(this.#attachedDeploymentId))
      this.#disposeHostClient();
    const scope = { except: kept };
    const review = await this.#messageStorage.review?.(scope).catch(() => null);
    await this.#clearOtherAccountData(scope, review ?? null);
  }

  /** The Opensteer the Account lists that this phone shares with, which it leaves with the Account. */
  #accountIphoneHome(next: DeploymentConnection["source"] | null): DeploymentConnection | null {
    const enrolled = this.#iphoneApps?.enrolledDeploymentId() ?? null;
    const account = this.#state.catalog.deployments.find(
      (connection) =>
        connection.source.kind === "account" &&
        connection.authority.document.deploymentId === enrolled,
    );
    // After expiry the login is gone, but the enrolled Home still records its owner.
    // Signing back into that same Account must not remove this phone from the Home.
    if (!account || (next && sameConnectionSource(account.source, next))) return null;
    return account;
  }

  #stopAccountIphoneApps(next: DeploymentConnection["source"] | null): IphoneAppsStopped | null {
    const account = this.#accountIphoneHome(next);
    return account === null ? null : this.#stopIphoneApps(account.authority.document.deploymentId);
  }

  /** Counts waiting messages and begun drafts that signing out of `deploymentId` (or the account) would clear. */
  async countUnsent(deploymentId: string | null): Promise<UnsentCounts> {
    let keptDeployments: ReadonlySet<string> | undefined;
    if (deploymentId === null) {
      try {
        keptDeployments = this.#keptDeployments(await this.catalog.load());
      } catch {
        return { messages: null, drafts: null, review: null };
      }
    }
    const scope: MessageOutboxScope = keptDeployments
      ? { except: keptDeployments }
      : { only: deploymentId! };
    const [review, drafts] = await Promise.all([
      this.#messageStorage.review?.(scope).catch(() => null) ?? Promise.resolve(null),
      this.drafts
        .load()
        .then(() => this.drafts.countDrafts?.(scope) ?? null)
        .catch(() => null),
    ]);
    return {
      review,
      messages: review?.messages ?? null,
      drafts,
      ...(keptDeployments ? { keptDeployments } : {}),
    };
  }

  /**
   * What `signOutAccount` would take from this phone, decided as it decides, read without
   * stopping anything. Null when nothing goes: a wrong or empty account, or a phone that was
   * never added as a device.
   */
  accountSignOutRemoves(): AccountSignOutRemoval | null {
    const account = this.#accountIphoneHome(null);
    if (account === null) return null;
    const deploymentId = account.authority.document.deploymentId;
    const leaving = this.#iphoneApps?.leaving?.() ?? null;
    if (leaving?.deploymentId !== deploymentId) return null;
    return {
      deploymentId,
      name: account.name,
      ...(leaving.screen === undefined ? {} : { screen: leaving.screen }),
    };
  }

  /**
   * Signs this phone out of the account, in the order every sign-out follows (`#endLogin`): this
   * iPhone stops sharing, hides the client and clears its cache. Then `withdraw` can unregister
   * notifications while the account credential is still available. A failure before the account
   * signs out leaves it signed in, attached as it was.
   *
   * The link being opened ends with it, unless `continueOpening`: "Use a different account" signs
   * out to go on opening that link. A link that arrives meanwhile replaces it as any link does;
   * Cancel ends it. Whatever link is current waits for the last sign-out to finish, then goes on
   * from where the account stands: signed out, at Sign in with its own provider hint; still signed
   * in, looked up there. Nothing looked up under this account carries on under the next.
   *
   * Everything it does, from its first step, ends in the returned promise: a step that fails before
   * anything awaits (this iPhone's leave can fail to save) rejects it, like any other failure.
   */
  async signOutAccount(
    options: {
      readonly continueOpening?: boolean;
      readonly review?: MessageOutboxReview | null;
      readonly withdraw?: () => Promise<void>;
    } = {},
  ): Promise<void> {
    this.#accountSignOuts += 1;
    try {
      this.#authorizationEpoch += 1;
      if (options.continueOpening) this.#holdOpenComputer();
      else this.cancelOpenComputer();
      await this.#endLogin(
        null,
        // Only a Deployment the Account lists leaves with it, and this iPhone stops sharing at once.
        () => this.#queueAccountIphoneLeave(),
        async ({ changed, detach }) => {
          if (options.withdraw) {
            await options.withdraw();
            // Whatever started under the account while it withdrew ends here too.
            this.#authorizationEpoch += 1;
            await detach();
          }
          await this.#leaveAccountIphoneApps();
          const selected = this.#attachedDeploymentId;
          const kept = this.#keptDeployments(await this.catalog.load());
          await this.oauth.signOutAccount();
          this.#accountGeneration += 1;
          this.#credentialsGeneration += 1;
          changed();
          const catalog = await this.catalog.load();
          const removedSelection =
            selected !== null &&
            !catalog.deployments.some(
              ({ authority }) => authority.document.deploymentId === selected,
            );
          if (removedSelection) {
            await this.#clearPrivateState(selected);
            this.#releaseAttachment();
          }
          if (options.review !== undefined)
            await this.#clearLocalUserData({ except: kept }, options.review);
          if (removedSelection) {
            await this.#forgetRemovedSelectionNow();
            return;
          }
          await this.#republish();
        },
      );
    } finally {
      this.#accountSignOuts -= 1;
      // The last sign-out settles the current link from the account as it is now, whether this
      // one signed out or failed: with no account it waits at Sign in, else it is looked up.
      if (this.#accountSignOuts === 0 && this.#selectionReady) void this.retryOpenComputer();
    }
  }

  async signInHost(connection: DeploymentConnection): Promise<void> {
    await this.oauth.signInHome(connection);
  }

  /** Forgets a Deployment this phone added itself. */
  async remove(deploymentId: DeploymentId | string): Promise<void> {
    const id = DeploymentIdSchema.parse(deploymentId);
    this.#authorizationEpoch += 1;
    this.cancelOpenComputer();
    await this.#endLogin(
      id,
      () => this.#stopIphoneApps(id),
      async ({ stopped }) => {
        const leave = await this.#tellHostIphoneStopped(stopped);
        await this.#removeNow(id, {
          revoke: leave === "removed" || stopped?.sessionBound !== true,
          removed: leave === "removed",
        });
      },
    );
  }

  /**
   * The one order a sign-out or removal follows, so the three can't drift apart:
   *
   * 1. This phone stops sharing (`stop`) before anything detaches.
   * 2. What belongs to the login detaches before anything awaits: its integration attempts,
   *    notification previews, cached tasks and transcripts, and the live attachment.
   *    `scope` is one Opensteer's login, or (null) the account's.
   * 3. `work` runs in turn; it calls `changed()` once the login has changed, and `detach()` to
   *    detach again whatever started meanwhile.
   *
   * A failure at any step before the login changed, sync or async, gives back what was detached:
   * the selected Deployment reconnects with a fresh client.
   */
  async #endLogin<Stopped>(
    scope: DeploymentId | null,
    stop: () => Stopped,
    work: (step: {
      readonly stopped: Stopped;
      readonly changed: () => void;
      readonly detach: () => Promise<void>;
    }) => Promise<void>,
  ): Promise<void> {
    const stopped = stop();
    const detached = new Set<string>();
    let changed = false;
    const detach = (): Promise<void> => {
      const ids = scope === null ? this.#accountDeploymentIds() : [scope];
      for (const id of ids) detached.add(id);
      return Promise.all(ids.map((id) => this.#clearPrivateState(id))).then(() => undefined);
    };
    const giveBack = async (): Promise<void> => {
      if (changed) return;
      for (const id of detached) this.#changingLogins.delete(id);
      // The purge fenced out the old stream permanently. Only a new attachment
      // can checkpoint again, even if the login itself did not change.
      if (this.#attachedDeploymentId && detached.has(this.#attachedDeploymentId)) {
        this.#disposeHostClient();
        this.#connection?.retry();
      }
      await this.#republish();
    };
    const steps: (Promise<unknown> | undefined)[] = [];
    try {
      steps.push(this.#integrationAttempts.clear(scope ?? undefined));
      steps.push(this.#notificationPreviews?.clear(scope));
      steps.push(detach());
    } catch (error) {
      for (const step of steps) void step?.catch(noop);
      await giveBack();
      throw error;
    }
    const detaching = Promise.all(steps);
    // Awaited in turn below; whatever fails before then is never left unhandled.
    void detaching.catch(noop);
    await this.#operations.run(async () => {
      try {
        await detaching;
        await work({ stopped, changed: () => void (changed = true), detach });
      } catch (error) {
        await giveBack();
        throw error;
      }
    });
  }

  /** Called after a door adds a Deployment, so the list and selection catch up. */
  async reconcile(): Promise<void> {
    await this.oauth.reconcileCatalog();
    this.#catalogGeneration += 1;
    this.#credentialsGeneration += 1;
    const catalog = await this.catalog.load();
    if (
      catalog.selectedDeploymentId !== null &&
      catalog.deployments.some(
        (connection) => connection.authority.document.deploymentId === catalog.selectedDeploymentId,
      )
    ) {
      await this.select(catalog.selectedDeploymentId);
      return;
    }
    await this.#republish();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#authorizationEpoch += 1;
    // Closing the app leaves a link's hint for the next launch to use.
    this.#dropPendingComputer();
    this.#disposed = true;
    for (const controller of this.#integrationReturnControllers.keys())
      controller.abort(new IntegrationAuthorizationCancelledError());
    this.#integrationReturnControllers.clear();
    this.#releaseAttachment();
    for (const detach of this.#detach.splice(0)) detach();
    this.oauth.dispose();
    this.#listeners.clear();
  }

  async #startSelection(
    id: DeploymentId,
    force: boolean,
    explicitOpen?: AttachmentOptions,
  ): Promise<AttachmentOutcome> {
    const attempt = await this.#operations.run(async () => {
      // A tap clears sign-out and retires the old attempt in one turn. Only
      // Set up again clears the phone's removal before it asks to sign in.
      if (explicitOpen && this.#iphoneApps?.removedDeploymentId?.() !== id)
        await this.#clearSignOutSuppressionNow(id);
      return this.#selectLocallyNow(id, force);
    });
    if (attempt !== null) return this.#attachSelection(id, attempt, explicitOpen);
    if (this.#attachedDeploymentId !== id) return { kind: "superseded" };
    if (this.#hostClient !== null) return { kind: "attached" };
    return { kind: "unroutable" };
  }

  /**
   * Commits and publishes the local choice while holding the mutation queue.
   * Live discovery deliberately happens afterwards: a Host that takes ten
   * seconds to time out must not keep a later explicit switch out of storage.
   */
  async #selectLocallyNow(
    id: DeploymentId,
    force: boolean,
    current: () => boolean = () => true,
  ): Promise<number | null> {
    let catalog = await this.catalog.load();
    if (!current()) return null;
    this.#requireConnection(id, catalog);
    if (!force && this.#attachedDeploymentId === id && catalog.selectedDeploymentId === id) {
      // Reuse an in-flight locally activated or initial attachment attempt
      // before taking the matching-generation shortcut so an explicit
      // `select(sameId)` during verification waits for that attachment instead
      // of resolving early with a null Host client or restarting the disk read.
      if (
        this.#locallyActivatedAttempt === this.#attachmentAttempt ||
        this.#initialAttachment?.attempt === this.#attachmentAttempt
      ) {
        return this.#attachmentAttempt;
      }
      if (this.#sameRoute()) {
        await this.#republish();
        return null;
      }
    }

    // Durable local state lands before the old attachment is released. A file
    // write failure therefore leaves both the catalog and working client alone.
    const previousPreference = this.#selectionPreference;
    const changedPreference = previousPreference !== id;
    if (changedPreference) await this.#selectionFile.write(id);
    if (!current()) {
      if (changedPreference) await this.#selectionFile.write(previousPreference ?? null);
      return null;
    }
    try {
      if (catalog.selectedDeploymentId !== id) await this.catalog.select(id);
    } catch (error) {
      if (changedPreference)
        await this.#selectionFile.write(previousPreference ?? null).catch(noop);
      throw error;
    }
    if (!current()) {
      if (changedPreference) await this.#selectionFile.write(previousPreference ?? null);
      if (catalog.selectedDeploymentId !== null)
        await this.catalog.select(catalog.selectedDeploymentId);
      return null;
    }
    this.#selectionPreference = id;
    this.#selectionFileLoaded = true;
    this.#releaseAttachment();
    this.#attachedDeploymentId = id;
    await this.#republish();
    return this.#attachmentAttempt;
  }

  async #attachSelection(
    id: DeploymentId,
    selectionAttempt: number,
    options: AttachmentOptions = {},
  ): Promise<AttachmentOutcome> {
    if (!this.#isCurrentSelection(id, selectionAttempt)) return { kind: "superseded" };
    if (this.#connection) {
      if (this.#initialAttachment?.attempt === selectionAttempt) {
        return this.#initialAttachment.promise;
      }
      this.#connection.retry();
      return this.#hostClient ? { kind: "attached" } : { kind: "unroutable" };
    }
    const initial = Promise.withResolvers<AttachmentOutcome>();

    let unwatch = () => {};
    const first = (outcome: AttachmentOutcome) => {
      if (this.#initialAttachment?.attempt === selectionAttempt) {
        this.#initialAttachment = null;
      }
      unwatch();
      initial.resolve(outcome);
    };
    const selected = this.#state.catalog.deployments.find(
      (row) => row.authority.document.deploymentId === id,
    );
    this.#initialAttachment = {
      attempt: selectionAttempt,
      promise: initial.promise,
      ...(options.establishPersonal && selected?.source.kind === "account"
        ? { signingIn: selected.source }
        : {}),
    };
    // A phone on a weak link can sit on a dead socket; a quiet foreground
    // socket is probed and replaced within idle + deadline (35 s). Background
    // pauses the probe.
    const connection = createConnectionController({
      ...(process.env.EXPO_PUBLIC_OPENSTEER_HOME_WAKE === "1" &&
      selected?.source.kind === "account" &&
      this.cloudComputers.wakeHome
        ? {
            watchHomeSleep: (listen) =>
              this.accountDirectory.onHomeSleep((ids) => listen(ids?.includes(id))),
            homeWake: async () =>
              this.accountDirectory.canWakeHome(id) ? this.cloudComputers.wakeHome!(id) : undefined,
            ...(this.#backgroundSend ? { backgroundSend: this.#backgroundSend } : {}),
          }
        : {}),
      backoff: { baseMs: 300, maximumMs: 5_000, offlineBaseMs: 1_500, offlineMaximumMs: 60_000 },
      liveness: { idleMs: realtimeIdleProbeMs, deadlineMs: realtimeIdleProbeDeadlineMs },
      ...(this.#lifecycle ? { lifecycle: this.#lifecycle } : {}),
      presentation: {
        name: this.#listedName(id, selected),
        target: "computer",
        route: selected?.source.kind === "manual" ? "private-network" : "connect",
        asleep: this.#effectiveAsleep(id, selected),
        signedOut: selected?.mainComputerSignedOut === true,
      },
      driver: {
        connect: async (attempt) => {
          let outcome: AttachmentOutcome;
          if (this.#changingLogins.has(id) && this.#route?.current())
            outcome = { kind: "superseded" };
          else if (!this.#sameRoute() || !this.#route?.evidence || !this.#route.current()) {
            try {
              outcome = await this.#attachSelectionOnce(id, selectionAttempt, options, attempt);
            } catch (error) {
              first({ kind: "session-failed", error });
              throw error;
            }
          } else outcome = { kind: "attached" };
          first(outcome);
          attempt.signal.throwIfAborted();
          if (outcome.kind === "verification-failed")
            throw new CapabilityVerificationError(outcome.verification);
          if (outcome.kind === "session-failed") throw outcome.error;
          if (outcome.kind === "needs-credential")
            throw new HostClientRequestError({
              code: "unauthorized",
              message: "Sign in to continue.",
              retryable: false,
              status: 401,
            });
          if (outcome.kind !== "attached" || !this.#hostClient || this.#changingLogins.has(id))
            throw new HostTransportError("unreachable");
          try {
            return await this.#hostClient.openConnection(attempt);
          } catch (error) {
            if (
              !attempt.signal.aborted &&
              this.#route?.connection.source.kind === "account" &&
              (attempt.intent === "explicit" || attempt.attempt >= 2)
            ) {
              void this.directoryRefresh.request("route-recovery").catch(noop);
            }
            throw error;
          }
        },
      },
    });
    this.#connection = connection;
    let accessLost = false;
    connection.subscribe(() => {
      const snapshot = connection.getSnapshot();
      if (snapshot.phase === "ready") {
        this.#asleepClearedAtDirectoryRevision = {
          deploymentId: id,
          revision: this.#directoryReadRevision,
        };
      }
      const lost = snapshot.issue?.code === "access-lost";
      const newlyLost = lost && !accessLost;
      accessLost = lost;
      if (newlyLost && this.#isCurrentSelection(id, selectionAttempt)) {
        // A refusal retires this stream permanently. Keep the controller so
        // Try again can verify the route and install a new client.
        this.#disposeHostClient();
        void this.#clearPrivateState(id);
      }
      void this.#republish();
    });
    unwatch = connection.subscribe(() => {
      const state = connection.getSnapshot();
      if (!this.#isCurrentSelection(id, selectionAttempt)) first({ kind: "superseded" });
      else if (state.network === "offline" || state.visibility === "background")
        first({ kind: "unroutable" });
    });
    connection.start();
    return initial.promise;
  }

  #sameRoute(): boolean {
    // The first usable route after an unroutable launch doesn't bump the fence.
    return (
      this.#attachmentGeneration === this.#fence.generation &&
      (!this.#route || (this.#route.selected?.resolved.key ?? null) === this.#fence.currentKey())
    );
  }

  /** Resolves and attaches one locally committed choice outside the mutation queue. */
  async #attachSelectionOnce(
    id: DeploymentId,
    attempt: number,
    options: AttachmentOptions = {},
    connectionAttempt?: Pick<ConnectionAttempt, "attempt" | "intent" | "signal">,
  ): Promise<AttachmentOutcome> {
    const signal = connectionAttempt?.signal;
    const current = () => !signal?.aborted && this.#isCurrentSelection(id, attempt);
    const verifyTimeoutMs = Math.min(20_000, 10_000 + (connectionAttempt?.attempt ?? 0) * 5_000);
    let recoveredRoute = false;
    // An external catalog writer can overtake either fence read. Reassert this
    // explicit selection and resolve again; a route and a credential from two
    // different Deployments must never become one attachment.
    while (current()) {
      // A failed probe can retry the same destination without reloading the catalog.
      // Every successful probe and credential read is still followed by a fresh resolution.
      const retained = this.#route?.selected;
      let resolution: Resolution =
        retained && this.#route?.current()
          ? { kind: "resolved", selected: retained }
          : await this.#resolve(id);
      if (!current()) return { kind: "superseded" };
      if (resolution.kind === "superseded") {
        const restored = await this.#operations.run(async () => {
          if (!current()) return false;
          const catalog = await this.catalog.load();
          if (
            !catalog.deployments.some(({ authority }) => authority.document.deploymentId === id)
          ) {
            await this.#forgetRemovedSelectionNow();
            throw new Error("That Opensteer is no longer in this app's list.");
          }
          await this.catalog.select(id);
          return true;
        });
        if (!restored) return { kind: "superseded" };
        continue;
      }
      const generation = this.#fence.generation;
      const selectedRoute = resolution.kind === "resolved" ? resolution.selected : null;
      const connection =
        resolution.kind === "resolved" ? resolution.selected.connection : resolution.connection;
      const { source } = connection;
      if (
        this.#route &&
        (!this.#route.current() || !sameConnectionSource(source, this.#route.connection.source))
      )
        this.#disposeHostClient();
      // Recorded even when nothing is attached. Reconciliation can then tell a
      // settled unavailable or signed-out selection from an invalidated route.
      this.#attachmentGeneration = generation;
      if (this.#locallyActivatedAttempt === attempt) {
        this.#locallyActivatedAttempt = null;
      }
      const accountOwned = source.kind === "account";
      const matchesAccount = () => {
        if (source.kind !== "account") return true;
        const identity = this.oauth.accountIdentity();
        return identity?.issuer === source.issuer && identity.subject === source.subject;
      };
      const accountLoginId = accountOwned ? this.oauth.accountViewLoginId() : undefined;
      const sameAccount = () =>
        !accountOwned || (matchesAccount() && accountLoginId === this.oauth.accountViewLoginId());
      const install = async (
        selected: SelectedAttachment | null,
        evidence: VerifiedHost | null,
      ) => {
        const credentialRevision = this.#credentialRevision;
        const loginId = await this.#viewLoginId(connection);
        const valid = () =>
          this.#isCurrentSelection(id, attempt) &&
          generation === this.#fence.generation &&
          credentialRevision === this.#credentialRevision &&
          sameAccount() &&
          (selected?.resolved.key ?? null) === this.#fence.currentKey();
        if (!current() || !valid()) return false;
        if (this.#changingLogins.has(id)) {
          if (!evidence) return false;
          // Sign-out can begin even before a route exists. Wait for it in
          // selection order and reject a newer change that overtook the wait.
          const epoch = this.#authorizationEpoch;
          await this.#operations.run(async () => {
            if (current() && valid() && epoch === this.#authorizationEpoch)
              this.#changingLogins.delete(id);
          });
          if (!current() || !valid() || this.#changingLogins.has(id)) return false;
        }
        this.#installHostClient({
          connection,
          selected,
          evidence,
          current: valid,
          loginId,
          accountLoginId,
        });
        return true;
      };
      // Publication already read held() locally. Never ask for a bearer here:
      // native OAuth may send a refresh token as part of that read.
      if (
        !this.#hostClient &&
        this.#credentialsHeld.get(id) === true &&
        sameAccount() &&
        (!accountOwned || !this.oauth.credentialStorageFailure()) &&
        this.#sessionAllowed(id, "use") &&
        !this.#changingLogins.has(id) &&
        !this.#verification.has(id)
      ) {
        if (!(await install(selectedRoute, null))) continue;
        if (!current()) return { kind: "superseded" };
        void this.#republish();
      }
      // Join the local read before discovery can wait for the network. Its shell
      // notification schedules publication of the client in the selection.
      const shell = this.#initialShell;
      if (shell) {
        void Promise.resolve(this.#hostClient?.initialSavedState)
          .then(() => this.#publication)
          .catch(noop)
          .finally(() => {
            shell.resolve();
            this.#initialShell = undefined;
          });
      }
      if (resolution.kind === "unroutable") {
        if (accountOwned && !recoveredRoute) {
          recoveredRoute = true;
          if (
            connectionAttempt?.intent === "explicit" &&
            this.accountDirectory.accountOrigin !== null &&
            this.oauth.accountIdentity() !== null
          ) {
            await this.directoryRefresh.refreshNow("route-recovery").catch(noop);
            if (!current()) return { kind: "superseded" };
            continue;
          }
          void this.directoryRefresh.request("route-recovery").catch(noop);
        }
        await this.#republish();
        return { kind: "unroutable" };
      }
      const credentialRevision = this.#credentialRevision;
      const verification = await this.#checkProtocolEpoch(
        resolution.selected,
        generation,
        id,
        attempt,
        () =>
          current() &&
          (!this.#route || sameAccount()) &&
          credentialRevision === this.#credentialRevision,
        { ...(signal ? { signal } : {}), timeoutMs: verifyTimeoutMs },
      );
      if (typeof verification === "string") {
        if (verification === "superseded") return { kind: "superseded" };
        if (generation !== this.#fence.generation) continue;
        if (
          verification === "unreachable" &&
          resolution.selected.connection.source.kind === "account" &&
          (connectionAttempt?.intent === "explicit" || (connectionAttempt?.attempt ?? 0) >= 1)
        ) {
          void this.directoryRefresh.request("route-recovery").catch(noop);
        }
        return verification === "unreachable"
          ? { kind: "unroutable" }
          : { kind: "verification-failed", verification };
      }
      if (!current()) return { kind: "superseded" };
      if (generation !== this.#fence.generation || credentialRevision !== this.#credentialRevision)
        continue;
      if (accountOwned) {
        const storageFailure = this.oauth.credentialStorageFailure();
        if (storageFailure) {
          this.#sessionFailures.set(id, "unavailable");
          await this.#republish();
          return { kind: "session-failed", error: storageFailure };
        }
        if (!matchesAccount()) {
          this.#sessionFailures.set(id, "account-required");
          await this.#republish();
          return { attempt, generation, kind: "needs-credential" };
        }
        if (!sameAccount()) continue;
      }
      const epoch = this.#authorizationEpoch;
      const sameSelection = () =>
        current() &&
        sameAccount() &&
        epoch === this.#authorizationEpoch &&
        generation === this.#fence.generation;
      const sameLogin = () => sameSelection() && credentialRevision === this.#credentialRevision;
      let establishPersonal = options.establishPersonal === true;
      const refused = this.#refused.has(id);
      if (refused && !establishPersonal) {
        // Only the standing check may present this login again. Asking can
        // shorten its lifetime, so wait until the phone can actually sign in.
        if (!this.#sessionAllowed(id, "establish")) {
          this.#sessionFailures.delete(id);
          await this.#republish();
          return { attempt, generation, kind: "needs-credential" };
        }
        const previous = await this.#host.credentials.authorization(connection);
        if (!sameLogin() || !this.#sessionAllowed(id, "establish")) continue;
        const stands =
          previous !== null &&
          (await askSignInStands({
            authorization: previous,
            fetch: this.#fetch,
            origin: resolution.selected.resolved.origin,
            signal,
          }));
        if (!sameLogin()) continue;
        if (stands === null) return { kind: "unroutable" };
        establishPersonal = stands;
      }
      let authorization = refused ? null : await this.#authorizationFor(connection);
      if (!sameLogin()) continue;
      if (
        authorization === null &&
        !establishPersonal &&
        !this.#signedOut.has(id) &&
        (refused || this.#iphoneApps?.enrolledDeploymentId() === id)
      ) {
        await this.#operations.run(async () => {
          if (!sameLogin()) return;
          this.#authorizationEpoch += 1;
          this.#markSignedOut(id);
          await this.#signedOutFile.write(this.#signedOutIds());
          if (refused) {
            await this.sessions.clear(id);
            this.#credentialsGeneration += 1;
          }
        });
        continue;
      }
      resolution = await this.#resolve(id);
      if (!current()) return { kind: "superseded" };
      if (
        !sameLogin() ||
        resolution.kind === "superseded" ||
        (resolution.kind === "resolved" &&
          !sameConnectionSource(source, resolution.selected.connection.source))
      )
        continue;
      if (resolution.kind === "unroutable") continue;
      const selected = resolution.selected;
      const shouldEstablishPersonalSession =
        selected.resolved.access === "connect" &&
        this.sessionExchange.supports(selected.resolved) &&
        this.#sessionAllowed(id, "establish") &&
        (authorization === null || establishPersonal);
      if (this.#hostClient && (shouldEstablishPersonalSession || authorization === null)) {
        this.#disposeHostClient();
        this.#attachmentGeneration = generation;
      }
      if (shouldEstablishPersonalSession) {
        try {
          const established = await this.#establishPersonalSession(
            selected,
            sameSelection,
            credentialRevision,
            signal,
          );
          if (!established) {
            if (!current()) return { kind: "superseded" };
            if (generation !== this.#fence.generation) continue;
            await this.#republish();
            return { attempt, generation, kind: "needs-credential" };
          }
          this.#sessionFailures.delete(id);
          authorization = await this.#authorizationFor(selected.connection);
          if (!current()) return { kind: "superseded" };
          if (generation !== this.#fence.generation) continue;
          resolution = await this.#resolve(id);
          if (!current()) return { kind: "superseded" };
          if (generation !== this.#fence.generation || resolution.kind === "superseded") continue;
          if (resolution.kind === "unroutable") continue;
          if (
            !sameAccount() ||
            !sameConnectionSource(source, resolution.selected.connection.source)
          )
            continue;
        } catch (error) {
          if (!current()) return { kind: "superseded" };
          if (generation !== this.#fence.generation) continue;
          this.#sessionFailures.set(id, sessionFailureOf(error));
          await this.#republish();
          return { error, kind: "session-failed" };
        }
      }
      if (authorization === null) {
        await this.#republish();
        return { attempt, generation, kind: "needs-credential" };
      }
      this.#sessionFailures.delete(id);
      if (!this.#route && !(await install(resolution.selected, verification))) continue;
      if (
        !current() ||
        !this.#hostClient ||
        !this.#route?.current() ||
        this.#changingLogins.has(id)
      )
        return { kind: "superseded" };
      this.#route.evidence = verification;
      await this.#republish();
      return { kind: "attached" };
    }
    return { kind: "superseded" };
  }

  #installHostClient(route: MobileRoute): void {
    const { connection, selected, loginId, accountLoginId } = route;
    const id = connection.authority.document.deploymentId;
    const attempt = this.#attachmentAttempt;
    const generation = this.#fence.generation;
    const accountOwned = connection.source.kind === "account";
    const current = () => this.#route === route && route.current();
    const assertCurrentAttachment = (): void => {
      if (!current()) throw new HostTransportError("deployment-changed");
      if (!route.evidence) throw new HostTransportError("unreachable");
    };
    const attachmentAuthorization = createHostAuthorization(async () => {
      assertCurrentAttachment();
      const value = await this.#authorizationFor(connection, loginId);
      assertCurrentAttachment();
      if (value === null) throw new HostTransportError("deployment-changed");
      return value;
    });
    let verifying: Promise<readonly HostCapability[]> | null = null;
    let recheckOwed = false;
    const hostClient: HostClient = this.#host.attach({
      ...(this.#connection ? { connectionController: this.#connection } : {}),
      clientScope: () => {
        const viewer = this.#hostClient?.getSnapshot().user?.id;
        if (
          !current() ||
          this.#changingLogins.has(id) ||
          !viewer ||
          !loginId ||
          (accountOwned && !accountLoginId)
        )
          return null;
        return {
          authorityKey: JSON.stringify([
            connection.authority.document.hostInstanceId,
            hostKeyFingerprint(connection.authority.publicKey.spki),
          ]),
          deploymentId: id,
          viewerId: viewer,
          loginId: clientLoginId(loginId),
          ...(accountLoginId ? { accountLoginId } : {}),
        };
      },
      assetRoute: {
        current: async () => {
          assertCurrentAttachment();
          const attachment = await this.#fence.current();
          assertCurrentAttachment();
          return attachment;
        },
        onAttachmentInvalidated: (listener) => this.#fence.onInvalidated(listener),
      },
      authorization: {
        current: attachmentAuthorization.current,
        cached: () => (current() && route.evidence ? attachmentAuthorization.cached() : null),
        socketHeader: () => {
          assertCurrentAttachment();
          const header = attachmentAuthorization.cached();
          if (header === null) throw new HostTransportError("unreachable");
          return header;
        },
      },
      currentApiVersion: () => route.evidence?.currentApiVersion,
      capabilities: async (options) => {
        if (!current()) throw new HostTransportError("deployment-changed");
        if (options?.revalidate) recheckOwed = true;
        // A recheck that could not reach the Host says nothing about it: the route stays as
        // verified as it was and its socket is left to its own probe. The next read asks again.
        if (selected && recheckOwed && !verifying) {
          verifying = (async () => {
            const agreement = await this.#checkProtocolEpoch(
              selected,
              generation,
              id,
              attempt,
              current,
            );
            if (typeof agreement === "string") throw new CapabilityVerificationError(agreement);
            if (!current()) throw new HostTransportError("deployment-changed");
            route.evidence = agreement;
            recheckOwed = false;
            return agreement.capabilities;
          })().finally(() => {
            verifying = null;
          });
        }
        const capabilities = verifying ? await verifying : route.evidence?.capabilities;
        assertCurrentAttachment();
        return capabilities!;
      },
      connection,
      savedStart: "immediate",
      origin: selected?.resolved.origin ?? null,
    });
    this.#route = route;
    this.#hostClient = hostClient;
    initializeMessageOutbox(hostClient, {
      storage: this.#messageStorage,
      legacy: {
        load: async (scope) => {
          const fallback = this.#priorOutboxScopes(hostClient, scope, route);
          const [drafts, ...pending] = await Promise.all([
            this.drafts.legacyMessages.load(scope),
            ...fallback.map((prior) => this.#messageStorage.load(prior)),
          ]);
          return [...drafts, ...pending.flat()];
        },
        remove: async (scope, key) => {
          const fallback = this.#priorOutboxScopes(hostClient, scope, route);
          await Promise.all([
            ...fallback.map((prior) => this.#messageStorage.remove(prior, key)),
            this.drafts.legacyMessages.remove(scope, key),
          ]);
        },
      },
      onConfirmed: () => this.#afterMessageSent?.(),
      onDiscarded: (scope, { command, localAttachmentUris = [] }) => {
        const { deploymentId, viewerId: userId } = scope;
        return this.#forgetMessageFiles?.(
          command.type === "thread.start"
            ? { deploymentId, draftId: newTaskDraftId(command.chat), kind: "new-task", userId }
            : { deploymentId, threadId: command.threadId, userId },
          localAttachmentUris,
        );
      },
      drafts: {
        restore: (scope, entry, isCurrent) =>
          this.drafts.restoreMessage(
            scope,
            entry,
            isCurrent,
            writtenForComputer(entry.command, hostClient.getSnapshot()),
          ),
      },
      ...(this.#connection ? { session: { connection: this.#connection } } : {}),
    });
    this.#readAttachment(hostClient);
    let previewAuthenticated = false;
    const detachHost = hostClient.subscribe(() => {
      const previous = this.#attachmentState;
      const authenticated = hostClient.getSnapshot().session === "authenticated";
      if (
        this.#readAttachment(hostClient) ||
        (!route.evidence && authenticated !== previewAuthenticated)
      )
        void this.#republish();
      if (
        authenticated &&
        (!previewAuthenticated ||
          (previous !== "connected" && this.#attachmentState === "connected"))
      )
        void this.#notificationPreviews?.reconcile().catch(noop);
      previewAuthenticated = authenticated;
    });
    const attachPreviews = () =>
      this.#notificationPreviews?.attach({
        deploymentId: id,
        get capabilities() {
          return route.evidence?.capabilities ?? [];
        },
        current: () =>
          current() &&
          route.evidence !== null &&
          hostClient.getSnapshot().session === "authenticated" &&
          !this.#changingLogins.has(id),
        dispatch: (command) => hostClient.rpc["commands.dispatch"](command),
      });
    attachPreviews();
    let previewAccountLoginId = this.oauth.accountViewLoginId();
    const detachAccount = this.oauth.subscribe(() => {
      const next = this.oauth.accountViewLoginId();
      if (this.#hostClient !== hostClient || (next === previewAccountLoginId && route.current()))
        return;
      previewAccountLoginId = next;
      if (accountOwned) {
        this.#credentialRevision++;
        this.#connection?.invalidateScope();
        void this.#replaceCredentialAttachment(id);
      } else if (next !== undefined) attachPreviews();
    });
    this.#hostClientDetach = () => {
      detachHost();
      detachAccount();
    };
  }

  #priorOutboxScopes(client: HostClient, scope: ClientScope, route: MobileRoute): ClientScope[] {
    const snapshot = client.getSnapshot();
    if (
      this.#hostClient !== client ||
      snapshot.session !== "authenticated" ||
      snapshot.deploymentId !== scope.deploymentId ||
      snapshot.user?.id !== scope.viewerId ||
      !snapshot.sessionId
    )
      return [];
    const prior: ClientScope[] = [];
    if (route.selected)
      prior.push({
        authorityKey: new URL(route.selected.resolved.origin).origin,
        deploymentId: scope.deploymentId,
        viewerId: scope.viewerId,
        loginId: clientLoginId(snapshot.sessionId),
      });
    const accountLoginId = this.oauth.accountViewLoginId();
    if (route.connection.source.kind === "manual" && accountLoginId)
      prior.push({ ...scope, accountLoginId });
    return prior;
  }

  async #deselectNow(): Promise<void> {
    await this.#selectionFile.write(null);
    this.#selectionPreference = null;
    this.#selectionFileLoaded = true;
    this.#releaseAttachment();
    await this.#republish();
  }

  /** Restores the local choice without waiting for discovery or a Host. */
  async #activateSelectionLocally(
    id: DeploymentId,
    persist: boolean,
    current: () => boolean = () => true,
  ): Promise<void> {
    const catalog = await this.catalog.load();
    if (!current()) return;
    this.#requireConnection(id, catalog);
    if (catalog.selectedDeploymentId !== id) await this.catalog.select(id);
    if (!current()) return;
    if (persist) await this.#selectionFile.write(id);
    if (!current()) {
      if (persist) await this.#selectionFile.write(this.#selectionPreference ?? null);
      return;
    }
    this.#selectionPreference = id;
    this.#selectionFileLoaded = true;
    this.#releaseAttachment();
    this.#attachedDeploymentId = id;
    this.#locallyActivatedAttempt = this.#attachmentAttempt;
  }

  async #signOutNow(
    id: DeploymentId,
    options: {
      revoke: boolean;
      removed: boolean;
      waitForRevoke?: boolean;
      review?: MessageOutboxReview | null | undefined;
    } = {
      revoke: true,
      removed: false,
    },
  ): Promise<void> {
    const connection = this.#requireConnection(id, await this.catalog.load());
    try {
      if (usesHostNativeOAuth(connection))
        await this.oauth.signOutHost(connection, { removed: options.waitForRevoke === false });
      else {
        if (options.revoke) await this.#revokePersonalSession(connection, options.removed);
        await this.sessions.clear(id);
        this.#credentialsGeneration += 1;
        if (this.#attachedDeploymentId === id) this.#disposeHostClient();
        await this.#denials?.invalidate(id);
      }
    } catch (error) {
      await this.#republish();
      throw error;
    }
    this.#markSignedOut(id);
    await this.#signedOutFile.write(this.#signedOutIds());
    this.#sessionFailures.delete(id);
    if (this.#attachedDeploymentId === id) {
      // Signing out keeps the place the person was looking at. The detached row
      // carries the sign-in action, and a later catalog revision must not turn a
      // Connect grant into an accidental automatic sign-in.
      this.#attachmentAttempt += 1;
      this.#disposeHostClient();
      this.#attachmentGeneration = this.#fence.generation;
    }
    if (options.review !== undefined) await this.#clearLocalUserData({ only: id }, options.review);
    await this.#republish();
  }

  async #removeNow(
    id: DeploymentId,
    options = { revoke: true, removed: false },
    review?: MessageOutboxReview | null,
  ): Promise<void> {
    const connection = this.#requireConnection(id);
    try {
      if (usesHostNativeOAuth(connection)) await this.oauth.signOutHost(connection);
      else {
        if (options.revoke) await this.#revokePersonalSession(connection, options.removed);
        await this.sessions.clear(id);
        this.#credentialsGeneration += 1;
        if (this.#attachedDeploymentId === id) this.#disposeHostClient();
        await this.#denials?.invalidate(id);
      }
    } catch (error) {
      await this.#republish();
      throw error;
    }
    const selected = this.#attachedDeploymentId === id;
    await this.#clearSignOutSuppressionNow(id);
    this.#sessionFailures.delete(id);
    if (selected) {
      await this.#selectionFile.write(null);
      this.#selectionPreference = null;
      this.#selectionFileLoaded = true;
    }
    await this.catalog.remove(id);
    if (selected) {
      this.#releaseAttachment();
    }
    if (review !== undefined) await this.#clearOtherAccountData({ only: id }, review);
    await this.#republish();
  }

  /** Clears a selected row that disappeared without choosing the catalog fallback. */
  async #forgetRemovedSelectionNow(): Promise<void> {
    const id = this.#attachedDeploymentId;
    if (id !== null) await this.#clearPrivateState(id);
    this.#releaseAttachment();
    this.#selectionPreference = null;
    this.#selectionFileLoaded = true;
    try {
      await this.#selectionFile.write(null);
    } finally {
      await this.#republish();
    }
  }

  /** Opens the sole Opensteer automatically once the Account directory arrives. */
  #maybeSelectFreshSingleton(): Promise<void> {
    return this.#operations.run(async () => {
      if (
        this.#pendingComputer !== null ||
        !this.#selectionFileLoaded ||
        this.#attachedDeploymentId !== null
      ) {
        return;
      }
      const catalog = await this.catalog.load();
      if (this.#pendingComputer !== null || this.#attachedDeploymentId !== null) return;
      const personal = catalog.deployments;
      if (personal.length === 1) {
        const id = personal[0]!.authority.document.deploymentId;
        const attempt = await this.#selectLocallyNow(
          id,
          false,
          () => this.#pendingComputer === null,
        );
        if (attempt !== null) void this.#attachSelection(id, attempt).catch(noop);
      } else if (this.#selectionPreference === undefined && personal.length > 1) {
        await this.#selectionFile.write(null);
        this.#selectionPreference = null;
      }
    });
  }

  /**
   * The fence's resolution for exactly one Deployment.
   *
   * The fence answers about whatever the catalog selects, and the catalog's
   * selection can move while this is awaiting — an Add door, a deep link, a
   * second selection. A resolution for another Deployment is therefore not an
   * answer about this one at all, and the difference matters: the route and the
   * credential are two halves of one attachment, and pairing a route from one
   * Deployment with a credential from another is how a token reaches a Host it
   * was never issued for.
   */
  async #resolve(deploymentId: DeploymentId): Promise<Resolution> {
    let selected: SelectedAttachment | null = null;
    let unroutable = false;
    try {
      selected = await this.#fence.refresh();
    } catch {
      // A Personal computer with no live route: a state of the row, not a fault
      // to report. The fence has already invalidated whatever was open.
      unroutable = true;
    }
    // Read after the refresh, so a selection that moved during it is seen.
    const catalog = await this.catalog.load();
    if (catalog.selectedDeploymentId !== deploymentId) {
      return { kind: "superseded" };
    }
    if (unroutable || selected === null) {
      const connection = this.#requireConnection(deploymentId, catalog);
      return { kind: "unroutable", connection };
    }
    // Total, and not redundant with the check above: the two reads are separate
    // moments, and only this one is the resolution actually in hand.
    if (selected.resolved.deploymentId !== deploymentId) return { kind: "superseded" };
    return { kind: "resolved", selected };
  }

  /**
   * One Deployment's stored credential changed.
   *
   * `authentication-required` is latched: the Host refused, and the client in
   * hand never asks again. A credential that arrives after that — the person
   * signed in again — therefore reaches the Host only through a new
   * attachment, so the refused one is replaced here. Every other change is an
   * ordinary redraw.
   */
  async #hostCredentialChanged(state: HostOAuthState): Promise<void> {
    const id = state.connection.authority.document.deploymentId;
    if (state.status === "authorizing") {
      // The credential owner calls the invalidation hook before opening UI.
      await this.#republish();
      return;
    }
    if (
      state.status !== "signed-in" ||
      id !== this.#attachedDeploymentId ||
      (!this.#attachmentRefused &&
        this.#hostClient !== null &&
        !this.#changingLogins.has(id) &&
        state.viewLoginId === this.#route?.loginId)
    ) {
      await this.#republish();
      return;
    }
    await this.#replaceCredentialAttachment(id);
  }

  async #replaceCredentialAttachment(
    id: DeploymentId,
    previous = this.#attachmentAttempt,
  ): Promise<void> {
    try {
      const attempt = await this.#operations.run(async () => {
        if (!this.#isCurrentSelection(id, previous)) return null;
        return this.#selectLocallyNow(id, true);
      });
      if (attempt !== null) await this.#attachSelection(id, attempt);
    } catch {
      await this.#republish();
    }
  }

  guardCheckpointSession(current: CurrentCheckpointSession): CurrentCheckpointSession {
    return this.#denials?.guard(current) ?? current;
  }

  /** Stop showing this login before deleting its cached tasks and transcripts. */
  async #clearPrivateState(id: DeploymentId): Promise<void> {
    this.#changingLogins.add(id);
    if (this.#attachedDeploymentId === id) this.#connection?.setLocalScope(null);
    if (this.#state.selection.deploymentId === id && this.#state.selection.hostClient !== null) {
      this.#state = { ...this.#state, selection: { ...this.#state.selection, hostClient: null } };
      for (const listener of this.#listeners) listener();
    }
    this.#clearPhoneBrowser?.(id);
    await this.#denials?.invalidate(id);
  }

  #clearAccountPrivateState(): Promise<void> {
    return Promise.all(this.#accountDeploymentIds().map((id) => this.#clearPrivateState(id))).then(
      () => undefined,
    );
  }

  /** The Deployments this phone has through the account, which leave with it. */
  #accountDeploymentIds(): DeploymentId[] {
    return this.#state.catalog.deployments
      .filter(({ source }) => source.kind === "account")
      .map(({ authority }) => authority.document.deploymentId);
  }

  /** Deployments that stay signed in when leaving the account or switching to `next`. */
  #keptDeployments(
    catalog: DeploymentCatalog,
    next: DeploymentConnection["source"] | null = null,
  ): ReadonlySet<string> {
    return new Set(
      catalog.deployments
        .filter(
          ({ source }) =>
            source.kind === "manual" || (next !== null && sameConnectionSource(source, next)),
        )
        .map(({ authority }) => authority.document.deploymentId),
    );
  }

  async #clearLocalUserData(
    scope: MessageOutboxScope,
    review: MessageOutboxReview | null,
  ): Promise<void> {
    const cleared =
      (await this.#messageStorage
        .clear?.(scope, review)
        .catch(() => [] as readonly ClearedOutboxMessage[])) ?? [];
    for (const {
      scope: { deploymentId, viewerId: userId },
      command,
      localAttachmentUris,
    } of cleared) {
      const fileScope =
        command.type === "thread.start"
          ? {
              deploymentId,
              draftId: newTaskDraftId(command.chat),
              kind: "new-task" as const,
              userId,
            }
          : { deploymentId, threadId: command.threadId, userId };
      await Promise.resolve(this.#forgetMessageFiles?.(fileScope, localAttachmentUris)).catch(
        () => {
          /* Continue clearing the rest. */
        },
      );
    }
    await this.drafts.clearScope?.(scope).catch(() => {
      /* Draft error must not stop clearing choices. */
    });
  }

  async #clearOtherAccountData(
    scope: MessageOutboxScope,
    review: MessageOutboxReview | null,
  ): Promise<void> {
    await this.#clearLocalUserData(scope, review);
    if (this.#browsingChoiceStorage) clearBrowserPreferences(this.#browsingChoiceStorage, scope);
  }

  async #clearSignOutSuppressionNow(id: DeploymentId): Promise<void> {
    if (!this.#signedOut.has(id)) return;
    const remaining = this.#signedOutIds().filter((deploymentId) => deploymentId !== id);
    await this.#signedOutFile.write(remaining);
    this.#signedOut.delete(id);
  }

  #signedOutIds(): DeploymentId[] {
    return [...this.#signedOut].map((deploymentId) => DeploymentIdSchema.parse(deploymentId));
  }

  #disposeHostClient(): void {
    for (const [controller, { client }] of this.#integrationReturnControllers) {
      // A callback still waiting for its first attachment survives reattachment.
      if (client === null) continue;
      controller.abort(new IntegrationAuthorizationCancelledError());
      this.#integrationReturnControllers.delete(controller);
    }
    this.#hostClientDetach?.();
    this.#hostClientDetach = null;
    if (this.#hostClient) {
      this.#connection?.setLocalScope(null);
      disposeMessageOutbox(this.#hostClient);
    }
    this.#hostClient?.dispose();
    this.#hostClient = null;
    this.#route = null;
    this.#attachmentGeneration = -1;
    this.#attachmentRefused = false;
    this.#attachmentState = null;
    this.#attachmentConnected = false;
  }

  #releaseAttachment(): void {
    this.#attachmentAttempt += 1;
    this.#locallyActivatedAttempt = null;
    this.#initialAttachment = null;
    this.#initialShell?.resolve();
    this.#initialShell = undefined;
    this.#disposeHostClient();
    this.#connection?.dispose();
    this.#connection = null;
    this.#attachedDeploymentId = null;
  }

  #isCurrentSelection(id: DeploymentId, attempt: number): boolean {
    return (
      !this.#disposed && this.#attachedDeploymentId === id && this.#attachmentAttempt === attempt
    );
  }

  #sessionAllowed(id: DeploymentId, action: "use" | "establish"): boolean {
    if (this.#signedOut.has(id) || this.#iphoneApps?.removedDeploymentId?.() === id) return false;
    return action === "use"
      ? !this.#refused.has(id)
      : this.#iphoneApps?.automaticSignInAllowed?.() !== false;
  }

  /**
   * Reads the attachment's own state off the client, and answers whether it
   * changed. "Reconnecting" is not a state a Host client has: it is dialling
   * after having been connected once, which only this side remembers. A drop
   * still inside the client's hold stays "connected", as it does everywhere.
   */
  #readAttachment(hostClient: HostClient): boolean {
    const snapshot = hostClient.getSnapshot();
    if (snapshot.connection === "connected") this.#attachmentConnected = true;
    const state: DeploymentAttachment =
      !this.#route?.evidence && this.#attachmentState === "offline"
        ? "offline"
        : snapshot.connection === "connecting"
          ? this.#attachmentConnected
            ? snapshot.connectionInterrupted
              ? "reconnecting"
              : "connected"
            : "connecting"
          : snapshot.connection;
    const refused = snapshot.session === "authentication-required";
    if (refused && !this.#attachmentRefused && this.#attachedDeploymentId !== null) {
      const id = this.#attachedDeploymentId;
      void this.#clearPrivateState(id);
      const route = this.#route;
      const throughAccount =
        route?.selected?.resolved.access === "connect" &&
        route.connection.source.kind === "account" &&
        route.selected;
      if (throughAccount) void this.#refusedThroughAccount(id, throughAccount).catch(noop);
      // A session bound to this phone ends with removal and with expiry alike;
      // neither may sign back in on its own. Removal then arrives as 4010.
      else if (this.#iphoneApps?.enrolledDeploymentId() === id && !this.#signedOut.has(id)) {
        this.#authorizationEpoch += 1;
        this.#markSignedOut(id);
        void this.#operations
          .run(() => this.#signedOutFile.write(this.#signedOutIds()))
          .catch(noop);
      }
    }
    if (state === this.#attachmentState && refused === this.#attachmentRefused) return false;
    this.#attachmentState = state;
    this.#attachmentRefused = refused;
    return true;
  }

  /**
   * The address stays when Opensteer switches computers, so the one that refused this phone's
   * sign-in may be another one, which the account names. Attached anew, this phone asks it.
   */
  async #refusedThroughAccount(id: DeploymentId, refused: SelectedAttachment): Promise<void> {
    if (this.#signedOut.has(id)) return;
    const attempt = this.#attachmentAttempt;
    this.#refused.add(id);
    await this.directoryRefresh.refreshNow("host-moved").catch(noop);
    const known = this.#state.catalog.deployments.find(
      ({ authority }) => authority.document.deploymentId === id,
    );
    // Another one's address attaches by itself.
    if (known && isSameHost(refused.connection.authority, known.authority))
      await this.#replaceCredentialAttachment(id, attempt);
  }

  #markSignedOut(id: DeploymentId): void {
    this.#signedOut.add(id);
    this.#refused.delete(id);
  }

  async #viewLoginId(connection: DeploymentConnection): Promise<string | undefined> {
    const id = connection.authority.document.deploymentId;
    const attempt = this.#attachmentAttempt;
    if (this.#cacheIdentityFailureAttempt === attempt) return undefined;
    try {
      return await this.#host.credentials.viewLoginId?.(connection);
    } catch (error) {
      if (this.#isCurrentSelection(id, attempt)) {
        this.#cacheIdentityFailureAttempt = attempt;
        this.#recordLoginIdFailure(error);
      }
      return undefined;
    }
  }

  #recordLoginIdFailure(cause: unknown): void {
    this.#storageFailure = new Error(
      "Offline tasks and pending messages are unavailable for this sign-in.",
      {
        cause,
      },
    );
  }

  /**
   * Checks the open attachment against what the catalog now says, on every
   * revision.
   *
   * Compare the resolved key as well as the generation, including transitions
   * between a local-only client and the first usable route.
   */
  #reconcileAttachment(): Promise<void> {
    return this.#operations.run(async () => {
      try {
        const deploymentId = this.#attachedDeploymentId;
        if (deploymentId === null) {
          await this.#republish();
          return;
        }
        const catalog = await this.catalog.load();
        const connection = catalog.deployments.find(
          ({ authority }) => authority.document.deploymentId === deploymentId,
        );
        if (!connection) {
          await this.#forgetRemovedSelectionNow();
          return;
        }
        if (catalog.selectedDeploymentId !== deploymentId) {
          const selected = catalog.deployments.find(
            ({ authority }) => authority.document.deploymentId === catalog.selectedDeploymentId,
          );
          if (selected === undefined) {
            await this.#deselectNow();
            return;
          }
          const id = selected.authority.document.deploymentId;
          const attempt = await this.#selectLocallyNow(id, false);
          if (attempt !== null) void this.#attachSelection(id, attempt).catch(noop);
          return;
        }
        await this.#resolve(deploymentId);
        const sameRoute = this.#sameRoute();
        if (
          sameRoute &&
          (!this.#route || sameConnectionSource(this.#route.connection.source, connection.source))
        ) {
          await this.#republish();
          return;
        }
        // A move can replace the route while the person's Sign in is still in flight.
        // Only the same Account on this selection inherits that tap.
        const signingIn = this.#initialAttachment?.signingIn;
        const attempt = await this.#selectLocallyNow(deploymentId, this.#connection !== null);
        if (attempt !== null)
          void this.#attachSelection(deploymentId, attempt, {
            establishPersonal: !!signingIn && sameConnectionSource(signingIn, connection.source),
          }).catch(noop);
      } catch {
        // A revision this release cannot resolve leaves the phone detached and
        // saying so, rather than holding a client for a route that is gone.
        this.#disposeHostClient();
        await this.#republish().catch(() => undefined);
      }
    });
  }

  async #establishPersonalSession(
    selected: SelectedAttachment,
    sameSelection: () => boolean,
    credentialRevision: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const id = selected.resolved.deploymentId;
    const current = () => sameSelection() && this.#sessionAllowed(id, "establish");
    const established = await this.sessionExchange.establish(
      selected.resolved,
      signal ? { signal } : undefined,
    );
    const session = personalSessionFrom(id, established);
    return this.#operations.run(async () => {
      if (!current() || credentialRevision !== this.#credentialRevision) return false;
      await this.sessions.save(session);
      if (current()) {
        this.#refused.delete(id);
        return true;
      }
      await this.sessions.clear(id);
      this.#credentialsGeneration += 1;
      return false;
    });
  }

  /** Short-lived commands have no controller to verify their destination for them. */
  async #verifiedCommandClient(
    connection: DeploymentConnection,
    timeoutMs?: number,
  ): Promise<HostClient | null> {
    if (!(await this.#host.credentials.held(connection))) return null;
    const resolved = resolveConnection(connection, null, { authorization: null });
    const agreement = await this.#host.verifyEpoch(
      resolved,
      connection,
      timeoutMs === undefined ? undefined : { timeoutMs },
    );
    if (agreement === "unreachable") throw new HostTransportError("unreachable");
    if (typeof agreement === "string") throw new CapabilityVerificationError(agreement);
    const authorization = createHostAuthorization(() => this.#authorizationFor(connection));
    if ((await authorization.current()) === null) return null;
    return this.#host.attach({
      authorization,
      capabilities: agreement.capabilities,
      connection,
      origin: resolved.origin,
    });
  }

  async #revokePersonalSession(connection: DeploymentConnection, removed = false): Promise<void> {
    const deploymentId = connection.authority.document.deploymentId;
    const attached =
      this.#attachedDeploymentId === deploymentId && this.#route?.evidence
        ? this.#hostClient
        : null;
    const client = attached ?? (await this.#verifiedCommandClient(connection));
    if (!client) return;
    try {
      const listed = await client.rpc["sessions.list"]({});
      if (!listed.ok && removed && listed.error.code === "unauthorized") return;
      // A Home that waits for its company lists no sessions, but still ends the one that asks.
      if (!listed.ok && listed.error.reason === companyGateReason) {
        unwrapRpcResult(await client.rpc["auth.signOut"]({}));
        return;
      }
      if (!listed.ok) {
        // The Home's refusal in its words when it wrote one for the person; never a raw fault.
        let refusal: unknown;
        try {
          unwrapRpcResult(listed);
        } catch (error) {
          refusal = error;
        }
        throw new Error(
          homeFailureText(refusal, "That Opensteer would not list this phone's session."),
        );
      }
      const own = listed.data.sessions.find((session) => session.current);
      if (own === undefined || (removed && own.deviceId)) return;
      await client.dispatch({
        idempotencyKey: mutationIdempotencyKey("session"),
        sessionId: own.id,
        type: "session.revoke",
      });
    } catch (error) {
      if (!(removed && error instanceof HostClientRequestError && error.status === 401))
        throw error;
    } finally {
      if (client !== attached) client.dispose();
    }
  }

  /** Takes this phone from `id` when it is a device there; synchronous, so nothing awaits first. */
  #stopIphoneApps(id: DeploymentId): IphoneAppsStopped | null {
    const owner = this.#iphoneApps;
    return owner !== null && owner.enrolledDeploymentId() === id ? owner.stop() : null;
  }

  async #tellHostIphoneStopped(
    stopped: IphoneAppsStopped | null,
  ): Promise<IphoneLeaveOutcome | null> {
    return stopped === null || this.#iphoneApps === null
      ? null
      : this.#iphoneApps.tellHost(stopped);
  }

  /**
   * The Mac another personal computer lives on, for the computer list: one request
   * over that computer's own route and credential, through a client that never
   * opens a socket and is disposed at once. The selection and its attachment
   * are untouched. Unreachable, refused, signed out or slow is null.
   */
  async readHomeName(
    deploymentId: DeploymentId | string,
    deadlineMs = 3_000,
  ): Promise<string | null> {
    const id = DeploymentIdSchema.parse(deploymentId);
    // The computer on screen answers from its own snapshot.
    if (id === this.#state.selection.deploymentId || id === this.#attachedDeploymentId) return null;
    const connection = this.#state.catalog.deployments.find(
      ({ authority }) => authority.document.deploymentId === id,
    );
    if (!connection) return null;
    const client = await this.#verifiedCommandClient(connection, deadlineMs).catch(() => null);
    if (!client) return null;
    try {
      const result = await withTimeout(client.rpc["attention.get"]({}), deadlineMs, {
        timeoutError: () => new Error("The computer did not answer in time."),
      });
      return result.ok ? (result.data.homeName ?? null) : null;
    } catch {
      return null;
    } finally {
      client.dispose();
    }
  }

  /** Works on a Host this phone can't attach to, which is when it's needed most. */
  desktopUpdates(deploymentId: DeploymentId): DesktopUpdates {
    const existing = this.#desktopUpdates.get(deploymentId);
    if (existing) return existing;
    const created = this.#host.desktopUpdates({
      catalog: this.catalog,
      deploymentId,
      authorizationHeader: (connection) => this.#authorizationFor(connection),
    });
    this.#desktopUpdates.set(deploymentId, created);
    return created;
  }

  #requireConnection(
    deploymentId: DeploymentId,
    catalog: DeploymentCatalog = this.#state.catalog,
  ): DeploymentConnection {
    const connection = catalog.deployments.find(
      ({ authority }) => authority.document.deploymentId === deploymentId,
    );
    if (!connection) throw new Error("That Opensteer is no longer in this app's list.");
    return connection;
  }

  /** The header this Deployment's requests carry, or null when it has none. */
  async #authorizationFor(
    connection: DeploymentConnection,
    expectedLoginId?: string,
  ): Promise<string | null> {
    const deploymentId = connection.authority.document.deploymentId;
    if (!this.#sessionAllowed(deploymentId, "use")) return null;
    try {
      const value = await this.#host.credentials.authorization(connection, expectedLoginId);
      if (!this.#sessionAllowed(deploymentId, "use")) return null;
      if (
        expectedLoginId === undefined &&
        this.#credentialsHeld.has(deploymentId) &&
        this.#credentialsHeld.get(deploymentId) !== (value !== null)
      ) {
        this.#credentialsGeneration += 1;
      }
      return value;
    } catch (error) {
      if (
        error instanceof ClientOperationError &&
        error.failure.reason === "login-storage-unavailable" &&
        this.#credentialsHeld.get(deploymentId) !== null
      ) {
        this.#credentialsGeneration += 1;
      }
      throw error;
    }
  }

  /**
   * Asks the route the attachment actually uses what it is, and lands the
   * answer only if that route is still the route. A verdict about an address
   * this phone has since stopped using would name a repair for a place nobody
   * is talking to.
   */
  async #checkProtocolEpoch(
    selected: SelectedAttachment,
    generation: number,
    deploymentId: DeploymentId,
    attempt: number,
    current?: () => boolean,
    verifyOptions?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<ProtocolVerificationOutcome> {
    const agreement = await this.#host.verifyEpoch(
      selected.resolved,
      selected.connection,
      verifyOptions,
    );
    // Connect keeps the same address through a move. Only the signed-in Account can
    // name its new Host. A changed catalog retires this attempt and verifies the new one.
    if (
      agreement === "identity-mismatch" &&
      selected.resolved.access === "connect" &&
      selected.connection.source.kind === "account"
    ) {
      await this.directoryRefresh.refreshNow("host-moved").catch(noop);
    }
    if (
      verifyOptions?.signal?.aborted ||
      current?.() === false ||
      !this.#isCurrentSelection(deploymentId, attempt) ||
      generation !== this.#fence.generation
    ) {
      return "superseded";
    }
    if (agreement === "unreachable") {
      this.#attachmentState = "offline";
      await this.#republish();
      return "unreachable";
    }
    if (typeof agreement === "string") {
      if (agreement === "identity-mismatch") {
        void this.#clearPrivateState(deploymentId);
      }
      this.#verification.set(deploymentId, agreement);
      // Keep the selected Deployment and its repair, but revoke this attachment's
      // transports and authorization, including credential reads already awaiting storage.
      this.#attachmentAttempt += 1;
      this.#disposeHostClient();
      await this.#republish();
      return agreement;
    }
    if (this.#verification.delete(deploymentId)) {
      await this.#republish();
    }
    if (
      verifyOptions?.signal?.aborted ||
      current?.() === false ||
      !this.#isCurrentSelection(deploymentId, attempt) ||
      generation !== this.#fence.generation
    ) {
      return "superseded";
    }
    return agreement;
  }

  #republish(): Promise<void> {
    if (this.#disposed || !this.#initialized) return Promise.resolve();
    this.#publishNeeded = true;
    return (this.#publication ??= Promise.resolve().then(async () => {
      try {
        while (this.#publishNeeded && !this.#disposed) {
          this.#publishNeeded = false;
          await this.#publishSnapshot();
        }
      } finally {
        this.#publication = undefined;
      }
    }));
  }

  async #publishSnapshot(): Promise<void> {
    const catalogGen = this.#catalogGeneration;
    const accountGen = this.#accountGeneration;
    const loadCatalog = catalogGen !== this.#loadedCatalogGeneration;
    const loadAccount = accountGen !== this.#loadedAccountGeneration;
    let loadedCatalog: DeploymentCatalog | undefined;
    let loadedAccount: DesktopAccountAuthState | undefined;
    if (loadCatalog && loadAccount) {
      [loadedCatalog, loadedAccount] = await Promise.all([this.catalog.load(), this.oauth.state()]);
    } else if (loadCatalog) {
      loadedCatalog = await this.catalog.load();
    } else if (loadAccount) {
      loadedAccount = await this.oauth.state();
    }
    if (this.#disposed) return;

    let catalog = this.#state.catalog;
    if (loadedCatalog !== undefined) {
      if (loadedCatalog.revision < this.#state.catalog.revision) return;
      this.#loadedCatalogGeneration = catalogGen;
      const isInitialEmpty =
        !this.#catalogLoaded &&
        loadedCatalog.revision === 0 &&
        loadedCatalog.deployments.length === 0 &&
        loadedCatalog.selectedDeploymentId === null &&
        loadedCatalog.updatedAt === null;
      const catalogChanged =
        !isInitialEmpty &&
        (!this.#catalogLoaded || loadedCatalog.revision !== this.#state.catalog.revision);
      this.#catalogLoaded = true;
      if (catalogChanged) catalog = loadedCatalog;
      // A Deployment that left the catalog takes this iPhone's sharing with it, decided before
      // anything below detaches it. There is no credential left to tell its Host with.
      const enrolled = this.#iphoneApps?.enrolledDeploymentId() ?? null;
      if (
        enrolled !== null &&
        !catalog.deployments.some(({ authority }) => authority.document.deploymentId === enrolled)
      ) {
        this.#iphoneApps?.stop();
      }
      // Hide a removed/replaced authority before publishing its new catalog context.
      if (catalogChanged) {
        for (const previous of this.#state.catalog.deployments) {
          const id = previous.authority.document.deploymentId;
          const current = catalog.deployments.find(
            ({ authority }) => authority.document.deploymentId === id,
          );
          const sameSource = current && sameConnectionSource(previous.source, current.source);
          const sameHost = current && isSameHost(previous.authority, current.authority);
          if (!sameSource) this.#refused.delete(id);
          else if (!sameHost && !this.#signedOut.has(id) && this.#credentialsHeld.get(id) === true)
            this.#refused.add(id);
          if (!(sameSource && sameHost) && !this.#changingLogins.has(id))
            void this.#clearPrivateState(id);
        }
      }
    }

    let account = this.#state.account;
    if (loadedAccount !== undefined) {
      this.#loadedAccountGeneration = accountGen;
      if (!sameAccountState(this.#state.account, loadedAccount)) {
        account = loadedAccount;
      }
    }

    const credentialsGen = this.#credentialsGeneration;
    const missingCredential = catalog.deployments.some(
      ({ authority }) => !this.#credentialsHeld.has(authority.document.deploymentId),
    );
    if (credentialsGen !== this.#loadedCredentialsGeneration || missingCredential) {
      const credentials = await Promise.all(
        catalog.deployments.map(async (connection) => {
          try {
            return await this.#host.credentials.held(connection);
          } catch (error) {
            if (
              !(error instanceof ClientOperationError) ||
              error.failure.reason !== "login-storage-unavailable"
            )
              throw error;
            return null;
          }
        }),
      );
      if (this.#disposed) return;
      this.#credentialsHeld.clear();
      catalog.deployments.forEach((connection, index) => {
        this.#credentialsHeld.set(connection.authority.document.deploymentId, credentials[index]!);
      });
      this.#loadedCredentialsGeneration = credentialsGen;
    }

    const attachedId = this.#attachedDeploymentId;
    const previousRows = this.#state.rows;
    const previousById =
      previousRows.length > 0
        ? new Map(previousRows.map((row) => [row.deploymentId, row] as const))
        : null;
    let rowsChanged = catalog.deployments.length !== previousRows.length;
    const nextRows: DeploymentRow[] = catalog.deployments.map((connection, index) => {
      const deploymentId = connection.authority.document.deploymentId;
      const attached = deploymentId === attachedId;
      const held = this.#credentialsHeld.get(deploymentId);
      const candidate = describeDeploymentRow(connection, {
        attachment: attached ? this.#attachmentState : null,
        credentialed:
          held === true &&
          this.#sessionAllowed(deploymentId, "use") &&
          !(this.#attachmentRefused && attached),
        sessionFailure:
          held === null
            ? "unavailable"
            : attached
              ? (this.#sessionFailures.get(deploymentId) ?? null)
              : null,
        signedOut: this.#signedOut.has(deploymentId) || (this.#attachmentRefused && attached),
        verification: this.#verification.get(deploymentId) ?? null,
      });
      const existing = previousById?.get(deploymentId);
      const row =
        existing !== undefined && sameDeploymentRow(existing, candidate) ? existing : candidate;
      if (!rowsChanged && row !== previousRows[index]) rowsChanged = true;
      return row;
    });
    const rows: readonly DeploymentRow[] = rowsChanged ? nextRows : previousRows;

    const subject = account.account.identity?.subject ?? null;
    const accountChanged = subject !== this.#accountSubject;
    if (accountChanged) {
      this.#setDirectoryIdentity(subject);
      // A sign-in is the one trigger that must not wait out the refresh
      // cooldown: the list is empty until the directory lands, and there is
      // nothing else on the Deployments screen to ask for it.
      if (subject !== null) void this.directoryRefresh.refreshNow("account-state").catch(noop);
    }
    const connection =
      attachedId === null
        ? null
        : (catalog.deployments.find(
            ({ authority }) => authority.document.deploymentId === attachedId,
          ) ?? null);
    if (this.#connection && connection && attachedId !== null) {
      if (this.#hostClient)
        nameConnectionFromHost(this.#connection, this.#hostClient.getSnapshot());
      const current = this.#connection.getSnapshot();
      const asleep = this.#effectiveAsleep(attachedId, connection);
      const signedOut = connection.mainComputerSignedOut === true;
      const name = connectionName(this.#connection, this.#listedName(attachedId, connection));
      if (current.signedOut !== signedOut || current.asleep !== asleep || current.name !== name) {
        this.#connection.setPresentation({
          name,
          target: current.target,
          route: current.route,
          asleep,
          signedOut,
        });
      }
    }
    const previous = this.#state;
    const prevSelection = previous.selection;
    const session =
      this.#connection === null
        ? null
        : prevSelection.session?.connection === this.#connection
          ? prevSelection.session
          : { connection: this.#connection };
    const selectedRow =
      attachedId === null ? null : (rows.find((row) => row.deploymentId === attachedId) ?? null);
    const hostClient =
      attachedId !== null &&
      !this.#changingLogins.has(attachedId) &&
      selectedRow &&
      !selectedRow.verification &&
      selectedRow.status !== "needs-sign-in" &&
      (this.#route?.evidence || this.#hostClient?.getSnapshot().session === "authenticated")
        ? this.#hostClient
        : null;
    const selectionStatus: MobileSelection["status"] = this.#selectionReady ? "ready" : "loading";
    const selection: MobileSelection =
      prevSelection.session === session &&
      prevSelection.connection === connection &&
      prevSelection.deploymentId === attachedId &&
      prevSelection.hostClient === hostClient &&
      prevSelection.row === selectedRow &&
      prevSelection.status === selectionStatus
        ? prevSelection
        : {
            session,
            connection,
            deploymentId: attachedId,
            hostClient,
            row: selectedRow,
            status: selectionStatus,
          };
    if (
      previous.pendingComputer === this.#pendingComputer &&
      previous.account === account &&
      previous.accountSignIn === this.#accountSignIn &&
      previous.catalog === catalog &&
      previous.directory === this.#directoryState &&
      previous.rows === rows &&
      previous.selection === selection &&
      previous.signInHint === this.#signInHint &&
      previous.storageFailure === this.#storageFailure
    ) {
      return;
    }
    this.#state = {
      pendingComputer: this.#pendingComputer,
      account,
      accountSignIn: this.#accountSignIn,
      catalog,
      directory: this.#directoryState,
      rows,
      selection,
      signInHint: this.#signInHint,
      storageFailure: this.#storageFailure,
    };
    for (const listener of this.#listeners) listener();
  }

  #effectiveAsleep(id: DeploymentId, connection: DeploymentConnection | undefined): boolean {
    if (connection?.mainComputerAsleep !== true) return false;
    if (
      this.#asleepClearedAtDirectoryRevision?.deploymentId === id &&
      this.#asleepClearedAtDirectoryRevision.revision === this.#directoryReadRevision
    ) {
      return false;
    }
    return true;
  }

  /** The computer it runs on as the account's list says; one added by its address as it was named. */
  #listedName(id: DeploymentId, connection: DeploymentConnection | undefined): string | null {
    return connection?.source.kind === "manual"
      ? connection.name
      : destinationComputer(this.#directoryState.destination, id);
  }

  async #syncDirectory(): Promise<void> {
    const before = await this.oauth.state();
    const subject = before.account.identity?.subject ?? null;
    if (subject !== this.#accountSubject) this.#setDirectoryIdentity(subject);
    if (subject === null) {
      await this.#republish();
      // Preserve the refresh service's existing signed-out error while keeping
      // the visible directory state empty and idle.
      await this.accountDirectory.sync();
      return;
    }

    const generation = ++this.#directoryGeneration;
    this.#directoryState = LOADING_DIRECTORY_STATE;
    await this.#republish();
    try {
      const [result] = await Promise.all([
        this.accountDirectory.sync(),
        this.#syncAccountSignInProvider(),
      ]);
      await this.oauth.reconcileCatalog();
      const after = await this.oauth.state();
      const afterSubject = after.account.identity?.subject ?? null;
      if (afterSubject !== subject) {
        this.#setDirectoryIdentity(afterSubject);
        await this.#republish();
        return;
      }
      if (this.#disposed || generation !== this.#directoryGeneration) return;
      await this.#removeEntriesNotOwned();
      if (this.#disposed || generation !== this.#directoryGeneration) return;
      this.#directoryIds = result.syncedDeploymentIds;
      this.#directoryReadRevision += 1;
      this.#directoryState = {
        detail: null,
        status: "ready",
        unavailable: result.unavailable,
        destination: result.destination,
      };
      await this.#maybeSelectFreshSingleton();
      await this.#republish();
    } catch (error) {
      const after = await this.oauth.state();
      const afterSubject = after.account.identity?.subject ?? null;
      if (afterSubject !== subject) {
        this.#setDirectoryIdentity(afterSubject);
        await this.#republish();
        return;
      }
      if (!this.#disposed && generation === this.#directoryGeneration) {
        this.#directoryState = {
          detail: (() => {
            const issue = clientIssue(error, { operation: "read", label: "your computers" });
            return issue ? presentClientIssue(issue).title : null;
          })(),
          status: "error",
          unavailable: [],
        };
        await this.#republish();
      }
      throw error;
    }
  }

  /**
   * A saved entry the signed-in account does not own leaves this phone with its login here once
   * the account is read: the directory's own reconciliation drops another account's entries,
   * and this drops an address an earlier release saved by hand.
   */
  async #removeEntriesNotOwned(): Promise<void> {
    if (this.oauth.accountIdentity() === null) return;
    const catalog = await this.catalog.load();
    const unowned = catalog.deployments.filter(({ source }) => source.kind === "manual");
    for (const { authority } of unowned) {
      const id = authority.document.deploymentId;
      await this.#clearPrivateState(id);
      await this.#integrationAttempts.clear(id);
      await this.#notificationPreviews?.clear(id);
      await this.#operations
        .run(async () => {
          const review = await this.#messageStorage.review?.({ only: id }).catch(() => null);
          await this.#removeNow(id, { revoke: false, removed: false }, review ?? null);
        })
        .catch(noop);
    }
  }

  async #syncAccountSignInProvider(): Promise<void> {
    if (this.oauth.accountIdentity()?.signInProvider) return;
    const read = await this.accountDirectory.readAccountProfile().catch(() => null);
    if (!read || this.#disposed) return;
    await this.oauth
      .setAccountSignInProvider(read.identity, read.profile.signInProvider ?? null)
      .catch(noop);
  }

  #setDirectoryIdentity(subject: string | null): void {
    this.#accountSubject = subject;
    this.#directoryIds = [];
    this.#directoryGeneration += 1;
    this.#directoryState = idleDirectoryState();
  }
}

function noop(): void {
  return undefined;
}

const IDLE_DIRECTORY_STATE: MobileDirectoryState = {
  detail: null,
  status: "idle",
  unavailable: [],
};
const LOADING_DIRECTORY_STATE: MobileDirectoryState = {
  detail: null,
  status: "loading",
  unavailable: [],
};

function idleDirectoryState(): MobileDirectoryState {
  return IDLE_DIRECTORY_STATE;
}

function sameAccountState(left: DesktopAccountAuthState, right: DesktopAccountAuthState): boolean {
  if (left === right) return true;
  const a = left.account;
  const b = right.account;
  if (a.available !== b.available || a.detail !== b.detail || a.status !== b.status) return false;
  if (a.identity === b.identity) return true;
  if (a.identity === null || b.identity === null) return false;
  return (
    a.identity.issuer === b.identity.issuer &&
    a.identity.subject === b.identity.subject &&
    a.identity.email === b.identity.email &&
    a.identity.signInProvider === b.identity.signInProvider
  );
}

function sameDeploymentRow(left: DeploymentRow, right: DeploymentRow): boolean {
  return (
    left === right ||
    (left.deploymentId === right.deploymentId &&
      left.accountManaged === right.accountManaged &&
      left.kindLabel === right.kindLabel &&
      left.name === right.name &&
      left.origin === right.origin &&
      left.signIn === right.signIn &&
      left.signedOut === right.signedOut &&
      left.sessionFailure === right.sessionFailure &&
      left.verification === right.verification &&
      left.status === right.status &&
      left.remoteAccessOff === right.remoteAccessOff)
  );
}

/**
 * What one attempt to resolve a Deployment found. `superseded` is not a
 * failure: it says the question was overtaken, and the only safe answer to an
 * overtaken question is to ask it again.
 */
type Resolution =
  | { readonly kind: "resolved"; readonly selected: SelectedAttachment }
  | { readonly kind: "superseded" }
  | { readonly kind: "unroutable"; readonly connection: DeploymentConnection };

interface AttachmentOptions {
  readonly establishPersonal?: boolean;
}

type AttachmentOutcome =
  | { readonly kind: "attached" }
  | { readonly kind: "unroutable" }
  | {
      readonly attempt: number;
      readonly generation: number;
      readonly kind: "needs-credential";
    }
  | { readonly kind: "superseded" }
  | { readonly kind: "verification-failed"; readonly verification: HostVerification }
  | { readonly error: unknown; readonly kind: "session-failed" };

type VerifiedHost = Exclude<HostEpochAgreement, string>;

/** One client owns this route and its verification for exactly one local login. */
interface MobileRoute {
  readonly connection: DeploymentConnection;
  readonly selected: SelectedAttachment | null;
  readonly loginId: string | undefined;
  readonly accountLoginId: string | undefined;
  readonly current: () => boolean;
  evidence: VerifiedHost | null;
}

type ProtocolVerificationOutcome = HostEpochAgreement | "superseded";

function sessionFailureOf(error: unknown): HostSessionExchangeFailure {
  return error instanceof HostSessionExchangeError ? error.outcome : "unavailable";
}

function sameConnectionSource(
  left: DeploymentConnection["source"],
  right: DeploymentConnection["source"],
): boolean {
  return (
    left.kind === right.kind &&
    (left.kind === "manual" ||
      (right.kind === "account" && left.issuer === right.issuer && left.subject === right.subject))
  );
}

function verificationFailureDetail(verification: HostVerification): string {
  switch (verification) {
    case "identity-mismatch":
      return "Sign-in was not started because this address answers as a different Opensteer.";
    case "host-too-old":
      return homeUpdateDetail("the computer your agents run on");
    case "client-too-old":
      return phoneUpdateDetail;
  }
}

export function detachedSelection(status: MobileSelection["status"] = "ready"): MobileSelection {
  return { connection: null, deploymentId: null, hostClient: null, row: null, status };
}

function signedOutAccountState(): DesktopAccountAuthState {
  return {
    account: { available: false, detail: null, identity: null, status: "signed-out" },
    schemaVersion: 2,
  };
}

/** The message a screen shows for a failed operation, with nothing leaked. */
