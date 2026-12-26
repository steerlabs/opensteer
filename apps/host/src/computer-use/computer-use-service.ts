import {
  boundedComputerUseSessionAppKey,
  computerUseSessionAppKey,
  macSessionProblem,
  physicalInputSeatMaxLeaseMs,
  type MacSessionState,
  type DeviceAvailability,
  type PhoneDisplayView,
  type PhysicalInputSeatConsent,
  type PhysicalInputSeatLease,
} from "@opensteer/protocol";
import { sameDeviceDriver } from "./device-drivers.js";
import type { ComputerTargetId } from "../computer-apps/computer-app-hub.js";
import type { DeviceDisplayAuthorization, DeviceDriverRoute } from "./device-drivers.js";
import { randomUUID } from "node:crypto";
import {
  createId,
  DeviceIdSchema,
  isPhoneDisplayDefinitionId,
  phoneDisplayDefinitionIds,
  iphoneScreenDefinitionId,
  type PhoneDisplayDefinitionId,
  type AgentConnectionId,
  type DeviceId,
  type DeviceDriverIdentity,
  OpensteerError,
  type RunId,
  type TabId,
  type ThreadId,
  type UserId,
  type WindowId,
  type DeploymentId,
  tabHolder,
  workOwnerKey,
  type TabHolder,
  type WorkOwner,
  type WorkOwnerKey,
} from "@opensteer/core";

