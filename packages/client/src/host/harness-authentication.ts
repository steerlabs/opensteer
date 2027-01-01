import { classifyClientFailure } from "../connections/operation-error.js";
import { refusalStands } from "../feedback/client-issue.js";
import { homeFailureText } from "./failure-text.js";
import {
  harnessChallengeReturnsToLoopback,
  type HarnessSetupMethod,
  type HostApiClient,
  type HostApiCommandInput,
} from "@opensteer/protocol";
import type { TabId, RequestSettlement } from "@opensteer/core";
import { defaultOfflineBackoffMaximumMs, onReached } from "../connections/connection-controller.js";
import { addressBefore } from "./account-name.js";
import { observedAccountConnection } from "./connection-usage.js";
import type { HarnessAuthenticationEnvelope, HostClient } from "./client.js";
import type { ThreadPlacementOption } from "./thread-placement.js";
import type { PersonalCommandAction } from "./command-request.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "./host-session-client.js";

const harnessAuthenticationPollIntervalMs = 1_500;

export const harnessAuthenticationEnsureIntervalMs = 5_000;

const harnessAuthenticationCancelWaitMs = 5_000;
const harnessAuthenticationLifetimeMs = 15 * 60_000;

export type HarnessAuthenticationView =
  | { readonly kind: "starting" }
  | {
      readonly kind: "pending";
      readonly codeReplaced: boolean;
      readonly inputKind?: "code" | "secret";
      readonly inputPrompt?: string;
      /**
       * The page returns to the computer the engine runs on, so it finishes
       * only in a browser there.
       */
      readonly returnsToComputer?: true;
      readonly userCode: string;
      readonly verificationUrl?: string;
    }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly detail: string }
  | { readonly kind: "disconnected" };

export interface HarnessAuthenticationSession {
  readonly userCode: string | null;
  readonly view: HarnessAuthenticationView;
}

export function nextHarnessAuthenticationSession(
  previous: HarnessAuthenticationSession | null,
  envelope: HarnessAuthenticationEnvelope,
): HarnessAuthenticationSession {
  const view = resolveView(previous, envelope);
  return {
    userCode:
      view.kind === "pending"
        ? view.userCode || (previous?.userCode ?? "")
        : (previous?.userCode ?? null),
    view,
  };
}

export function harnessAuthenticationSettled(view: HarnessAuthenticationView): boolean {
  return view.kind === "ready" || view.kind === "failed";
}

/** Whether a sign-in still waits for the same answer, so what was wrong with the last one stands. */
function samePage(
  before: HarnessAuthenticationSession | null,
  { view }: HarnessAuthenticationSession,
): boolean {
  return (
    before?.view.kind === "pending" &&
    view.kind === "pending" &&
    before.view.verificationUrl === view.verificationUrl
  );
}

export function harnessAuthenticationEnsureDue(
  view: HarnessAuthenticationView,
  lastEnsureAt: number,
  now: number,
): boolean {
  return view.kind === "starting" && now - lastEnsureAt >= harnessAuthenticationEnsureIntervalMs;
}

function resolveView(
  previous: HarnessAuthenticationSession | null,
  envelope: HarnessAuthenticationEnvelope,
): HarnessAuthenticationView {
  const { authentication, environmentStatus } = envelope;
  if (authentication.status === "ready") return { kind: "ready" };
  if (authentication.status === "failed") {
    return { detail: authentication.detail, kind: "failed" };
  }
  if (authentication.status === "pending") {
    if (authentication.challenge.kind === "device-code") {
      return {
        codeReplaced: codeWasReplaced(previous, authentication.challenge.userCode),
        inputKind: "code",
        kind: "pending",
        userCode: authentication.challenge.userCode,
        verificationUrl: authentication.challenge.verificationUrl,
      };
    }
    if (authentication.challenge.kind === "browser-code")
      return {
        codeReplaced: false,
        inputKind: "code",
        inputPrompt: authentication.challenge.inputPrompt,
        kind: "pending",
        ...(harnessChallengeReturnsToLoopback(authentication.challenge)
          ? { returnsToComputer: true as const }
          : {}),
        userCode: "",
        verificationUrl: authentication.challenge.authorizationUrl,
      };
    return {
      codeReplaced: false,
      inputKind: "secret",
      inputPrompt: authentication.challenge.inputLabel,
      kind: "pending",
      userCode: "",
    };
  }
  switch (environmentStatus) {
    case "connected":
      return { kind: "starting" };
    case "disconnected":
      return { kind: "disconnected" };
  }
}

function codeWasReplaced(previous: HarnessAuthenticationSession | null, userCode: string): boolean {
  if (previous === null || previous.userCode === null) return false;
  if (previous.userCode !== userCode) return true;
  return previous.view.kind === "pending" && previous.view.codeReplaced;
}

/** A call that got no answer, which says nothing about the sign-in it asked about. */
function unanswered(cause: unknown): boolean {
  const { kind, retryable } = classifyClientFailure(cause);
  return retryable || kind === "cancelled";
}

export type HarnessAuthenticationClient = Pick<
  HostClient,
  "connection" | "dispatch" | "refresh"
> & {
  readonly rpc: Pick<HostApiClient, "harness.authentication.get">;
};

export interface HarnessAuthenticationRun {
  stop: () => void;
  /** Whether it still asks how the sign-in stands. */
  watching: () => boolean;
  whenEnsureSettled: (waitForLate?: boolean) => Promise<void>;
  submit: (value: string) => Promise<void>;
}

