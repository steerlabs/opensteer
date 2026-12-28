import { presentReadFailure } from "@opensteer/client/feedback";
import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import { runsOnName } from "@opensteer/control-plane-protocol";
import { CompanyAttachRefusal } from "../company/company-attach.js";
import {
  deploymentStatusFromPersonalStack,
  deploymentStatusSelectable,
  placeStatus,
} from "@opensteer/protocol/deployment-status";
import {
  DeploymentAccessSnapshotSchema,
  type AccountSignInChoice,
  type DeploymentAccessFailure,
  type DeploymentAccessSnapshot,
  type DeploymentAccessUnavailable,
  type DeploymentConnectionAction,
  type DeploymentStatusInfo,
  type DesktopAccountAuthState,
  type DesktopAddDirectRouteInput,
  type DesktopConnectPrivateDeploymentInput,
  type DesktopPersonalAccountLinkStatus,
  type DesktopCreatePersonalDeploymentInput,
  type DesktopPersonalDeploymentStatus,
  type DesktopMainComputerStanding,
} from "@opensteer/protocol/desktop";
import {
  ConnectionAttachment,
  detachedAttachmentStatus,
  type ConnectionAttachmentSnapshot,
} from "./connection-attachment.js";
import { classifyClientFailure, type AccountDestination } from "@opensteer/client/connections";
import type { CatalogProjection, DeploymentAccessCatalogDeployment } from "./access-projection.js";
import type { EraseTarget } from "../app/personal-data-reset.js";
import type { HostSessionObservation } from "@opensteer/client/auth";
import {
  emptyMarks,
  mainComputerStanding,
  MainComputerReconciler,
  type MainComputerFacts,
  type MainComputerMarks,
  type MainComputerMarksStore,
  type MainComputerStanding,
  type PendingSignOut,
  type SignOutIntentStore,
  type StoredMainComputerMarks,
} from "./main-computer.js";

export type { CatalogProjection, DeploymentAccessCatalogDeployment } from "./access-projection.js";

type DeploymentAccessFailureClassification = "blocked" | "transient";

export interface ClassifiedDeploymentAccessFailure {
  readonly classification: DeploymentAccessFailureClassification;
  readonly code: string;
  readonly detail: string;
}

interface AccountPort {
  readonly available: boolean;
  /** The Opensteer website this build's account is managed on, where checkout happens. */
  readonly portalOrigin?: string | null;
  beginReauthorization(): Promise<DesktopAccountAuthState>;
  /** `provider`: what the person chose in the app, which the sign-in page goes straight to. */
  beginSignIn(provider?: AccountSignInChoice): Promise<DesktopAccountAuthState>;
  /** The waiting sign-in's address in the browser; null when none is waiting. */
  signInUrl?(): string | null;
  /** Opens the waiting sign-in in the browser again. */
  reopenSignIn?(): Promise<void>;
  currentState(): Promise<DesktopAccountAuthState>;
  signOut(): Promise<DesktopAccountAuthState>;
  /**
   * Whether the last sign-out left the account's saved credential on disk, so a relaunch
   * would restore the account it signed out.
   */
  credentialRetained?(): boolean;
  subscribe(listener: (state: DesktopAccountAuthState) => void): () => void;
}

interface DirectorySyncOutcome {
  readonly changed: boolean;
  /** Where the account's Opensteer is, by the rule every app shares; null before a list is read. */
  readonly destination: AccountDestination | null;
  /** Ids of the Opensteers the Account lists as this account's own, from its latest read. */
  readonly owned: readonly string[];
  readonly unavailable: readonly DeploymentAccessUnavailable[];
}

export interface DirectoryPort {
  syncAccountDeployments(
    mode: "ambient" | "required",
    trigger: "account-change" | "check" | "manual" | "network" | "retry" | "startup" | "wake",
  ): Promise<DirectorySyncOutcome>;
}

interface CatalogPort {
  read(): Promise<CatalogProjection>;
  select(deploymentId: string): Promise<CatalogProjection>;
  subscribe(listener: () => void): () => void;
}

interface HostSessionPort {
  abandonAuthorization(deploymentId: string): void;
  closeCurrent(): Promise<void>;
  establish(deploymentId: string, interactive?: boolean): Promise<HostSessionObservation>;
  subscribe(listener: (observation: HostSessionObservation) => void): () => void;
}

interface PersonalPort {
  readonly status: DesktopPersonalDeploymentStatus;
  start(input?: DesktopCreatePersonalDeploymentInput): Promise<DesktopPersonalDeploymentStatus>;
  subscribe(listener: (status: DesktopPersonalDeploymentStatus) => void): () => void;
}

interface PersonalAccountPort {
  link(): Promise<DesktopPersonalAccountLinkStatus>;
  resetJournal(): Promise<DesktopPersonalAccountLinkStatus>;
  status(): Promise<DesktopPersonalAccountLinkStatus>;
  subscribe(listener: (status: DesktopPersonalAccountLinkStatus) => void): () => void;
  unlink(): Promise<DesktopPersonalAccountLinkStatus>;
}

interface DirectPort {
  addRoute(input: DesktopAddDirectRouteInput): Promise<CatalogProjection>;
  connect(input: DesktopConnectPrivateDeploymentInput): Promise<CatalogProjection>;
}

/**
 * What one check of a place added by hand found. Only `reachable` means the
 * place answered *as itself*; an answer from something else at its address is
 * a mismatch, never a success.
 */
export type DeploymentProbeOutcome =
  "client-too-old" | "host-too-old" | "identity-mismatch" | "reachable" | "unreachable";

interface DevicesPort {
  /** Opensteers this computer has joined as a device and not left. */
  joinedDeploymentIds(): Promise<ReadonlySet<string>>;
  subscribe(listener: () => void): () => void;
}

interface PlacesPort {
  /** Whether this computer has a network at all; without one, nothing is checked. */
  online(): boolean;
  /** Proves one place added by hand answers at its address as the same place. */
  probe(deploymentId: string, signal: AbortSignal): Promise<DeploymentProbeOutcome>;
}

/**
 * This Mac's own Opensteer as the main computer: what the one reconciler reads and drives.
 * Absent in a build or test that has none, and then nothing about the main computer runs.
 */
export interface MainComputerPort {
  /** This Mac's own Opensteer, from its record on disk, whether or not it runs. */
  localHome(): Promise<{ readonly deploymentId: string; readonly name: string | null } | null>;
  readonly marks: MainComputerMarksStore;
  /** Its Host's remote mode: whether the person's other devices can reach it. */
  reach(): Promise<"off" | "connect" | "private">;
  /** Lets the person's other devices reach it, through the account. */
  turnOnReach(): Promise<void>;
  /** Stops it the way quitting does, and leaves it able to start again. */
  park(): Promise<void>;
  /** Best-effort bounded lease release at the Account before `park()` stops it for Sign out. */
  releaseLease?(): Promise<void>;
  log?(event: string, error: unknown): void;
}

/**
 * Opensteer moving onto this Mac (`main-computer-move.ts`), and the Start new it can offer: what
 * the entry screens read beside where this Mac stands.
 */
export interface MainComputerMoveStandingPort {
  /** The account's Opensteer whose main computer's lease ran out, as last listed; else null. */
  startNewOffer(): NonNullable<DesktopMainComputerStanding["startNew"]> | null;
  move(): DesktopMainComputerStanding["move"];
  notice(): DesktopMainComputerStanding["notice"];
  subscribe(listener: () => void): () => void;
  /**
   * Stops the move acting for the account signed in until released, as the reconciler's
   * `suspend` does: once it resolves, nothing a move began before it is still under way on this
   * Mac's Home, and nothing more is done for that account.
   */
  suspend?(): Promise<() => void>;
}

export interface DeploymentAccessPorts {
  readonly account: AccountPort;
  readonly moves?: MainComputerMoveStandingPort;
  readonly catalog: CatalogPort;
  /** Whether this computer may join an Opensteer: IT can have tied it to one company. */
  readonly company?: {
    assertMayAttach(deploymentId: DeploymentId, signal: AbortSignal): Promise<void>;
  };
  readonly devices: DevicesPort;
  readonly direct: DirectPort;
  readonly directory: DirectoryPort;
  readonly hostSession: HostSessionPort;
  readonly mainComputer?: MainComputerPort;
  readonly personal: PersonalPort;
  readonly personalAccount: PersonalAccountPort;
  readonly places: PlacesPort;
  /**
   * Opens the app again, where the keychain refused this process; null where it gave its key. The
   * key is asked for once per process, so after a refusal every "Try again" is this: nothing here
   * can be read, signed in to or started until a new process has asked.
   */
  readonly askKeychainAgain: (() => Promise<void>) | null;
  /** Who a Sign out on this computer is for, until it finishes; any computer, main or not. */
  readonly signOutIntent?: SignOutIntentStore;
}

/** A check newer than this is shared rather than repeated. */
const checkFloorMilliseconds = 5_000;
/**
 * How long a checked answer is trusted. It is shorter than the Account's
 * two-minute liveness lease, so a list read inside it never calls a computer
 * that was heartbeating at the time asleep.
 */
const checkedAnswerLifetimeMilliseconds = 60_000;

/**
 * One foreground ask, by what it asks for. A kind that acts on something names it in `target`,
 * which the type requires; a kind with nothing to choose has none. Two asks are the same only
 * when both match: the same kind for another target is another ask.
 */
type ForegroundRequest =
  | {
      readonly kind: "create-personal" | "direct-connect" | "open-deployment";
      readonly target: string;
    }
  | { readonly kind: "account-sign-in"; readonly target: "reauthorize" | "sign-in" }
  | {
      readonly kind:
        | "cancel-sign-in"
        | "personal-account-link"
        | "personal-account-link-repair"
        | "personal-account-unlink"
        | "refresh-directory"
        | "sign-out-of-app";
      readonly target?: never;
    };
type ForegroundOperationKind = ForegroundRequest["kind"];

function sameRequest(left: ForegroundRequest, right: ForegroundRequest): boolean {
  return left.kind === right.kind && left.target === right.target;
}