import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import {
  computerAppIdentityKey,
  computerAppUsesSessions,
  computerAppServedPlatforms,
  isComputerAppDefinition,
  macAppIdentityOf,
  type CanonicalDesktopAppIdentity,
  type ComputerAppPlatform,
  type PortableDesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import { type IntegrationAccess } from "@opensteer/integration-core/access";
import {
  computerUseRequestMayHaveEffect,
  getPhoneDisplayCodec,
  PhoneDisplayActParamsSchema,
  PhoneDisplayDispatchActParamsSchema,
  PhoneDisplayObservationResultSchema,
  PhoneDisplayActResultSchema,
  IphoneScreenActParamsSchema,
  IphoneScreenObservationResultSchema,
  IphoneScreenActResultSchema,
  IphoneScreenStatusSchema,
  type IphoneScreenStatus,
  PhoneDisplayInstalledAppsParamsSchema,
  PhoneDisplayInstalledAppsResultSchema,
  type PhoneDisplayObservation,
  type PhoneDisplayInstalledAppsResult,
  ComputerUseDispatchActParamsSchema,
  RunnerAuxiliaryRequestIdSchema,
  loginEnvelopeMaxLifetimeMs,
  LoginTextSchema,
  type LoginReceiverKey,
  type LoginText,
  type LoginEnvelopeBinding,
  ComputerUseActParamsSchema,
  ComputerUseWindowsParamsSchema,
  ComputerUseBindParamsSchema,
  ComputerUseDispatchObserveParamsSchema,
  ComputerUseWindowsResultSchema,
  ComputerUseBindResultSchema,
  type WindowInfo,
  ComputerUseActResultSchema,
  ComputerUseInstalledAppsResultSchema,
  ComputerUseObservationResultSchema,
  ComputerUseResolveAppResultSchema,
  computerAppMaxTimeoutMs,
  computerUseMaxSessionApps,
  computerUseMaxTimeoutMs,
  mintComputerUseSessionId,
  type AndroidPhoneInstalledAppsParams,
  type ComputerUseErrorCode,
  type ComputerUseHelperEvent,
  type ComputerUseInstalledAppsParams,
  type ComputerUseObservation,
  type ComputerUseOperation,
  type HostIntegrationsComputerUse,
  type ComputerUseResolvedApp,
  type ComputerUseSessionId,
  type ComputerUseSessionSummary,
} from "@opensteer/protocol";
import { z } from "zod";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { PasswordSignInService } from "../browser/password-sign-in-service.js";
import {
  reserveAgentDeviceHold,
  settleAgentDeviceHold,
  settleOrphanedAgentDeviceHolds,
  type RevokedRunGrant,
} from "@opensteer/database";
import type {
  RunCapabilityBindingAuthorizer,
  RunCapabilityClaims,
} from "../agents/run-capability.js";
import type {
  ComputerAppHub,
  ComputerUseOutcome,
  ComputerUseValue,
} from "../computer-apps/computer-app-hub.js";

import { computerUseDefinitionId } from "@opensteer/core";
export { computerUseDefinitionId };

/** Display codecs that hold a whole Device screen. */
export type DisplayDefinitionId = PhoneDisplayDefinitionId;

/** The frame's `params`, which is JSON on a wire rather than any object. */
type ComputerUseFrameParams = HostIntegrationsComputerUse["params"];
const ComputerUseFrameParamsSchema = z.record(z.string(), z.json());
type ComputerReadOperation = "windows" | "bind" | "observe";

/**
 * The one deadline of each call, which the frame carries to the Runner and
 * the helper. It fits both the integrations frame's bound and the helper
 * protocol's, so no hop has to shorten it.
 */
export const computerUseDeadlineMs = {
  act: Math.min(60_000, computerAppMaxTimeoutMs, computerUseMaxTimeoutMs),
  observe: Math.min(30_000, computerAppMaxTimeoutMs, computerUseMaxTimeoutMs),
  windows: Math.min(30_000, computerAppMaxTimeoutMs, computerUseMaxTimeoutMs),
  bind: Math.min(30_000, computerAppMaxTimeoutMs, computerUseMaxTimeoutMs),
} as const;

/**
 * What a model is told to do about an app, or a phone, another task holds. It
 * is exclusive to one session, so asking again in a loop only burns the turn.
 */
export const computerUseBusyNextStep =
  "Continue with other work, or tell the person it is busy; do not retry in a loop.";

const machineTimeoutMs = 30_000;
const closeTimeoutMs = 15_000;
/**
 * How long a session may sit unused before it ends. A Mac's app sits beside
 * the person's own work and a task often pauses to think, so it keeps ten
 * minutes. A phone is held whole, so every other task waits on it; three
 * minutes is the longest a forgotten hold should cost them.
 */
const defaultIdleMs = { app: 10 * 60 * 1_000, display: 3 * 60 * 1_000 } as const;
const defaultSweepIntervalMs = 60 * 1_000;
/** How often a phone session's action count may move the machines list by itself. */
const defaultActivityNotifyIntervalMs = 2_000;
/** How long after its latest observe or act an agent still counts as acting in an app. */
export const computerUseActingWindowMs = 15_000;

/**
 * A refusal a person or a model can act on, in computer use's own vocabulary.
 *
 * Every expected condition is one of these rather than a transport fault: a
 * Mac that is offline or an app that needs a grant
 * are all ordinary answers, and the gateway turns each into a tool error with
 * this sentence rather than a harness error.
 */
export class ComputerUseError extends Error {
  readonly code: ComputerUseErrorCode | "offline";
  readonly retryable: boolean;

  constructor(code: ComputerUseErrorCode | "offline", message: string, retryable = false) {
    super(message);
    this.name = "ComputerUseError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Whether the authorizer refused a task's authority. Only a refusal is final;
 * anything else — a database that did not answer — is asked again by the next
 * call, as a Runner's grant refresh does, rather than ending a session whose
 * task may still hold every right to it.
 */
function authorityRefused(error: unknown): boolean {
  return (
    error instanceof OpensteerError && (error.code === "forbidden" || error.code === "not_found")
  );
}

function authorityEnded(): ComputerUseError {
  return new ComputerUseError("failed", "This task's computer-use authority has ended.");
}

function authorityUnchecked(): ComputerUseError {
  return new ComputerUseError(
    "failed",
    "This task's computer-use authority could not be checked just now, so nothing happened. Try again.",
    true,
  );
}

/**
 * A person's Stop held here until the ledger has it. It outlives the session
 * it ended: a Stop reported after the Host forgot that session, or one the
 * ledger could not take at once, is still retried on the minute sweep.
 */
interface HeldStop {
  readonly route?: DeviceDriverRoute | undefined;
  /** The computer named the Run and waits to hear the Stop was recorded. */
  readonly acknowledge: boolean;
  /** Who the session belonged to; null for a session this Host already forgot. */
  readonly ownerUserId: UserId | null;
  readonly runId: RunId;
  readonly deviceId: ComputerTargetId;
  readonly sessionId: ComputerUseSessionId;
}

/** The computer a call goes to, and whose it is. */
export type ComputerUseMachine = { readonly ownerUserId: UserId } & (
  | { readonly deviceId: DeviceId; readonly deviceName: string }
  | { readonly runnerId: import("@opensteer/core").RunnerId; readonly runnerName: string }
);

/**
 * What one call operates: one app on a Mac, or a phone's whole display. A
 * session holds apps or a display, never both, because a computer is one or
 * the other.
 */
export type ComputerUseScope =
  /** A Mac app, or a Windows or Linux app on a computer whose desktop runs a v12 driver. */
  | { readonly app: CanonicalDesktopAppIdentity; readonly kind: "app" }
  | { readonly definitionId: DisplayDefinitionId; readonly kind: "display" };

/** What the Host resolved from the connection before any frame is built. */
export type ComputerUseTarget = ComputerUseScope & {
  /** The lesser of the connection's ceiling and the calling grant's access. */
  readonly access: IntegrationAccess;
};

export type ComputerUseCallable = ComputerUseMachine & ComputerUseTarget;

/**
 * What a removal or a reduction took back on one computer, which every
 * session holding it must stop using: one app by its key, or a display.
 */
export type ComputerUseHolding =
  | { readonly appKey: string; readonly kind: "app" }
  | { readonly definitionId: string; readonly kind: "display" };

/**
 * The key a holder of this on one computer is indexed by. A bundle identifier
 * never contains a colon, so a display's key cannot be any app's.
 */
/** The `holders` key of a shared-desktop computer's Physical Input Seat. */
export const computerUseInputSeatHolderKey = "input-seat";

interface InputSeat {
  /** Logical identifier of the Host take that created this seat; survives driver-lease adoption. */
  readonly acquisitionId: string;
  /** The driver's own lease id once it reports one; until then the id this Host took it under. */
  readonly leaseId: string;
  readonly session: Session;
  readonly since: number;
  /** The consent as the driver reports it (its expiry is the driver's), else as this Host took it. */
  readonly consent: PhysicalInputSeatConsent;
  /** Whether `leaseId` and `consent` are the driver's own report rather than this Host's guess. */
  readonly reported: boolean;
}

export function computerUseHolderKey(holding: ComputerUseHolding): string {
  return holding.kind === "app" ? holding.appKey : `display:${holding.definitionId}`;
}

function holdingOf(scope: ComputerUseScope): ComputerUseHolding {
  return scope.kind === "app"
    ? { appKey: computerAppIdentityKey(scope.app), kind: "app" }
    : { definitionId: scope.definitionId, kind: "display" };
}

/** The words a sentence about one scope uses: "the app" on "that Mac", "the phone" itself. */
function scopeWords(scope: Pick<ComputerUseScope, "kind">): {
  readonly computer: "Mac" | "phone";
  readonly subject: "app" | "phone";
} {
  return scope.kind === "app"
    ? { computer: "Mac", subject: "app" }
    : { computer: "phone", subject: "phone" };
}

/** A passive read of a session for whoever watches it, in its computer's own shape. */

/**
 * A session readied for one call by `prepare`, and spent by the send that
 * follows it or handed back with `release` when the call never sends.
 */
export interface ComputerUseLease {
  readonly sessionId: ComputerUseSessionId;
}

/**
 * A caller driving apps or phone screens through `computer_use` under a binding rather than a
 * Run's claims: a connected agent's direct work on the one target it was granted, or an
 * automation script. It is no Run: `runId` is only the key this service and the frame keep their
 * bookkeeping under, derived from the binding the way Mac-wide operations use a runless one. Its
 * authority is the binding, which `assertActive` resolves on every check.
 */
export interface ComputerUseSessionAuthority {
  readonly kind: "binding";
  readonly runId: RunId;
  readonly bindingGeneration: 0;
  readonly owner: WorkOwner;
  /** A connected agent's open work, under whose fences its device holds are reserved. */
  readonly work?: { readonly connectionId: AgentConnectionId; readonly generation: number };
  /** Throws a `forbidden` refusal once the binding ended or no longer reaches this target. */
  readonly assertActive: () => Promise<void>;
  readonly assertDispatch?: () => Promise<void>;
  readonly submitted?: (mayHaveEffect?: boolean) => void;
  readonly driver?: DeviceDriverIdentity;
}

/** The authenticated attempt, including the executing Runner distinct from the target computer. */
export type ComputerUseContext = RunCapabilityClaims<string> | ComputerUseSessionAuthority;

function bindingAuthority(context: ComputerUseContext): ComputerUseSessionAuthority | undefined {
  return "kind" in context && context.kind === "binding" ? context : undefined;
}

/** The work a session is for: a binding's owner, or the Run's task. */
function contextOwner(context: ComputerUseContext): WorkOwner {
  return (
    bindingAuthority(context)?.owner ?? {
      kind: "task",
      threadId: (context as RunCapabilityClaims<string>).threadId,
    }
  );
}

/**
 * One frame that has left the Host, and the answer still to come.
 *
 * The two halves are separate because they belong in different turns: the send
 * inside the computer's admission turn beside the checks that authorized it,
 * and the wait outside it, where a slow app costs nobody else anything.
 */
export interface ComputerUseDispatch {
  readonly sessionId: ComputerUseSessionId;
  readonly routeRunnerId?: import("@opensteer/core").RunnerId | undefined;
  readonly settle: () => Promise<ComputerUseDispatchResult>;
  /** Receipts only: never revives a session or emits a late observation. */
  readonly audit?: Promise<readonly string[]>;
}

interface DispatchOutcome {
  readonly error: ComputerUseError | null;
  /**
   * Null for `observe`; for `act`, what each fully completed action did, in
   * order, so its length is the completed count.
   */
  readonly performed: readonly string[] | null;
  readonly windows?: readonly WindowInfo[];
  readonly window?: WindowInfo;
}

/** One answer, read with the schema of what the call operated. */
export type ComputerUseDispatchResult =
  | (DispatchOutcome & {
      readonly kind: "app";
      readonly observation: ComputerUseObservation | null;
    })
  | (DispatchOutcome & {
      readonly kind: "display";
      readonly observation: PhoneDisplayObservation | null;
      readonly status?: IphoneScreenStatus;
    });

export interface ComputerUseMachineOption {
  readonly macSession?: MacSessionState;
  readonly name: string;
  /**
   * Only on a Windows or Linux computer, whose acting takes the person's pointer: a Mac's option
   * stays what it was, so an option without one is a Mac's. Automatic approval is a Mac's alone.
   */
  readonly platform?: ComputerAppPlatform;
  /**
   * On a Windows or Linux computer, whether its driver can act, apart from whether it can see:
   * `state` and `ready` there say whether it can be viewed. Absent on a Mac.
   */
  readonly actState?: "ready" | "permission-required" | "unavailable";
  /** On a Windows or Linux computer, what its driver says the person can do where it can't be seen. */
  readonly detail?: string;
  /** Whether that computer reports the definition ready right now. */
  readonly ready: boolean;
  readonly state: "offline" | "ready" | "permission-required" | "unavailable";
  readonly definitionId?: DisplayDefinitionId;
  readonly runnerId: ComputerTargetId;
  readonly deviceId?: ComputerTargetId;
  readonly availability?: DeviceAvailability;
  readonly setup?: PhoneDisplayView["setup"];
}

type MachineOwners = ReadonlyMap<ComputerTargetId, { readonly effectiveOwner: UserId | null }>;

/**
 * The durable record of a person's Stops. A Run outlives a Host restart, so a
 * Stop does too: the next Host starts from `initial`, the Stops of every Run
 * that has not ended.
 */
export interface ComputerUseStopLedger {
  readonly initial: readonly ({ readonly runId: RunId } & (
    { readonly deviceId: DeviceId } | { readonly runnerId: import("@opensteer/core").RunnerId }
  ))[];
  record(runId: RunId, deviceId: ComputerTargetId): Promise<void>;
  clear(runId: RunId): Promise<void>;
}

/** Admission rechecks the surface grant in the same turn as session checks and send. */
export type ComputerUseAdmission = <Result>(send: () => Promise<Result>) => Promise<Result>;

export interface ComputerInventoryAuthority {
  readonly admit: ComputerUseAdmission;
  readonly assertCurrent: () => Promise<void>;
  readonly signal: AbortSignal;
  readonly driver?: DeviceDriverIdentity;
  readonly submitted?: () => void;
}

export interface ComputerUseServiceOptions {
  readonly deploymentId: DeploymentId;
  readonly passwords?: Pick<PasswordSignInService, "seal" | "validateLease">;
  readonly loginReceiver?: (deviceId: ComputerTargetId) => LoginReceiverKey | null;
  /**
   * The Mac a Mac app runs on, whose vault alone may fill it; null when that is not known.
   * A saved login another Mac's vault released never types into it.
   */
  readonly loginVault?: (deviceId: ComputerTargetId) => import("@opensteer/core").RunnerId | null;
  readonly onSessionEnded?: (sessionId: ComputerUseSessionId) => void;
  readonly onAuthorityRevoked?: (
    context: Pick<ComputerUseContext, "runId" | "bindingGeneration">,
  ) => void;
  /**
   * A session's agent is working in (or has left) the person's tab for its current window or
   * phone screen. Told only once that tab's row exists: a bind names it (`placeTabBound`), or
   * `findPlaceTab` read it once as the session's target moved there.
   */
  readonly onPlaceActivity?: (input: {
    ownerId: UserId;
    threadId: ThreadId;
    runId: RunId;
    generation: number;
    tabId: TabId;
    /** The tab's title, for the Run's place. */
    title: string;
    at: number;
    ended: boolean;
  }) => void;
  /** The person's open tab for a window (or, without one, the phone screen) on this device. */
  readonly findPlaceTab?: (input: {
    ownerId: UserId;
    deviceId: ComputerTargetId;
    windowId: WindowId | null;
  }) => Promise<{ readonly tabId: TabId; readonly title: string } | null>;
  readonly hub: Pick<
    ComputerAppHub,
    | "acknowledgeComputerUseStop"
    | "attached"
    | "machinesFor"
    | "sendComputerUse"
    | "withRunnerAdmission"
  > &
    Partial<
      Pick<
        ComputerAppHub,
        | "captureRoute"
        | "routeCurrent"
        | "deviceStatus"
        | "withDeviceAdmission"
        | "ensureScreenDriverReachable"
        | "inputSeatRequired"
        | "reportedInputSeat"
      >
    >;
  /**
   * Every computer this person may own that serves computer apps, with the
   * platform its `integrations` module reports, which decides the definitions
   * it can serve.
   */
  readonly listMachines: (ownerUserId: UserId) => Promise<
    readonly ({
      readonly name: string;
      readonly platform: ComputerAppPlatform;
      readonly definitionId?: DisplayDefinitionId;
      readonly availability?: DeviceAvailability;
      readonly setup?: PhoneDisplayView["setup"];
    } & ({ deviceId: DeviceId } | { runnerId: import("@opensteer/core").RunnerId }))[]
  >;
  readonly machineOwners: (deviceIds: readonly ComputerTargetId[]) => Promise<MachineOwners>;
  readonly authorizer: RunCapabilityBindingAuthorizer;
  /**
   * What a session opening, closing, or changing what it holds makes stale, and a phone's action
   * count, which its owner watches. A Mac's, Windows' or Linux app's count moves nothing by itself.
   */
  readonly onSessionsChanged: () => void;
  /**
   * Which apps an agent is acting in now changed for some of a Mac owner's
   * sessions. It is that person's to know, and to see at once. Acting on in the
   * same apps changes nothing.
   */
  readonly onPresenceChanged?: (
    ownerUserId: UserId,
    sessions: readonly {
      readonly actingAppKeys: readonly string[];
      readonly actingDisplay?: boolean;
      readonly sessionId: ComputerUseSessionId;
    }[],
  ) => void;
  readonly actingWindowMs?: number;
  /** Who a Run's work acts for: its task, while the Run is still attached and live. */
  readonly resolveActor?: (runId: RunId, ownerId: UserId) => Promise<WorkOwner | null>;
  /**
   * The Thread's own name, for the card and for the sentence a second Run gets
   * when this Mac is in use. It is read as the person running the task, who is
   * the one whose Macs and Threads these are.
   */
  readonly threadTitle: (threadId: ThreadId, ownerUserId: UserId) => Promise<string | null>;
  /**
   * Settles the approvals nobody answered inside their week, on the same
   * minute tick as the idle sessions. Both are the same kind of housekeeping —
   * something the Host opened that nobody will ever finish.
   */
  readonly expireSetupRequests?: () => Promise<void>;
  /** Where a person's Stops are kept so that they outlive this Host. */
  readonly stops: ComputerUseStopLedger;
  readonly agentWorkDatabase?: Parameters<typeof reserveAgentDeviceHold>[0];
  readonly activityNotifyIntervalMs?: number;
  readonly idleMs?: { readonly app: number; readonly display: number };
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
  readonly sweepIntervalMs?: number;
}

interface Session {
  agentHold?: { outcome?: "ended" | "unknown" };
  route?: DeviceDriverRoute | undefined;
  readonly cancellation: AbortController;
  readonly pending: Map<string, ComputerUseTarget>;
  /** Who acts in it: its owner's task for a Run (as resolved), or its binding's owner. */
  actor: WorkOwner | null;
  readonly authority: ComputerUseContext;
  actionCount: number;
  /** When the session's agent last observed or acted in each app, by app key. */
  readonly actedAt: Map<string, number>;
  actingTimer: NodeJS.Timeout | undefined;
  /** The acting apps its owner was last told about. */
  announcedActing: string;
  apps: CanonicalDesktopAppIdentity[];
  readonly acquiredWindows: Map<string, Set<WindowId>>;
  readonly windows: Map<string, { ref: string; windowId: WindowId; title: string }>;
  readonly windowRefs: Map<string, { ref: string; windowId: WindowId; title: string }>;
  /**
   * Where presence is told for each app (or the phone display): the person's tab for the exact
   * window it was bound or read for. `tabId` null: that window has no tab, or its read is pending.
   */
  readonly placeTabs: Map<string, PlaceTab>;
  /**
   * The display this session holds, for a phone, from the moment its first
   * call reserved it; null for a Mac's session, which holds apps instead.
   */
  display: DisplayDefinitionId | null;
  /**
   * Whether the Mac has ever answered for this session.
   *
   * A record is minted before the first frame leaves, because the frame has to
   * carry the id the Mac will open the session under. Until something comes
   * back, nothing is running over there, so an unconfirmed record is never
   * shown to anybody and never makes the Mac look busy.
   */
  confirmed: boolean;
  /**
   * Whether a frame naming this session has ever left the Host.
   *
   * The Runner opens the session on the helper before the operation it was
   * asked for, so a frame that left may have opened one over there even when
   * the answer never came back or refused. Anything this side forgets after
   * that is told to close, or the Mac stays busy with a session nobody holds.
   */
  dispatched: boolean;
  /**
   * Calls readied or waiting for an answer. The idle sweep leaves a session
   * with either alone: ten quiet minutes means nobody is using it, and a call
   * in flight is somebody using it.
   */
  inFlight: number;
  lastActivityNotifiedAt: number;
  activityTimer: NodeJS.Timeout | undefined;
  lastUsedAt: number;
  readonly openedAt: string;
  readonly ownerUserId: UserId;
  readonly runId: RunId;
  readonly deviceId: ComputerTargetId;
  readonly deviceName: string;
  readonly sessionId: ComputerUseSessionId;
  readonly owner: WorkOwner;
  /** The task's title; null for a connected agent, whose label clients read from its connection. */
  threadTitle: string | null;
  /** Settles once the Thread's name has been read, which the first call waits for. */
  readonly titleReady: Promise<void>;
}

interface PlaceTab {
  readonly windowId: WindowId | null;
  tabId: TabId | null;
  title: string;
}

function sessionKey(runId: RunId, bindingGeneration: number, deviceId: ComputerTargetId): string {
  // UUIDs and the numeric generation cannot contain this separator.
  return `${runId}|${bindingGeneration}|${deviceId}`;
}

function stopKey(runId: RunId, deviceId: ComputerTargetId): string {
  return `${runId}|${deviceId}`;
}

function stopReportKey(stop: Pick<HeldStop, "runId" | "deviceId" | "sessionId" | "route">): string {
  return `${stop.runId}|${stop.deviceId}|${stop.sessionId}|${stop.route?.generation ?? "self"}|${stop.route?.auxiliaryFence.auxiliaryStreamId ?? ""}`;
}

/**
 * The Host's sessions, and the only caller of the computer-use frame.
 *
 * A session is internal and in memory: it holds no durable state, is never
 * resumed, and after any loss the agent simply observes again. There is no
 * `session_open` operation — the first `observe` or `act` for a session id the
 * Mac has not seen opens it there from the frame's own `sessionId`, `app` and
 * `access` — so opening is nothing more than this side minting a record and
 * sending the call the agent asked for.
 *
 * Several Runs can use a Mac. The helper owns app exclusivity; this Host
 * indexes successful app claims so a busy answer can name the holding Thread.
 *
 * A phone is held whole, by one Run at a time, so this Host decides that
 * itself: the display is reserved for the Run inside the admission turn,
 * before its frame leaves, and a second Run is refused there by name. The
 * phone enforces the same rule on its side; this one is what lets the refusal
 * name the Thread holding it, and keeps a second Run's frame from ever
 * reaching a phone that is busy.
 */
export class ComputerUseService {
  readonly #deploymentId: DeploymentId;
  readonly #activityNotifyIntervalMs: number;
  readonly #hub: ComputerUseServiceOptions["hub"];
  readonly #idleMs: { readonly app: number; readonly display: number };
  readonly #machineOwners: ComputerUseServiceOptions["machineOwners"];
  readonly #now: () => number;
  readonly #onSessionsChanged: () => void;
  readonly #onAuthorityRevoked: ComputerUseServiceOptions["onAuthorityRevoked"];
  readonly #onSessionEnded: NonNullable<ComputerUseServiceOptions["onSessionEnded"]>;
  readonly #onPresenceChanged: NonNullable<ComputerUseServiceOptions["onPresenceChanged"]>;
  readonly #actingWindowMs: number;
  readonly #authorizer: RunCapabilityBindingAuthorizer;
  readonly #sessions = new Map<string, Session>();
  /** Each lease names its session, and is spent at most once. */
  readonly #leases = new WeakMap<
    ComputerUseLease,
    { readonly session: Session; readonly authority: ComputerUseContext; spent: boolean }
  >();
  /**
   * The session holding each app, or the display, on each computer, by
   * `computerUseHolderKey`. An app is entered once its computer confirmed the
   * claim; a display is entered when it is reserved, before the frame leaves.
   */
  readonly #appOwners = new Map<ComputerTargetId, Map<string, Session>>();
  /**
   * The Physical Input Seat of each computer whose driver acts through the person's own pointer
   * and keyboard: one holder per graphical session (one per computer, whose desktop app serves
   * the signed-in session), held under the consent of exactly one approved app.
   */
  readonly #inputSeats = new Map<ComputerTargetId, InputSeat>();
  readonly #listMachines: ComputerUseServiceOptions["listMachines"];
  /**
   * A person's Stop applies to this Run/Mac pair until that Run ends. It holds
   * here the moment it is pressed, and the ledger keeps it for the next Host.
   */
  readonly #stopped: Set<string>;
  readonly #removedDevices = new Set<ComputerTargetId>();
  readonly #stops: ComputerUseStopLedger;
  readonly #agentWorkDatabase: ComputerUseServiceOptions["agentWorkDatabase"];
  readonly #homeProcessId = randomUUID();
  /** A Runner chooses reported IDs; only an exact Run/Runner/session tuple may share a write. */
  readonly #unrecordedStops = new Map<string, HeldStop>();
  readonly #stopWrites = new Map<string, Promise<void>>();
  /** Ledger writes nobody awaits; shutdown waits for them so none outlives the Host's database. */
  readonly #writes = new Set<Promise<unknown>>();
  /** Sessions the Host has let go whose close the Mac has not yet answered. */
  readonly #undeliveredCloses = new Set<Session>();
  readonly #closingSessions = new Map<Session, Promise<void>>();
  readonly #onPlaceActivity: ComputerUseServiceOptions["onPlaceActivity"];
  readonly #findPlaceTab: ComputerUseServiceOptions["findPlaceTab"];
  readonly #resolveActor: ComputerUseServiceOptions["resolveActor"];
  readonly #threadTitle: ComputerUseServiceOptions["threadTitle"];
  readonly #expireSetupRequests: (() => Promise<void>) | null;
  readonly #onError: (error: unknown) => void;
  readonly #sweepIntervalMs: number;
  #sweep: NodeJS.Timeout | undefined;
  readonly #passwords: ComputerUseServiceOptions["passwords"];
  readonly #loginReceiver: ComputerUseServiceOptions["loginReceiver"];
  readonly #loginVault: ComputerUseServiceOptions["loginVault"];
  #closed = false;

  constructor(options: ComputerUseServiceOptions) {
    this.#deploymentId = options.deploymentId;
    this.#onAuthorityRevoked = options.onAuthorityRevoked;
    this.#passwords = options.passwords;
    this.#loginReceiver = options.loginReceiver;
    this.#loginVault = options.loginVault;
    this.#activityNotifyIntervalMs =
      options.activityNotifyIntervalMs ?? defaultActivityNotifyIntervalMs;
    this.#hub = options.hub;
    this.#listMachines = options.listMachines;
    this.#idleMs = options.idleMs ?? defaultIdleMs;
    this.#machineOwners = options.machineOwners;
    this.#now = options.now ?? (() => Date.now());
    this.#onSessionsChanged = options.onSessionsChanged;
    this.#onSessionEnded = options.onSessionEnded ?? (() => undefined);
    this.#onPresenceChanged = options.onPresenceChanged ?? (() => undefined);
    this.#actingWindowMs = options.actingWindowMs ?? computerUseActingWindowMs;
    this.#authorizer = options.authorizer;
    this.#stops = options.stops;
    this.#agentWorkDatabase = options.agentWorkDatabase;
    this.#stopped = new Set(
      options.stops.initial.map((stop) =>
        stopKey(stop.runId, "deviceId" in stop ? stop.deviceId : stop.runnerId),
      ),
    );
    this.#onPlaceActivity = options.onPlaceActivity;
    this.#findPlaceTab = options.findPlaceTab;
    this.#resolveActor = options.resolveActor;
    this.#threadTitle = options.threadTitle;
    this.#expireSetupRequests = options.expireSetupRequests ?? null;
    this.#onError = options.onError ?? (() => undefined);
    this.#sweepIntervalMs = options.sweepIntervalMs ?? defaultSweepIntervalMs;
  }

  // ---- calls -----------------------------------------------------------

  /**
   * Readies this attempt's session on one computer for a call, outside any admission
   * turn.
   *
   * Everything here that waits on the database — the Thread's name, and
   * whether the attempt's grant is still active — happens before the computer's
   * admission turn, so no other call to that Mac queues behind these reads.
   * The session record is minted before the first await, so a Run that ends
   * meanwhile finds it and the dispatch that follows refuses on it.
   */
  async prepare(input: ComputerUseMachine, context: ComputerUseContext): Promise<ComputerUseLease> {
    const machine = normalizedMachine(input);
    if (this.#removedDevices.has(machine.deviceId))
      throw new ComputerUseError("unsupported", "This Device was removed.");
    if (this.#closed) throw new ComputerUseError("failed", "Opensteer is shutting down.", true);
    if (this.#stopped.has(stopKey(context.runId, machine.deviceId)))
      throw stoppedByUser(machine.deviceName);
    const session = this.#session(machine, context);
    session.inFlight += 1;
    const lease: ComputerUseLease = { sessionId: session.sessionId };
    this.#leases.set(lease, { session, authority: context, spent: false });
    try {
      // The name is read once per session and the first call waits for it, so
      // a second Run told the Mac is busy can be told whose Thread has it.
      await session.titleReady;
      await this.#authorizeSession(session, context);
      if (!session.route) {
        const parsedDevice = DeviceIdSchema.safeParse(session.deviceId);
        if (parsedDevice.success)
          await this.#hub.ensureScreenDriverReachable?.(parsedDevice.data, {
            ignoreRunId: context.runId,
            waitForReadyMs: 8_000,
          });
      }
      if (!this.#holds(session))
        throw new ComputerUseError(
          "failed",
          `Computer use for this task on ${machine.deviceName} ended before this call was sent, so nothing happened.`,
        );
    } catch (error) {
      this.release(lease);
      throw error;
    }
    return lease;
  }

  /**
   * Attempts to fail over an iPhone screen to another authorized Mac after a
   * read-only observe fails on a stale connection. Returns true only when
   * another Mac was promoted (and waited to become ready, if requested).
   */
  async failoverPhoneScreen(
    deviceId: DeviceId,
    options?: {
      readonly excludeRunnerId?: import("@opensteer/core").RunnerId | undefined;
      readonly ignoreRunId?: RunId | undefined;
      readonly waitForReadyMs?: number | undefined;
    },
  ): Promise<boolean> {
    if (this.#closed || this.#removedDevices.has(deviceId)) return false;
    return (await this.#hub.ensureScreenDriverReachable?.(deviceId, options)) ?? false;
  }

  /**
   * Hands back a lease whose call never sent, which is what the caller does
   * when its own checks refuse the call after `prepare`. A session no frame
   * ever left for, and that no other call is about to use, was never a
   * session anywhere, so it goes with it.
   */
  release(lease: ComputerUseLease): void {
    const entry = this.#leases.get(lease);
    if (!entry || entry.spent) return;
    entry.spent = true;
    const session = entry.session;
    session.inFlight -= 1;
    if (!session.dispatched && session.inFlight === 0) void this.#forget(session);
  }

  #spend(lease: ComputerUseLease): {
    readonly session: Session;
    readonly authority: ComputerUseContext;
  } {
    const entry = this.#leases.get(lease);
    if (!entry || entry.spent) throw new Error("A computer-use lease is sent at most once.");
    entry.spent = true;
    return entry;
  }

  /**
   * Sends one `observe`, returning once the frame has left the Host.
   *
   * Call this inside the computer's admission turn — the same turn that
   * re-read the connection and the grant — and await `settle` outside it. The
   * check and the frame have to share one turn, or a removal committed between
   * them would be a frame carrying an app nobody may operate any more; and the
   * wait has to be outside it, or one slow app would hold up the disconnect
   * trying to stop it.
   */
  sendObserve(
    lease: ComputerUseLease,
    target: ComputerUseTarget,
    includeScreenshot: boolean,
    signal?: AbortSignal,
    deadline?: number,
  ): Promise<ComputerUseDispatch> {
    return this.#dispatch(
      lease,
      target,
      "observe",
      { includeScreenshot },
      signal,
      0,
      undefined,
      deadline,
    );
  }

  sendWindowOperation(
    lease: ComputerUseLease,
    target: ComputerUseTarget,
    operation: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    deadline?: number,
  ): Promise<ComputerUseDispatch> {
    if (
      target.kind !== "app" ||
      (operation !== "windows" && operation !== "bind" && operation !== "observe")
    )
      throw new ComputerUseError("unsupported", "That computer operation is not supported.");
    const schema =
      operation === "windows"
        ? ComputerUseWindowsParamsSchema
        : operation === "bind"
          ? ComputerUseBindParamsSchema
          : ComputerUseDispatchObserveParamsSchema;
    const parsed = schema.safeParse(args);
    if (!parsed.success) {
      this.release(lease);
      throw new ComputerUseError("failed", `Invalid ${operation} arguments.`);
    }
    return this.#dispatch(
      lease,
      target,
      operation,
      ComputerUseFrameParamsSchema.parse(parsed.data),
      signal,
      0,
      undefined,
      deadline,
    );
  }
  /**
   * Sends one batch, validated here before it can reach the computer.
   * Call outside Runner admission: `admit` rechecks surface access around
   * session preflight and dispatch, while vault sealing waits outside it.
   *
   * The catalog publishes the same shape to the model, but the schema in
   * `@opensteer/protocol` for what the call operates — a Mac app's actions or
   * a phone's — is what is enforced: a point the helper could not place inside
   * the target window, an index past the elements one observation may name,
   * or a batch that would outlast its deadline is refused on this side rather
   * than posted.
   */
  async sendAct(
    lease: ComputerUseLease,
    target: ComputerUseTarget,
    params: unknown,
    includeScreenshot: boolean,
    signal?: AbortSignal,
    admit?: ComputerUseAdmission,
    deadline?: number,
  ): Promise<ComputerUseDispatch> {
    let parsed;
    try {
      parsed =
        target.kind === "app"
          ? ComputerUseActParamsSchema.safeParse(params)
          : (target.definitionId === iphoneScreenDefinitionId
              ? IphoneScreenActParamsSchema
              : PhoneDisplayActParamsSchema
            ).safeParse(
              typeof params === "object" && params !== null && "actions" in params
                ? {
                    ...params,
                    actions: getPhoneDisplayCodec(target.definitionId).parseActions(params.actions),
                  }
                : params,
            );
    } catch (error) {
      this.release(lease);
      throw new ComputerUseError(
        "failed",
        error instanceof z.ZodError
          ? unusableActions(error, target)
          : "Those phone actions are not usable.",
      );
    }
    if (!parsed.success) {
      this.release(lease);
      throw new ComputerUseError("failed", unusableActions(parsed.error, target));
    }
    const authority = this.#leases.get(lease)?.authority;
    if (
      authority &&
      bindingAuthority(authority)?.work &&
      parsed.data.actions.some((action) => action.type === "unlock")
    ) {
      this.release(lease);
      throw new ComputerUseError(
        "permission-required",
        "Only the person's own agents can unlock an iPhone. Ask the person to unlock it.",
      );
    }
    return this.#dispatch(
      lease,
      target,
      "act",
      ComputerUseFrameParamsSchema.parse({
        ...parsed.data,
        ...(target.kind === "display" ? { includeScreenshot } : {}),
      }),
      signal,
      parsed.data.actions.length,
      admit,
      deadline,
    );
  }

  async #dispatch(
    lease: ComputerUseLease,
    target: ComputerUseTarget,
    operation: "act" | ComputerReadOperation,
    params: ComputerUseFrameParams,
    signal: AbortSignal | undefined,
    requested = 0,
    admit: ComputerUseAdmission = async (send) => send(),
    deadline?: number,
  ): Promise<ComputerUseDispatch> {
    const { session, authority } = this.#spend(lease);
    const key = sessionKey(session.runId, session.authority.bindingGeneration, session.deviceId);
    let addedApp = false;
    let submitted = false;
    /** An app this call was the first to name, when its frame never left: nobody was asked for it. */
    const takeBackUnsentApp = () => {
      if (!addedApp || submitted || target.kind !== "app") return;
      addedApp = false;
      this.#releaseApp(session, target.app);
    };
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    const saved = new Map<number, LoginText>();
    if (operation === "act" && Array.isArray(params.actions)) {
      for (const [index, action] of params.actions.entries()) {
        if (
          typeof action !== "object" ||
          action === null ||
          Array.isArray(action) ||
          action.type !== "type" ||
          typeof action.text !== "object"
        )
          continue;
        saved.set(index, LoginTextSchema.parse(action.text));
      }
    }
    let sent;
    let mayHaveEffect = false;
    /** Undoes this act's Physical Input Seat take when nothing was performed under it. */
    let seatRollback: (() => void) | undefined;
    let timeoutMs: number = Math.max(
      1,
      Math.min(
        computerUseDeadlineMs[operation],
        deadline === undefined ? Infinity : deadline - this.#now(),
      ),
    );
    let checkSaved: () => void = () => undefined;
    let savedDeadline: number | undefined;
    const checkSession = () => {
      if (this.#closed) throw new ComputerUseError("failed", "Opensteer is shutting down.", true);
      if (signal?.aborted || (deadline !== undefined && this.#now() >= deadline))
        throw new ComputerUseError("failed", "Computer use was cancelled. Nothing was performed.");
      if (this.#stopped.has(stopKey(session.runId, session.deviceId)))
        throw stoppedByUser(session.deviceName);
      if (this.#sessions.get(key) !== session)
        throw sessionEndedBeforeSend(session.deviceName, target);
    };
    try {
      if (saved.size > 0) {
        if (target.kind === "display" && getPhoneDisplayCodec(target.definitionId).externalRoute)
          throw new ComputerUseError(
            "unsupported",
            "Saved logins are not supported by this phone driver. Nothing was performed.",
          );
        // Revocation must find a pending batch even before its first dispatch
        // has made this session a holder of the surface.
        await admit(async () => {
          await this.#authorizeSession(session, authority);
          checkSession();
          session.pending.set(requestId, target);
        });
        const receiver = this.#loginReceiver?.(session.deviceId);
        if (!receiver || !this.#passwords)
          throw new ComputerUseError(
            "unsupported",
            "Update Opensteer on the phone or Mac and its Runner to type saved logins. Nothing was performed.",
          );
        const passwords = this.#passwords;
        // A Mac app fills only from that Mac's own vault; a phone's app only from a login the
        // person approved for an app (the main computer's vault), never a browser tab's.
        const leaseFor =
          target.kind === "app"
            ? { vaultRunnerId: this.#loginVault?.(session.deviceId) ?? null }
            : { approvedForApp: true };
        const actDeadline = Math.min(
          deadline ?? Infinity,
          this.#now() + Math.min(loginEnvelopeMaxLifetimeMs, computerUseDeadlineMs.act),
        );
        savedDeadline = actDeadline;
        const cancellation = AbortSignal.any([
          session.cancellation.signal,
          ...(signal ? [signal] : []),
        ]);
        const check = () => {
          if (signal?.aborted || this.#now() >= actDeadline)
            throw new ComputerUseError(
              "failed",
              "Saved login typing expired or was cancelled. Nothing was performed.",
            );
          if (this.#closed || this.#sessions.get(key) !== session)
            throw sessionEndedBeforeSend(session.deviceName, target);
          if (this.#stopped.has(stopKey(session.runId, session.deviceId)))
            throw stoppedByUser(session.deviceName);
          if (
            canonicalJson(this.#loginReceiver?.(session.deviceId) ?? null) !==
            canonicalJson(receiver)
          )
            throw new ComputerUseError(
              "unsupported",
              "The saved-login receiver changed. Update or reconnect Opensteer and observe again. Nothing was performed.",
            );
          for (const text of saved.values())
            if (
              !passwords.validateLease({ ...text, ...leaseFor, deploymentId: this.#deploymentId })
            )
              throw new ComputerUseError(
                "failed",
                "This saved login ended or belongs to another personal deployment. Call saved_login_request again. Nothing was performed.",
              );
        };
        check();
        const actions = params.actions;
        if (!Array.isArray(actions)) throw new Error("An act has actions");
        const sealedActions = [...actions];
        const expiries: number[] = [];
        for (const [actionIndex, text] of saved) {
          check();
          const binding: LoginEnvelopeBinding = {
            version: 1,
            connectionId: receiver.connectionId,
            connectionGeneration: receiver.connectionGeneration,
            runId: session.runId,
            sessionId: session.sessionId,
            actId: requestId,
            actionIndex,
            field: text.field,
            expiresAt: actDeadline,
          };
          let result;
          try {
            result = await withTimeout(
              passwords.seal({
                ...text,
                deploymentId: this.#deploymentId,
                receiver,
                binding,
              }),
              Math.max(1, actDeadline - this.#now()),
              {
                signal: cancellation,
                timeoutError: () => new Error("Saved login preparation expired."),
              },
            );
          } catch {
            throw new ComputerUseError(
              "failed",
              "The saved login could not be prepared. Nothing was performed. Call saved_login_request again.",
            );
          }
          check();
          if (result.status !== "sealed")
            throw new ComputerUseError(
              "failed",
              "The saved login ended or could not be prepared. Nothing was performed. Call saved_login_request again.",
            );
          const received = result.envelope.binding;
          if (
            received.expiresAt > binding.expiresAt ||
            received.expiresAt <= this.#now() ||
            canonicalJson({ ...received, expiresAt: binding.expiresAt }) !== canonicalJson(binding)
          )
            throw new ComputerUseError(
              "failed",
              "The saved login did not match this action. Nothing was performed.",
            );
          expiries.push(received.expiresAt);
          const action = sealedActions[actionIndex];
          if (typeof action !== "object" || action === null || Array.isArray(action))
            throw new Error("A saved action is an object");
          sealedActions[actionIndex] = { ...action, text: { sealed: result.envelope } };
        }
        checkSaved = () => {
          check();
          if (expiries.some((expiry) => this.#now() >= expiry))
            throw new ComputerUseError(
              "failed",
              "Saved login typing expired. Nothing was performed.",
            );
        };
        const schema =
          target.kind === "app"
            ? ComputerUseDispatchActParamsSchema
            : PhoneDisplayDispatchActParamsSchema;
        timeoutMs = Math.max(1, actDeadline - this.#now());
        params = ComputerUseFrameParamsSchema.parse(
          schema.parse({
            ...params,
            actions: sealedActions,
            loginContext: { runId: session.runId, actId: requestId },
          }),
        );
      }
      sent = await admit(async () => {
        const connected = bindingAuthority(authority);
        await this.#authorizeSession(session, authority);
        checkSession();
        checkSaved();
        const route = await this.#hub.captureRoute?.(
          session.deviceId,
          target.kind === "display" ? target.definitionId : undefined,
        );
        if (connected?.driver && !sameDriver(connected.driver, route))
          throw sessionEndedBeforeSend(session.deviceName, target);
        if (
          session.route &&
          (!this.#hub.routeCurrent?.(session.route) || !sameDriver(session.route, route))
        )
          throw sessionEndedBeforeSend(session.deviceName, target);
        checkSession();
        session.route ??= route;
        if (target.kind === "display") {
          // The assigned driver validates its own live observation and input
          // capabilities. Cached status is for display, not admission.
          params = ComputerUseFrameParamsSchema.parse(
            getPhoneDisplayCodec(target.definitionId).encodeParams(
              operation as "observe" | "act",
              params,
            ),
          );
        }
        if (connected?.assertDispatch) await connected.assertDispatch();
        checkSession();
        if (connected?.work && this.#agentWorkDatabase && !session.agentHold) {
          await reserveAgentDeviceHold(this.#agentWorkDatabase, {
            id: session.sessionId,
            userId: session.ownerUserId,
            connectionId: connected.work.connectionId,
            generation: connected.work.generation,
            deviceName: session.deviceName,
            homeProcessId: this.#homeProcessId,
          });
          session.agentHold = {};
          try {
            checkSession();
          } catch (error) {
            // Stop or route loss won while the reservation was being written. Nothing left.
            await this.#deliverClose(session);
            throw error;
          }
        }
        if (
          operation === "act" &&
          target.kind === "app" &&
          this.#hub.inputSeatRequired?.(session.deviceId) === true
        )
          seatRollback = this.#takeInputSeat(session, computerAppIdentityKey(target.app));
        if (target.kind === "app") addedApp = this.#rememberApp(session, target.app);
        else this.#reserveDisplay(session, target.definitionId);
        if (savedDeadline !== undefined) timeoutMs = Math.max(1, savedDeadline - this.#now());
        session.lastUsedAt = this.#now();
        if (!session.agentHold) session.dispatched = true;
        // An app is told of only once the computer has answered for it, however often it was named.
        const holder = this.#appOwners
          .get(session.deviceId)
          ?.get(computerUseHolderKey(holdingOf(target)));
        if (target.kind === "app" && holder === session)
          this.#noteActing(session, computerAppIdentityKey(target.app));

        const phoneHold = target.kind === "display" && !session.confirmed;
        mayHaveEffect = computerUseRequestMayHaveEffect(operation, params, phoneHold);
        return this.#hub.sendComputerUse({
          access: target.access,
          app: target.kind === "app" ? target.app : null,
          ...(target.kind === "app" && !connected && !bindingAuthority(session.authority)
            ? { allowLockedUse: true as const }
            : {}),
          // Only a display names its definition: a frame to a Mac stays the
          // frame every Mac already reads.
          ...(target.kind === "display" ? { definitionId: target.definitionId } : {}),
          ...(phoneHold ? { phoneHold: true } : {}),
          operation,
          params,
          requestId,
          runId: session.runId,
          runnerId: session.deviceId,
          route: session.route,
          sessionId: session.sessionId,
          signal: AbortSignal.any([session.cancellation.signal, ...(signal ? [signal] : [])]),
          submitted: () => {
            submitted = true;
            session.dispatched = true;
            connected?.submitted?.(mayHaveEffect);
          },
          threadTitle: session.threadTitle,
          timeoutMs,
        });
      });
    } catch (error) {
      // The act never left, or its frame was refused before it: the seat goes back to what it was.
      seatRollback?.();
      takeBackUnsentApp();
      session.inFlight -= 1;
      if (!session.dispatched && session.inFlight === 0) await this.#forget(session);
      throw error;
    } finally {
      session.pending.delete(requestId);
    }
    const sanitizeReceipts = (performed: readonly string[]) =>
      performed.map((receipt, index) => {
        const text = saved.get(index);
        return text ? `Typed saved ${text.field}` : receipt;
      });
    const audit = (sent.audit ?? sent.outcome).then((outcome) => {
      if (outcome.kind !== "ok") return [];
      return sanitizeReceipts(
        parseComputerUseResult(target, operation, outcome.value, mayHaveEffect).performed ?? [],
      );
    });
    // A malformed late result must remain an unknown audit, not an unhandled rejection.
    const auditReceipts = audit.catch(() => []);
    return {
      sessionId: session.sessionId,
      routeRunnerId: session.route?.relayed ? session.route.runnerId : undefined,
      audit: auditReceipts,
      settle: async () => {
        let outcome;
        try {
          outcome = await sent.outcome;
        } finally {
          session.inFlight -= 1;
        }
        // A refusal the driver answered (busy, no session, stopped, unsupported…) performed
        // nothing, so this act's seat take is undone; only an unknown outcome keeps it.
        if (outcome.kind === "error" && !outcome.abandoned && outcome.code !== "outcome-unknown")
          seatRollback?.();
        if (outcome.kind === "error") takeBackUnsentApp();
        if (
          operation === "observe" &&
          target.kind === "display" &&
          target.definitionId === iphoneScreenDefinitionId &&
          outcome.kind === "error" &&
          (outcome.code === "offline" || outcome.code === "device-offline") &&
          session.route?.relayed
        ) {
          const parsedDevice = DeviceIdSchema.safeParse(session.deviceId);
          if (parsedDevice.success)
            void this.#hub
              .ensureScreenDriverReachable?.(parsedDevice.data, {
                excludeRunnerId: session.route.runnerId,
                ignoreRunId: session.runId,
              })
              .catch(() => undefined);
        }
        let result = this.#settle(
          session,
          target,
          operation,
          addedApp,
          outcome,
          params,
          mayHaveEffect,
        );
        // So is one the driver answered as a result naming its refusal with nothing performed
        // (how a stale observation is refused): no action reached the app, as the driver's own
        // lease is let go for it too.
        if (
          operation === "act" &&
          result.error &&
          result.error.code !== "outcome-unknown" &&
          (result.performed?.length ?? 0) === 0
        )
          seatRollback?.();
        if (saved.size > 0 && result.performed)
          result = {
            ...result,
            performed: sanitizeReceipts(result.performed),
          };
        if (
          !result.error &&
          target.kind === "display" &&
          ((operation === "observe" && result.observation !== undefined) ||
            (operation === "act" && (result.performed?.length ?? 0) > 0)) &&
          this.#sessions.get(key) === session
        ) {
          if (operation === "act" && (result.performed?.length ?? 0) > 0) {
            this.#noteActing(session, target.definitionId);
            this.#publishPlaceActivity(session, target.definitionId, false);
          }
        }
        if (
          !result.error &&
          target.kind === "app" &&
          this.#sessions.get(key) === session &&
          session.apps.some(
            (app) => computerAppIdentityKey(app) === computerAppIdentityKey(target.app),
          )
        ) {
          this.#noteActing(session, computerAppIdentityKey(target.app));
          this.#publishPlaceActivity(session, computerAppIdentityKey(target.app), false);
        }
        if (requested > 0 && this.#sessions.get(key) === session) {
          const performed = Math.min(requested, result.performed?.length ?? 0);
          session.actionCount += performed;
          if (performed > 0 && session.display !== null) this.#notifyActivity(session);
        }
        return result;
      },
    };
  }

  #settle(
    session: Session,
    target: ComputerUseTarget,
    operation: "act" | ComputerReadOperation,
    addedApp: boolean,
    outcome: ComputerUseOutcome,
    params: ComputerUseFrameParams,
    mayHaveEffect: boolean,
  ): ComputerUseDispatchResult {
    const key = sessionKey(session.runId, session.authority.bindingGeneration, session.deviceId);
    const words = scopeWords(target);
    const releaseApp = () => {
      if (addedApp && target.kind === "app") this.#releaseApp(session, target.app);
    };
    if (outcome.kind === "error") {
      if (outcome.abandoned) {
        if (this.#stopped.has(stopKey(session.runId, session.deviceId)))
          throw stoppedByUser(session.deviceName);
        // The Host gave up on this answer — the caller went away, or the
        // deadline and its grace passed — so whatever the Mac is still doing
        // for it belongs to nobody. Only this session ends; the Run may use
        // the Mac again, which a Stop would not allow.
        if (this.#sessions.get(key) === session) void this.#forget(session, { close: true });
        throw new ComputerUseError(
          mayHaveEffect ? "outcome-unknown" : "failed",
          mayHaveEffect
            ? outcome.message
            : `${outcome.message} Observe the ${words.subject} again before deciding what to do next.`,
          !mayHaveEffect,
        );
      }
      if (outcome.code === "busy") releaseApp();
      this.#forgetAfter(session, outcome.code);
      // How a Mac from before `unlock()` refuses an action it cannot read.
      if (
        target.kind === "display" &&
        target.definitionId === iphoneScreenDefinitionId &&
        outcome.message === "The phone action parameters are invalid."
      )
        throw new ComputerUseError(
          "unsupported",
          `${session.deviceName} did not get this action. Ask the person to update Opensteer on the Mac that drives it.`,
        );
      throw new ComputerUseError(
        outcome.code,
        this.#sentence(session, target, outcome.code, outcome.message),
        outcome.retryable,
      );
    }
    if (this.#sessions.get(key) !== session) {
      if (this.#stopped.has(stopKey(session.runId, session.deviceId)))
        throw stoppedByUser(session.deviceName);
      // The answer arrived after the session ended here, so its observation
      // may already be stale, and a request that could change something may have done so.
      throw new ComputerUseError(
        mayHaveEffect ? "outcome-unknown" : "failed",
        `Computer use for this task on ${session.deviceName} ended before this answer arrived.${
          mayHaveEffect
            ? ""
            : ` Observe the ${words.subject} again before deciding what to do next.`
        }`,
      );
    }
    let result: ComputerUseDispatchResult;
    try {
      result = parseComputerUseResult(target, operation, outcome.value, mayHaveEffect);
      if (
        operation === "bind" &&
        !result.error &&
        typeof params.windowId === "string" &&
        result.window?.windowId !== params.windowId
      )
        throw new ComputerUseError(
          "failed",
          "The Mac returned a different window than the one requested.",
        );
    } catch (error) {
      this.#forgetAfter(session, "failed");
      throw error;
    }
    if (result.error?.code === "busy") {
      releaseApp();
      this.#forgetAfter(session, "busy");
    }
    if (result.error) {
      result = {
        ...result,
        error: new ComputerUseError(
          result.error.code,
          this.#sentence(session, target, result.error.code, result.error.message),
          result.error.retryable,
        ),
      };
    }
    if (result.error?.code === "busy") return result;
    let windowChanged = false;
    if (target.kind === "app") {
      const appKey = computerAppIdentityKey(target.app);
      for (const item of result.windows ?? []) session.windowRefs.set(item.ref, item);
      const window =
        result.window ??
        (result.kind === "app" ? result.observation?.window : undefined) ??
        result.windows?.find((window) => window.current) ??
        (operation === "act" && typeof params.window === "string"
          ? session.windowRefs.get(params.window)
          : undefined);
      if (window) {
        if (operation === "bind" || operation === "observe") {
          const heldWindows = session.acquiredWindows.get(appKey) ?? new Set<WindowId>();
          // An act may have made it current before it was held, which its tab and Watch wait for.
          windowChanged = !heldWindows.has(window.windowId);
          heldWindows.add(window.windowId);
          session.acquiredWindows.set(appKey, heldWindows);
        }
        const previous = session.windows.get(appKey);
        session.windows.set(appKey, {
          ref: window.ref,
          windowId: window.windowId,
          title: window.title,
        });
        session.windowRefs.set(window.ref, {
          ref: window.ref,
          windowId: window.windowId,
          title: window.title,
        });
        windowChanged ||= previous?.ref !== window.ref || previous.title !== window.title;
      } else if (operation === "act" && typeof params.window === "string") {
        // The ref has been bound already. It stays current across input calls.
        const previous = session.windows.get(appKey);
        if (previous?.ref !== params.window) windowChanged = session.windows.delete(appKey);
      }
    }
    const wasUnconfirmed = !session.confirmed;
    session.confirmed = true;
    session.lastUsedAt = this.#now();
    const owners = this.#appOwners.get(session.deviceId) ?? new Map<string, Session>();
    const holding = computerUseHolderKey(holdingOf(target));
    // The computer answered for it for the first time, perhaps after calls that failed.
    const taken = owners.get(holding) !== session;
    owners.set(holding, session);
    this.#appOwners.set(session.deviceId, owners);
    if (wasUnconfirmed || taken || windowChanged) this.#onSessionsChanged();
    if (result.error) this.#forgetAfter(session, result.error.code);
    return result;
  }

  /**
   * The attempt's session on this computer, minted synchronously if it has none.
   *
   * Nothing is awaited before the record is in the map: two calls racing for
   * one Run's first use of a Mac would otherwise mint two ids and open two
   * sessions, and a Run that ended during its first call would leave a record
   * nothing could find to close.
   */
  #session(machine: ReturnType<typeof normalizedMachine>, context: ComputerUseContext): Session {
    const key = sessionKey(context.runId, context.bindingGeneration, machine.deviceId);
    const existing = this.#sessions.get(key);
    if (existing) return existing;
    const now = this.#now();
    const owner = contextOwner(context);
    const session: Session = {
      cancellation: new AbortController(),
      pending: new Map(),
      actor: null,
      actedAt: new Map(),
      actingTimer: undefined,
      announcedActing: "",
      authority: context,
      actionCount: 0,
      activityTimer: undefined,
      apps: [],
      acquiredWindows: new Map(),
      windows: new Map(),
      windowRefs: new Map(),
      placeTabs: new Map(),
      confirmed: false,
      display: null,
      dispatched: false,
      inFlight: 0,
      lastActivityNotifiedAt: 0,
      lastUsedAt: now,
      openedAt: new Date(now).toISOString(),
      ownerUserId: machine.ownerUserId,
      runId: context.runId,
      deviceId: machine.deviceId,
      deviceName: machine.deviceName,
      sessionId: mintComputerUseSessionId(),
      owner,
      threadTitle: null,
      titleReady: (owner.kind === "task"
        ? this.#threadTitle(owner.threadId, machine.ownerUserId)
        : Promise.resolve(null)
      )
        .then(
          async (title) => {
            session.threadTitle = title;
            // A binding's work acts for its own owner; there is no Run to look up.
            const binding = bindingAuthority(context);
            session.actor = binding
              ? binding.owner
              : ((await this.#resolveActor?.(context.runId, machine.ownerUserId)) ?? null);
          },
          () => undefined,
        )
        .catch(() => undefined),
    };
    this.#sessions.set(key, session);
    this.#scheduleSweep();
    return session;
  }

  /** Every later call adds the app when it is new to the session. */
  #rememberApp(session: Session, app: CanonicalDesktopAppIdentity): boolean {
    if (session.display !== null) throw mixedScopes(session.deviceName);
    const key = computerAppIdentityKey(app);
    if (session.apps.some((held) => computerAppIdentityKey(held) === key)) return false;
    if (session.apps.length >= computerUseMaxSessionApps) {
      throw new ComputerUseError(
        "unsupported",
        `This task is already using ${session.apps.length} apps on ${session.deviceName}, which is as many as one session holds.`,
      );
    }
    session.apps.push(app);
    return true;
  }

  /** Takes back an app the computer never took for this session. */
  #releaseApp(session: Session, app: CanonicalDesktopAppIdentity): void {
    const appKey = computerAppIdentityKey(app);
    this.#publishPlaceActivity(session, appKey, true);
    session.placeTabs.delete(appKey);
    session.actedAt.delete(appKey);
    session.windows.delete(appKey);
    session.acquiredWindows.delete(appKey);
    session.apps = session.apps.filter((held) => computerAppIdentityKey(held) !== appKey);
    if (session.confirmed) this.#onSessionsChanged();
  }

  /**
   * Holds the display for this session from before its frame leaves.
   *
   * It runs inside the computer's admission turn, so two Runs can never both
   * find it free. A session that never came to hold anything — its first
   * frame refused, never sent, or answered by nobody — is forgotten, and
   * forgetting it lets the display go with it.
   */
  #reserveDisplay(session: Session, definitionId: DisplayDefinitionId): void {
    if (session.apps.length > 0) throw mixedScopes(session.deviceName);
    const key = computerUseHolderKey({ definitionId, kind: "display" });
    const owners = this.#appOwners.get(session.deviceId) ?? new Map<string, Session>();
    const holder = owners.get(key);
    if (holder && holder !== session) {
      throw new ComputerUseError(
        "busy",
        `${session.deviceName} is already being used by another task. ${computerUseBusyNextStep}`,
        true,
      );
    }
    session.display = definitionId;
    owners.set(key, session);
    this.#appOwners.set(session.deviceId, owners);
  }

  /**
   * A refusal that leaves nothing running over there takes the record with it.
   *
   * A record the Mac never answered for was never a session here, so it goes
   * on any refusal. A confirmed one survives everything but the refusals that
   * say the session itself is over — `stopped-by-user`, a session the helper
   * no longer holds, or an incompatible helper version.
   *
   * Forgetting is not the same as the Mac forgetting: the Runner opens the
   * session before the operation, so a frame that left may have opened one
   * over there even though this side is giving up on it. That one is told to
   * close, or the Mac is busy with a session nobody will ever use again.
   */
  #forgetAfter(session: Session, code: ComputerUseErrorCode | "offline"): void {
    const over =
      code === "stopped-by-user" || code === "no-session" || code === "incompatible-version";
    if (session.confirmed && !over) return;
    // A Mac refuses with `stopped-by-user` only once its person stopped that
    // session. A phone also refuses so while it is paused or its owner is
    // answering a prompt, which stop no task for good; it reports a person's
    // Stop as `session.stopped`, and that event holds the Stop.
    if (code === "stopped-by-user" && session.display === null) {
      void this.#holdStop(session).catch(this.#onError);
    }
    const mayBeOpen = session.dispatched && !noSessionOpened(code);
    if (session.agentHold && !mayBeOpen) {
      this.#loseSession(session);
      return;
    }
    void this.#forget(session, { close: mayBeOpen });
  }

  /** Remove local authority only after any recorded device hold has a close or receipt in flight. */
  #forget(
    session: Session,
    options?: {
      close?: boolean;
      outcome?: "ended" | "unknown";
      submitted?: (() => void) | undefined;
    },
  ): Promise<void> {
    const key = sessionKey(session.runId, session.authority.bindingGeneration, session.deviceId);
    const current = this.#sessions.get(key) === session;
    if (current) {
      this.#sessions.delete(key);
      session.cancellation.abort();
    }
    if (options?.outcome && session.agentHold && !this.#closingSessions.has(session))
      session.agentHold.outcome ??= session.dispatched ? options.outcome : "ended";
    const closing =
      session.agentHold || (options?.close && session.dispatched)
        ? this.#deliverClose(session, options?.submitted)
        : Promise.resolve();
    if (!current) return closing;
    this.#scheduleSweep();
    this.#onSessionEnded(session.sessionId);
    for (const app of session.apps)
      this.#publishPlaceActivity(session, computerAppIdentityKey(app), true);
    if (session.display) this.#publishPlaceActivity(session, session.display, true);
    const owners = this.#appOwners.get(session.deviceId);
    for (const [app, holder] of owners ?? []) if (holder === session) owners?.delete(app);
    if (owners?.size === 0) this.#appOwners.delete(session.deviceId);
    if (this.#inputSeats.get(session.deviceId)?.session === session)
      this.#inputSeats.delete(session.deviceId);
    if (session.activityTimer) clearTimeout(session.activityTimer);
    if (session.actingTimer) clearTimeout(session.actingTimer);
    if (session.confirmed) this.#onSessionsChanged();
    return closing;
  }

  #sentence(
    session: Session,
    scope: ComputerUseScope,
    code: ComputerUseErrorCode | "offline",
    message: string,
  ): string {
    if (code === "no-session") {
      // The computer no longer holds this session — it was stopped, swept or
      // lost with its connection — so nothing of this call ran there.
      return `Computer use for this task on ${session.deviceName} ended before this call ran. Observe the ${scopeWords(scope).subject} again to continue.`;
    }
    if (code !== "busy") return message;
    return `${message} ${computerUseBusyNextStep}`;
  }

  // ---- Mac operations --------------------------------------------------

  /** Owned inventory may run while paused. Connected inventory supplies its admission and signal. */
  async installedApps(
    deviceId: ComputerTargetId,
    actorUserId: UserId,
    params: ComputerUseInstalledAppsParams,
    definitionId?: undefined,
    authority?: ComputerInventoryAuthority,
  ): Promise<z.infer<typeof ComputerUseInstalledAppsResultSchema>>;
  async installedApps(
    deviceId: ComputerTargetId,
    actorUserId: UserId,
    params: AndroidPhoneInstalledAppsParams,
    definitionId: DisplayDefinitionId,
    authority?: ComputerInventoryAuthority,
  ): Promise<PhoneDisplayInstalledAppsResult>;
  async installedApps(
    deviceId: ComputerTargetId,
    actorUserId: UserId,
    params: ComputerUseInstalledAppsParams | AndroidPhoneInstalledAppsParams,
    definitionId?: DisplayDefinitionId,
    authority?: ComputerInventoryAuthority,
  ): Promise<
    z.infer<typeof ComputerUseInstalledAppsResultSchema> | PhoneDisplayInstalledAppsResult
  > {
    const parsed = isPhoneDisplayDefinitionId(definitionId)
      ? PhoneDisplayInstalledAppsParamsSchema.parse(params)
      : params;
    if (definitionId === iphoneScreenDefinitionId)
      await this.#hub.ensureScreenDriverReachable?.(DeviceIdSchema.parse(deviceId), {
        waitForReadyMs: 8_000,
      });
    const outcome = await this.#send(
      {
        access: null,
        app: null,
        operation: "installed_apps",
        params: parsed,
        ...(definitionId ? { definitionId } : {}),
        deviceId,
        timeoutMs: machineTimeoutMs,
      },
      actorUserId,
      authority,
    );
    if (outcome.kind === "error")
      throw new ComputerUseError(outcome.code, outcome.message, outcome.retryable);
    return isPhoneDisplayDefinitionId(definitionId)
      ? PhoneDisplayInstalledAppsResultSchema.parse(
          getPhoneDisplayCodec(definitionId).decodeResult("installed_apps", outcome.value),
        )
      : ComputerUseInstalledAppsResultSchema.parse(outcome.value);
  }

  /**
   * Name, path, or bundle identifier into the identity the approval pins.
   *
   * Only the Mac can do this, which is why a task asking for an app names one
   * in whatever words it has and never an identity it invented.
   */
  async resolveApp(input: {
    readonly app: string;
    readonly runId?: RunId;
    readonly deviceId?: DeviceId;
    readonly runnerId?: import("@opensteer/core").RunnerId;
  }): Promise<ComputerUseResolvedApp> {
    const outcome = await this.#send({
      access: null,
      app: null,
      operation: "resolve_app",
      params: { app: input.app },
      deviceId: input.deviceId ?? input.runnerId!,
      ...(input.runId ? { runId: input.runId } : {}),
      timeoutMs: machineTimeoutMs,
    });
    if (outcome.kind === "error") {
      throw new ComputerUseError(outcome.code, outcome.message, outcome.retryable);
    }
    return ComputerUseResolveAppResultSchema.parse(outcome.value).app;
  }

  /**
   * Every computer this person owns that serves one session definition — the
   * Macs for `macos-app`, the phones for `android-phone` — by the platforms
   * the catalog says that definition runs on, and how ready each is now.
   */
  async eligibleMachines(
    ownerUserId: UserId,
    definitionId: typeof computerUseDefinitionId | DisplayDefinitionId,
  ): Promise<readonly ComputerUseMachineOption[]> {
    const inventory = await this.eligibleInventory(ownerUserId);
    return isPhoneDisplayDefinitionId(definitionId)
      ? inventory.phones.filter(
          (phone) => phone.definitionId === undefined || phone.definitionId === definitionId,
        )
      : inventory.machines;
  }

  async eligibleInventory(ownerUserId: UserId): Promise<{
    readonly machines: readonly ComputerUseMachineOption[];
    readonly phones: readonly ComputerUseMachineOption[];
  }> {
    const machines = (await this.#listMachines(ownerUserId)).map((machine) => ({
      ...machine,
      deviceId: "deviceId" in machine ? machine.deviceId : machine.runnerId,
    }));
    const owners = await this.#machineOwners(machines.map((machine) => machine.deviceId));
    const project = (
      definitionId: typeof computerUseDefinitionId | DisplayDefinitionId,
    ): ComputerUseMachineOption[] => {
      const platforms = sessionDefinitionPlatforms(definitionId);
      const live = new Map(
        this.#hub
          .machinesFor(definitionId)
          .map((machine): [ComputerTargetId, typeof machine] => [machine.runnerId, machine]),
      );
      return machines
        .filter(
          (machine) =>
            platforms.has(machine.platform) &&
            (definitionId === iphoneScreenDefinitionId
              ? machine.definitionId === definitionId
              : machine.definitionId === undefined || machine.definitionId === definitionId) &&
            owners.get(machine.deviceId)?.effectiveOwner === ownerUserId,
        )
        .map(({ name, deviceId, availability, setup, platform }) => {
          const status = live.get(deviceId)?.status;
          // A Windows or Linux desktop is ready to be seen apart from being operated: acting
          // takes the person's pointer, and a driver can be granted capture without input.
          const portable =
            definitionId === computerUseDefinitionId &&
            (platform === "win32" || platform === "linux");
          const viewed = portable
            ? status?.operations.filter((operation) => operation.operation !== "act")
            : status?.operations;
          const grantsReady =
            !!viewed?.length && viewed.every((operation) => operation.state === "ready");
          const acting = portable
            ? status?.operations.find((operation) => operation.operation === "act")
            : undefined;
          const attached = this.#hub.attached(deviceId, definitionId);
          const macSession =
            attached && grantsReady && definitionId === computerUseDefinitionId && !portable
              ? status?.macSession
              : undefined;
          const ready = attached && grantsReady && !macSessionProblem(macSession);
          const detail = portable
            ? viewed?.find((operation) => operation.state === "permission-required")?.detail
            : undefined;
          return {
            ...(macSession ? { macSession } : {}),
            name,
            ...(portable
              ? {
                  platform,
                  actState:
                    ready && acting?.state === "ready"
                      ? ("ready" as const)
                      : acting?.state === "permission-required"
                        ? ("permission-required" as const)
                        : ("unavailable" as const),
                  ...(detail ? { detail } : {}),
                }
              : {}),
            deviceId,
            ...(availability ? { availability } : {}),
            ...(setup ? { setup } : {}),
            runnerId: deviceId,
            ...(isPhoneDisplayDefinitionId(definitionId) ? { definitionId } : {}),
            ready,
            state: !attached
              ? "offline"
              : ready
                ? "ready"
                : viewed?.some((operation) => operation.state === "permission-required")
                  ? "permission-required"
                  : "unavailable",
          };
        });
    };
    return {
      machines: project(computerUseDefinitionId),
      phones: phoneDisplayDefinitionIds.flatMap((definitionId) => project(definitionId)),
    };
  }

  threadTitle(threadId: ThreadId, ownerUserId: UserId): Promise<string | null> {
    return this.#threadTitle(threadId, ownerUserId);
  }

  nativeTargetUsers(ownerId: UserId, deviceId: ComputerTargetId, windowId?: WindowId): TabHolder[] {
    const users = new Map<WorkOwnerKey, WorkOwner>();
    for (const session of this.#snapshot())
      if (
        session.ownerUserId === ownerId &&
        session.deviceId === deviceId &&
        session.confirmed &&
        this.#holds(session) &&
        (windowId === undefined
          ? session.display !== null
          : [...session.acquiredWindows.values()].some((windows) => windows.has(windowId)))
      )
        users.set(workOwnerKey(session.owner), session.owner);
    return [...users.keys()].sort().map((key) => tabHolder(users.get(key)!));
  }

  /**
   * The Run holding each app, or the display, on this computer, keyed by `computerUseHolderKey`;
   * on a shared-desktop computer also the Run holding its input seat, under
   * `computerUseInputSeatHolderKey`, which every app there waits on.
   */
  holders(deviceId: ComputerTargetId): ReadonlyMap<string, { readonly runId: RunId }> {
    const holders = new Map(
      [...(this.#appOwners.get(deviceId) ?? [])].map(([app, { runId }]) => [app, { runId }]),
    );
    const seat = this.#liveInputSeat(deviceId);
    if (seat) holders.set(computerUseInputSeatHolderKey, { runId: seat.session.runId });
    return holders;
  }

  /**
   * This computer's Physical Input Seat as the driver protocol spells it, or null if it has none
   * held: the driver's own lease id and consent expiry once it has reported them.
   */
  inputSeat(deviceId: ComputerTargetId): PhysicalInputSeatLease | null {
    const seat = this.#liveInputSeat(deviceId);
    if (!seat) return null;
    return {
      leaseId: seat.leaseId,
      graphicalSessionId: String(deviceId),
      state: "held",
      holder: { sessionId: seat.session.sessionId, runId: seat.session.runId },
      consent: seat.consent,
      since: new Date(seat.since).toISOString(),
    };
  }

  /**
   * The seat this Host holds for a session on this computer, reconciled with what the driver last
   * reported: the driver's lease id and expiry are adopted for the holder they name, and a seat
   * the driver has since let go — yielded to the person, expired, released, ended with an idle
   * session — is let go here too, so it never blocks another task on a stale lease.
   */
  #liveInputSeat(deviceId: ComputerTargetId): InputSeat | undefined {
    const seat = this.#reconcileInputSeat(deviceId);
    if (!seat) return undefined;
    const session = seat.session;
    const live =
      this.#sessions.get(
        sessionKey(session.runId, session.authority.bindingGeneration, session.deviceId),
      ) === session && Date.parse(seat.consent.expiresAt) > this.#now();
    if (!live) this.#inputSeats.delete(deviceId);
    return live ? seat : undefined;
  }

  #reconcileInputSeat(deviceId: ComputerTargetId): InputSeat | undefined {
    const seat = this.#inputSeats.get(deviceId);
    if (!seat) return undefined;
    const reported = this.#hub.reportedInputSeat?.(deviceId) ?? null;
    if (!reported) return seat;
    const reportedSince = Date.parse(reported.since);
    if (
      reported.state === "held" &&
      reported.holder?.sessionId === seat.session.sessionId &&
      reported.leaseId &&
      reported.consent &&
      reported.consent.appKey === seat.consent.appKey
    ) {
      if (
        seat.reported &&
        seat.leaseId === reported.leaseId &&
        seat.consent.expiresAt === reported.consent.expiresAt
      )
        return seat;
      const adopted: InputSeat = {
        acquisitionId: seat.acquisitionId,
        leaseId: reported.leaseId,
        session: seat.session,
        since: Number.isFinite(reportedSince) ? reportedSince : seat.since,
        consent: reported.consent,
        reported: true,
      };
      this.#inputSeats.set(deviceId, adopted);
      return adopted;
    }
    // Once the driver's held lease has been adopted (`seat.reported`), a release reported in the
    // same millisecond (`reportedSince >= seat.since`) frees it; before adoption, only a strictly
    // newer report (`reportedSince > seat.since`) can supersede the provisional take.
    if (
      Number.isFinite(reportedSince) &&
      (seat.reported ? reportedSince >= seat.since : reportedSince > seat.since)
    ) {
      this.#inputSeats.delete(deviceId);
      return undefined;
    }
    return seat;
  }

  /**
   * Takes this computer's Physical Input Seat for one act, inside its admission turn, and answers
   * how to undo the take when the act performs nothing.
   *
   * Another session's live seat refuses the act before anything is sent: two tasks never
   * share one pointer. The consent is the one app this act's approval names, and it is
   * never widened: acting in another app re-takes the seat under that app's own approval,
   * replacing this holder's lease for the previous app (the driver replaces a holder's seat
   * atomically, so app A then app B in one task never deadlocks), and nothing here ever
   * stretches a consent to a window it did not name or to the whole display. A consent lasts
   * at most `physicalInputSeatMaxLeaseMs`; the next act after that takes a new one, which the
   * dispatch has just re-authorized.
   */
  #takeInputSeat(session: Session, appKey: string): (() => void) | undefined {
    const now = this.#now();
    const seat = this.#liveInputSeat(session.deviceId);
    if (seat && seat.session !== session)
      throw new ComputerUseError(
        "busy",
        `Another task is using the pointer and keyboard on ${session.deviceName}. On this computer one task at a time can operate apps, through the person's own mouse and keyboard. Nothing was performed.`,
        true,
      );
    if (seat?.consent.appKey === appKey) return undefined;
    const takeId = randomUUID();
    const taken: InputSeat = {
      acquisitionId: takeId,
      leaseId: takeId,
      session,
      since: now,
      consent: {
        scope: "app",
        appKey,
        grantedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + physicalInputSeatMaxLeaseMs).toISOString(),
      },
      reported: false,
    };
    this.#inputSeats.set(session.deviceId, taken);
    this.#onSessionsChanged();
    return () => {
      // Only this take is undone (including after driver-lease adoption): a later act's take,
      // or a release, is left as it is.
      if (this.#inputSeats.get(session.deviceId)?.acquisitionId !== takeId) return;
      if (seat) this.#inputSeats.set(session.deviceId, seat);
      else this.#inputSeats.delete(session.deviceId);
      this.#onSessionsChanged();
    };
  }

  // ---- ending ----------------------------------------------------------

  /** Ends this exact record without requiring authority that cleanup has already withdrawn. */
  #closeSession(session: Session): Promise<void> {
    return this.#forget(session, { close: true });
  }

  /** Agent release is attempt-authorized; its cleanup never resolves another generation. */
  async releaseSession(
    authority: ComputerUseContext,
    deviceId: ComputerTargetId,
  ): Promise<boolean> {
    const session = this.#sessions.get(
      sessionKey(authority.runId, authority.bindingGeneration, deviceId),
    );
    if (session) await this.#authorizeSession(session, authority);
    else {
      try {
        await this.#assertAuthority(authority);
      } catch (error) {
        throw authorityRefused(error) ? authorityEnded() : authorityUnchecked();
      }
    }
    if (!session) return false;
    if (!this.#holds(session)) return false;
    // Do not wait for an admission turn from inside the turn releasing it.
    void this.#forget(session, {
      close: true,
      submitted: bindingAuthority(authority)?.submitted,
    });
    return true;
  }

  /** A revoked attempt ends only its sessions, without recording or clearing owner Stop. */
  endGrantSessions(grants: readonly Pick<RevokedRunGrant, "runId" | "bindingGeneration">[]): void {
    for (const session of this.#snapshot()) {
      if (
        grants.some(
          (grant) =>
            grant.runId === session.runId &&
            grant.bindingGeneration === session.authority.bindingGeneration,
        )
      ) {
        void this.#closeSession(session);
      }
    }
  }

  /**
   * Shares the pending close with Stop, Disconnect and the minute sweep.
   * For a tracked hold, a refusal can be retried but an unknown outcome
   * only needs its evidence saved.
   */
  #deliverClose(session: Session, submitted?: () => void): Promise<void> {
    const existing = this.#closingSessions.get(session);
    if (existing) return existing;
    const work = this.#sendClose(session, submitted);
    const close = (session.agentHold ? this.#write(work) : work).finally(() => {
      this.#closingSessions.delete(session);
    });
    this.#closingSessions.set(session, close);
    return close;
  }

  async #sendClose(session: Session, submitted?: () => void): Promise<void> {
    try {
      const hold = session.agentHold;
      if (hold) {
        // A failed database write may retry its receipt, never the device call.
        hold.outcome ??= await this.#close(session, submitted);
        await settleAgentDeviceHold(this.#agentWorkDatabase!, session.sessionId, hold.outcome);
      } else await this.#close(session, submitted);
      this.#undeliveredCloses.delete(session);
    } catch (error) {
      if (
        !session.agentHold &&
        ((error instanceof ComputerUseError && error.code === "offline") ||
          this.#removedDevices.has(session.deviceId) ||
          (session.route && !this.#hub.routeCurrent?.(session.route)))
      )
        this.#undeliveredCloses.delete(session);
      else this.#undeliveredCloses.add(session);
    } finally {
      this.#scheduleSweep();
    }
  }

  /**
   * Tells the Mac a session is over.
   *
   * It goes for every session a frame has left for, not only a confirmed one:
   * a Run that ends while its first call is still in flight has a session the
   * helper may already hold, and nothing else would ever take it down.
   */
  async #close(session: Session, submitted?: () => void): Promise<"ended" | "unknown"> {
    if (!session.dispatched) return "ended";
    if (
      this.#removedDevices.has(session.deviceId) ||
      (session.route && !this.#hub.routeCurrent?.(session.route))
    )
      return "unknown";
    const outcome = await this.#send({
      access: null,
      app: null,
      ...(session.display === null ? {} : { definitionId: session.display }),
      operation: "close",
      params: {},
      runId: session.runId,
      deviceId: session.deviceId,
      route: session.route,
      sessionId: session.sessionId,
      timeoutMs: closeTimeoutMs,
      ...(session.agentHold ? { trackClose: true } : {}),
      ...(submitted ? { submitted } : {}),
    });
    if (outcome.kind === "error" && outcome.code !== "no-session") {
      if (
        session.agentHold &&
        (outcome.abandoned ||
          outcome.code === "offline" ||
          outcome.code === "outcome-unknown" ||
          outcome.code === "device-offline")
      )
        return "unknown";
      throw new ComputerUseError(outcome.code, outcome.message, outcome.retryable);
    }
    return "ended";
  }

  /** A Run that has ended has no authority left, so its sessions end with it. */
  closeForRun(runId: RunId): void {
    this.#clearStopsForRun(runId);
    for (const session of this.#snapshot()) {
      if (session.runId !== runId) continue;
      void this.#closeSession(session).catch(() => undefined);
    }
  }

  /** Disconnect waits for the device's close or loss of its route, including idle holds. */
  async closeForAgent(runId: RunId, connectionId: AgentConnectionId): Promise<void> {
    this.#clearStopsForRun(runId);
    const sessions = new Set(
      [...this.#snapshot(), ...this.#closingSessions.keys(), ...this.#undeliveredCloses].filter(
        (session) => session.runId === runId,
      ),
    );
    // Withdraw this Home's places before the task is published. Device evidence settles
    // independently, including holds left by a previous Home process.
    await Promise.all([
      ...[...sessions].map((session) => this.#closeSession(session)),
      this.#agentWorkDatabase
        ? settleOrphanedAgentDeviceHolds(this.#agentWorkDatabase, connectionId, this.#homeProcessId)
        : undefined,
    ]);
    for (const session of sessions)
      if (this.#undeliveredCloses.has(session))
        throw new Error("The device has not confirmed that its computer use ended.");
  }

  #clearStopsForRun(runId: RunId): void {
    for (const key of this.#stopped) {
      if (key.startsWith(`${runId}|`)) this.#stopped.delete(key);
    }
    for (const [key, stopped] of this.#unrecordedStops) {
      if (stopped.runId === runId) this.#unrecordedStops.delete(key);
    }
    this.#scheduleSweep();
    void this.#write(this.#stops.clear(runId)).catch(this.#onError);
  }

  /**
   * Removing an app, or lowering or removing a phone's access, takes authority
   * back, and every session using it ends now rather than running on
   * authority nobody has any more.
   */
  closeForConnection(deviceId: ComputerTargetId, holding: ComputerUseHolding): void {
    for (const session of this.#snapshot()) {
      if (session.deviceId !== deviceId) continue;
      const holds =
        holding.kind === "app"
          ? session.apps.some((app) => computerAppIdentityKey(app) === holding.appKey)
          : session.display === holding.definitionId;
      const pending = [...session.pending.values()].some((target) =>
        holding.kind === "app"
          ? target.kind === "app" && computerAppIdentityKey(target.app) === holding.appKey
          : target.kind === "display" && target.definitionId === holding.definitionId,
      );
      if (!holds && !pending) continue;
      this.#onAuthorityRevoked?.(session.authority);
      void this.#closeSession(session).catch(() => undefined);
    }
  }

  /**
   * That Mac's stream is gone. The desktop closes the helper session bound to
   * the bridge connection that opened it, so there is nothing left to tell and
   * nothing to send a `close` to.
   */
  forgetRunner(runnerId: import("@opensteer/core").RunnerId): void {
    for (const session of [...this.#snapshot(), ...this.#undeliveredCloses]) {
      if (
        session.route?.runnerId === runnerId ||
        (!session.route && session.deviceId === runnerId)
      ) {
        this.#loseSession(session);
      }
    }
    this.#scheduleSweep();
  }

  forgetDriver(binding: DeviceDriverIdentity, authorityRevoked = true): void {
    for (const session of [...this.#snapshot(), ...this.#undeliveredCloses])
      if (sameDeviceDriver(session.route, binding)) {
        if (authorityRevoked) this.#onAuthorityRevoked?.(session.authority);
        this.#loseSession(session);
      }
    this.#scheduleSweep();
  }

  forgetDevice(deviceId: ComputerTargetId, removed = false): void {
    for (const session of [...this.#snapshot(), ...this.#undeliveredCloses])
      if (session.deviceId === deviceId) {
        this.#onAuthorityRevoked?.(session.authority);
        this.#loseSession(session);
      }
    if (removed) {
      this.#removedDevices.add(deviceId);
      for (const [key, stop] of this.#unrecordedStops)
        if (stop.deviceId === deviceId) this.#unrecordedStops.delete(key);
      for (const key of this.#stopped) if (key.endsWith(`|${deviceId}`)) this.#stopped.delete(key);
    }
    this.#scheduleSweep();
  }

  #loseSession(session: Session): void {
    if (!session.agentHold) this.#undeliveredCloses.delete(session);
    void this.#forget(session, { outcome: "unknown" });
  }

  /** Applies an unsolicited event from the current fenced Runner stream. */
  handleHelperEvent(
    deviceId: ComputerTargetId,
    event: ComputerUseHelperEvent,
    route?: DeviceDriverRoute,
  ): void {
    if (route && !this.#hub.routeCurrent?.(route)) return;
    if (event.event !== "session.stopped") return;
    const tracked = [
      ...this.#snapshot(),
      ...this.#undeliveredCloses,
      ...this.#closingSessions.keys(),
    ];
    const named = tracked.find((candidate) => candidate.sessionId === event.params.sessionId);
    if (named && named.deviceId !== deviceId) return;
    const session = tracked.find(
      (candidate) =>
        candidate.deviceId === deviceId &&
        candidate.sessionId === event.params.sessionId &&
        (!route || sameDriver(candidate.route, route)),
    );
    if (!session) {
      // A person's Stop for a session this Host already forgot: the stream
      // it was pressed on dropped before it was reported. The computer that
      // sent it can only ever stop a Run on itself.
      if (event.params.reason === "user" && event.params.runId)
        void this.#hold({
          acknowledge: true,
          ownerUserId: null,
          runId: event.params.runId,
          deviceId,
          route,
          sessionId: event.params.sessionId,
        }).catch(this.#onError);
      return;
    }
    if (event.params.reason === "user")
      void this.#holdStop(session, event.params.runId === session.runId).catch(this.#onError);
    // A phone may have received another old-session observe before its
    // Stop reached us. A matching Close drains that work on the same
    // admission queue, ahead of the next holder, without retiring IDs here.
    if (event.params.reason === "user" && session.display !== null)
      void this.#forget(session, { close: true });
    else void this.#forget(session, { outcome: event.params.unconfirmed ? "unknown" : "ended" });
  }

  /**
   * The person pressed Stop from a client rather than from the Mac itself.
   *
   * Stopping is the Host taking the Run's authority on that Mac back, and it
   * is complete when this returns: the Run can never call there again, even
   * after a Host restart, and the session has left the list. Telling the Mac
   * follows; a Mac that does not hear it ends the session with its connection
   * or its idle lease. A session the Host no longer holds has already stopped.
   * A Stop that could not be recorded still holds in this Host, and the
   * caller hears that it would not survive one.
   */
  async stop(sessionId: ComputerUseSessionId, actorUserId: UserId): Promise<void> {
    const session = this.#snapshot().find((candidate) => candidate.sessionId === sessionId);
    if (!session) {
      const pending = [...this.#unrecordedStops.values()].filter(
        (stop) => stop.sessionId === sessionId,
      );
      if (pending.length === 0) return;
      const owners = await this.#machineOwners(pending.map((stop) => stop.deviceId));
      const owned = pending.filter(
        (stop) =>
          (stop.ownerUserId === null || stop.ownerUserId === actorUserId) &&
          owners.get(stop.deviceId)?.effectiveOwner === actorUserId,
      );
      if (owned.length === 0)
        throw new ComputerUseError("unsupported", "Only this computer's owner can do that.");
      await Promise.all(owned.map((stop) => this.#recordStop(stop)));
      return;
    }
    await this.#assertSessionOwner(session, actorUserId);
    // A Stop for this session may have been held while the owner was checked.
    const heldMeanwhile = this.#unrecordedStops.get(stopReportKey(session));
    if (heldMeanwhile) return this.#recordStop(heldMeanwhile);
    if (!this.#holds(session)) return;
    const recorded = this.#holdStop(session);
    void this.#forget(session, { close: true });
    await recorded;
  }

  /** Applies a Stop for a session this Host holds at once, and records it for the next Host. */
  #holdStop(session: Session, acknowledge = false): Promise<void> {
    return this.#hold({
      acknowledge,
      ownerUserId: session.ownerUserId,
      runId: session.runId,
      deviceId: session.deviceId,
      route: session.route,
      sessionId: session.sessionId,
    });
  }

  /**
   * Applies a Stop here at once and keeps it until the ledger has it. Kept
   * before its session is forgotten, so a Stop pressed again meanwhile finds
   * this one and waits for its record rather than reporting success. A Stop
   * reported again while held only adds whether to acknowledge it.
   */
  #hold(stop: HeldStop): Promise<void> {
    if (this.#removedDevices.has(stop.deviceId)) return Promise.resolve();
    this.#stopped.add(stopKey(stop.runId, stop.deviceId));
    const key = stopReportKey(stop);
    const held = this.#unrecordedStops.get(key);
    this.#unrecordedStops.set(key, {
      ...stop,
      acknowledge: stop.acknowledge || (held?.acknowledge ?? false),
      ownerUserId: held?.ownerUserId ?? stop.ownerUserId,
    });
    this.#scheduleSweep();
    return this.#recordStop(stop);
  }

  /**
   * Records a held Stop; concurrent callers share one write, and the Stop is
   * kept for the minute sweep until a write succeeds. Only then is a computer
   * that asked told it was recorded: a phone keeps reporting it until told.
   */
  #recordStop(stop: HeldStop): Promise<void> {
    const key = stopReportKey(stop);
    const inFlight = this.#stopWrites.get(key);
    if (inFlight) return inFlight;
    const write = this.#write(
      this.#stops.record(stop.runId, stop.deviceId).then(() => {
        const recorded = this.#unrecordedStops.get(key);
        if (!recorded) return;
        this.#unrecordedStops.delete(key);
        this.#scheduleSweep();
        if (recorded.acknowledge) {
          void this.#hub
            .acknowledgeComputerUseStop(recorded.deviceId, {
              runId: recorded.runId,
              sessionId: recorded.sessionId,
              route: recorded.route,
            })
            .catch(this.#onError);
        }
      }),
    ).finally(() => {
      this.#stopWrites.delete(key);
    });
    this.#stopWrites.set(key, write);
    return write;
  }

  #write<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.#writes.delete(tracked));
    this.#writes.add(tracked);
    return tracked;
  }

  /** The exact current Mac window of a confirmed session holding this owner's tab. */
  currentDisplaySourceForTab(
    ownerId: UserId,
    deviceId: ComputerTargetId,
    windowId: WindowId,
  ): {
    readonly kind: "task-session";
    readonly sessionId: ComputerUseSessionId;
    readonly appKey: string;
  } | null {
    for (const session of this.#snapshot()) {
      if (
        session.ownerUserId !== ownerId ||
        session.deviceId !== deviceId ||
        !session.confirmed ||
        session.display !== null ||
        !this.#holds(session)
      )
        continue;
      for (const app of session.apps) {
        const appKey = computerAppIdentityKey(app);
        if (
          session.windows.get(appKey)?.windowId === windowId &&
          session.acquiredWindows.get(appKey)?.has(windowId)
        ) {
          return {
            kind: "task-session",
            sessionId: session.sessionId,
            appKey: computerUseSessionAppKey(app),
          };
        }
      }
    }
    return null;
  }

  /** Passive display admission shares capture's owner and renewable Run grant gate. */
  async authorizeDisplay(
    sessionId: ComputerUseSessionId,
    actorUserId: UserId,
    appKey?: string,
  ): Promise<DeviceDisplayAuthorization> {
    const session = this.#snapshot().find((candidate) => candidate.sessionId === sessionId);
    if (
      !session ||
      !session.confirmed ||
      !holdsAnything(session) ||
      (appKey === undefined
        ? session.display === null
        : session.display !== null ||
          !session.apps.some((app) => computerUseSessionAppKey(app) === appKey))
    ) {
      throw new OpensteerError({ code: "forbidden", message: "That phone session has ended." });
    }
    await this.#assertSessionOwner(session, actorUserId);
    await this.#authorizeSession(session, session.authority);
    if (!this.#holds(session)) {
      throw new OpensteerError({ code: "forbidden", message: "That phone session has ended." });
    }
    return { deviceId: DeviceIdSchema.parse(session.deviceId), route: session.route };
  }

  isDisplaySessionLive(
    sessionId: ComputerUseSessionId,
    deviceId: ComputerTargetId,
    appKey?: string,
  ): boolean {
    return this.#snapshot().some(
      (session) =>
        session.sessionId === sessionId &&
        session.deviceId === deviceId &&
        session.confirmed &&
        (appKey === undefined
          ? session.display !== null
          : session.display === null &&
            session.apps.some((app) => computerUseSessionAppKey(app) === appKey)) &&
        holdsAnything(session) &&
        this.#holds(session),
    );
  }

  /** Owner input renews idle time, without admitting an agent call or pinning in-flight work. */
  noteOwnerActivity(sessionId: ComputerUseSessionId): void {
    const session = this.#snapshot().find((candidate) => candidate.sessionId === sessionId);
    if (!session || !this.isDisplaySessionLive(sessionId, session.deviceId)) {
      throw new OpensteerError({ code: "forbidden", message: "That phone session has ended." });
    }
    session.lastUsedAt = this.#now();
  }

  /** A Run's renewable live grant, or a connected agent's session binding. */
  #assertAuthority(authority: ComputerUseContext): Promise<unknown> {
    const session = bindingAuthority(authority);
    return session
      ? session.assertActive()
      : this.#authorizer.assertActiveGrant(authority as RunCapabilityClaims<string>);
  }

  async #authorizeSession(session: Session, authority: ComputerUseContext): Promise<void> {
    try {
      // Like reauthorize: validate the renewable live grant, not the original token expiry.
      await this.#assertAuthority(authority);
    } catch (error) {
      if (!authorityRefused(error)) throw authorityUnchecked();
      void this.#forget(session, { close: true });
      throw authorityEnded();
    }
  }

  async #assertSessionOwner(session: Session, actorUserId: UserId): Promise<void> {
    if (session.ownerUserId !== actorUserId) {
      throw new ComputerUseError("unsupported", "Only this computer's owner can do that.");
    }
    await this.#assertMachineOwner(session.deviceId, actorUserId);
  }

  /** Whether this is still the live session for its Run on its Mac. */
  #holds(session: Session): boolean {
    const key = sessionKey(session.runId, session.authority.bindingGeneration, session.deviceId);
    return (
      !this.#closed &&
      !this.#stopped.has(stopKey(session.runId, session.deviceId)) &&
      this.#sessions.get(key) === session
    );
  }

  #scheduleSweep(): void {
    if (
      this.#closed ||
      (!this.#sessions.size && !this.#undeliveredCloses.size && !this.#unrecordedStops.size)
    ) {
      clearInterval(this.#sweep);
      this.#sweep = undefined;
    } else if (!this.#sweep) {
      this.#sweep = setInterval(() => this.sweep(), this.#sweepIntervalMs);
      this.#sweep.unref();
    }
  }

  /** The minute tick: sessions nobody is using, approvals nobody answered. */
  sweep(): void {
    this.sweepIdle();
    for (const session of this.#undeliveredCloses) void this.#deliverClose(session);
    for (const stop of this.#unrecordedStops.values()) {
      void this.#recordStop(stop).catch((error: unknown) => this.#onError(error));
    }
    if (this.#expireSetupRequests)
      void this.#write(this.#expireSetupRequests()).catch((error: unknown) => this.#onError(error));
  }

  sweepIdle(): void {
    const now = this.#now();
    for (const session of this.#snapshot()) {
      const idleMs = session.display === null ? this.#idleMs.app : this.#idleMs.display;
      if (session.lastUsedAt > now - idleMs || session.inFlight > 0) continue;
      void this.#closeSession(session).catch(() => undefined);
    }
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    this.#scheduleSweep();
    const sessions = [...this.#sessions.values()];
    await Promise.allSettled(sessions.map((session) => this.#closeSession(session)));
    while (this.#writes.size > 0) await Promise.allSettled(this.#writes);
  }

  // ---- projection ------------------------------------------------------

  deviceForSession(sessionId: ComputerUseSessionId): ComputerTargetId | null {
    return (
      [...this.#sessions.values()].find((session) => session.sessionId === sessionId)?.deviceId ??
      null
    );
  }

  /** Every live session on one computer. */
  sessionsForRunner(deviceId: ComputerTargetId): ComputerUseSessionSummary[] {
    return [...this.#sessions.values()]
      .filter(
        (session) => session.deviceId === deviceId && session.confirmed && holdsAnything(session),
      )
      .map((session) =>
        summarize(
          session,
          this.#actingAppKeys(session),
          session.display !== null &&
            this.#now() - (session.actedAt.get(session.display) ?? -Infinity) <
              this.#actingWindowMs,
        ),
      );
  }

  /** Whether any Run (other than an optional caller Run) has a live session or in-flight call on this Device. */
  hasActiveWorkForDevice(
    deviceId: ComputerTargetId,
    options?: {
      readonly ignoreRunId?: RunId | undefined;
      readonly inFlightOnly?: boolean | undefined;
    },
  ): boolean {
    for (const session of this.#sessions.values()) {
      if (session.deviceId !== deviceId) continue;
      if (options?.ignoreRunId && session.runId === options.ignoreRunId) continue;
      if (session.inFlight > 0) return true;
      if (!options?.inFlightOnly && session.confirmed && holdsAnything(session)) return true;
    }
    return false;
  }

  // ---- internals -------------------------------------------------------

  /**
   * The sessions as they stand, so a loop may end one without disturbing the
   * map it is walking.
   */
  #snapshot(): readonly Session[] {
    return Array.from(this.#sessions.values());
  }

  async #send(
    input: {
      readonly access: IntegrationAccess | null;
      readonly app: CanonicalDesktopAppIdentity | null;
      readonly definitionId?: DisplayDefinitionId;
      readonly operation: ComputerUseOperation;
      readonly params: ComputerUseFrameParams;
      readonly runId?: RunId;
      readonly deviceId: ComputerTargetId;
      readonly route?: DeviceDriverRoute | undefined;
      readonly sessionId?: ComputerUseSessionId;
      readonly timeoutMs: number;
      readonly submitted?: () => void;
      readonly trackClose?: boolean;
    },
    actorUserId?: UserId,
    authority?: ComputerInventoryAuthority,
  ): Promise<ComputerUseOutcome> {
    // The frame leaves inside the computer's admission turn, the same queue a
    // disconnect and an access change are decided in, and the answer is waited
    // for outside it so a slow app never holds up the turn that is trying to
    // stop it.
    const admit: ComputerUseAdmission =
      authority?.admit ??
      ((send) =>
        (
          this.#hub.withDeviceAdmission?.bind(this.#hub) ??
          this.#hub.withRunnerAdmission.bind(this.#hub)
        )(input.deviceId, send));
    const submitted = authority?.submitted ?? input.submitted;
    const sent = await admit(async () => {
      if (actorUserId) await this.#assertMachineOwner(input.deviceId, actorUserId);
      const route = authority?.driver
        ? await this.#hub.captureRoute?.(input.deviceId, input.definitionId)
        : input.route;
      if (authority?.driver && !sameDriver(authority.driver, route))
        throw new ComputerUseError("offline", "The device driver changed.");
      if (authority) await authority.assertCurrent();
      authority?.signal.throwIfAborted();
      return this.#hub.sendComputerUse({
        access: input.access,
        app: input.app,
        ...(input.definitionId === undefined ? {} : { definitionId: input.definitionId }),
        operation: input.operation,
        params: input.params,
        // Every frame names a Run and a session, including those that are
        // about the Mac rather than one app: the helper reads them as the
        // bridge connection's bookkeeping, not as authority over an app.
        runId: input.runId ?? runlessRunId(),
        runnerId: input.deviceId,
        route,
        ...(authority ? { signal: authority.signal } : {}),
        ...(submitted ? { submitted } : {}),
        ...(input.trackClose ? { trackClose: true } : {}),
        sessionId: input.sessionId ?? mintComputerUseSessionId(),
        threadTitle: null,
        timeoutMs: input.timeoutMs,
      });
    });
    return sent.outcome;
  }

  async #assertMachineOwner(deviceId: ComputerTargetId, actorUserId: UserId): Promise<void> {
    const owners = await this.#machineOwners([deviceId]);
    if (owners.get(deviceId)?.effectiveOwner !== actorUserId) {
      throw new ComputerUseError("unsupported", "Only this computer's owner can do that.");
    }
  }

  // ---- acting ------------------------------------------------------------

  /** The agent observed or acted in this app just now. */
  #noteActing(session: Session, appKey: string): void {
    const now = this.#now();
    // Its time ran out and the timer has not looked yet, as after this computer slept. A list
    // answered in between said it was quiet, so it is told that it goes on.
    if (now - (session.actedAt.get(appKey) ?? now) >= this.#actingWindowMs)
      session.announcedActing = "";
    session.actedAt.set(appKey, now);
    if (!session.actingTimer) this.#scheduleActingEnd(session, this.#actingWindowMs);
    this.#announceActing(session);
  }

  /**
   * A bind opened, or reauthorized, the person's open tab for the Run's current window (or its
   * phone screen): presence there is told by this tab from now on, and at once if the agent is
   * acting there, since what it did before the tab existed had nowhere to be told.
   */
  placeTabBound(input: {
    readonly runId: RunId;
    readonly bindingGeneration: number;
    readonly deviceId: ComputerTargetId;
    /** The bound window; absent for a phone screen. */
    readonly windowId?: WindowId | undefined;
    readonly tabId: TabId;
    readonly title: string;
  }): void {
    const session = this.#sessions.get(
      sessionKey(input.runId, input.bindingGeneration, input.deviceId),
    );
    if (!session) return;
    const windowId = input.windowId ?? null;
    const key =
      windowId === null
        ? session.display
        : [...session.windows].find(([, window]) => window.windowId === windowId)?.[0];
    // The session's current target moved on before the bind answered: its own read follows it.
    if (!key) return;
    const previous = session.placeTabs.get(key);
    if (previous?.tabId && previous.tabId !== input.tabId)
      this.#tellPlaceActivity(session, previous, true, this.#now());
    const entry: PlaceTab = { windowId, tabId: input.tabId, title: input.title };
    session.placeTabs.set(key, entry);
    const at = session.actedAt.get(key);
    if (at !== undefined && this.#now() - at < this.#actingWindowMs)
      this.#tellPlaceActivity(session, entry, false, at);
  }

  /**
   * Tells presence by the tab for the session's exact current window (or phone screen). A
   * target with no known tab is read once as the session moves to it; presence before its tab
   * exists is told when a bind names the tab (`placeTabBound`).
   */
  #publishPlaceActivity(session: Session, key: string, ended: boolean): void {
    // Place activity is a task's; a connected agent's is in its live notice.
    if (session.actor?.kind !== "task") return;
    const known = session.placeTabs.get(key);
    const now = this.#now();
    if (ended) {
      if (known?.tabId) this.#tellPlaceActivity(session, known, true, now);
      return;
    }
    const windowId = session.display !== null ? null : (session.windows.get(key)?.windowId ?? null);
    if (known && known.windowId === windowId) {
      if (known.tabId) this.#tellPlaceActivity(session, known, false, now);
      return;
    }
    // The agent left the window it was told in.
    if (known?.tabId) this.#tellPlaceActivity(session, known, true, now);
    if (session.display === null && windowId === null) {
      session.placeTabs.delete(key);
      return;
    }
    const entry: PlaceTab = { windowId, tabId: null, title: "" };
    session.placeTabs.set(key, entry);
    const find = this.#findPlaceTab;
    if (!find) return;
    const current = sessionKey(
      session.runId,
      session.authority.bindingGeneration,
      session.deviceId,
    );
    void find({ ownerId: session.ownerUserId, deviceId: session.deviceId, windowId })
      .then((found) => {
        // A bind or a later move replaced this read, or the session ended.
        if (
          !found ||
          session.placeTabs.get(key) !== entry ||
          this.#sessions.get(current) !== session
        )
          return;
        entry.tabId = found.tabId;
        entry.title = found.title;
        const at = session.actedAt.get(key);
        if (at !== undefined && this.#now() - at < this.#actingWindowMs)
          this.#tellPlaceActivity(session, entry, false, at);
      })
      .catch(this.#onError);
  }

  #tellPlaceActivity(session: Session, place: PlaceTab, ended: boolean, at: number): void {
    if (session.actor?.kind !== "task" || !place.tabId) return;
    this.#onPlaceActivity?.({
      ownerId: session.ownerUserId,
      threadId: session.actor.threadId,
      runId: session.runId,
      generation: session.authority.bindingGeneration,
      tabId: place.tabId,
      title: place.title,
      at,
      ended,
    });
  }

  #actingAppKeys(session: Session): string[] {
    const now = this.#now();
    return [...session.actedAt]
      .filter(([, at]) => now - at < this.#actingWindowMs)
      .map(([appKey]) => appKey)
      .filter((appKey) => session.apps.some((app) => computerAppIdentityKey(app) === appKey))
      .map(boundedComputerUseSessionAppKey)
      .sort();
  }

  /** Looks again when the newest call leaves the window; an app leaves as its own does. */
  #scheduleActingEnd(session: Session, delayMs: number): void {
    session.actingTimer = setTimeout(
      () => {
        session.actingTimer = undefined;
        if (
          this.#sessions.get(
            sessionKey(session.runId, session.authority.bindingGeneration, session.deviceId),
          ) !== session
        )
          return;
        const now = this.#now();
        for (const [appKey, at] of session.actedAt) {
          if (now - at >= this.#actingWindowMs) session.actedAt.delete(appKey);
        }
        this.#announceActing(session);
        if (session.actedAt.size > 0) {
          const oldest = Math.min(...session.actedAt.values());
          this.#scheduleActingEnd(session, this.#actingWindowMs - (now - oldest));
        }
      },
      Math.max(0, delayMs),
    );
    session.actingTimer.unref();
  }

  /**
   * Tells the Mac's owner which apps are being acted in, when that changed. A
   * session nobody can see yet is announced whole by the machines list once
   * the Mac confirms it, so only a confirmed one is announced here.
   */
  #announceActing(session: Session): void {
    if (!session.confirmed || !holdsAnything(session)) return;
    const actingAppKeys = this.#actingAppKeys(session);
    const actingDisplay =
      session.display !== null &&
      this.#now() - (session.actedAt.get(session.display) ?? -Infinity) < this.#actingWindowMs;
    const announced = JSON.stringify([actingAppKeys, actingDisplay]);
    if (announced === session.announcedActing) return;
    session.announcedActing = announced;
    this.#onPresenceChanged(session.ownerUserId, [
      {
        actingAppKeys,
        ...(session.display === null ? {} : { actingDisplay }),
        sessionId: session.sessionId,
      },
    ]);
  }

  /**
   * A phone session's action count may move the machines list only so often: a
   * batch of thirty actions is one visible change to a person watching, not
   * thirty, and everything structural is published the moment it happens.
   */
  #notifyActivity(session: Session): void {
    const now = this.#now();
    const elapsed = now - session.lastActivityNotifiedAt;
    if (elapsed >= this.#activityNotifyIntervalMs) {
      session.lastActivityNotifiedAt = now;
      this.#onSessionsChanged();
      return;
    }
    if (session.activityTimer) return;
    session.activityTimer = setTimeout(() => {
      session.activityTimer = undefined;
      if (
        this.#sessions.get(
          sessionKey(session.runId, session.authority.bindingGeneration, session.deviceId),
        ) !== session
      )
        return;
      session.lastActivityNotifiedAt = this.#now();
      this.#onSessionsChanged();
    }, this.#activityNotifyIntervalMs - elapsed);
    session.activityTimer.unref();
  }
}