/** What a sign-in is to: the account itself, by one of its methods, or one of its MCP servers. */
export type HarnessSignInStart =
  | { readonly connectionSlot?: string; readonly mcpServer?: never; readonly methodId: string }
  | { readonly connectionSlot?: never; readonly mcpServer: string; readonly methodId?: never };

export function startHarnessAuthentication({
  client,
  connectionSlot,
  environmentId,
  harnessInstanceId,
  mcpServer,
  methodId,
  now = Date.now,
  onError,
  onReady,
  onSession,
  sleep = defaultSleep,
}: {
  readonly client: HarnessAuthenticationClient;
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly now?: () => number;
  /** `stands`: the Home refused, and would again (`refusalStands`). */
  readonly onError: (message: string, stands?: boolean) => void;
  readonly onReady: () => void;
  readonly onSession: (session: HarnessAuthenticationSession) => void;
  readonly sleep?: (ms: number) => Promise<void>;
} & HarnessSignInStart): HarnessAuthenticationRun {
  let stopped = false;
  let ended = false;
  let current: HarnessAuthenticationSession | null = null;
  let lastEnsureAt = 0;
  let inFlightEnsure: Promise<unknown> | null = null;
  let wake: (() => void) | null = null;
  let question: AbortController | null = null;
  let askAtOnce = false;
  let unansweredInARow = 0;
  // A question sent over the connection that went away is not worth its time limit.
  const stopReached = onReached(client.connection, () => {
    askAtOnce = true;
    unansweredInARow = 0;
    question?.abort();
    wake?.();
  });
  const startedAt = now();
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    stopReached();
    if (lifetimeTimer !== undefined) clearTimeout(lifetimeTimer);
    wake?.();
  };
  const expire = () => {
    if (stopped) return;
    stop();
    onError("Sign-in timed out. Try again.");
  };
  if (sleep === defaultSleep) lifetimeTimer = setTimeout(expire, harnessAuthenticationLifetimeMs);

  const apply = (envelope: HarnessAuthenticationEnvelope) => {
    current = nextHarnessAuthenticationSession(current, envelope);
    if (!stopped) onSession(current);
    return current;
  };
  const ensure = async () => {
    lastEnsureAt = now();
    const target = {
      environmentId,
      harnessInstanceId,
      idempotencyKey: mutationIdempotencyKey(`harness-auth:${harnessInstanceId}`),
    };
    const request = client.dispatch(
      mcpServer === undefined
        ? {
            ...target,
            ...(connectionSlot ? { connectionSlot } : {}),
            methodId,
            type: "harness.authentication.begin",
          }
        : { ...target, mcpServer, type: "harness.mcpServer.signIn" },
    );
    inFlightEnsure = request;
    try {
      const result = await request;
      if (
        result.type !== "harness.authentication.begin" &&
        result.type !== "harness.mcpServer.signIn"
      ) {
        throw new Error("Harness authentication command mismatch.");
      }
      return apply(result);
    } finally {
      if (inFlightEnsure === request) inFlightEnsure = null;
    }
  };

  const run = async () => {
    try {
      let session = await ensure();
      while (!stopped) {
        if (now() - startedAt >= harnessAuthenticationLifetimeMs) {
          expire();
          return;
        }
        if (session.view.kind === "ready") {
          // Signing in to a server changes nothing the Home keeps about the account.
          if (mcpServer === undefined) await client.refresh();
          if (!stopped) onReady();
          return;
        }
        if (harnessAuthenticationSettled(session.view)) return;
        const pause = Math.min(
          harnessAuthenticationPollIntervalMs * 2 ** unansweredInARow,
          defaultOfflineBackoffMaximumMs,
        );
        if (!askAtOnce)
          await new Promise<void>((resolve, reject) => {
            wake = resolve;
            if (sleep === defaultSleep) {
              const timer = setTimeout(resolve, pause);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            } else {
              void sleep(pause).then(resolve, reject);
            }
          });
        wake = null;
        askAtOnce = false;
        if (stopped) return;
        try {
          question = new AbortController();
          const result = await client.rpc["harness.authentication.get"](
            { environmentId, harnessInstanceId },
            { signal: question.signal },
          );
          if (stopped) return;
          session = apply(unwrapRpcResult(result));
          unansweredInARow = 0;
          // One shown and now gone may have been ended on another device: only a person begins anew.
          if (
            session.userCode === null &&
            harnessAuthenticationEnsureDue(session.view, lastEnsureAt, now())
          )
            session = await ensure();
        } catch (cause) {
          if (!unanswered(cause)) throw cause;
          unansweredInARow += 1;
        } finally {
          question = null;
        }
      }
    } catch (cause) {
      if (!stopped)
        onError(
          homeFailureText(cause, "Opensteer couldn’t complete that action."),
          ...(refusalStands(classifyClientFailure(cause)) ? [true] : []),
        );
    } finally {
      ended = true;
      stopReached();
      if (lifetimeTimer !== undefined) clearTimeout(lifetimeTimer);
    }
  };

  void run();
  return {
    stop,
    watching: () => !stopped && !ended,
    whenEnsureSettled: async (waitForLate = false) => {
      const request = inFlightEnsure;
      if (request === null) return;
      const settled = request.then(
        () => undefined,
        () => undefined,
      );
      if (waitForLate) return settled;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          settled,
          sleep === defaultSleep
            ? new Promise<void>((resolve) => {
                timer = setTimeout(resolve, harnessAuthenticationCancelWaitMs);
              })
            : sleep(harnessAuthenticationCancelWaitMs),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    submit: async (value: string) => {
      if (stopped) return;
      const result = await client.dispatch({
        environmentId,
        harnessInstanceId,
        idempotencyKey: mutationIdempotencyKey(`harness-auth:${harnessInstanceId}`),
        type: "harness.authentication.submit",
        value,
      });
      if (result.type !== "harness.authentication.submit") {
        throw new Error("Harness authentication command mismatch.");
      }
      apply(result);
    },
  };
}