export class DeploymentAccessService {
  readonly #listeners = new Set<(snapshot: DeploymentAccessSnapshot) => void>();
  readonly #ports: DeploymentAccessPorts;
  readonly #unsubscribers: Array<() => void> = [];
  #account = accountState({
    account: { available: false, detail: null, identity: null, status: "signed-out" },
    schemaVersion: 2,
  });
  #catalog: CatalogProjection = { deployments: [], revision: 0, selectedDeploymentId: null };
  #catalogFailure: string | null = null;
  #directoryCheck: Promise<void> | null = null;
  #joined: ReadonlySet<string> = new Set();
  readonly #handoffs = new Map<string, Promise<void> | "failed">();
  /** Why this computer's memberships are unknown; null once any read has succeeded. */
  #joinedFailure: string | null = null;
  #joinedKnown = false;
  #joinedRead = 0;
  #loadingJoined: Promise<boolean> = Promise.resolve(false);
  #directoryFailure: DeploymentAccessFailure | null = null;
  /** When the Account's list was last read successfully, or null if never. */
  #directoryReadAt: number | null = null;
  /**
   * The account whose list was read successfully, and the catalog read that projects it: the
   * list is known only once that read (or a newer one) applied without failing. A list read
   * whose projection failed, or one read for another account, is not a known list.
   */
  #accountList: {
    readonly who: AccountIdentity;
    readonly catalogRead: number;
    /** The Opensteers the Account listed as this account's own, this Mac's included. */
    readonly owned: readonly string[];
  } | null = null;
  /** The required directory read on its way, which another required read joins. */
  #requiredDirectoryRead: Promise<boolean> | null = null;
  /** When the last read of it finished, success or not: what the check floor counts from. */
  #directoryTriedAt: number | null = null;
  #disposed = false;
  readonly #now: () => number;
  #initialized = false;
  #operation: { readonly kind: ForegroundOperationKind } | null = null;
  /** The running operation and what it settles to: what a second ask for the same adopts. */
  #running: { readonly request: ForegroundRequest; readonly outcome: Promise<void> } | null = null;
  /** Settles when the slot next frees. */
  #ended = deferredSignal();
  #operationId = 0;
  #interactiveAttachment = false;
  #pendingAttachmentDeploymentId: string | null = null;
  #selecting: { readonly deploymentId: string } | null = null;
  #personal: DesktopPersonalDeploymentStatus | null = null;
  /**
   * Supervisor `ready` held back until the catalog reload that resumes a
   * pending local attachment, so no snapshot exposes `(ready, idle)`.
   */
  #stagedPersonal: DesktopPersonalDeploymentStatus | null = null;
  #publishingSuspended = false;
  #publishPending = false;
  #personalLink: DesktopPersonalAccountLinkStatus = unavailablePersonalAccountLink();
  readonly #probes = new Map<
    string,
    { readonly at: number; readonly outcome: DeploymentProbeOutcome }
  >();
  readonly #probing = new Map<
    string,
    { readonly abort: AbortController; readonly done: Promise<void> }
  >();
  #revision = 0;
  /** The newest catalog read: an older one finishing later must not undo it. */
  #catalogRead = 0;
  #catalogAppliedRead = 0;
  /** A selection moved elsewhere, owed to whichever read applies next. */
  #externalSelection = false;
  #attachment: ConnectionAttachment | null = null;
  #attachmentUnsubscribe: (() => void) | null = null;
  #unavailable: readonly DeploymentAccessUnavailable[] = [];
  /** Where the account's list says its Opensteer is, from the same read as `#unavailable`. */
  #destination: AccountDestination | null = null;
  /** The person pressed Sign in here, and that sign-in hasn't settled yet. */
  #signInStarted = false;
  /** The live account is gone but leaving devices or removing the saved sign-in failed. */
  #signOutIncomplete = false;
  /** This Mac's own Opensteer, from its record on disk; null when it has none. */
  #local: { readonly deploymentId: string; readonly name: string | null } | null = null;
  #marks: StoredMainComputerMarks = null;
  /** The account, and this Mac's Opensteer, a link was refused for: never asked again. */
  #refusedFor: string | null = null;
  #mainComputer: MainComputerReconciler | null = null;
  /**
   * The reconciler suspension held from launch while a Sign out that didn't finish is still
   * pending; released only once it is settled one way or the other.
   */
  #interruptedSignOut: (() => void) | null = null;
  #finishingSignOut: Promise<void> | null = null;
  /**
   * Who a Sign out here began for and hasn't finished, as saved on disk (`"unreadable"` when the
   * file is there but can't be read); null when none.
   */
  #signOutIntent: PendingSignOut | null = null;

  constructor(
    ports: DeploymentAccessPorts,
    options: {
      readonly now?: () => number;
      /** The reconciler's backoff timer; tests drive it. */
      readonly setTimer?: (run: () => void, ms: number) => () => void;
    } = {},
  ) {
    this.#ports = ports;
    this.#now = options.now ?? (() => Date.now());
    if (ports.mainComputer) {
      const main = ports.mainComputer;
      this.#mainComputer = new MainComputerReconciler(
        {
          facts: () => this.#mainComputerFacts(),
          link: async () => {
            const link = await ports.personalAccount.link();
            if (this.#disposed) return;
            this.#personalLink = link;
            this.#publish();
          },
          log: (event, error) => main.log?.(event, error),
          reach: () => main.reach(),
          readAccountList: async () => {
            const read = this.#requiredDirectoryRead ?? this.#refreshDirectory("required", "retry");
            await read;
            if (!this.#mainComputerFacts().accountKnown)
              throw new Error("The account's list of Opensteers could not be read.");
          },
          recordOwner: async (owner, current) => {
            const local = this.#local;
            // Unreadable marks are replaced only by a start the account's list backs.
            if (!local || !current() || this.#marks === "unreadable") return;
            await this.#writeMarks({
              ...this.#currentMarks(local.deploymentId),
              owner: { email: owner.email, issuer: owner.issuer, subject: owner.subject },
            });
          },
          refused: async (scope) => {
            // Recorded for the account and Opensteer the link was tried for, never for whoever
            // is signed in when the answer arrives.
            this.#refusedFor = refusalKeyOf(scope.account, scope.deploymentId);
            this.#publish();
            await this.#refreshDirectory("required", "manual");
          },
          resume: () => this.#resumeParked(),
          parkOther: () => this.#parkForItsOwner(),
          turnOnReach: () => main.turnOnReach(),
        },
        options.setTimer ? { setTimer: options.setTimer } : {},
      );
    }
    this.#unsubscribers.push(
      ports.account.subscribe((state) => {
        const previous = this.#account;
        this.#account = accountState(state);
        if (this.#account.status === "signed-in") this.#signOutIncomplete = false;
        // A list read for the account before says nothing about this one.
        if (this.#account.status !== "signed-in" || !sameSignedInAccount(previous, this.#account))
          this.#forgetAccountList();
        this.#publish();
        // Only a newly signed-in Account changes the list. A refreshed token or
        // a re-verification of the same Account says nothing new about it.
        // Only a sign-in the person started here may open a Home by itself; a
        // re-authorisation, a restored session or a cancelled attempt never does.
        const started = this.#signInStarted;
        if (this.#account.status !== "authorizing") this.#signInStarted = false;
        if (!sameSignedInAccount(previous, this.#account)) void this.#mainComputer?.reset();
        // A Sign out left pending at launch, while who was signed in was unknown, is finished
        // when the account's state next says.
        if (this.#interruptedSignOut && this.#initialized)
          void this.#finishInterruptedSignOut(started);
        // A Sign out whose saved credential stayed on disk is released only by the person
        // signing in here again.
        else if (
          started &&
          this.#account.status === "signed-in" &&
          this.#initialized &&
          this.#signOutInterrupted()
        ) {
          void this.#settleSignOut(this.#local?.deploymentId ?? null).then(() =>
            this.#mainComputer?.nudge(),
          );
        }
        if (this.#account.status === "signed-in" && !sameSignedInAccount(previous, this.#account)) {
          const who = accountIdentity(this.#account);
          // The place left waiting for this sign-in reopens with it; any other
          // place's attempt is its own business, not the Account's.
          void this.#refreshDirectory("required", "account-change").then((applied) => {
            if (this.#selectedDeployment()?.source === "account") {
              this.#attachSelectedReturningDeployment();
              return;
            }
            if (started && applied && who) this.#openOnlyHome(who);
          });
        }
      }),
      ports.catalog.subscribe(() => void this.#reloadCatalog(true)),
      ports.hostSession.subscribe((observation) => {
        this.#attachment?.observe(observation);
      }),
      ports.personal.subscribe((status) => {
        if (status.deploymentId !== null && this.#local?.deploymentId !== status.deploymentId) {
          // This Mac's Opensteer was just created, or replaced: its marks start over.
          this.#local = { deploymentId: status.deploymentId, name: status.name ?? null };
        } else if (
          status.deploymentId !== null &&
          status.name &&
          this.#local?.name !== status.name
        ) {
          this.#local = { deploymentId: status.deploymentId, name: status.name };
        } else if (status.deploymentId === null && this.#local) void this.#forgetHomeThatLeft();
        if (this.#shouldStagePersonalReady(status)) {
          if (this.#operation?.kind === "create-personal" && status.deploymentId !== null) {
            this.#pendingAttachmentDeploymentId = status.deploymentId;
          }
          this.#stagedPersonal = status;
        } else {
          this.#stagedPersonal = null;
          this.#personal = status;
          this.#publish();
        }
        void this.#reloadCatalog(false);
        if (status.state === "ready") {
          void ports.personalAccount.status().then(
            (link) => {
              this.#personalLink = link;
              this.#publish();
            },
            () => undefined,
          );
        }
      }),
      ports.personalAccount.subscribe((status) => {
        this.#personalLink = status;
        this.#publish();
      }),
      ports.devices.subscribe(() => void this.#reloadJoined()),
      ...(ports.moves ? [ports.moves.subscribe(() => this.#publish())] : []),
    );
  }

  async initialize(options: { readonly awaitStartupRefresh?: boolean } = {}): Promise<void> {
    this.#assertActive();
    const initialCatalogRead = ++this.#catalogRead;
    const [account, catalogResult, personalLink] = await Promise.all([
      this.#ports.account.currentState().catch((error: unknown): DesktopAccountAuthState => ({
        account: {
          available: this.#ports.account.available,
          detail: presentReadFailure(error, "your account sign-in"),
          identity: null,
          status: "error",
        },
        schemaVersion: 2,
      })),
      this.#ports.catalog.read().then(
        (catalog) => ({ catalog, failure: null }),
        (error: unknown) => ({
          catalog: {
            deployments: [],
            revision: 0,
            selectedDeploymentId: null,
          } satisfies CatalogProjection,
          failure: classifyPortFailure("catalog", error),
        }),
      ),
      this.#ports.personalAccount.status().catch(() => unavailablePersonalAccountLink()),
      this.#reloadJoined(),
      this.#loadMainComputer(),
      this.#loadSignOutIntent(),
    ]);
    this.#account = accountState(account);
    // A Sign out that didn't finish before this launch is finished first, before any pass of
    // the reconciler could start what it stopped: its suspension is held until it is settled.
    if (this.#signOutInterrupted()) this.#interruptedSignOut = await this.#suspendAccountWork();
    if (initialCatalogRead > this.#catalogAppliedRead) {
      this.#catalogAppliedRead = initialCatalogRead;
      this.#catalog = catalogResult.catalog;
      this.#catalogFailure = catalogResult.failure?.detail ?? null;
    }
    this.#stagedPersonal = null;
    this.#personal = this.#ports.personal.status;
    this.#personalLink = personalLink;
    this.#initialized = true;
    this.#batchPublish(() => {
      this.#reconcileAttachment();
      if (this.#selectedDeployment()?.source !== "account") {
        this.#attachSelectedReturningDeployment();
      }
      this.#publish();
    });
    await this.#finishInterruptedSignOut(false);
    void this.#mainComputer?.nudge();
    const initialOperationId = this.#operationId;
    const initialAccount = this.#account;
    const initialSelectedId = this.#catalog.selectedDeploymentId;
    const finishAccountStartup = async () => {
      let applied = true;
      if (this.#account.status === "signed-in") {
        applied = await this.#refreshDirectory("required", "startup");
      }
      if (
        this.#disposed ||
        !applied ||
        this.#operationId !== initialOperationId ||
        this.#account.status !== initialAccount.status ||
        this.#account.issuer !== initialAccount.issuer ||
        this.#account.subject !== initialAccount.subject ||
        (initialSelectedId !== null && this.#catalog.selectedDeploymentId !== initialSelectedId)
      ) {
        return;
      }
      if (this.#selectedDeployment()?.source === "account") {
        this.#attachSelectedReturningDeployment();
      }
    };
    if (options.awaitStartupRefresh === false) {
      void finishAccountStartup().catch(() => undefined);
    } else {
      await finishAccountStartup();
    }
  }

  /** Settles when the main computer's reconciler has nothing left to do: for tests. */
  mainComputerSettled(): Promise<void> {
    return this.#mainComputer?.nudge() ?? Promise.resolve();
  }

  snapshot(): DeploymentAccessSnapshot {
    const personal = this.#personalSetup();
    return freezeSnapshot(
      DeploymentAccessSnapshotSchema.parse({
        account: {
          ...this.#account,
          ...(this.#ports.account.portalOrigin
            ? { portalOrigin: this.#ports.account.portalOrigin }
            : {}),
        },
        deployments: this.#catalog.deployments.filter(this.#shown).map((deployment) => {
          const info = this.#statusInfo(deployment, personal);
          const connection = this.#connectionSnapshot(deployment);
          const {
            accountLivenessExpiresAt: _accountLivenessExpiresAt,
            accountOwner: _accountOwner,
            hasAccountConnectRoute: _hasAccountConnectRoute,
            hasVerifiedAccountRoute: _hasVerifiedAccountRoute,
            key: _key,
            ...publicDeployment
          } = deployment;
          return {
            ...publicDeployment,
            ...(deployment.source === "account"
              ? { computer: this.#runsOn(deployment.id)?.computer ?? null }
              : {}),
            attachmentKey: deployment.key,
            heldAccount: this.#heldAccount(deployment),
            availableActions: this.#connectionActions(deployment.id, info),
            failure: connection.failure,
            status: connection.status,
            statusInfo: info,
          };
        }),
        directoryFailure: this.#directoryFailure,
        ...(this.#account.status === "signed-in"
          ? {}
          : this.#operation?.kind === "sign-out-of-app"
            ? { signOutState: "finishing" }
            : this.#signOutIncomplete
              ? { signOutState: "incomplete" }
              : {}),
        ...(this.#ports.mainComputer ? { mainComputer: this.#standing() } : {}),
        personalAccountLink: this.#personalLink,
        personalSetup: personal,
        revision: this.#revision,
        selectedDeploymentId:
          this.#catalog.selectedDeploymentId !== null &&
          this.#catalog.selectedDeploymentId === this.#notOursId()
            ? null
            : this.#catalog.selectedDeploymentId,
        unavailable: this.#unavailable,
      }),
    );
  }

  /**
   * Where this Mac stands, with Opensteer moving onto it. Start new is offered only to a Mac that
   * isn't the main computer, signed in, with the account's list read.
   */
  #standing(): MainComputerStanding {
    const found = mainComputerStanding(this.#mainComputerFacts());
    const elsewhereId = found.elsewhere?.deploymentId ?? null;
    const destination = this.#selectedDeployment()?.id ?? elsewhereId;
    // Between the list that named this Mac and the one that names the other computer there is no
    // place to go by, and what leaves is still on its way.
    const carry = destination
      ? this.#handoffs.get(destination)
      : [...this.#handoffs.values()].find((one) => one !== "failed");
    const standing: MainComputerStanding = {
      ...found,
      ...(elsewhereId && this.#joined.has(elsewhereId) ? { joined: true } : {}),
      ...(carry ? { handoff: carry === "failed" ? "failed" : "pending" } : {}),
    };
    const moves = this.#ports.moves;
    if (!moves) return standing;
    const move = moves.move() ?? null;
    const offer =
      this.#account.status === "signed-in" &&
      standing.accountKnown &&
      (standing.here === "none" || standing.here === "unlinked")
        ? moves.startNewOffer()
        : null;
    return { ...standing, move, notice: moves.notice() ?? null, startNew: move ? null : offer };
  }

  subscribe(listener: (snapshot: DeploymentAccessSnapshot) => void): () => void {
    this.#assertActive();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async addDirect(input: DesktopAddDirectRouteInput): Promise<void> {
    this.#assertActive();
    if (this.#catalog.deployments.length === 0) throw operationUnavailable("addDirect");
    await this.#catalogMutation(
      { kind: "open-deployment", target: `route ${input.deploymentId} ${input.origin}` },
      () => this.#ports.direct.addRoute(input),
    );
  }

  async cancel(): Promise<void> {
    this.#assertActive();
    // Stopping the host and clearing the account must finish together.
    if (this.#operation?.kind === "sign-out-of-app") throw operationUnavailable("cancel");
    if (this.#account.status === "authorizing") {
      this.#pendingAttachmentDeploymentId = null;
      this.#selecting = null;
      this.#commitStagedPersonal();
      await this.#accountOperation({ kind: "cancel-sign-in" }, () => this.#ports.account.signOut());
      return;
    }
    const attachment = this.#selectedAttachment();
    if (!this.#operation && !(attachment?.canCancel() ?? false)) {
      throw operationUnavailable("cancel");
    }
    const abandoning = attachment?.canCancel() ?? false;
    this.#batchPublish(() => {
      this.#pendingAttachmentDeploymentId = null;
      this.#selecting = null;
      this.#commitStagedPersonal();
      this.#operationId += 1;
      this.#endOperation();
      // Cancelling abandons the attempt and its in-flight establishment, and
      // returns the row to plain "not attached" — never to a failure a person
      // then has to clear before they can try again.
      attachment?.cancel();
      if (attachment && abandoning) {
        this.#ports.hostSession.abandonAuthorization(attachment.deploymentId);
      }
      this.#publish();
    });
  }

  async connectPrivate(input: DesktopConnectPrivateDeploymentInput): Promise<void> {
    this.#assertActive();
    // Signing in is how a device joins Opensteer: an address is entered only in a development
    // build with no account service.
    if (this.#ports.account.available) throw operationUnavailable("connectPrivate");
    await this.#catalogMutation(
      {
        kind: "direct-connect",
        target: `address ${input.origin}`,
      },
      () => this.#ports.direct.connect(input),
    );
  }

  async createPersonalDeployment(input: DesktopCreatePersonalDeploymentInput = {}): Promise<void> {
    this.#assertActive();
    if (this.#ports.askKeychainAgain) return this.#ports.askKeychainAgain();
    // An Opensteer is set up for the account signed in here; only a development build with no
    // account service sets one up without.
    if (this.#ports.account.available && this.#account.status !== "signed-in")
      throw operationUnavailable("createPersonalDeployment");
    const personal = this.#personalSetup();
    // A setup that stopped before its Deployment was listed has nothing to
    // retry through the list, so starting it again here is its way on.
    const fresh = personal?.deploymentId === null && personal.state === "stopped";
    const unfinished =
      personal?.deploymentId != null &&
      !this.#catalog.deployments.some(({ id }) => id === personal.deploymentId);
    if (!personal?.canStart || !(fresh || unfinished)) {
      throw operationUnavailable("createPersonalDeployment");
    }
    await this.#simpleOperation(
      { kind: "create-personal", target: `name ${input.name ?? ""}` },
      () => this.#ports.personal.start(input),
      (status) => {
        if (
          status.state === "ready" &&
          status.deploymentId !== null &&
          (this.#attachment?.deploymentId !== status.deploymentId || !this.#attachment.attached)
        ) {
          const alreadyStaged = this.#stagedPersonal?.deploymentId === status.deploymentId;
          this.#pendingAttachmentDeploymentId = status.deploymentId;
          this.#stagedPersonal = status;
          if (!alreadyStaged) void this.#reloadCatalog(false);
        } else {
          this.#stagedPersonal = null;
          this.#personal = status;
        }
      },
    );
  }

  async linkPersonal(): Promise<void> {
    this.#assertActive();
    if (this.#personalSetup()?.state !== "ready") throw operationUnavailable("linkPersonal");
    if (this.#personalLink.status === "needs-repair") {
      await this.#simpleOperation(
        { kind: "personal-account-link-repair" },
        () => this.#ports.personalAccount.resetJournal(),
        (status) => {
          this.#personalLink = status;
        },
      );
      return;
    }
    // An `activating` link is committed on the Host and not yet live in the
    // Account: finishing it is the whole point of the affordance the outcome
    // copy points a person at, so linking again is exactly what it needs.
    if (this.#personalLink.status !== "unlinked" && this.#personalLink.status !== "activating") {
      throw operationUnavailable("linkPersonal");
    }
    await this.#simpleOperation(
      { kind: "personal-account-link" },
      () => this.#ports.personalAccount.link(),
      (status) => {
        this.#personalLink = status;
      },
    );
  }

  async reauthorize(): Promise<void> {
    this.#assertActive();
    if (this.#account.status !== "signed-in") throw operationUnavailable("reauthorize");
    await this.#accountOperation({ kind: "account-sign-in", target: "reauthorize" }, () =>
      this.#ports.account.beginReauthorization(),
    );
  }

  async refreshDirectory(): Promise<void> {
    this.#assertActive();
    if (this.#account.status !== "signed-in") throw operationUnavailable("refreshDirectory");
    await this.#simpleOperation(
      { kind: "refresh-directory" },
      () => this.#refreshDirectory("required", "manual"),
      () => undefined,
    );
  }

  async checkDeployments(): Promise<void> {
    this.#assertActive();
    // Without a network every place reads the same, and no check could say
    // otherwise; the list says so once instead of failing each place.
    if (!this.#ports.places.online()) {
      this.#publish();
      return;
    }
    const now = this.#now();
    const checks: Promise<void>[] = [];
    if (this.#account.status === "signed-in") {
      // A failed read counts toward the floor too: an Account that is
      // refusing or rate-limiting is never asked again on every click.
      if (this.#directoryCheck) checks.push(this.#directoryCheck);
      else if (
        this.#directoryTriedAt === null ||
        now - this.#directoryTriedAt >= checkFloorMilliseconds
      ) {
        checks.push(this.#checkDirectory());
      }
    }
    for (const deployment of this.#catalog.deployments) {
      if (!reachedAtItsOwnAddress(deployment)) continue;
      const running = this.#probing.get(deployment.id);
      if (running) {
        checks.push(running.done);
        continue;
      }
      const last = this.#probes.get(deployment.id);
      if (!last || now - last.at >= checkFloorMilliseconds) checks.push(this.#probe(deployment.id));
    }
    await Promise.all(checks);
  }

  /**
   * Try the selected Deployment again. Every state a person can be left
   * looking at answers to this one move — waiting to sign in re-opens the
   * Host's sign-in, a refusal is asked again, a cancelled attempt restarts —
   * so no advertised state is ever a dead end.
   */
  async retry(): Promise<void> {
    this.#assertActive();
    const attachment = this.#selectedAttachment();
    const selected = this.#selectedDeployment();
    const localRestart = Boolean(
      selected?.onThisComputer &&
      this.#personal?.deploymentId === selected.id &&
      this.#personal.canStart,
    );
    const reattach = attachment?.canRetry() === true && this.#selectedAttachmentIsReady();
    if (!attachment || !(localRestart || reattach)) throw operationUnavailable("retry");
    if (this.#ports.askKeychainAgain) return this.#ports.askKeychainAgain();
    if (localRestart) {
      // The supervisor's ready attaches it, once, through the pending
      // attachment; a Cancel meanwhile clears that intent.
      this.#pendingAttachmentDeploymentId = selected!.id;
      this.#interactiveAttachment = true;
      await this.#ports.personal.start();
      return;
    }
    if (attachment.canCancel()) {
      this.#ports.hostSession.abandonAuthorization(attachment.deploymentId);
    }
    this.#requestSelectedAttachment();
  }

  async select(deploymentId: string): Promise<void> {
    this.#assertActive();
    await this.#select(deploymentId);
  }

  async signIn(provider?: AccountSignInChoice): Promise<void> {
    this.#assertActive();
    if (this.#operation?.kind === "sign-out-of-app") throw operationUnavailable("signIn");
    if (this.#ports.askKeychainAgain) return this.#ports.askKeychainAgain();
    // The saved sign-in couldn't be read: the account is unavailable with an error, and signing in
    // is how the person tries again.
    const unread = !this.#account.available && this.#account.status === "error";
    if (
      !(this.#account.available || unread) ||
      (this.#account.status !== "signed-out" && this.#account.status !== "error")
    ) {
      throw operationUnavailable("signIn");
    }
    // Reads it afresh. What was saved may simply be back, with no browser to open.
    if (unread && (await this.#ports.account.currentState()).account.status === "signed-in") return;
    this.#signInStarted = true;
    try {
      await this.#accountOperation({ kind: "account-sign-in", target: "sign-in" }, () =>
        this.#ports.account.beginSignIn(provider),
      );
    } catch (error) {
      this.#signInStarted = false;
      throw error;
    }
  }

  /** "Didn't open?": the waiting sign-in, in the browser again. */
  async reopenSignIn(): Promise<void> {
    this.#assertActive();
    if (this.#account.status !== "authorizing" || !this.#ports.account.reopenSignIn)
      throw operationUnavailable("reopenSignIn");
    await this.#ports.account.reopenSignIn();
  }

  /** The waiting sign-in's address, for the person to open in another browser. */
  signInLink(): string | null {
    this.#assertActive();
    if (this.#account.status !== "authorizing") return null;
    return this.#ports.account.signInUrl?.() ?? null;
  }

  /**
   * Suspends both workers that act for the account signed in (the main computer's reconciler and
   * Opensteer moving onto this Mac), each the way its `suspend` says; the release lets both go.
   */
  async #suspendAccountWork(): Promise<() => void> {
    const holds = await Promise.allSettled([
      this.#mainComputer?.suspend(),
      this.#ports.moves?.suspend?.(),
    ]);
    const release = () => {
      for (const hold of holds) if (hold.status === "fulfilled") hold.value?.();
    };
    const failed = holds.find((hold) => hold.status === "rejected");
    if (failed) {
      release();
      throw failed.reason;
    }
    return release;
  }

  /**
   * Signing out on the main computer stops Opensteer on this Mac first: its Host and Runner
   * stop the way a quit stops them, nothing is deleted, and it is marked as waiting for this
   * account, so signing back in as it starts it again with no setup. Anywhere else, signing out
   * is only signing out (and leaving the Opensteers this Mac joined, below the account port).
   *
   * The reconciler and a move onto this Mac are suspended for the whole of it, from before the
   * mark is written until the signed-out state is installed (or a failure is rolled back), so
   * neither sees the account still signed in mid-way and starts what Sign out is stopping.
   */
  async signOut(): Promise<void> {
    this.#assertActive();
    const account = this.#account;
    const retry = this.#signOutIncomplete;
    if (!retry && account.status !== "signed-in") throw operationUnavailable("signOut");
    await this.#exclusive({ kind: "sign-out-of-app" }, async (operationId) => {
      let release: (() => void) | undefined;
      try {
        await this.#accountOperationTurn(operationId, async () => {
          release = await this.#suspendAccountWork();
          if (retry) {
            if (!this.#signOutIncomplete || this.#account.status === "signed-in")
              throw operationUnavailable("signOut");
            return this.#finishAccountSignOut(this.#stoppedForSignOut());
          }
          if (!sameSignedInAccount(account, this.#account)) throw operationUnavailable("signOut");
          // Saved before anything is dropped, wherever the agents run: a quit, a crash or a
          // failed cleanup after this is finished at the next launch, never undone by it. If it
          // can't be saved, Sign out stops here with nothing changed.
          await this.#saveSignOutIntent(accountIdentity(account));
          let parked: string | null;
          try {
            parked = await this.#parkIfMainComputer();
          } catch (error) {
            await this.#settleSignOut(null);
            throw error;
          }
          if (!sameSignedInAccount(account, this.#account)) {
            await this.#settleSignOut(parked);
            throw operationUnavailable("signOut");
          }
          return this.#finishAccountSignOut(parked);
        });
        // The signed-out snapshot is installed first; only then is a sign-out that didn't finish said.
        if (this.#signOutIncomplete)
          throw new DeploymentAccessRefusal(
            "Opensteer couldn’t remove the saved sign-in. Try again.",
          );
      } finally {
        release?.();
      }
    });
  }

  /**
   * Native sign-out drops the live account before it finishes leaving devices. If that step
   * fails, keep the host stopped and the mark pending so a retry or relaunch can finish it.
   * Only roll back the stop when the account is still signed in.
   */
  async #finishAccountSignOut(parked: string | null): Promise<DesktopAccountAuthState> {
    let state: DesktopAccountAuthState;
    try {
      state = await this.#ports.account.signOut();
      this.#signOutIncomplete = this.#ports.account.credentialRetained?.() === true;
    } catch (error) {
      // Leaving this computer's Opensteers, or removing the saved sign-in, failed after the live
      // account was dropped: still signed out, and the sign-out stays pending for a retry or
      // the next launch. Only one the account came back from is undone.
      this.#signOutIncomplete = this.#account.status !== "signed-in";
      if (!this.#signOutIncomplete) await this.#settleSignOut(parked);
      throw error;
    }
    // Until the saved credential is gone, a relaunch would restore the account and read as it
    // signing in again: the intent stays, so that launch finishes this sign-out instead, and
    // only a sign-in the person makes here releases it.
    if (!this.#signOutIncomplete) await this.#settleSignOut(parked);
    return state;
  }

  /**
   * The sign-out is over, one way or the other: drop the saved intent, and `signingOut` from the
   * parked mark of this computer's own Opensteer when Sign out stopped it.
   */
  async #settleSignOut(parked: string | null): Promise<void> {
    if (parked) await this.#settleSignOutMark(parked);
    await this.#clearSignOutIntent();
  }

  /** Only no file at all is none: one that can't be read is a sign-out still pending. */
  async #loadSignOutIntent(): Promise<void> {
    const port = this.#ports.signOutIntent;
    this.#signOutIntent = port ? await port.read().catch((): PendingSignOut => "unreadable") : null;
  }

  /** Saved before Sign out changes anything; when the disk refuses, nothing changes. */
  async #saveSignOutIntent(who: AccountIdentity | null): Promise<void> {
    try {
      if (!who) throw new Error("Sign out has no account to save.");
      await this.#ports.signOutIntent?.write(who);
    } catch (error) {
      this.#ports.mainComputer?.log?.("desktop.sign-out-intent-failed", error);
      throw new DeploymentAccessRefusal(signOutUnsavedSentence);
    }
    this.#signOutIntent = who;
  }

  /**
   * Removed once the sign-out is over. If the disk refuses, it stays pending (the next sign-in
   * here tries again), and at worst the next launch signs this computer out again: the safe side.
   */
  async #clearSignOutIntent(): Promise<void> {
    if (!this.#signOutIntent) return;
    try {
      await this.#ports.signOutIntent?.write(null);
      this.#signOutIntent = null;
    } catch (error) {
      this.#ports.mainComputer?.log?.("desktop.sign-out-intent-failed", error);
    }
  }

  /** The sign-out is over, one way or the other: drop `signingOut` from the parked mark. */
  async #settleSignOutMark(deploymentId: string): Promise<void> {
    const marks = this.#currentMarks(deploymentId);
    if (!marks.parked?.signingOut) return;
    await this.#writeMarks({
      ...marks,
      parked: { issuer: marks.parked.issuer, subject: marks.parked.subject },
    }).catch((error: unknown) =>
      // Left set, the next launch finishes the sign-out the person asked for.
      this.#ports.mainComputer?.log?.("desktop.main-computer.sign-out-mark-failed", error),
    );
  }

  /**
   * A launch after a Sign out that didn't finish (the app quit or crashed between stopping this
   * Mac's Opensteer and the account's sign-out): finish it, as the person asked. Opensteer is
   * already stopped (launch doesn't start a parked one); if the account is still signed in as
   * the one that parked it, it is signed out now, with the reconciler suspended throughout.
   *
   * It settles only on a definite answer: signed out, signed in as another account, or signed
   * in as the one that parked it and signed out here (a sign-out that fails leaves it signed in,
   * and Opensteer runs again, as in Sign out). While the account's state is neither signed in
   * nor signed out (a locked keychain, a read that failed, a sign-in on its way), the one that
   * parked it may still be signed in: the flag and the suspension are kept, and the account's
   * next state finishes it. A sign-in the person makes here meanwhile is theirs to keep: it
   * drops the flag without signing out, and that account starts it as after any Sign out.
   */
  #finishInterruptedSignOut(signedInHere: boolean): Promise<void> {
    this.#finishingSignOut ??= this.#finishInterruptedSignOutOnce(signedInHere).finally(() => {
      this.#finishingSignOut = null;
    });
    return this.#finishingSignOut;
  }

  async #finishInterruptedSignOutOnce(signedInHere: boolean): Promise<void> {
    const release = this.#interruptedSignOut;
    if (!release) return;
    const local = this.#local;
    const parked = local ? this.#currentMarks(local.deploymentId).parked : null;
    const stopped = this.#stoppedForSignOut();
    // Who it was for: the saved intent, or what an app from before it marked when it stopped.
    const pending = this.#signOutIntent ?? (stopped ? parked : null);
    const status = this.#account.status;
    if (pending && status !== "signed-in" && status !== "signed-out") return;
    try {
      if (!pending) return;
      const who = accountIdentity(this.#account);
      // Restored from the saved sign-in for the account that signed out, or signed out with its
      // cleanup unfinished: finish it, as the person asked. One whose file can't be read is
      // finished for whoever is saved, the safe side. A sign-in the person makes here, or
      // another account, is theirs to keep.
      const finish =
        !signedInHere &&
        (pending === "unreadable" ||
          (who
            ? sameIdentity(who, pending)
            : status === "signed-out" && this.#signOutIntent !== null));
      if (finish) {
        await this.#exclusive({ kind: "sign-out-of-app" }, (operationId) =>
          this.#accountOperationTurn(operationId, () => this.#finishAccountSignOut(stopped)),
        ).catch((error: unknown) => {
          this.#ports.mainComputer?.log?.("desktop.main-computer.sign-out-resume-failed", error);
        });
        return;
      }
      await this.#settleSignOut(stopped);
    } finally {
      this.#interruptedSignOut = null;
      release();
    }
  }

  /**
   * "Add this Mac to Opensteer". The target must be one of the signed-in account's own
   * Opensteers on another computer, from its known list (one listed but asleep or unreachable
   * counts); anything else is refused with nothing changed. This Mac's own Opensteer without an
   * account, if it has one, is retired (stopped, never shown or started again, its files kept)
   * only once the target is validated and either opened, or known but not openable now because
   * its computer is asleep or away. Opening it failing for any other reason retires nothing.
   *
   * On a computer IT tied to a company the target says first whether it joined that company. One
   * that did not, or can't say now, is refused with everything here as it was.
   */
  async addThisMac(deploymentId: string): Promise<{ readonly opened: boolean }> {
    this.#assertActive();
    if (this.#account.status !== "signed-in" || !this.#mainComputer)
      throw operationUnavailable("addThisMac");
    // Nothing links this Mac's Opensteer between the check below and its retirement.
    const release = await this.#mainComputer.suspend();
    try {
      return await this.#addThisMac(deploymentId);
    } finally {
      release();
    }
  }

  async #addThisMac(deploymentId: string): Promise<{ readonly opened: boolean }> {
    const port = this.#ports.mainComputer;
    if (this.#account.status !== "signed-in" || !port) throw operationUnavailable("addThisMac");
    const facts = this.#mainComputerFacts();
    const standing = mainComputerStanding(facts);
    // Another account's Opensteer kept here stays stopped and untouched: this computer joins the
    // signed-in account's Opensteer beside it, as it would on a computer with none.
    if (
      standing.here !== "none" &&
      standing.here !== "unlinked" &&
      standing.here !== "other-account"
    )
      throw operationUnavailable("addThisMac");
    if (
      !facts.accountKnown ||
      !facts.ownedElsewhere.some((owned) => owned.deploymentId === deploymentId)
    )
      throw new DeploymentAccessRefusal(homeGoneSentence(this.#nameOf(deploymentId)));
    const local = standing.here === "unlinked" ? this.#local : null;
    const who = accountIdentity(this.#account);
    await this.#assertCompanyAllows(deploymentId);
    // Asking took a while, and another account may have signed in: this was not its request.
    const asker = accountIdentity(this.#account);
    if (who && !(asker && sameIdentity(who, asker))) throw operationUnavailable("addThisMac");
    const deployment = this.#catalog.deployments.find(({ id }) => id === deploymentId);
    const openable =
      deployment !== undefined &&
      this.#shown(deployment) &&
      deploymentStatusSelectable(this.#statusInfo(deployment, this.#personalSetup()).status);
    // Opened first: a failure here throws with this Mac's own Opensteer untouched.
    if (openable) await this.#select(deploymentId);
    if (local) {
      // Opening it took a while: retire nothing unless the account, this Mac's Opensteer and its
      // standing are still the ones checked above. Another account, or none, never retires it.
      const now = accountIdentity(this.#account);
      if (
        !who ||
        !now ||
        !sameIdentity(who, now) ||
        this.#local?.deploymentId !== local.deploymentId ||
        mainComputerStanding(this.#mainComputerFacts()).here !== "unlinked"
      )
        throw operationUnavailable("addThisMac");
      // Marked before it stops, so a crash partway still never starts it again.
      await this.#writeMarks({ ...this.#currentMarks(local.deploymentId), retired: true });
      await port.park();
      this.#publish();
    }
    return { opened: openable };
  }

  async #assertCompanyAllows(deploymentId: string): Promise<void> {
    try {
      await this.#ports.company?.assertMayAttach(
        DeploymentIdSchema.parse(deploymentId),
        AbortSignal.timeout(companyAnswerMilliseconds),
      );
    } catch (error) {
      if (error instanceof CompanyAttachRefusal)
        throw new DeploymentAccessRefusal(error.message, error.stands);
      throw new DeploymentAccessRefusal(companyUnansweredSentence(this.#nameOf(deploymentId)));
    }
  }

  async unlinkPersonal(): Promise<void> {
    this.#assertActive();
    if (
      this.#personalSetup()?.state !== "ready" ||
      !["activating", "linked", "linked-elsewhere", "unlinking"].includes(this.#personalLink.status)
    ) {
      throw operationUnavailable("unlinkPersonal");
    }
    await this.#simpleOperation(
      { kind: "personal-account-unlink" },
      () => this.#ports.personalAccount.unlink(),
      (status) => {
        this.#personalLink = status;
      },
    );
  }

  networkChanged(): void {
    this.#publish();
    void this.#mainComputer?.reset();
    if (this.#account.status === "signed-in") void this.#refreshDirectory("ambient", "network");
  }

  wake(): void {
    void this.#mainComputer?.reset();
    if (this.#account.status === "signed-in") void this.#refreshDirectory("ambient", "wake");
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#mainComputer?.dispose();
    this.#operationId += 1;
    for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
    for (const { abort } of this.#probing.values()) abort.abort();
    this.#probing.clear();
    this.#disposeAttachment();
    this.#listeners.clear();
  }

  /**
   * Selecting is always allowed to *try*. What a past attempt learned lives on
   * the attempt, not on the row, so the only thing that can refuse a selection
   * is the authority that owns the place saying it is not there at all.
   */
  async #select(deploymentId: string): Promise<void> {
    this.#assertSelectable(deploymentId);
    const name = this.#nameOf(deploymentId);
    await this.#exclusive(
      { kind: "open-deployment", target: `select ${deploymentId}` },
      (operationId) => this.#selectTurn(operationId, deploymentId, name),
    );
  }

  /** What one of the account's Opensteers runs on, as its list says. */
  #runsOn(deploymentId: string) {
    const destination = this.#destination;
    const listed =
      destination?.kind === "choose"
        ? destination.opensteers
        : destination?.kind === "open" || destination?.kind === "cant-open"
          ? [destination.opensteer]
          : [];
    return [...listed, ...this.#unavailable].find((entry) => entry.deploymentId === deploymentId);
  }

  /** The Home's own name while this Mac still lists it, as a person last saw it. */
  #nameOf(deploymentId: string): string | null {
    return (
      this.#catalog.deployments.find(({ id }) => id === deploymentId)?.name ??
      this.#unavailable.find((entry) => entry.deploymentId === deploymentId)?.name ??
      null
    );
  }

  /** Whether this Mac still lists the Home at all, open or not. */
  #listed(deploymentId: string): boolean {
    return (
      this.#catalog.deployments.some(({ id }) => id === deploymentId) ||
      this.#unavailable.some((entry) => entry.deploymentId === deploymentId)
    );
  }

  #assertSelectable(deploymentId: string): void {
    const deployment = this.#catalog.deployments.find(({ id }) => id === deploymentId);
    if (
      !deployment ||
      !this.#shown(deployment) ||
      !deploymentStatusSelectable(this.#statusInfo(deployment, this.#personalSetup()).status)
    ) {
      throw operationUnavailable("select");
    }
  }

  /** Closing the current Home and opening this one is one turn, so nothing runs in between. */
  async #selectTurn(operationId: number, deploymentId: string, name: string | null): Promise<void> {
    const selecting = { deploymentId };
    try {
      try {
        // What it waited behind may have removed the Home or changed what can open.
        if (!this.#listed(deploymentId)) throw new DeploymentAccessRefusal(homeGoneSentence(name));
        this.#assertSelectable(deploymentId);
        this.#pendingAttachmentDeploymentId = null;
        this.#selecting = selecting;
        if (this.#stagedPersonal?.deploymentId !== deploymentId) {
          this.#commitStagedPersonal();
        }
        this.#selectedAttachment()?.deactivate();
        await this.#ports.hostSession.closeCurrent();
      } catch (error) {
        this.#failOperation(operationId);
        throw error;
      }
      if (operationId !== this.#operationId) return;
      await this.#catalogMutationTurn(operationId, () => this.#ports.catalog.select(deploymentId));
    } finally {
      if (this.#selecting === selecting) {
        this.#selecting = null;
        if (this.#stagedPersonal?.deploymentId === deploymentId) {
          this.#commitStagedPersonal();
          this.#publish();
        }
      }
    }
  }

  async #catalogMutation(
    request: ForegroundRequest,
    operation: () => Promise<CatalogProjection>,
  ): Promise<void> {
    await this.#exclusive(request, (operationId) =>
      this.#catalogMutationTurn(operationId, operation),
    );
  }

  async #catalogMutationTurn(
    operationId: number,
    operation: () => Promise<CatalogProjection>,
  ): Promise<void> {
    try {
      const catalog = await operation();
      if (operationId !== this.#operationId) return;
      const read = ++this.#catalogRead;
      this.#catalogAppliedRead = read;
      this.#catalog = catalog;
      this.#batchPublish(() => {
        this.#commitStagedPersonal();
        this.#reconcileAttachment();
        this.#endOperation();
        this.#publish();
        this.#requestSelectedAttachment();
      });
    } catch (error) {
      this.#failOperation(operationId);
      throw error;
    }
  }

  async #accountOperation(
    request: ForegroundRequest,
    operation: () => Promise<DesktopAccountAuthState>,
  ): Promise<void> {
    await this.#exclusive(request, (operationId) =>
      this.#accountOperationTurn(operationId, operation),
    );
  }

  async #accountOperationTurn(
    operationId: number,
    operation: () => Promise<DesktopAccountAuthState>,
  ): Promise<void> {
    try {
      const state = await operation();
      // The fence is read before anything is written: a superseded operation
      // must not be able to install its result on the way out.
      if (operationId !== this.#operationId) return;
      const previous = this.#account;
      this.#account = accountState(state);
      this.#endOperation();
      if (this.#account.status !== "signed-in" || !sameSignedInAccount(previous, this.#account))
        this.#forgetAccountList();
      this.#publish();
    } catch (error) {
      this.#failOperation(operationId);
      throw error;
    }
  }

  async #simpleOperation<T>(
    request: ForegroundRequest,
    run: () => Promise<T>,
    commit: (value: T) => void,
  ): Promise<void> {
    await this.#exclusive(request, (operationId) => this.#simpleTurn(operationId, run, commit));
  }

  async #simpleTurn<T>(
    operationId: number,
    run: () => Promise<T>,
    commit: (value: T) => void,
  ): Promise<void> {
    try {
      const value = await run();
      if (operationId !== this.#operationId) return;
      commit(value);
      this.#endOperation();
      this.#publish();
    } catch (error) {
      this.#failOperation(operationId);
      throw error;
    }
  }

  #beginOperation(kind: ForegroundOperationKind): number {
    if (this.#operation) throw new Error("Another deployment access operation is already running.");
    const operationId = ++this.#operationId;
    this.#operation = { kind };
    this.#publish();
    return operationId;
  }

  #failOperation(operationId: number): void {
    if (operationId !== this.#operationId || !this.#operation) return;
    this.#endOperation();
    this.#publish();
  }

  /** The slot is free: whoever waits for their turn may take it. */
  #endOperation(): void {
    this.#operation = null;
    const ended = this.#ended;
    this.#ended = deferredSignal();
    ended.resolve();
  }

  /**
   * One foreground operation at a time, and nobody told they collided with the app itself. The
   * same request as the one running (same kind, same target) adopts its outcome; any other
   * waits its turn and then runs for itself. Only a turn that never comes, within the bound, is
   * refused, in a plain sentence.
   */
  async #exclusive(
    request: ForegroundRequest,
    body: (operationId: number) => Promise<void>,
  ): Promise<void> {
    const deadline = this.#now() + foregroundTurnWaitMilliseconds;
    // Checked and taken in one synchronous step after every wake, so two waiters woken by the
    // same end never both take the slot, and one that finds its twin running adopts it.
    while (this.#operation) {
      const running = this.#running;
      if (running && sameRequest(running.request, request)) return running.outcome;
      await this.#nextEnd(deadline);
    }
    const operationId = this.#beginOperation(request.kind);
    const entry = { outcome: body(operationId), request };
    this.#running = entry;
    try {
      await entry.outcome;
    } finally {
      if (this.#running === entry) this.#running = null;
    }
  }

  /** Until the slot next frees, or the bound passes: then a plain sentence, not a collision. */
  async #nextEnd(deadline: number): Promise<void> {
    const left = deadline - this.#now();
    if (left <= 0) throw new DeploymentAccessRefusal(busyElsewhereSentence);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.#ended.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      }),
    ]);
    clearTimeout(timer);
    if (this.#operation && this.#now() >= deadline)
      throw new DeploymentAccessRefusal(busyElsewhereSentence);
  }

  /**
   * Reads the account's directory into the catalog. True only when this read was made for the
   * account still signed in, succeeded, and its catalog is the one now applied: no newer read
   * is on its way.
   */
  #refreshDirectory(
    mode: "ambient" | "required",
    trigger: Parameters<DirectoryPort["syncAccountDeployments"]>[1],
  ): Promise<boolean> {
    const read = this.#readDirectory(mode, trigger);
    if (mode === "required") {
      this.#requiredDirectoryRead = read;
      const settled = () => {
        if (this.#requiredDirectoryRead === read) this.#requiredDirectoryRead = null;
      };
      read.then(settled, settled);
    }
    return read;
  }

  async #readDirectory(
    mode: "ambient" | "required",
    trigger: Parameters<DirectoryPort["syncAccountDeployments"]>[1],
  ): Promise<boolean> {
    const readAt = this.#now();
    const who = accountIdentity(this.#account);
    const stillFor = () => {
      const now = accountIdentity(this.#account);
      return who !== null && now !== null && sameIdentity(who, now);
    };
    try {
      const outcome = await this.#ports.directory.syncAccountDeployments(mode, trigger);
      // A sign-out, or another account, while the read was out leaves nothing for its answer
      // to describe.
      if (!stillFor()) return false;
      this.#unavailable = outcome.unavailable;
      this.#destination = outcome.destination;
      // An ambient outcome may have joined a failed sync or skipped the read.
      const read = mode === "required" || outcome.changed;
      if (read) {
        this.#directoryFailure = null;
        this.#directoryReadAt = readAt;
        this.#directoryTriedAt = this.#now();
      }
      let catalogRead = this.#catalogRead;
      if (outcome.changed) {
        const reload = this.#reloadCatalog(false);
        // The read that projects this list; any newer one started after it, so projects it too.
        catalogRead = this.#catalogRead;
        await reload;
      }
      // Known only for the account it was read for, and only through a projection that applies
      // without failing (`#mainComputerFacts` checks that part, as later reads can fail too).
      if (read && who && stillFor()) {
        this.#accountList = { catalogRead, owned: outcome.owned, who };
        // A refusal is remembered only while the account's list names its Opensteer elsewhere:
        // a known list naming none says a reservation held the slot, and that one expires.
        const facts = this.#mainComputerFacts();
        if (facts.accountKnown && facts.ownedElsewhere.length === 0) this.#refusedFor = null;
      }
      this.#publish();
      return (
        stillFor() &&
        this.#directoryFailure === null &&
        this.#catalogFailure === null &&
        this.#catalogAppliedRead === this.#catalogRead
      );
    } catch (error) {
      if (!stillFor()) return false;
      // A failed read leaves the list unknown, whatever an earlier one said.
      this.#accountList = null;
      this.#directoryTriedAt = this.#now();
      const failure = classifyPortFailure("directory", error);
      this.#directoryFailure = {
        code: failure.code,
        detail: failure.detail,
        retryable: failure.classification === "transient",
      };
      this.#publish();
      return false;
    }
  }

  /**
   * A catalog this app cannot read is never presented as an empty one, and a
   * catalog read that throws never leaves the published snapshot frozen on the
   * last good revision with nothing said about why.
   */
  async #reloadCatalog(externalSelection: boolean): Promise<void> {
    if (this.#disposed) return;
    this.#externalSelection ||= externalSelection;
    const read = ++this.#catalogRead;
    const selectedBefore = this.#catalog.selectedDeploymentId;
    try {
      const catalog = await this.#ports.catalog.read();
      if (read !== this.#catalogRead || this.#disposed) return;
      this.#catalogAppliedRead = read;
      this.#catalog = catalog;
      this.#catalogFailure = null;
    } catch (error) {
      if (read !== this.#catalogRead || this.#disposed) return;
      this.#catalogAppliedRead = read;
      if (this.#stagedPersonal?.deploymentId !== this.#selecting?.deploymentId) {
        this.#commitStagedPersonal();
      }
      this.#catalogFailure = classifyPortFailure("catalog", error).detail;
      this.#publish();
      return;
    }
    const external = this.#externalSelection;
    this.#externalSelection = false;
    this.#batchPublish(() => {
      if (this.#stagedPersonal?.deploymentId !== this.#selecting?.deploymentId) {
        this.#commitStagedPersonal();
      }
      this.#reconcileAttachment();
      this.#publish();
      this.#resumePendingAttachment();
      // A rotated route re-attaches through the selected attachment. Only a
      // selection somebody else moved is reopened here, and only under the same
      // rule that reopens one at startup: it has to be a place already used.
      if (external && this.#catalog.selectedDeploymentId !== selectedBefore) {
        this.#attachSelectedReturningDeployment();
      }
    });
  }

  /**
   * Right after a sign-in the person started, an account with exactly one Home opens it, on
   * certain ground only: still signed in as the account the directory was read for, that read
   * applied, nothing else listed or open here, and that account's one Home ready. Anything less
   * is a list to choose from.
   */
  #openOnlyHome(who: AccountIdentity): void {
    if (this.#disposed || this.#catalog.selectedDeploymentId !== null) return;
    const now = accountIdentity(this.#account);
    if (now === null || !sameIdentity(now, who)) return;
    if (
      this.#directoryFailure !== null ||
      this.#catalogFailure !== null ||
      this.#catalogAppliedRead !== this.#catalogRead
    )
      return;
    if (this.#unavailable.length > 0) return;
    const shown = this.#catalog.deployments.filter(this.#shown);
    const only = shown.length === 1 ? shown[0] : undefined;
    if (!only || only.source !== "account" || only.onThisComputer) return;
    if (!only.accountOwner || !sameIdentity(only.accountOwner, who)) return;
    // A Mac that isn't one of its devices yet is added first, on its own screen, with the one
    // choice it asks; only a Mac already added opens it by itself.
    if (this.#ports.mainComputer && !this.#joined.has(only.id)) return;
    const status = this.#statusInfo(only, this.#personalSetup()).status;
    // One reached at its own address is ready only once it answered: reach it
    // once, then decide again on what it said.
    if (status === "checking" && reachedAtItsOwnAddress(only)) {
      const reaching = this.#probing.get(only.id)?.done ?? this.#probe(only.id);
      void reaching.then(() => {
        const probed = this.#probes.get(only.id);
        if (probed && this.#now() - probed.at < checkedAnswerLifetimeMilliseconds)
          this.#openOnlyHome(who);
      });
      return;
    }
    if (status !== "ready") return;
    void this.#select(only.id).catch(() => undefined);
  }

  /**
   * One attachment observer, for the selected Deployment. A row nobody selected has no
   * attempt to own, so replacing the per-row map with a pure function is what
   * keeps an unselected row from chasing its own route changes.
   */
  #reconcileAttachment(): void {
    const selected = this.#selectedDeployment();
    if (!selected) {
      this.#pendingAttachmentDeploymentId = null;
      this.#disposeAttachment();
      return;
    }
    if (this.#pendingAttachmentDeploymentId !== selected.id) {
      this.#pendingAttachmentDeploymentId = null;
    }
    if (this.#attachment && this.#attachment.deploymentId === selected.id) {
      // This computer's Host isn't serving, or the attachment isn't live: it
      // waits for the supervisor's ready, or leaves the row to say why the Host
      // isn't coming back. A live connection to a Host still serving under a
      // degraded stack keeps going.
      if (
        this.#attachment.attached &&
        !this.#selectedAttachmentIsReady() &&
        (selected.access !== "owner" || this.#attachment.snapshot().status !== "connected")
      ) {
        if (this.#localHostComingBack(selected.id)) {
          this.#pendingAttachmentDeploymentId = selected.id;
          this.#attachment.hold(selected.key);
        } else {
          this.#pendingAttachmentDeploymentId = null;
          this.#attachment.deactivate();
          this.#attachment.reconfigure({ attachmentKey: selected.key });
        }
        return;
      }
      // A new key re-establishes here, so a held attachment isn't also resumed.
      if (this.#attachment.attached && selected.key !== this.#attachment.key)
        this.#pendingAttachmentDeploymentId = null;
      this.#attachment.reconfigure({ attachmentKey: selected.key });
      return;
    }
    this.#disposeAttachment();
    const attachment = new ConnectionAttachment({
      attachmentKey: selected.key,
      close: () => this.#ports.hostSession.closeCurrent(),
      deploymentId: selected.id,
      establish: (deploymentId) => {
        const interactive = this.#interactiveAttachment;
        this.#interactiveAttachment = false;
        return this.#ports.hostSession.establish(deploymentId, interactive);
      },
    });
    this.#attachment = attachment;
    this.#attachmentUnsubscribe = attachment.subscribe(() => this.#publish());
  }

  #disposeAttachment(): void {
    this.#attachmentUnsubscribe?.();
    this.#attachmentUnsubscribe = null;
    this.#attachment?.dispose();
    this.#attachment = null;
  }

  #connectionSnapshot(deployment: DeploymentAccessCatalogDeployment): ConnectionAttachmentSnapshot {
    if (this.#attachment && deployment.id === this.#catalog.selectedDeploymentId) {
      return this.#attachment.snapshot();
    }
    return { failure: null, status: detachedAttachmentStatus(deployment.key) };
  }

  /** The selected place, unless it is this computer's Opensteer and not the signed-in account's. */
  #selectedDeployment(): DeploymentAccessCatalogDeployment | null {
    const selectedId = this.#catalog.selectedDeploymentId;
    if (selectedId === null || selectedId === this.#notOursId()) return null;
    return this.#catalog.deployments.find(({ id }) => id === selectedId) ?? null;
  }

  /** The old Host and the account can both report a move. Keep Add out of the window
   * until this Mac's own membership has been read after the handoff. */
  handoff(deploymentId: string, carry: () => Promise<void>): Promise<void> {
    const current = this.#handoffs.get(deploymentId);
    if (current && current !== "failed") return current;
    const done = Promise.resolve().then(async () => {
      let failed = true;
      try {
        await carry();
        failed = false;
      } finally {
        // A failed read retains the previous list. Only a fresh empty list means the
        // former identity really was kept apart and Add can safely be offered.
        const read = await this.#reloadJoined();
        if ((failed || !read) && !this.#joined.has(deploymentId))
          this.#handoffs.set(deploymentId, "failed");
        else this.#handoffs.delete(deploymentId);
        this.#publish();
        if (!failed && this.#joined.has(deploymentId)) this.openMoved(deploymentId);
      }
    });
    this.#handoffs.set(deploymentId, done);
    this.#publish();
    return done;
  }

  /**
   * A move here or away went through: the window opens that place again, whatever became of its
   * connection on the way there. Another place the person chose meanwhile stays.
   */
  openMoved(deploymentId: string): void {
    if (this.#disposed || this.#selecting || this.#attachment?.attached) return;
    if (deploymentId !== this.#catalog.selectedDeploymentId) return;
    this.#pendingAttachmentDeploymentId = deploymentId;
    this.#interactiveAttachment = false;
    void this.#reloadCatalog(false);
  }

  #attachSelectedReturningDeployment(): void {
    const selected = this.#selectedDeployment();
    if (!selected?.lastUsedAt) return;
    // A place reached through the Account's Connect route needs the Account to
    // open; until sign-in it stays on screen asking for it, rather than
    // failing an attempt nobody asked for.
    if (selected.hasAccountConnectRoute && this.#account.status !== "signed-in") return;
    const status = this.#attachment?.snapshot().status;
    if (status === "connected" || status === "connecting" || status === "authorizing") return;
    this.#requestSelectedAttachment(false);
  }

  /**
   * Selection says which Deployment this Desktop intends to attach to; the
   * Personal supervisor says when this computer's Host exists. Keep that
   * intent pending while the local stack is being established, then cross the
   * attachment boundary once the supervisor has published its settled route.
   */
  #requestSelectedAttachment(interactive = true): void {
    this.#interactiveAttachment = interactive;
    const selected = this.#selectedDeployment();
    if (!selected || !this.#attachment) return;
    // A place reached through the Account opens through it; its sign-in reopens it.
    if (selected.hasAccountConnectRoute && this.#account.status !== "signed-in") return;
    if (!this.#selectedAttachmentIsReady()) {
      this.#pendingAttachmentDeploymentId = selected.id;
      this.#publish();
      return;
    }
    this.#pendingAttachmentDeploymentId = null;
    this.#attachment.attach();
  }

  #resumePendingAttachment(): void {
    if (this.#disposed) return;
    if (this.#pendingAttachmentDeploymentId !== this.#catalog.selectedDeploymentId) return;
    if (!this.#selectedAttachmentIsReady()) return;
    this.#requestSelectedAttachment(this.#interactiveAttachment);
  }

  /** Whether this computer's supervisor is still bringing that Host up. */
  #localHostComingBack(deploymentId: string): boolean {
    if (this.#personal?.deploymentId !== deploymentId) return true;
    return ["checking", "starting", "degraded"].includes(this.#personal.state);
  }

  #selectedAttachmentIsReady(): boolean {
    const selected = this.#selectedDeployment();
    if (!selected) return false;
    if (!selected.onThisComputer) return true;
    return this.#personal?.deploymentId === selected.id && this.#personal.state === "ready";
  }

  #selectedAttachment(): ConnectionAttachment | null {
    return this.#attachment;
  }

  /**
   * Every action a row advertises is one this service will actually run:
   * `select` only where the owning authority says the place is there, `cancel`
   * and `retry` only where the selected attachment can be stopped or started.
   */
  #connectionActions(
    deploymentId: string,
    info: DeploymentStatusInfo,
  ): readonly DeploymentConnectionAction[] {
    const selected = deploymentId === this.#catalog.selectedDeploymentId;
    if (this.#operation?.kind === "sign-out-of-app") return [];
    if (this.#operation) return selected ? ["cancel"] : [];
    if (!selected) return deploymentStatusSelectable(info.status) ? ["select"] : [];
    const localRestart =
      this.#selectedDeployment()?.onThisComputer &&
      this.#personal?.deploymentId === deploymentId &&
      this.#personal.canStart;
    // A held attachment can always be stopped waiting for its Host.
    const held = this.#attachment?.held === true;
    if (localRestart) return held ? ["retry", "cancel"] : ["retry"];
    if (held) return ["cancel"];
    if (this.#pendingAttachmentDeploymentId === deploymentId) return [];
    const status = this.#attachment?.snapshot().status;
    if (status === "connecting") return ["cancel"];
    // Waiting on a browser is the one state where both moves are real: stop
    // waiting, or ask for a fresh authorization because the tab never came back.
    if (status === "authorizing") return ["retry", "cancel"];
    return this.#attachment?.canRetry() ? ["retry"] : [];
  }

  /**
   * A catalog this app could not read is reported through the same repair the
   * bootstrap failure uses, because it is the same broken file and the same
   * fix — and it is derived, so a later good read clears it on its own.
   */
  #personalSetup(): DesktopPersonalDeploymentStatus | null {
    if (this.#personal === null) return null;
    // Replaced by the account's Opensteer elsewhere, or another account's: nothing here for the
    // account signed in to set up, start, or see.
    if (this.#notOursId() !== null) return null;
    if (this.#catalogFailure !== null)
      return bootstrapFailurePersonalStatus(this.#personal, this.#catalogFailure);
    // Only a computer that hosts nothing yet could start one; a running Host is
    // not this file's to stop.
    if (this.#joinedFailure !== null && this.#personal.deploymentId === null)
      return bootstrapFailurePersonalStatus(this.#personal, this.#joinedFailure);
    return this.#personal;
  }

  /**
   * The places a person sees. The one they are in never vanishes under them. Otherwise a place
   * only the computer running it can open is left out: nothing here could ever open it.
   * Account places are shown only while that Account is signed in, since a list from a sign-in
   * that ended describes nothing a person can open, except places this computer joined, which a
   * sign-in ending never leaves.
   */
  readonly #shown = (deployment: DeploymentAccessCatalogDeployment): boolean => {
    if (deployment.id === this.#notOursId()) return false;
    if (deployment.id === this.#catalog.selectedDeploymentId) return true;
    if (opensOnlyOnItsComputer(deployment)) return false;
    return (
      deployment.source !== "account" ||
      this.#account.status === "signed-in" ||
      this.#joined.has(deployment.id)
    );
  };

  /**
   * Whose saved copy of this Mac's own Opensteer a window may show before its Host answers: the
   * account signed in here, by its stable id. Null while main can't say it is theirs, when nothing
   * is shown. Undefined for any other Opensteer, and in a build without accounts.
   */
  #heldAccount(deployment: DeploymentAccessCatalogDeployment): string | null | undefined {
    if (!deployment.onThisComputer || !this.#ports.account.available) return undefined;
    const who = accountIdentity(this.#account);
    const { here } = mainComputerStanding(this.#mainComputerFacts());
    const theirs =
      (here === "main" || here === "unlinked") &&
      this.#operation?.kind !== "sign-out-of-app" &&
      !this.#signOutInterrupted() &&
      !this.#ports.moves?.move();
    return who && theirs ? JSON.stringify([originOf(who.issuer), who.subject]) : null;
  }

  /**
   * The one writer of this computer's memberships; the latest read wins. A
   * failed read keeps the last good answer, and with none yet it is reported,
   * because a computer that can't tell what it joined must not offer to start
   * an Opensteer as if it had joined nothing.
   */
  #reloadJoined(): Promise<boolean> {
    this.#loadingJoined = this.#readJoined(++this.#joinedRead);
    return this.#loadingJoined;
  }

  async #readJoined(read: number): Promise<boolean> {
    let joined: ReadonlySet<string> | null = null;
    let failure: string | null = null;
    try {
      joined = await this.#ports.devices.joinedDeploymentIds();
    } catch (error) {
      failure = classifyPortFailure("devices", error).detail;
    }
    if (this.#disposed) return false;
    // A caller waiting for membership must follow the newer read that superseded its own.
    if (read !== this.#joinedRead) return this.#loadingJoined;
    if (joined) {
      if (this.#joinedKnown && sameIds(joined, this.#joined)) return true;
      for (const id of joined) if (this.#handoffs.get(id) === "failed") this.#handoffs.delete(id);
      this.#joined = joined;
      this.#joinedKnown = true;
      this.#joinedFailure = null;
    } else if (this.#joinedKnown || failure === this.#joinedFailure) {
      return false;
    } else {
      this.#joinedFailure = failure;
    }
    this.#publish();
    return joined !== null;
  }

  /**
   * Every row's status comes from whichever authority actually knows the
   * place, and from nothing older than a check can vouch for: the local
   * supervisor for the stack running here, the live connection for the place
   * a person is in, a freshly read Account list for Account places, and a
   * proof of identity for places added by hand. When none of those has an
   * answer yet, the row says it is checking — never a guess.
   */
  #statusInfo(
    deployment: DeploymentAccessCatalogDeployment,
    personal: DesktopPersonalDeploymentStatus | null,
  ): DeploymentStatusInfo {
    if (deployment.onThisComputer) {
      // The supervisor has not reported on this row's stack yet: a place still
      // being looked at is on its way, never claimed ready.
      return personal?.deploymentId === deployment.id
        ? deploymentStatusFromPersonalStack(personal)
        : { reason: null, status: "starting" };
    }
    if (
      deployment.id === this.#catalog.selectedDeploymentId &&
      this.#attachment?.deploymentId === deployment.id &&
      this.#attachment.snapshot().status === "connected"
    ) {
      return placeStatus.ready();
    }
    if (!this.#ports.places.online()) return placeStatus.noInternet();
    // How it is, is said of the computer it runs on now, never by the Opensteer's own name.
    const runsOn = this.#runsOn(deployment.id);
    const name =
      deployment.source === "account"
        ? runsOnName(runsOn?.kind ?? "computer", runsOn?.computer).start
        : deployment.name;
    if (deployment.source === "account") {
      if (this.#account.status === "authorizing") return placeStatus.signingIn(deployment.name);
      if (this.#account.status !== "signed-in") return placeStatus.signInAgain(deployment.name);
      const now = this.#now();
      // What the last read found about this place is only as fresh as the read.
      if (
        this.#directoryReadAt === null ||
        now - this.#directoryReadAt >= checkedAnswerLifetimeMilliseconds
      ) {
        return this.#directoryFailure && !this.#directoryCheck
          ? placeStatus.couldNotCheck()
          : placeStatus.checking();
      }
      const unavailable = this.#unavailable.find(
        ({ deploymentId }) => deploymentId === deployment.id,
      );
      if (unavailable) return placeStatus.unavailable(unavailable.reason, name);
    }
    // How a place is reached decides the rest, never who listed it. A Mac
    // reached through its Connect route is as awake as its lease says.
    if (deployment.hasAccountConnectRoute) {
      if (deployment.mainComputerSignedOut) return placeStatus.signedOut(name);
      const lease = deployment.hasVerifiedAccountRoute ? deployment.accountLivenessExpiresAt : null;
      return lease !== null && Date.parse(lease) > this.#now()
        ? placeStatus.ready()
        : placeStatus.asleep(name);
    }
    if (opensOnlyOnItsComputer(deployment)) return placeStatus.remoteAccessOff(name);
    // Reached at its own address (added by hand, a Cloud Computer, a Linux
    // Home): what reaching it found.
    const probe = this.#probes.get(deployment.id);
    if (!probe || this.#now() - probe.at >= checkedAnswerLifetimeMilliseconds) {
      return placeStatus.checking();
    }
    if (probe.outcome === "reachable") return placeStatus.ready();
    if (probe.outcome === "unreachable") return placeStatus.notResponding(name);
    return placeStatus.unavailable(probe.outcome, name);
  }

  #checkDirectory(): Promise<void> {
    const check = this.#refreshDirectory("required", "check")
      .then(() => undefined)
      .finally(() => {
        this.#directoryCheck = null;
        this.#publish();
      });
    this.#directoryCheck = check;
    this.#publish();
    return check;
  }

  #probe(deploymentId: string): Promise<void> {
    const abort = new AbortController();
    const done = this.#ports.places
      .probe(deploymentId, abort.signal)
      .catch((): DeploymentProbeOutcome => "unreachable")
      .then((outcome) => {
        if (abort.signal.aborted) return;
        this.#probes.set(deploymentId, { at: this.#now(), outcome });
        // Not where the list said: Opensteer may have moved, and the list names where to.
        if (outcome !== "reachable" && this.#account.status === "signed-in")
          void this.#refreshDirectory("ambient", "retry");
      })
      .finally(() => {
        if (this.#probing.get(deploymentId)?.abort === abort) this.#probing.delete(deploymentId);
        this.#publish();
      });
    this.#probing.set(deploymentId, { abort, done });
    return done;
  }

  #forgetAccountList(): void {
    this.#accountList = null;
    this.#unavailable = [];
    this.#destination = null;
    this.#directoryReadAt = null;
    this.#directoryTriedAt = null;
    this.#directoryFailure = null;
  }

  #shouldStagePersonalReady(status: DesktopPersonalDeploymentStatus): boolean {
    if (status.state !== "ready" || status.deploymentId === null) return false;
    if (this.#pendingAttachmentDeploymentId === status.deploymentId) return true;
    if (this.#selecting?.deploymentId === status.deploymentId) return true;
    return (
      this.#operation?.kind === "create-personal" &&
      (this.#attachment?.deploymentId !== status.deploymentId || !this.#attachment.attached)
    );
  }

  #commitStagedPersonal(): void {
    if (this.#stagedPersonal === null) return;
    this.#personal = this.#stagedPersonal;
    this.#stagedPersonal = null;
  }

  #batchPublish(work: () => void): void {
    if (this.#publishingSuspended) {
      work();
      return;
    }
    this.#publishingSuspended = true;
    this.#publishPending = false;
    try {
      work();
    } finally {
      this.#publishingSuspended = false;
      const shouldPublish = this.#publishPending;
      this.#publishPending = false;
      if (shouldPublish) this.#publish();
    }
  }

  #publish(): void {
    if (this.#disposed || !this.#initialized) return;
    if (this.#publishingSuspended) {
      this.#publishPending = true;
      return;
    }
    this.#revision += 1;
    const snapshot = this.snapshot();
    for (const listener of this.#listeners) listener(snapshot);
    void this.#mainComputer?.nudge();
  }

  /**
   * Opensteer moved away from this computer, which is no longer its main computer from here on. Only
   * its record on disk says so: a supervisor that names no Home may not have found it out yet.
   */
  async #forgetHomeThatLeft(): Promise<void> {
    const left = this.#local;
    const home = await this.#ports.mainComputer?.localHome().catch(() => left);
    if (home !== null || this.#disposed || this.#local !== left || this.#personal?.deploymentId)
      return;
    this.#local = null;
    this.#publish();
  }

  async #loadMainComputer(): Promise<void> {
    const port = this.#ports.mainComputer;
    if (!port) return;
    const [local, marks] = await Promise.all([
      port.localHome().catch(() => null),
      // A store that fails to say is not a store that says "no marks".
      port.marks.read().catch((): StoredMainComputerMarks => "unreadable"),
    ]);
    if (local && this.#local === null) this.#local = local;
    this.#marks = marks;
  }

  /**
   * This Mac's own Opensteer while it is another account's, with who is signed in and whose it
   * is: what Erase may remove. Null when this Mac holds no other account's Opensteer.
   */
  eraseTarget(): EraseTarget | null {
    const facts = this.#mainComputerFacts();
    const local = facts.local;
    const who = accountIdentity(this.#account);
    if (!local || !who || mainComputerStanding(facts).here !== "other-account") return null;
    const marks = this.#currentMarks(local.deploymentId);
    const link = this.#personalLink.deploymentId === local.deploymentId ? this.#personalLink : null;
    const owner = marks.parked ?? link?.account ?? marks.owner ?? null;
    return {
      account: { issuer: who.issuer, subject: who.subject },
      deploymentId: local.deploymentId,
      owner: owner ? { issuer: owner.issuer, subject: owner.subject } : null,
    };
  }

  /**
   * This computer's own Opensteer when it isn't the signed-in account's to see: replaced by the
   * account's Opensteer elsewhere, or another account's. It stays on disk, stopped, and nothing
   * about it (its row, its setup, its name) reaches the account signed in now.
   */
  #notOursId(): string | null {
    const retired = this.#retiredId();
    if (retired !== null) return retired;
    const local = this.#local;
    if (!local || !this.#ports.mainComputer || this.#account.status !== "signed-in") return null;
    return mainComputerStanding(this.#mainComputerFacts()).here === "other-account"
      ? local.deploymentId
      : null;
  }

  /**
   * This computer's Opensteer belongs to an account other than the one signed in, and it runs:
   * stopped the way a Sign out stops it, and kept for its owner, who starts it again by signing
   * in here. Unreadable marks stay as they are (a launch never starts it); with no owner known it
   * is only stopped.
   */
  async #parkForItsOwner(): Promise<void> {
    const port = this.#ports.mainComputer;
    const local = this.#local;
    if (!port || !local) return;
    if (this.#marks !== "unreadable") {
      const marks = this.#currentMarks(local.deploymentId);
      const link =
        this.#personalLink.deploymentId === local.deploymentId ? this.#personalLink : null;
      const owner = marks.parked ?? link?.account ?? marks.owner ?? null;
      if (owner && !marks.parked)
        await this.#writeMarks({
          ...marks,
          parked: { issuer: owner.issuer, subject: owner.subject },
        });
    }
    // Its other devices see it signed out, as after a Sign out there.
    await port
      .releaseLease?.()
      .catch((error: unknown) => port.log?.("desktop.main-computer.release-lease-failed", error));
    await port.park();
  }

  /** This computer's own Opensteer when a Sign out that hasn't finished stopped it; else null. */
  #stoppedForSignOut(): string | null {
    const local = this.#local;
    return local && this.#currentMarks(local.deploymentId).parked?.signingOut
      ? local.deploymentId
      : null;
  }

  /** Whether a Sign out began here and never finished: its saved intent, or the parked mark. */
  #signOutInterrupted(): boolean {
    const local = this.#local;
    return (
      this.#signOutIntent !== null ||
      (local !== null && this.#currentMarks(local.deploymentId).parked?.signingOut === true)
    );
  }

  /** This Mac's own Opensteer when it was replaced by the account's elsewhere, or null. */
  #retiredId(): string | null {
    const local = this.#local;
    const marks = this.#marks;
    return local &&
      marks !== "unreadable" &&
      marks?.deploymentId === local.deploymentId &&
      marks.retired
      ? local.deploymentId
      : null;
  }

  /** This Mac's Opensteer's marks; fresh ones when they describe another or can't be read. */
  #currentMarks(deploymentId: string): MainComputerMarks {
    const marks = this.#marks;
    return marks !== "unreadable" && marks?.deploymentId === deploymentId
      ? marks
      : emptyMarks(deploymentId);
  }

  async #writeMarks(marks: MainComputerMarks): Promise<void> {
    const port = this.#ports.mainComputer;
    if (!port) return;
    await port.marks.write(marks);
    this.#marks = marks;
    this.#publish();
  }

  #refusalKey(): string | null {
    const who = accountIdentity(this.#account);
    const local = this.#local;
    return who && local ? refusalKeyOf(who, local.deploymentId) : null;
  }

  #mainComputerFacts(): MainComputerFacts {
    const who = accountIdentity(this.#account);
    const local = this.#local;
    const ownedElsewhere = who
      ? [
          ...this.#catalog.deployments
            .filter(
              (deployment) =>
                deployment.source === "account" &&
                !deployment.onThisComputer &&
                deployment.id !== local?.deploymentId &&
                (!deployment.accountOwner || sameIdentity(deployment.accountOwner, who)),
            )
            .map((deployment) => ({ deploymentId: deployment.id, name: deployment.name })),
          ...this.#unavailable
            .filter(
              (entry) =>
                entry.deploymentId !== local?.deploymentId &&
                !this.#catalog.deployments.some(({ id }) => id === entry.deploymentId),
            )
            .map(({ deploymentId, name }) => ({ deploymentId, name })),
        ]
      : [];
    const accountKnown = this.#accountListKnown(who);
    // What the Account itself listed as this account's own, and only once that list is known
    // for this account: the evidence that starts this Mac's Opensteer when its marks can't be
    // read. This Mac's own Opensteer stays a local row in the catalog, so the catalog can't say.
    const ownedHere =
      local !== null &&
      accountKnown &&
      (this.#accountList?.owned.includes(local.deploymentId) ?? false);
    const refusalKey = this.#refusalKey();
    return {
      account: who ? { email: this.#account.email ?? null, ...who } : null,
      accountKnown,
      link: this.#personalLink,
      local,
      localReady:
        local !== null &&
        this.#personal?.state === "ready" &&
        this.#personal.deploymentId === local.deploymentId,
      localRunning:
        local !== null &&
        this.#personal?.deploymentId === local.deploymentId &&
        (this.#personal.state === "starting" ||
          this.#personal.state === "ready" ||
          this.#personal.state === "degraded"),
      destination: this.#destination,
      marks: this.#marks,
      online: this.#ports.places.online(),
      ownedElsewhere,
      ownedHere,
      refused: refusalKey !== null && refusalKey === this.#refusedFor,
    };
  }

  /**
   * Whether the account's list is known for `who`: read for that account, and projected into
   * the catalog by a read that applied and hasn't failed since. Anything else is unknown.
   */
  #accountListKnown(who: AccountIdentity | null): boolean {
    const list = this.#accountList;
    return (
      who !== null &&
      list !== null &&
      sameIdentity(list.who, who) &&
      this.#catalogAppliedRead >= list.catalogRead &&
      this.#catalogFailure === null
    );
  }

  /**
   * Stops this Mac's Opensteer for Sign out when it is the account's main computer; answers
   * its id when it marked it parked, or null when there was nothing to park. Only ever called
   * with the reconciler suspended.
   */
  async #parkIfMainComputer(): Promise<string | null> {
    const port = this.#ports.mainComputer;
    const local = this.#local;
    const who = accountIdentity(this.#account);
    // Unreadable marks mean it was never started here: nothing to stop, and the file stays.
    if (!port || !local || !who || this.#marks === "unreadable") return null;
    if (mainComputerStanding(this.#mainComputerFacts()).here !== "main") return null;
    // Marked before it stops, so a quit or crash partway still comes back stopped, waiting
    // for this account, never running as nobody's; and marked as signing out, so the launch
    // after such a crash finishes the sign-out instead of starting it again.
    await this.#writeMarks({
      ...this.#currentMarks(local.deploymentId),
      parked: { issuer: who.issuer, signingOut: true, subject: who.subject },
    });
    // Best-effort bounded release before stopping the local Host so other devices see it signed out
    // and Start new opens immediately; if the Account cannot be reached, Sign out still completes.
    // The Host ends its lease durably before it asks the Account, and starts work again after
    // Sign in only on a fresh grant, so a lost answer here never leaves this Mac holding one.
    await port
      .releaseLease?.()
      .catch((error: unknown) => port.log?.("desktop.main-computer.release-lease-failed", error));
    try {
      await port.park();
    } catch (error) {
      // Not stopped, or not all the way: the sign-out stops here, and the account stays signed
      // in, so Opensteer runs again (the reconciler resumes it for the account that parked it).
      await this.#settleSignOutMark(local.deploymentId);
      throw error;
    }
    return local.deploymentId;
  }

  /**
   * The account that Sign out stopped this Mac's Opensteer for signed in again: start it. Also
   * what the account does for one whose marks can't be read once its own known list names it as
   * the account's: fresh marks recording that account as its owner replace the unreadable file.
   * Without that evidence the file is left as it is and nothing starts.
   */
  async #resumeParked(): Promise<void> {
    const local = this.#local;
    if (!local) return;
    if (this.#marks === "unreadable") {
      const facts = this.#mainComputerFacts();
      if (!facts.account || !facts.ownedHere) return;
      const { email, issuer, subject } = facts.account;
      await this.#writeMarks({
        ...emptyMarks(local.deploymentId),
        owner: { email, issuer, subject },
      });
    } else {
      await this.#writeMarks({ ...this.#currentMarks(local.deploymentId), parked: null });
    }
    if (this.#catalog.selectedDeploymentId === local.deploymentId) {
      this.#pendingAttachmentDeploymentId = local.deploymentId;
      this.#interactiveAttachment = false;
    }
    await this.#ports.personal.start();
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("Deployment access service is disposed.");
  }
}

/** How long the other Opensteer has to say which company it joined. */
const companyAnswerMilliseconds = 20_000;

/** How long a foreground request waits for the one running before it is refused. */
const foregroundTurnWaitMilliseconds = 2 * 60_000;

/**
 * A refusal this service makes on purpose, in words written for a person. The bridge answers
 * it as `{ refused }` and the window shows the sentence as it is; anything else that throws
 * here is a fault, and a person never reads its text.
 */
export class DeploymentAccessRefusal extends Error {
  readonly words: string;
  /** Asked again, it answers the same: the window offers no Try again. */
  readonly stands: boolean;
  constructor(words: string, stands = false) {
    super(words);
    this.name = "DeploymentAccessRefusal";
    this.words = words;
    this.stands = stands;
  }
}

/** Said when an Opensteer that must belong to this computer's company can't be asked. */
function companyUnansweredSentence(name: string | null): string {
  return `This computer belongs to a company, and ${name ?? "that Opensteer"} can’t say right now whether it joined it. Nothing changed here.`;
}

/** Said of a Home the ask named that was gone by the time its turn came. */
export function homeGoneSentence(name: string | null): string {
  return name
    ? `${name} is no longer in your account.`
    : "That Opensteer is no longer in your account.";
}
/** Said when Sign out stopped before it began because this computer couldn't save it. */
export const signOutUnsavedSentence =
  "Opensteer couldn’t save that you’re signing out, so nothing changed. Try again.";
const busyElsewhereSentence =
  "Opensteer is still finishing another change on this Mac. Try again in a moment.";

function deferredSignal(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface AccountIdentity {
  readonly issuer: string;
  readonly subject: string;
}

/** Who is signed in, or null while nobody is. */
function accountIdentity(account: DeploymentAccessSnapshot["account"]): AccountIdentity | null {
  return account.status === "signed-in" && account.issuer && account.subject
    ? { issuer: account.issuer, subject: account.subject }
    : null;
}

/** The account and this Mac's Opensteer a refusal was answered for. */
function refusalKeyOf(who: AccountIdentity, deploymentId: string): string {
  return `${originOf(who.issuer)}\u0000${who.subject}\u0000${deploymentId}`;
}

function sameIdentity(left: AccountIdentity, right: AccountIdentity): boolean {
  return originOf(left.issuer) === originOf(right.issuer) && left.subject === right.subject;
}

function originOf(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

function sameSignedInAccount(
  previous: DeploymentAccessSnapshot["account"],
  next: DeploymentAccessSnapshot["account"],
): boolean {
  return (
    previous.status === "signed-in" &&
    next.status === "signed-in" &&
    previous.issuer === next.issuer &&
    previous.subject === next.subject
  );
}

function accountState(state: DesktopAccountAuthState): DeploymentAccessSnapshot["account"] {
  return {
    available: state.account.available,
    ...(state.account.detail ? { detail: state.account.detail } : {}),
    ...(state.account.identity?.email ? { email: state.account.identity.email } : {}),
    ...(state.account.identity
      ? {
          issuer: state.account.identity.issuer,
          ...(state.account.identity.signInProvider
            ? { signInProvider: state.account.identity.signInProvider }
            : {}),
          subject: state.account.identity.subject,
        }
      : {}),
    status: state.account.status,
  };
}

function unavailablePersonalAccountLink(): DesktopPersonalAccountLinkStatus {
  return {
    account: null,
    deploymentId: null,
    displayName: null,
    status: "unavailable",
    unlinkStep: null,
  };
}

function bootstrapFailurePersonalStatus(
  status: DesktopPersonalDeploymentStatus,
  detail: string,
): DesktopPersonalDeploymentStatus {
  return {
    ...status,
    canStart: false,
    issue: {
      code: "directory-invalid",
      component: "desktop",
      detail,
      repairAction: "restore-permissions",
    },
    state: "repair-required",
    step: null,
  };
}

function freezeSnapshot(snapshot: DeploymentAccessSnapshot): DeploymentAccessSnapshot {
  for (const deployment of snapshot.deployments) {
    Object.freeze(deployment.routes);
    if (deployment.capabilities) Object.freeze(deployment.capabilities);
    Object.freeze(deployment.availableActions);
    Object.freeze(deployment.statusInfo);
    if (deployment.failure) Object.freeze(deployment.failure);
    Object.freeze(deployment);
  }
  Object.freeze(snapshot.deployments);
  for (const unavailable of snapshot.unavailable) Object.freeze(unavailable);
  Object.freeze(snapshot.unavailable);
  Object.freeze(snapshot.account);
  if (snapshot.directoryFailure) Object.freeze(snapshot.directoryFailure);
  return Object.freeze(snapshot);
}

export type DeploymentAccessPort = "catalog" | "devices" | "directory";

const portResources: Readonly<Record<DeploymentAccessPort, string>> = {
  catalog: "your computers",
  devices: "your devices",
  directory: "your account",
};

export function classifyPortFailure(
  port: DeploymentAccessPort,
  error: unknown,
): ClassifiedDeploymentAccessFailure {
  const failure = classifyClientFailure(error);
  return {
    classification: failure.classification,
    code: `${port}-${machineCode(failure.reason)}`,
    detail: presentReadFailure(error, portResources[port]),
  };
}

function machineCode(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 80) || "failed"
  );
}

function operationUnavailable(operation: string): Error {
  return new Error(`Deployment access operation is not available now: ${operation}`);
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id));
}

/**
 * The one test of a place nothing here could ever open: not this computer's own, with no
 * remote-access route, so known only at the loopback address of the computer that runs it. The
 * account's Opensteer always turns remote access on (`nextMainComputerStep`'s `reach`), so a row
 * like this is a record from before an account had one Opensteer, kept until it is removed.
 */
export function opensOnlyOnItsComputer(
  deployment: Pick<
    DeploymentAccessCatalogDeployment,
    "hasAccountConnectRoute" | "key" | "onThisComputer"
  >,
): boolean {
  return (
    !deployment.onThisComputer && !deployment.hasAccountConnectRoute && deployment.key === null
  );
}

/** A place with a key and no Connect route: reached, and checked, at its own address. */
function reachedAtItsOwnAddress(deployment: DeploymentAccessCatalogDeployment): boolean {
  return deployment.key !== null && !deployment.hasAccountConnectRoute;
}