function summarize(
  session: Session,
  actingAppKeys: string[],
  actingDisplay: boolean,
): ComputerUseSessionSummary {
  return {
    actionCount: session.actionCount,
    actingAppKeys,
    actingDisplay,
    actor: session.actor,
    // `apps` stays exactly the Mac identities every client already reads; a Windows or Linux
    // app (no bundle id, no team) travels beside it in `desktopApps`, present only when held.
    ...summaryApps(session.apps),
    windows: [...session.windows]
      .filter(([appKey]) => session.apps.some((app) => computerAppIdentityKey(app) === appKey))
      .map(([appKey, window]) => ({
        appKey: boundedComputerUseSessionAppKey(appKey),
        windowId: window.windowId,
        title: window.title,
      })),
    display: session.display !== null,
    openedAt: session.openedAt,
    owner: session.owner,
    // A connected agent works with no Run; its key here is only bookkeeping.
    runId: session.owner.kind === "agent" ? null : session.runId,
    sessionId: session.sessionId,
    threadTitle: session.threadTitle,
  };
}

/** A session's apps split for the summary: Mac apps in `apps`, Windows and Linux in `desktopApps`. */
function summaryApps(apps: readonly CanonicalDesktopAppIdentity[]): {
  readonly apps: ComputerUseSessionSummary["apps"];
  readonly desktopApps?: PortableDesktopAppIdentity[];
} {
  const mac: ComputerUseSessionSummary["apps"] = [];
  const portable: PortableDesktopAppIdentity[] = [];
  for (const app of apps) {
    const identity = macAppIdentityOf(app);
    if (identity) mac.push({ ...identity });
    else portable.push({ ...(app as PortableDesktopAppIdentity) });
  }
  return portable.length > 0 ? { apps: mac, desktopApps: portable } : { apps: mac };
}