export async function releaseHarnessAuthentication({
  client,
  environmentId,
  harnessInstanceId,
  run,
}: {
  readonly client: Pick<HostClient, "dispatch">;
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly run: HarnessAuthenticationRun | null;
}): Promise<void> {
  if (run !== null) {
    run.stop();
    await run.whenEnsureSettled();
  }
  await client.dispatch({
    environmentId,
    harnessInstanceId,
    idempotencyKey: mutationIdempotencyKey(`harness-auth:${harnessInstanceId}`),
    type: "harness.authentication.cancel",
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RequestedSignIn {
  readonly connectionSlot?: string;
  /** Only offered after a tap explicitly labelled as using the computer's sign-in. */
  readonly useLocalSignIn: boolean;
}

function methodsForSlot(methods: readonly HarnessSetupMethod[], slot?: string) {
  if (slot) return methods.filter((method) => method.connectionSlot === slot);
  // A new catalog may have added a second connection since the request was made.
  return new Set(methods.map((method) => method.connectionSlot)).size === 1 ? methods : [];
}

type SignInGoal =
  Extract<PersonalCommandAction, { type: "harness.authentication.begin" }> | RequestSettlement;

/**
 * The exact account's sign-in from the client's live catalog, never the default account's; or,
 * when it cannot start here, why in one line. Null for a goal that targets no particular sign-in.
 */
export interface ResolvedSignIn {
  readonly placement: ThreadPlacementOption;
  readonly label: string;
  readonly request: RequestedSignIn;
}

function resolveSignIn(
  placements: readonly ThreadPlacementOption[],
  goal: SignInGoal,
): ResolvedSignIn | { readonly unavailable: string } | null {
  // A usage limit can require choosing a different account. Only a signed-out
  // task or an explicit proposal targets a particular sign-in.
  if (!("type" in goal) && (goal.subjectKind !== "home-auth" || goal.authReason !== "signed-out"))
    return null;
  const { environmentId, connectionSlot } =
    "type" in goal ? goal : { environmentId: undefined, connectionSlot: undefined };
  const placement = placements.find(
    (entry) =>
      (!environmentId || entry.environmentId === environmentId) &&
      entry.harnessInstanceId === goal.harnessInstanceId,
  );
  if (!placement) return { unavailable: "This account is no longer set up in Opensteer." };
  const account = placement.accountName;
  if (!placement.harnessAuthenticationAllowed)
    return { unavailable: `Signing in to ${account} isn’t allowed on ${placement.whereLabel}.` };
  const methods = placement.setupAvailable
    ? methodsForSlot(placement.setupMethods, connectionSlot)
    : [];
  if (!methods.length) {
    if (placement.available) return { unavailable: `${account} is signed in.` };
    // The engine's own reason, such as a missing install, is what the person can act on.
    const detail = placement.detail.trim();
    return {
      unavailable: detail
        ? `${account} can’t start a sign-in on ${placement.whereLabel}: ${detail.replace(/\.?$/u, ".")}`
        : `${account} can’t start a sign-in on ${placement.whereLabel} right now.`,
    };
  }
  const useLocalSignIn = methods.every((method) => method.kind === "local-import");
  return {
    placement,
    label: useLocalSignIn
      ? `Use the sign-in on ${placement.whereLabel}`
      : `Sign in to ${placement.accountName}`,
    request: { ...(connectionSlot ? { connectionSlot } : {}), useLocalSignIn },
  };
}

/** Resolve the exact account using the client's live catalog. Never use the default account. */
export function requestedSignIn(
  placements: readonly ThreadPlacementOption[],
  goal: SignInGoal,
): ResolvedSignIn | null {
  const resolved = resolveSignIn(placements, goal);
  return resolved && "placement" in resolved ? resolved : null;
}

/** Why the requested sign-in cannot start from this client, in one line; null when it can. */
export function signInUnavailable(
  placements: readonly ThreadPlacementOption[],
  goal: SignInGoal,
): string | null {
  const resolved = resolveSignIn(placements, goal);
  return resolved && "unavailable" in resolved ? resolved.unavailable : null;
}

export type AccountSignInTarget =
  | {
      readonly kind: "create";
      readonly request: Extract<HostApiCommandInput, { type: "harness.create" }>;
    }
  | {
      readonly kind: "existing";
      readonly environmentId: string;
      readonly harnessInstanceId: string;
      /** One of the account's MCP servers, signed in to instead of the account. */
      readonly mcpServer?: string;
      readonly request?: RequestedSignIn;
    };

/**
 * A browser sign-in that must finish on the engine's computer, read from a
 * device that is not that computer: its page opens as a tab in that
 * computer's browser, where the person finishes it.
 */
export interface HomeBrowserSignIn {
  readonly error: string | null;
  readonly opening: boolean;
  /** The tab the page opened as, once it has. */
  readonly tabId: TabId | null;
  /** The page this tab is for; a new challenge needs a new tab. */
  readonly url: string;
}

/**
 * Local client capability (Desktop app) that catches a remote engine's
 * loopback OAuth redirect in the person's own browser and hands the callback
 * URL back so the flow can submit it directly to the remote Runner.
 */
export interface LoopbackAuthRelay {
  receive(authorizationUrl: string): Promise<
    | { readonly callbackUrl: string; readonly ok: true }
    | {
        readonly code: "busy" | "cancelled" | "failed";
        readonly message: string;
        readonly ok: false;
      }
  >;
  cancel(authorizationUrl: string): Promise<void> | void;
}

export interface LoopbackRelaySignIn {
  readonly error: string | null;
  readonly status: "ready" | "active" | "submitting" | "failed";
  readonly url: string;
}

export type AccountSignInState =
  | { readonly kind: "preparing" }
  | {
      readonly kind: "signing-in";
      readonly harnessInstanceId: string;
      readonly methods: readonly HarnessSetupMethod[];
      readonly methodId: string;
      readonly session: HarnessAuthenticationSession | null;
      readonly error: string | null;
      /** The Home refused, and would again: nothing to try again. */
      readonly stands?: boolean;
      /** True when the sign-in returns to a loopback listener on THIS computer. */
      readonly isLocalLoopback: boolean;
      /**
       * Present when the sign-in returns to a remote computer's loopback and
       * this client (Desktop) can catch that redirect locally in the person's
       * own browser.
       */
      readonly loopbackRelay: LoopbackRelaySignIn | null;
      /** Null while the page, if any, opens on this device. */
      readonly homeBrowser: HomeBrowserSignIn | null;
    }
  | { readonly kind: "finishing"; readonly harnessInstanceId: string }
  | {
      readonly kind: "duplicate";
      readonly harnessInstanceId: string;
      readonly accountLabel: string;
    }
  | {
      readonly kind: "done";
      readonly harnessInstanceId: string;
      readonly accountLabel: string | null;
      /** Whose account it was before a move, when somebody else signed in to it now. */
      readonly before?: string;
    }
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed"; readonly message: string; readonly stands?: boolean };

/** How the end of a sign-in is said, for an account just `added` or one there already. */
export function signedInWords(
  {
    accountLabel,
    before,
  }: Pick<Extract<AccountSignInState, { kind: "done" }>, "accountLabel" | "before">,
  added = false,
): string {
  if (added) return accountLabel ? `Added ${accountLabel}` : "Account added";
  const words = accountLabel ? `Signed in as ${accountLabel}` : "Signed in";
  return before ? `${words}. ${before}` : words;
}

export interface AccountSignInFlow {
  getState(): AccountSignInState;
  subscribe(listener: () => void): () => void;
  chooseMethod(methodId: string): void;
  /** Opens the pending page in the engine computer's browser; answers its tab, or null. */
  openHomeBrowser(): Promise<TabId | null>;
  /**
   * Captures a remote loopback OAuth redirect in this computer's browser and
   * submits it automatically to the Runner. Resolves true once submitted.
   */
  startLoopbackRelay(): Promise<boolean>;
  submit(value: string): Promise<void>;
  retry(): void;
  keepDuplicate(): void;
  removeDuplicate(): Promise<void>;
  /** Leaving an existing account stops this view. An explicit cancel stops the shared attempt. */
  cancel(intent?: "leave"): Promise<void>;
}

export function startAccountSignIn({
  client,
  target,
  errorMessage,
  selectMethod,
  localRunnerId = null,
  loopbackRelay,
  now = Date.now,
  sleep,
}: {
  readonly client: HarnessAuthenticationClient &
    Pick<HostClient, "getSnapshot" | "subscribe"> & {
      readonly rpc: Pick<HostApiClient, "harness.catalog.refresh">;
    };
  readonly target: AccountSignInTarget;
  readonly errorMessage: (cause: unknown) => string;
  /** The way in to start with. Answering nothing means this account offers none the caller can use. */
  readonly selectMethod?: (methods: readonly HarnessSetupMethod[]) => string | undefined;
  /**
   * The Runner on the computer in front of the reader, when this client can
   * prove one. A page that returns to any other computer opens in that
   * computer's browser (or via `loopbackRelay` when Desktop can catch it).
   */
  readonly localRunnerId?: string | null;
  readonly loopbackRelay?: LoopbackAuthRelay | null;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): AccountSignInFlow {
  let state: AccountSignInState = { kind: "preparing" };
  const listeners = new Set<() => void>();
  const environmentId =
    target.kind === "create" ? target.request.environmentId : target.environmentId;
  if (typeof environmentId !== "string") throw new Error("The account needs a work location.");
  let harnessInstanceId = target.kind === "existing" ? target.harnessInstanceId : null;
  const requested = target.kind === "existing" ? target.request : undefined;
  const mcpServer = target.kind === "existing" ? target.mcpServer : undefined;
  let live:
    Extract<HarnessAuthenticationEnvelope["authentication"], { status: "pending" }> | undefined;
  let run: HarnessAuthenticationRun | null = null;
  let unsubscribe: (() => void) | null = null;
  let generation = 0;
  let cancelling = false;
  let cancelPromise: Promise<void> | null = null;
  let cleanupFailed = false;
  let accountRemoved = false;
  let switchPromise: Promise<void> = Promise.resolve();
  let prepareTimer: ReturnType<typeof setTimeout> | null = null;
  let finishTimer: ReturnType<typeof setTimeout> | null = null;
  let finishGeneration = 0;
  /** The last code or address got no answer. The sign-in it was for is still open. */
  let answerLost = false;
  let keyForm: Extract<AccountSignInState, { kind: "signing-in" }> | undefined;
  let readyBeforeSignIn: { readonly capturedAt?: string | undefined } | undefined;
  let activeRelayUrl: string | null = null;

  const stopRelay = () => {
    if (activeRelayUrl === null || !loopbackRelay) return;
    const url = activeRelayUrl;
    activeRelayUrl = null;
    void Promise.resolve(loopbackRelay.cancel(url)).catch(() => undefined);
  };
  const stopWatching = () => {
    stopRelay();
    unsubscribe?.();
    unsubscribe = null;
    if (prepareTimer !== null) clearTimeout(prepareTimer);
    if (finishTimer !== null) clearTimeout(finishTimer);
    finishTimer = null;
    finishGeneration += 1;
    run?.stop();
  };
  const publish = (next: AccountSignInState) => {
    if (state.kind === "cancelled") return;
    if (prepareTimer !== null && next.kind !== "preparing") {
      clearTimeout(prepareTimer);
      prepareTimer = null;
    }
    state = next;
    if (["done", "duplicate", "failed", "cancelled"].includes(next.kind)) stopWatching();
    for (const listener of listeners) listener();
  };
  const fail = (cause: unknown) =>
    publish({
      kind: "failed",
      message: errorMessage(cause),
      ...(refusalStands(classifyClientFailure(cause)) ? { stands: true } : {}),
    });
  /** What was wrong with a code or address, as the Home put it. */
  const answerRefused = (cause: unknown) => {
    answerLost = unanswered(cause);
    return homeFailureText(cause, errorMessage(cause));
  };
  const catalog = () =>
    client
      .getSnapshot()
      .environments.find((item) => item.id === environmentId)
      ?.harnessCatalogs.find((item) => item.harnessInstanceId === harnessInstanceId);
  const isLocalEnvironment = (): boolean => {
    const runnerId = client
      .getSnapshot()
      .environments.find((item) => item.id === environmentId)?.runnerId;
    return runnerId !== undefined && runnerId !== null && runnerId === localRunnerId;
  };
  const isLocalLoopbackFor = (session: HarnessAuthenticationSession): boolean =>
    session.view.kind === "pending" &&
    session.view.returnsToComputer === true &&
    session.view.verificationUrl !== undefined &&
    isLocalEnvironment();
  const loopbackRelayFor = (
    session: HarnessAuthenticationSession,
    previous: LoopbackRelaySignIn | null,
  ): LoopbackRelaySignIn | null => {
    const view = session.view;
    if (
      !loopbackRelay ||
      view.kind !== "pending" ||
      !view.returnsToComputer ||
      view.verificationUrl === undefined ||
      isLocalEnvironment()
    ) {
      if (activeRelayUrl !== null) stopRelay();
      return null;
    }
    if (previous?.url === view.verificationUrl) return previous;
    if (activeRelayUrl !== null && activeRelayUrl !== view.verificationUrl) stopRelay();
    return { error: null, status: "ready", url: view.verificationUrl };
  };
  /** Where a pending page has to open, carried across polls of the same page. */
  const homeBrowserFor = (
    session: HarnessAuthenticationSession,
    previous: HomeBrowserSignIn | null,
  ): HomeBrowserSignIn | null => {
    const view = session.view;
    if (view.kind !== "pending" || !view.returnsToComputer || view.verificationUrl === undefined)
      return null;
    if (isLocalEnvironment()) return null;
    return previous?.url === view.verificationUrl
      ? previous
      : { error: null, opening: false, tabId: null, url: view.verificationUrl };
  };
  const complete = (accountLabel: string | null) => {
    if (cancelling || harnessInstanceId === null) return;
    if (state.kind !== "finishing" && !(state.kind === "preparing" && keyForm)) return;
    const snapshot = client.getSnapshot();
    const harness = snapshot.harnesses.find((item) => item.id === harnessInstanceId);
    const environment = snapshot.environments.find((item) => item.id === environmentId);
    const duplicate =
      target.kind === "create" &&
      accountLabel?.includes("@") &&
      harness &&
      snapshot.harnesses.some(
        (other) =>
          other.id !== harnessInstanceId &&
          other.enabled &&
          other.environmentId === environmentId &&
          other.driverKind === harness.driverKind &&
          observedAccountConnection(
            environment?.harnessCatalogs.find((item) => item.harnessInstanceId === other.id)
              ?.connections ?? [],
          )?.accountLabel === accountLabel,
      );
    const before =
      harness && accountLabel && harness.wasSignedInAs !== accountLabel
        ? addressBefore(harness)
        : null;
    publish(
      duplicate && accountLabel !== null
        ? { kind: "duplicate", harnessInstanceId, accountLabel }
        : { kind: "done", harnessInstanceId, accountLabel, ...(before ? { before } : {}) },
    );
  };
  const finishFromCatalog = () => {
    const current = catalog();
    if (current?.status !== "ready") return;
    // Re-authenticating can leave the previous identity in the snapshot.
    // Reading the same capture again, even as a new object, proves nothing
    // about the new label. The deadline can still finish without a label.
    if (
      readyBeforeSignIn &&
      (!current.capturedAt ||
        !readyBeforeSignIn.capturedAt ||
        Date.parse(current.capturedAt) <= Date.parse(readyBeforeSignIn.capturedAt))
    )
      return;
    complete(observedAccountConnection(current.connections)?.accountLabel ?? null);
  };
  const finish = () => {
    if (cancelling || state.kind === "finishing" || harnessInstanceId === null) return;
    run?.stop();
    generation += 1;
    // The account's own details, which the rest waits for, are as they were.
    if (mcpServer !== undefined) {
      publish({ accountLabel: null, harnessInstanceId, kind: "done" });
      return;
    }
    // Saving a key only confirms local storage. Check it before showing
    // “Signed in” or starting the deadline for the optional account label.
    if (keyForm) {
      stopWatching();
      restartPreparation();
      return;
    }
    const token = ++finishGeneration;
    publish({ kind: "finishing", harnessInstanceId });
    if (cancelling || token !== finishGeneration) return;
    const expired = () => {
      if (token === finishGeneration) complete(null);
    };
    if (sleep)
      void sleep(15_000).then(expired, (cause: unknown) => {
        if (token === finishGeneration && !cancelling) fail(cause);
      });
    else finishTimer = setTimeout(expired, 15_000);
    void client.refresh().then(
      () => {
        if (token !== finishGeneration || cancelling) return;
        finishFromCatalog();
      },
      () => undefined,
    );
  };
  const release = async (attempt: HarnessAuthenticationRun | null) => {
    if (harnessInstanceId === null || attempt === null) return;
    attempt.stop();
    let settled = false;
    const drained = attempt.whenEnsureSettled(true).then(() => {
      settled = true;
    });
    await attempt.whenEnsureSettled();
    const needsFinalCancel = !settled;
    let failure: unknown;
    try {
      await releaseHarnessAuthentication({
        client,
        environmentId,
        harnessInstanceId,
        run: null,
      });
    } catch (cause) {
      failure = cause;
    }
    if (needsFinalCancel) {
      await drained;
      await releaseHarnessAuthentication({ client, environmentId, harnessInstanceId, run: null });
    }
    if (failure !== undefined) throw failure;
  };
  const begin = (methods: readonly HarnessSetupMethod[], methodId: string) => {
    const method = methods.find((item) => item.methodId === methodId);
    if ((!method && mcpServer === undefined) || harnessInstanceId === null || cancelling) return;
    stopRelay();
    const current = catalog();
    keyForm = undefined;
    readyBeforeSignIn = current?.status === "ready" ? current : undefined;
    const token = ++generation;
    publish({
      kind: "signing-in",
      harnessInstanceId,
      methods,
      methodId,
      session: null,
      error: null,
      isLocalLoopback: false,
      loopbackRelay: null,
      homeBrowser: null,
    });
    if (cancelling || token !== generation) return;
    run = startHarnessAuthentication({
      client,
      environmentId,
      harnessInstanceId,
      ...(mcpServer === undefined
        ? {
            methodId,
            ...(method?.connectionSlot ? { connectionSlot: method.connectionSlot } : {}),
          }
        : { mcpServer }),
      now,
      ...(sleep ? { sleep } : {}),
      onError: (message, stands = false) => {
        if (cancelling || token !== generation || state.kind !== "signing-in") return;
        // The watcher ended. Its form can no longer accept an answer.
        run?.stop();
        stopRelay();
        publish({
          ...state,
          error: message,
          stands,
          session: null,
          homeBrowser: null,
          loopbackRelay: null,
          isLocalLoopback: false,
        });
      },
      onReady: () => {
        if (!cancelling && token === generation) finish();
      },
      onSession: (session) => {
        if (cancelling || token !== generation || state.kind !== "signing-in") return;
        // What was wrong with the last answer stands while the same page waits for another.
        const kept = samePage(state.session, session);
        const mayBeOver = session.view.kind === "starting" && session.userCode !== null;
        publish({
          ...state,
          session,
          error:
            session.view.kind === "failed"
              ? session.view.detail
              : mayBeOver
                ? "This sign-in might have ended. You can wait or try again."
                : kept
                  ? state.error
                  : null,
          stands: kept && !mayBeOver && state.stands === true,
          isLocalLoopback: isLocalLoopbackFor(session),
          loopbackRelay: loopbackRelayFor(session, state.loopbackRelay),
          homeBrowser: homeBrowserFor(session, state.homeBrowser),
        });
        if (session.view.kind === "ready") finish();
      },
    });
  };
  const inspect = () => {
    if (cancelling) return;
    if (state.kind === "finishing") return finishFromCatalog();
    const current = catalog();
    if (
      state.kind !== "preparing" ||
      harnessInstanceId === null ||
      !current ||
      current.status === "preparing"
    )
      return;
    const environment = client.getSnapshot().environments.find((item) => item.id === environmentId);
    if (keyForm && current.status === "authentication-required") {
      publish({ ...keyForm, session: null, error: current.detail, stands: false });
    } else if (current.status !== "ready" && current.status !== "authentication-required") {
      publish({ kind: "failed", message: current.detail });
    } else if (keyForm && current.status === "ready") {
      if (current.retained) {
        publish({ kind: "failed", message: "The provider couldn’t check this key. Try again." });
        return;
      }
      complete(observedAccountConnection(current.connections)?.accountLabel ?? null);
    } else if (
      target.kind === "create" &&
      current.status === "ready" &&
      // Skip redundant sign-in for a connected account. A key may still
      // unlock paid models on a free account, so keep that choice available.
      (current.setupMethods.length === 0 ||
        (!selectMethod &&
          current.setupMethods.every(
            (method) =>
              method.kind !== "secret-input" &&
              current.connections.some(
                (connection) =>
                  connection.status === "connected" &&
                  connection.connectionSlot === method.connectionSlot,
              ),
          )))
    ) {
      finish();
    } else if (!environment?.harnessAuthenticationAllowed || current.setupMethods.length === 0) {
      fail(new Error(current.detail ?? "This account does not offer sign-in on this computer."));
    } else {
      const methods = requested
        ? methodsForSlot(current.setupMethods, requested.connectionSlot).filter(
            (method) => (method.kind === "local-import") === requested.useLocalSignIn,
          )
        : current.setupMethods;
      const preferBrowser = isLocalEnvironment() || Boolean(loopbackRelay);
      const defaultMethod = () =>
        methods.find((item) => item.kind === "local-import") ??
        (preferBrowser
          ? methods.find((item) => item.kind === "browser-code")
          : methods.find((item) => item.kind === "device-code")) ??
        methods[0];
      // Only an explicit choice on this account can replace an open method.
      // Opening a request or revisiting Settings rejoins the live challenge.
      const methodId = selectMethod
        ? selectMethod(methods)
        : live
          ? methods.find(
              (method) =>
                (live?.methodId
                  ? method.methodId === live.methodId
                  : method.kind === live?.challenge.kind) &&
                (!live?.connectionSlot || method.connectionSlot === live.connectionSlot),
            )?.methodId
          : defaultMethod()?.methodId;
      const selected = methods.find((method) => method.methodId === methodId);
      if (
        live &&
        methods.length &&
        (!selected || (live.connectionSlot && selected.connectionSlot !== live.connectionSlot))
      ) {
        publish({
          kind: "failed",
          message:
            "Another sign-in is open for this account. Finish it or cancel it in AI settings, then try again.",
        });
      } else if (!selected) {
        fail(new Error(current.detail ?? "This account does not offer that sign-in here."));
      } else {
        begin(methods, selected.methodId);
      }
    }
  };
  const prepare = async () => {
    // A server has one way in, and starting it again rejoins one already under way.
    if (mcpServer !== undefined) {
      begin([], "");
      return;
    }
    if (!keyForm && target.kind === "existing" && harnessInstanceId !== null) {
      // Another device may already be showing the challenge. Rejoin its method
      // instead of replacing it with the local client's preference.
      const { authentication } = unwrapRpcResult(
        await client.rpc["harness.authentication.get"]({
          environmentId,
          harnessInstanceId,
        }),
      );
      live = authentication.status === "pending" ? authentication : undefined;
    }
    if (target.kind === "create" && harnessInstanceId === null) {
      const result = await client.dispatch(target.request);
      if (result.type !== "harness.create") throw new Error("AI engine create command mismatch.");
      harnessInstanceId = result.harness.id;
    }
    if (cancelling) return;
    if (!keyForm) {
      unsubscribe = client.subscribe(inspect);
      inspect();
    }
    if (state.kind === "preparing") {
      // An open challenge can outlive a slow catalog. Give it the sign-in lifetime.
      const timer = setTimeout(
        () => {
          publish({
            kind: "failed",
            message:
              "The computer didn’t finish checking this account. Check that it’s online and try again.",
          });
        },
        live && !keyForm ? harnessAuthenticationLifetimeMs : 60_000,
      );
      prepareTimer = timer;
      const refresh = async () => {
        if (!keyForm || harnessInstanceId === null) {
          await client.refresh();
          if (prepareTimer === timer) inspect();
          return;
        }
        // Inspect only after the save and wait for that Host read to install.
        // A push during submit may still describe the previous key.
        const before = catalog()?.capturedAt;
        unwrapRpcResult(
          await client.rpc["harness.catalog.refresh"]({ environmentId, harnessInstanceId }),
        );
        if (cancelling || prepareTimer !== timer) return;
        await client.refresh({ resources: ["harness-catalog"] });
        if (cancelling || prepareTimer !== timer) return;
        const inspectSavedKey = () => {
          const captured = catalog()?.capturedAt;
          // A new capture can predate the old one if Home’s clock was corrected.
          if (!before || (captured && captured !== before)) inspect();
        };
        unsubscribe = client.subscribe(inspectSavedKey);
        inspectSavedKey();
      };
      void refresh().catch((cause: unknown) => {
        if (!cancelling && prepareTimer === timer) fail(cause);
      });
    }
  };
  let preparation: Promise<void>;
  const restartPreparation = () => {
    publish({ kind: "preparing" });
    preparation = prepare().catch((cause: unknown) => {
      if (!cancelling) fail(cause);
    });
  };
  restartPreparation();
  const chooseMethod = (methodId: string) => {
    if (
      cancelling ||
      state.kind !== "signing-in" ||
      (mcpServer === undefined && !state.methods.some((item) => item.methodId === methodId))
    )
      return;
    const methods = state.methods;
    const attempt = run;
    run = null;
    stopRelay();
    attempt?.stop();
    const token = ++generation;
    switchPromise = switchPromise
      .then(async () => {
        await release(attempt);
        if (!cancelling && token === generation) begin(methods, methodId);
      })
      .catch((cause: unknown) => {
        if (!cancelling) fail(cause);
        else throw cause;
      });
  };
  const cancel = (intent?: "leave") => {
    if (cancelPromise) return cancelPromise;
    if (state.kind === "done" || state.kind === "cancelled") return Promise.resolve();
    // The sign-in already succeeded: closing stops the wait for its details, not the account.
    if (state.kind === "finishing") {
      publish({ kind: "done", harnessInstanceId: state.harnessInstanceId, accountLabel: null });
      return Promise.resolve();
    }
    cancelling = true;
    generation += 1;
    stopWatching();
    if (target.kind === "existing" && intent === "leave") {
      publish({ kind: "cancelled" });
      return Promise.resolve();
    }
    cancelPromise = (async () => {
      let failure: unknown;
      try {
        await preparation;
        await switchPromise;
      } catch (cause) {
        failure = cause;
      }
      try {
        await release(run);
        run = null;
      } catch (cause) {
        failure = cause;
      }
      if (target.kind === "create" && harnessInstanceId === null) {
        try {
          const result = await client.dispatch(target.request);
          if (result.type === "harness.create") harnessInstanceId = result.harness.id;
        } catch {
          // A Host that refuses the replay holds no account from it to remove.
        }
      }
      if (target.kind === "create" && harnessInstanceId !== null && !accountRemoved) {
        try {
          await client.dispatch({
            type: "harness.delete",
            environmentId,
            harnessInstanceId,
            idempotencyKey: mutationIdempotencyKey(`harness-delete:${harnessInstanceId}`),
          });
          accountRemoved = true;
        } catch (cause) {
          failure = cause;
        }
      }
      if (failure !== undefined) {
        // Nothing was left behind on purpose: Try again finishes this cleanup.
        cancelling = false;
        cancelPromise = null;
        cleanupFailed = true;
        fail(failure);
      } else {
        publish({ kind: "cancelled" });
      }
    })();
    return cancelPromise;
  };
  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    chooseMethod,
    openHomeBrowser: async () => {
      if (
        cancelling ||
        state.kind !== "signing-in" ||
        state.homeBrowser === null ||
        state.homeBrowser.opening ||
        harnessInstanceId === null
      )
        return null;
      const token = generation;
      const url = state.homeBrowser.url;
      const current = () =>
        !cancelling &&
        token === generation &&
        state.kind === "signing-in" &&
        state.homeBrowser?.url === url
          ? state
          : null;
      publish({ ...state, homeBrowser: { ...state.homeBrowser, error: null, opening: true } });
      try {
        const result = await client.dispatch({
          environmentId,
          harnessInstanceId,
          idempotencyKey: mutationIdempotencyKey(`harness-browse:${harnessInstanceId}`),
          type: "harness.authentication.browse",
        });
        if (result.type !== "harness.authentication.browse") {
          throw new Error("Harness authentication command mismatch.");
        }
        const live = current();
        if (live === null) return null;
        publish({
          ...live,
          homeBrowser: { error: null, opening: false, tabId: result.tabId, url },
        });
        return result.tabId;
      } catch (cause) {
        const live = current();
        if (live !== null)
          publish({
            ...live,
            homeBrowser: { error: errorMessage(cause), opening: false, tabId: null, url },
          });
        return null;
      }
    },
    startLoopbackRelay: async () => {
      if (
        cancelling ||
        !loopbackRelay ||
        state.kind !== "signing-in" ||
        state.loopbackRelay === null ||
        state.loopbackRelay.status === "active" ||
        state.loopbackRelay.status === "submitting"
      )
        return false;
      const token = generation;
      const url = state.loopbackRelay.url;
      const current = () =>
        !cancelling &&
        token === generation &&
        state.kind === "signing-in" &&
        state.loopbackRelay?.url === url
          ? state
          : null;
      activeRelayUrl = url;
      publish({ ...state, loopbackRelay: { error: null, status: "active", url } });
      try {
        const result = await loopbackRelay.receive(url);
        if (activeRelayUrl === url) activeRelayUrl = null;
        const live = current();
        if (live === null) return false;
        if (!result.ok) {
          publish({
            ...live,
            loopbackRelay:
              result.code === "cancelled"
                ? { error: null, status: "ready", url }
                : { error: result.message, status: "failed", url },
          });
          return false;
        }
        publish({ ...live, loopbackRelay: { error: null, status: "submitting", url } });
        try {
          await run?.submit(result.callbackUrl);
          return true;
        } catch (cause) {
          const afterSubmit = current();
          if (afterSubmit !== null) {
            const error = answerRefused(cause);
            publish({
              ...afterSubmit,
              error,
              loopbackRelay: { error, status: "failed", url },
            });
          }
          return false;
        }
      } catch (cause) {
        if (activeRelayUrl === url) activeRelayUrl = null;
        const live = current();
        if (live !== null) {
          publish({
            ...live,
            loopbackRelay: { error: errorMessage(cause), status: "failed", url },
          });
        }
        return false;
      }
    },
    submit: async (value) => {
      if (cancelling || state.kind !== "signing-in") return;
      const token = generation;
      if (state.session?.view.kind === "pending" && state.session.view.inputKind === "secret") {
        keyForm = state;
      }
      publish({ ...state, error: null });
      try {
        await run?.submit(value);
      } catch (cause) {
        if (!cancelling && token === generation && state.kind === "signing-in")
          publish({
            ...state,
            error: answerRefused(cause),
            stands: refusalStands(classifyClientFailure(cause)),
          });
      }
    },
    retry: () => {
      if (cancelling) return;
      if (cleanupFailed) {
        cleanupFailed = false;
        void cancel();
      } else if (state.kind === "signing-in") {
        if (answerLost && state.session?.view.kind === "pending" && run?.watching())
          publish({ ...state, error: null });
        else chooseMethod(state.methodId);
        answerLost = false;
      } else if (state.kind === "failed") {
        restartPreparation();
      }
    },
    keepDuplicate: () => {
      if (!cancelling && state.kind === "duplicate") publish({ ...state, kind: "done" });
    },
    removeDuplicate: async () => {
      if (state.kind === "duplicate") await cancel();
    },
    cancel,
  };
}