/** Whether a session holds apps or a display yet, which is when it is anybody's to see. */
function holdsAnything(session: Session): boolean {
  return session.apps.length > 0 || session.display !== null;
}

/**
 * The platforms whose computers serve a session definition, as the catalog
 * this Host ships declares them: there is no second list to drift from it.
 */
function sessionDefinitionPlatforms(definitionId: string): ReadonlySet<ComputerAppPlatform> {
  const definition = getDeviceDefinition(definitionId);
  if (
    !definition ||
    !isComputerAppDefinition(definition) ||
    !computerAppUsesSessions(definition.config)
  ) {
    throw new Error(`${definitionId} is not a computer-use definition in this catalog`);
  }
  // Its digest-excluded platforms too: `macos-app` serves Windows and Linux computers.
  return new Set(
    computerAppServedPlatforms({ id: definition.id, platforms: definition.config.platforms }),
  );
}

/**
 * The Runner passes the computer's result envelope through without unwrapping
 * it, and what it holds is read with the schemas of what the call operated.
 */
function parseComputerUseResult(
  scope: ComputerUseScope,
  operation: "act" | ComputerReadOperation,
  value: ComputerUseValue,
  mayHaveEffect: boolean,
): ComputerUseDispatchResult {
  if (scope.kind === "display") {
    if (operation === "observe") {
      const schema =
        scope.definitionId === iphoneScreenDefinitionId
          ? IphoneScreenObservationResultSchema
          : PhoneDisplayObservationResultSchema;
      const parsed = schema.safeParse(decodePhoneResult(scope.definitionId, "observe", value));
      if (!parsed.success) throw unreadableObservation(mayHaveEffect, scope);
      return {
        error: null,
        kind: "display",
        observation: parsed.data.observation,
        ...("status" in parsed.data ? { status: parsed.data.status } : {}),
        performed: null,
      };
    }
    const schema =
      scope.definitionId === iphoneScreenDefinitionId
        ? IphoneScreenActResultSchema
        : PhoneDisplayActResultSchema;
    const parsed = schema.safeParse(decodePhoneResult(scope.definitionId, "act", value));
    if (!parsed.success) throw unreadableObservation(mayHaveEffect, scope);
    const status =
      "status" in parsed.data
        ? IphoneScreenStatusSchema.optional().parse(parsed.data.status)
        : undefined;
    return {
      error: parsed.data.error
        ? new ComputerUseError(parsed.data.error.code, parsed.data.error.message)
        : null,
      kind: "display",
      observation: parsed.data.observation,
      ...(status ? { status } : {}),
      performed: parsed.data.performed,
    };
  }
  if (operation === "windows") {
    const parsed = ComputerUseWindowsResultSchema.safeParse(value);
    if (!parsed.success) throw unreadableObservation(mayHaveEffect, scope);
    return {
      kind: "app",
      error: null,
      observation: null,
      performed: null,
      windows: parsed.data.windows,
    };
  }
  if (operation === "bind") {
    const parsed = ComputerUseBindResultSchema.safeParse(value);
    if (!parsed.success) throw unreadableObservation(mayHaveEffect, scope);
    return {
      kind: "app",
      error: null,
      observation: null,
      performed: null,
      window: parsed.data.window,
    };
  }
  if (operation === "observe") {
    const parsed = ComputerUseObservationResultSchema.safeParse(value);
    if (!parsed.success) throw unreadableObservation(mayHaveEffect, scope);
    return { error: null, kind: "app", observation: parsed.data.observation, performed: null };
  }
  const parsed = ComputerUseActResultSchema.safeParse(value);
  if (!parsed.success) throw unreadableObservation(mayHaveEffect, scope);
  return {
    error: parsed.data.error
      ? new ComputerUseError(parsed.data.error.code, parsed.data.error.message)
      : null,
    kind: "app",
    observation: null,
    performed: parsed.data.performed,
  };
}

function unreadableObservation(
  mayHaveEffect: boolean,
  scope: Pick<ComputerUseScope, "kind">,
): ComputerUseError {
  return new ComputerUseError(
    mayHaveEffect ? "outcome-unknown" : "failed",
    scope.kind === "app"
      ? "That Mac answered with an observation this Host cannot read. Update Opensteer there."
      : "That phone answered with an observation this Host cannot read. Update Opensteer Screen Control there over USB.",
  );
}

/** A computer is a Mac or a phone; a session that already holds one kind never takes the other. */
function mixedScopes(deviceName: string): ComputerUseError {
  return new ComputerUseError(
    "unsupported",
    `This task's session on ${deviceName} cannot hold both apps and the whole screen.`,
  );
}

/**
 * A batch the protocol refuses, said so a model can fix it: each offending
 * field by its path, what is wrong with it, and what to do next.
 */
function unusableActions(error: z.ZodError, scope: Pick<ComputerUseScope, "kind">): string {
  const problems = error.issues.slice(0, 3).map((issue) => {
    const path = issue.path.reduce<string>(
      (written, part) =>
        typeof part === "number"
          ? `${written}[${part}]`
          : written
            ? `${written}.${String(part)}`
            : String(part),
      "",
    );
    const missing = issue.code === "invalid_type" && issue.message.endsWith("received undefined");
    return `${path || "arguments"}: ${missing ? "is required" : issue.message}`;
  });
  const more =
    error.issues.length > problems.length
      ? ` (and ${error.issues.length - problems.length} more)`
      : "";
  return `Those actions are not usable — ${problems.join("; ")}${more}. Correct those fields as computer_use describes, ${scope.kind === "app" ? "observe this window again, and act on its snapshot" : "observe the phone again, and act on its observationId"}.`;
}

function sessionEndedBeforeSend(
  deviceName: string,
  scope: Pick<ComputerUseScope, "kind">,
): ComputerUseError {
  return new ComputerUseError(
    "failed",
    `Computer use for this task on ${deviceName} ended before this call was sent, so nothing happened. Observe the ${scopeWords(scope).subject} again to continue.`,
  );
}

function stoppedByUser(deviceName: string): ComputerUseError {
  return new ComputerUseError(
    "stopped-by-user",
    `Computer use was stopped for this task on ${deviceName}.`,
  );
}

/** A frame that never reached the Mac cannot have opened a session. */
function noSessionOpened(code: ComputerUseErrorCode | "offline"): boolean {
  return code === "offline";
}

/**
 * Mac-wide operations belong to a person at a keyboard rather than a
 * Run, and the frame has a Run on it either way. A synthetic id keeps the one
 * frame shape honest without inventing a Run row that does not exist.
 */
function runlessRunId(): RunId {
  return createId("run");
}

function normalizedMachine(machine: ComputerUseMachine): {
  ownerUserId: UserId;
  deviceId: DeviceId;
  deviceName: string;
} {
  return "deviceId" in machine
    ? machine
    : {
        ownerUserId: machine.ownerUserId,
        deviceId: DeviceIdSchema.parse(machine.runnerId),
        deviceName: machine.runnerName,
      };
}
function sameDriver(left?: DeviceDriverIdentity, right?: DeviceDriverIdentity): boolean {
  return (
    left?.deviceId === right?.deviceId &&
    left?.runnerId === right?.runnerId &&
    left?.role === right?.role &&
    left?.generation === right?.generation
  );
}

function decodePhoneResult(
  definitionId: DisplayDefinitionId,
  operation: "observe" | "act",
  value: unknown,
): unknown {
  try {
    return getPhoneDisplayCodec(definitionId).decodeResult(operation, value);
  } catch {
    return null;
  }
}
