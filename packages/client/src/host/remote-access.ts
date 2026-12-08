import { homeFailureText } from "./failure-text.js";
import type {
  PersonalRemoteAdministrationIntent,
  PersonalRemoteAdministrationOperation,
  PersonalRemoteAdministrationStatus,
} from "@opensteer/protocol";
import type { DesktopPersonalAccountLinkStatus } from "@opensteer/protocol/desktop";
import { personalRemoteAdministrationChangedReason } from "@opensteer/protocol";
import { HostClientRequestError, isHostRefusal } from "./client.js";
import { remoteAccessDisconnectWarning } from "./personal-remote-access.js";

/**
 * "Remote access": what to show and what to do next, for every surface.
 *
 * `remoteAccessView` is the whole presentation, read from live state each
 * time, so web, desktop and mobile say the same words. `RemoteAccessRunner`
 * runs only the steps a change still needs, skipping what is already true.
 * The Host carries every change it accepted: the runner never waits on one,
 * and the view reads its progress and outcome from the Host.
 */

/** The Account link as the computer's own app sees it; absent where only the Host is known. */
export type RemoteAccessLink = DesktopPersonalAccountLinkStatus["status"];

export interface RemoteAccessFacts {
  readonly status: PersonalRemoteAdministrationStatus | null;
  /** The status read failed: not this person's to change, or the computer is away. */
  readonly statusUnreadable: boolean;
  readonly link: RemoteAccessLink | null;
  /** Whether this device is signed in to the Opensteer account; null where linking signs in itself. */
  readonly signedIn: boolean | null;
  readonly computerName: string | null;
  /** The computer's own app knows it is offline (false); null or absent where nobody knows. */
  readonly online?: boolean | null;
  /**
   * Signed in on the computer's own app, Opensteer not turned on there yet, and "Connecting…"
   * has gone on for `remoteAccessStallMs`: the screen stops waiting quietly and offers Try
   * again, which finds the cause. (Once it is on, the Host's own report says when it stalled.)
   */
  readonly connectingStalled?: boolean;
  /** The clock `remoteRoute` reads the Host's report against; now when absent. */
  readonly now?: number;
}

/** How long "Connecting…" goes on before a screen says it couldn't connect and offers Try again. */
export const remoteAccessStallMs = 60_000;

/**
 * Whether the person's other devices can open Opensteer right now, read from the Host's live
 * report. This is the one reading: Account settings, the phone's Account section and Connected
 * agents all take "Connected" and "Couldn't connect" from it, so none can say Connected while
 * the Host says the route is down.
 */
export type RemoteRoute =
  | { readonly kind: "off" }
  | { readonly kind: "live" }
  | {
      readonly kind: "connecting";
      /** When the Host's report entered its current state; null when it has none yet. */
      readonly since: string | null;
      /** The Host says it is down, or it has been connecting for `remoteAccessStallMs`. */
      readonly stalled: boolean;
    };

export function remoteRoute(
  status: Pick<PersonalRemoteAdministrationStatus, "access" | "reach">,
  now: number = Date.now(),
): RemoteRoute {
  const { mode, route } = status.access;
  if (mode === "off") return { kind: "off" };
  if (route === null) return { kind: "connecting", since: null, stalled: false };
  // A private address an earlier release set up has no live report: it answers when its
  // network does.
  if (mode !== "connect") return { kind: "live" };
  const reach = status.reach ?? null;
  if (reach?.state === "live") return { kind: "live" };
  if (reach === null) return { kind: "connecting", since: null, stalled: false };
  const since = Date.parse(reach.since);
  return {
    kind: "connecting",
    since: reach.since,
    stalled: reach.state === "down" || (!Number.isNaN(since) && now - since >= remoteAccessStallMs),
  };
}

/** When a connecting route will have gone on long enough to offer Try again; null if never. */
export function remoteRouteStallsAt(route: RemoteRoute): number | null {
  if (route.kind !== "connecting" || route.stalled || route.since === null) return null;
  const since = Date.parse(route.since);
  return Number.isNaN(since) ? null : since + remoteAccessStallMs;
}

/**
 * The platform's half of turning this on, bound to one computer. Each call
 * rejects with a sentence a person can read.
 */
export interface RemoteAccessPort {
  readonly signIn?: (signal: AbortSignal) => Promise<void>;
  /**
   * Adds this computer to the signed-in account. With `activating`, finishes
   * the link the computer already holds; a fresh link would be refused.
   */
  readonly link: (input: {
    readonly activating: boolean;
    readonly signal: AbortSignal;
  }) => Promise<void>;
  /** Present only where a link can need repair (the computer's own app). */
  readonly repair?: (signal: AbortSignal) => Promise<void>;
}

export type RemoteAccessGoal =
  | "turn-on"
  | "turn-off"
  | "reset-key"
  | "remove-link"
  | "repair-link"
  /** Opensteer is on but the Host says other devices can't reach it: ask the Host to repair it. */
  | "repair-route";

export type RemoteAccessRunStep = "checking" | "sign-in" | "link" | "resume" | "repair" | "request";

export type RemoteAccessRunState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "running";
      readonly goal: RemoteAccessGoal;
      readonly step: RemoteAccessRunStep;
    }
  | {
      readonly kind: "failed";
      readonly goal: RemoteAccessGoal;
      readonly message: string;
    };

export type RemoteAccessState =
  | "loading"
  | "unreadable"
  | "connect-unavailable"
  | "off-signed-out"
  | "connecting"
  | "offline"
  | "connect-stalled"
  | "turning-off"
  | "resetting-key"
  | "removing-link"
  | "waiting-for-app"
  | "on-connect"
  | "turn-on-failed"
  | "change-failed"
  | "link-needs-repair"
  | "linked-elsewhere";

/** What a person can press. There is no switch: signing in is how Opensteer becomes reachable. */
export type RemoteAccessActionId =
  "sign-in" | "try-again" | "repair-link" | "remove-link" | "reset-key";

export interface RemoteAccessAction {
  readonly id: RemoteAccessActionId;
  readonly label: string;
  /** Ask this before acting: the change signs devices out. */
  readonly confirm: string | null;
  /** One line under an Advanced action saying when to use it. */
  readonly detail: string | null;
}

export interface RemoteAccessView {
  readonly state: RemoteAccessState;
  readonly tone: "neutral" | "busy" | "on" | "attention";
  /** One or two words: the status. */
  readonly title: string;
  readonly sentence: string;
  /** Whether the Host holds a route other devices use (it may still be connecting). */
  readonly on: boolean;
  readonly primary: RemoteAccessAction | null;
  /** Rare, technical actions every surface keeps under Advanced. */
  readonly advanced: readonly RemoteAccessAction[];
  /** The address it is reachable at, when on. */
  readonly address: string | null;
}

const idle: RemoteAccessRunState = { kind: "idle" };
const somethingWentWrong = "Something went wrong. Try again.";

const action = (
  id: RemoteAccessActionId,
  label: string,
  confirm: string | null = null,
  detail: string | null = null,
): RemoteAccessAction => ({ confirm, detail, id, label });
const signIn = action("sign-in", "Sign in");
const tryAgain = action("try-again", "Try again");

/** The Host's link, sharpened by what the computer's own app knows about it. */
export function remoteAccessLink(facts: RemoteAccessFacts): RemoteAccessLink {
  if (
    facts.link === "linked-elsewhere" ||
    facts.link === "needs-repair" ||
    facts.link === "unlinking"
  )
    return facts.link;
  const link = facts.status?.access.accountLink ?? null;
  return link === null ? "unlinked" : link.state === "active" ? "linked" : "activating";
}

function outstanding(
  operation: PersonalRemoteAdministrationOperation | null,
): operation is PersonalRemoteAdministrationOperation {
  return operation?.state === "pending" || operation?.state === "running";
}

/** The goal a Host change carries out; null for a bare recover an earlier release left. */
function intentGoal(
  intent: PersonalRemoteAdministrationOperation["intent"],
): RemoteAccessGoal | null {
  // A private address an earlier release set up turns access on too; trying it again turns on
  // through the account, the one way any surface offers now.
  if (intent.action === "configure") return intent.mode === "off" ? "turn-off" : "turn-on";
  if (intent.action === "rotate") return "reset-key";
  if (intent.action === "unlink") return "remove-link";
  if (intent.action === "repair") return "repair-route";
  return null;
}

function goalIntent(goal: RemoteAccessGoal): PersonalRemoteAdministrationIntent | null {
  switch (goal) {
    case "turn-on":
      return { action: "configure", mode: "connect", privateOrigin: null };
    case "turn-off":
      return { action: "configure", mode: "off", privateOrigin: null };
    case "reset-key":
      return { action: "rotate" };
    case "remove-link":
      return { action: "unlink" };
    case "repair-route":
      return { action: "repair" };
    default:
      return null;
  }
}

function sameIntent(
  left: PersonalRemoteAdministrationOperation["intent"],
  right: PersonalRemoteAdministrationIntent,
): boolean {
  if (left.action !== right.action) return false;
  if (left.action !== "configure") return true;
  return right.action === "configure" && left.mode === right.mode;
}

/**
 * The Host's latest change, when it failed. It stands until the Host replaces
 * it, even when the mode already matches: turning on commits the route before
 * the Account publishes it, and turning off commits Off before cleaning up, so
 * either can fail after the mode changed.
 */
function standingFailure(
  status: PersonalRemoteAdministrationStatus,
): PersonalRemoteAdministrationOperation | null {
  return status.operation?.state === "failed" ? status.operation : null;
}

/**
 * The Host's failed change a screen shows, with the goal its Try again runs. A failure Try
 * again could do nothing about (what it tried is true anyway, or an earlier release left one
 * that can't be tried again) is not shown: the screen says what is true now instead.
 */
function standingGoal(facts: RemoteAccessFacts): {
  readonly goal: RemoteAccessGoal;
  readonly operation: PersonalRemoteAdministrationOperation;
} | null {
  const operation = facts.status ? standingFailure(facts.status) : null;
  const goal = operation ? intentGoal(operation.intent) : null;
  if (!operation || !goal) return null;
  // Which steps remain never depends on the port, only whether a step can run.
  return nextRemoteAccessStep(goal, facts, {}).kind === "done" ? null : { goal, operation };
}

/** What `goal` needs next, from live state; `done` once nothing is left for this device. */
export function nextRemoteAccessStep(
  goal: RemoteAccessGoal,
  facts: RemoteAccessFacts,
  port: Pick<RemoteAccessPort, "repair" | "signIn">,
):
  | { readonly kind: "done" }
  | { readonly kind: "checking" }
  | { readonly kind: "blocked"; readonly message: string }
  | { readonly kind: "sign-in" | "link" | "resume" | "repair" }
  | { readonly kind: "request"; readonly intent: PersonalRemoteAdministrationIntent } {
  const { status } = facts;
  if (!status)
    return facts.statusUnreadable
      ? { kind: "blocked", message: unreadableSentence }
      : { kind: "checking" };
  const link = remoteAccessLink(facts);
  const name = computerName(facts);
  // Any change the Host already holds is carried by the Host, whoever asked
  // for it: an equivalent one is this goal in progress, and anything else
  // must finish (or be turned off) first.
  if (outstanding(status.operation) && goal !== "turn-off") return { kind: "done" };
  const intent = goalIntent(goal);
  // Trying a failed change again keeps its identity, so a retried key reset
  // or Connect setup is the same change to the Account, not a second one.
  // It still has work left even when the mode already matches.
  const failed = standingFailure(status);
  // Only the very change this goal names is tried again; another device's
  // failure is never replayed in its place.
  const retry = failed !== null && intent !== null && sameIntent(failed.intent, intent);
  if (
    goal === "repair-route" &&
    !retry &&
    (status.access.mode !== "connect" || remoteRoute(status, facts.now).kind === "live")
  )
    return { kind: "done" };
  if (goal === "repair-link") {
    if (link !== "needs-repair") return { kind: "done" };
    return port.repair ? { kind: "repair" } : { kind: "blocked", message: repairSentence(name) };
  }
  if (goal === "turn-on") {
    if (status.access.mode === "connect" && !retry) return { kind: "done" };
    if (status.accountIssuer === null)
      return { kind: "blocked", message: connectUnavailableSentence };
    if (link === "linked-elsewhere") return { kind: "blocked", message: elsewhereSentence(name) };
    if (link === "needs-repair") return { kind: "blocked", message: repairSentence(name) };
    if (link === "unlinking") return { kind: "done" };
    if (link === "activating") return { kind: "resume" };
    if (link === "unlinked")
      return facts.signedIn === false && port.signIn ? { kind: "sign-in" } : { kind: "link" };
  }
  if (goal === "turn-off") {
    if (outstanding(status.operation)) {
      const pending = status.operation.intent;
      if (pending.action === "configure" && pending.mode === "off") return { kind: "done" };
    } else if (status.access.mode === "off" && !retry) return { kind: "done" };
  }
  if (
    goal === "remove-link" &&
    !retry &&
    status.access.accountLink === null &&
    link !== "linked-elsewhere"
  )
    return { kind: "done" };
  if (retry) return { kind: "request", intent: { action: "recover", operationId: failed.id } };
  return intent ? { kind: "request", intent } : { kind: "done" };
}

function computerName(facts: Pick<RemoteAccessFacts, "computerName">): string {
  return facts.computerName?.trim() || "this computer";
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const unreadableSentence = "Couldn’t check this right now. Try again in a moment.";
const connectUnavailableSentence =
  "Opening Opensteer from anywhere isn’t available in this version.";
const elsewhereSentence = (name: string) =>
  `${capitalized(name)} is signed in to a different Opensteer account. Sign it out of that account to use it with yours.`;
const repairSentence = (name: string) =>
  `Opensteer on ${name} needs repair before your other devices can reach it.`;

function stepFailureSentence(step: RemoteAccessRunStep, name: string): string {
  switch (step) {
    case "sign-in":
      return "Signing in didn’t finish. Try again.";
    case "link":
    case "resume":
      return `Couldn’t add ${name} to your account. Try again.`;
    case "repair":
      return `Couldn’t repair Opensteer on ${name}. Try again.`;
    default:
      return somethingWentWrong;
  }
}

/** The sentence a failure shows: the Host's or the port's own words, never a raw fault. */
export function remoteAccessFailureMessage(error: unknown): string {
  if (error instanceof RemoteAccessPortError) return error.message;
  return homeFailureText(error, somethingWentWrong);
}

/** A port failure whose message is already written for a person. */
export class RemoteAccessPortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteAccessPortError";
  }
}

function view(
  state: RemoteAccessState,
  tone: RemoteAccessView["tone"],
  title: string,
  sentence: string,
  options: Partial<Pick<RemoteAccessView, "address" | "advanced" | "on" | "primary">> = {},
): RemoteAccessView {
  return {
    address: options.address ?? null,
    advanced: options.advanced ?? [],
    on: options.on ?? false,
    primary: options.primary ?? null,
    state,
    sentence,
    title,
    tone,
  };
}

/**
 * The one status, sentence and action every surface shows. Signed in is the only state a
 * person manages: a signed-in Opensteer is kept reachable by the computer it runs on (the Mac
 * app's main-computer reconciler, or a Cloud Computer's Home), so anything short of reachable
 * while signed in reads "Connecting…" with nothing to press, and signed out offers Sign in.
 */
export function remoteAccessView(
  facts: RemoteAccessFacts,
  run: RemoteAccessRunState = idle,
): RemoteAccessView {
  const { status } = facts;
  const name = computerName(facts);
  const Name = capitalized(name);
  if (!status)
    return facts.statusUnreadable
      ? view("unreadable", "attention", "Can’t check", unreadableSentence)
      : view("loading", "neutral", "Checking…", `Checking whether your devices can reach ${name}.`);
  const { access } = status;
  const on = access.mode !== "off";
  const address = access.route?.document.route.origin ?? null;
  const link = remoteAccessLink(facts);
  const operation = status.operation;
  const connecting = (sentence: string): RemoteAccessView =>
    view("connecting", "busy", "Connecting…", sentence, { on });

  const busy = (goal: RemoteAccessGoal, detail: string | null): RemoteAccessView => {
    switch (goal) {
      case "turn-off":
        return view(
          "turning-off",
          "busy",
          "Disconnecting…",
          `${Name} will stop being reachable from your other devices.`,
          { on },
        );
      case "reset-key":
        return view(
          "resetting-key",
          "busy",
          "Resetting…",
          detail ?? "Resetting the connection key…",
          {
            address,
            on,
          },
        );
      case "remove-link":
        return view(
          "removing-link",
          "busy",
          "Signing out…",
          `Signing ${name} out of your Opensteer account…`,
          { on },
        );
      default:
        return run.kind === "running" && run.step === "sign-in"
          ? connecting("Finish signing in in your browser.")
          : connecting(reachingSentence(name));
    }
  };

  if (outstanding(operation)) {
    if (!status.executorConnected)
      return view("waiting-for-app", "busy", "Waiting", `Open Opensteer on ${name} to finish.`, {
        on,
      });
    return busy(intentGoal(operation.intent) ?? "turn-on", null);
  }
  if (run.kind === "running" && run.step !== "checking") return busy(run.goal, null);

  const settled = (
    state: RemoteAccessState,
    tone: RemoteAccessView["tone"],
    title: string,
    sentence: string,
    options: Parameters<typeof view>[4] = {},
  ) => view(state, tone, title, sentence, { address, on, ...options });

  const failure = (goal: RemoteAccessGoal, message: string): RemoteAccessView => {
    if (goal === "turn-on" || goal === "repair-route")
      return settled(
        on ? "change-failed" : "turn-on-failed",
        "attention",
        "Couldn’t connect",
        message,
        {
          primary: tryAgain,
        },
      );
    const title =
      goal === "turn-off"
        ? "Couldn’t disconnect"
        : goal === "reset-key"
          ? "Couldn’t reset"
          : goal === "remove-link"
            ? "Couldn’t sign out"
            : "Couldn’t repair";
    return settled("change-failed", "attention", title, message, { primary: tryAgain });
  };
  const standing = standingGoal(facts);
  const failed =
    run.kind === "failed"
      ? run
      : standing && {
          goal: standing.goal,
          message: standing.operation.detail ?? somethingWentWrong,
        };
  // Only Remove or Repair can fix these, so they outrank a change they blocked.
  const linkFirst =
    !on &&
    (link === "linked-elsewhere" || link === "needs-repair") &&
    failed?.goal !== "remove-link" &&
    failed?.goal !== "repair-link";
  if (failed && !linkFirst) return failure(failed.goal, failed.message);

  // On: Connected only once the Host says the route is up. Until then it is connecting by
  // itself, unless this computer knows it is offline, or the Host says it stalled.
  const route = remoteRoute(status, facts.now);
  if (access.mode === "connect" && route.kind !== "live") {
    if (facts.online === false)
      return settled("offline", "attention", "Offline", offlineSentence(name));
    if (route.kind === "connecting" && route.stalled)
      return settled("connect-stalled", "attention", "Couldn’t connect", stalledSentence(name), {
        primary: tryAgain,
      });
    return connecting(reachingSentence(name));
  }
  if (access.mode === "connect")
    return settled(
      "on-connect",
      "on",
      "Connected",
      `Your phone and signed-in computers can open ${name} from anywhere.`,
      {
        advanced: [
          action(
            "reset-key",
            "Reset connection key",
            remoteAccessDisconnectWarning,
            "Only if you think it leaked. Your devices reconnect on their own.",
          ),
        ],
      },
    );
  if (link === "linked-elsewhere")
    return settled("linked-elsewhere", "attention", "Another account", elsewhereSentence(name), {
      primary: action("remove-link", "Sign out of that account", remoteAccessDisconnectWarning),
    });
  if (link === "needs-repair")
    return settled("link-needs-repair", "attention", "Needs repair", repairSentence(name), {
      primary: action("repair-link", "Repair"),
    });
  if (status.accountIssuer === null)
    return settled("connect-unavailable", "neutral", "Off", connectUnavailableSentence);
  // Signed in counts only from the computer's own app (where `link` is known): another device
  // being signed in says nothing about the computer Opensteer runs on.
  const signedInThere = facts.link !== null && facts.signedIn === true;
  if (link === "unlinked" && !signedInThere)
    return settled(
      "off-signed-out",
      "neutral",
      "Signed out",
      `Sign in to reach ${name} from your other devices.`,
      { primary: signIn },
    );
  // Signed in and not reachable yet: the computer it runs on is connecting it by itself, unless
  // its own app knows it has no internet, or it has been trying for a while. A line that never
  // resolves is never shown: it says what is true and offers Try again, which names the cause.
  if (signedInThere && facts.online === false)
    return settled("offline", "attention", "Offline", offlineSentence(name));
  if (signedInThere && facts.connectingStalled)
    return settled("connect-stalled", "attention", "Couldn’t connect", stalledSentence(name), {
      primary: tryAgain,
    });
  return connecting(reachingSentence(name));
}

const offlineSentence = (name: string) =>
  `${capitalized(name)} isn’t connected to the internet. Your other devices can reach it once it’s back online.`;
const stalledSentence = (name: string) =>
  `Your other devices can’t reach ${name} yet. Try again to see why.`;

const reachingSentence = (name: string) =>
  `Your other devices will be able to reach ${name} in a moment.`;

/** The goal a view action starts, given the state it was offered in. */
export function remoteAccessActionGoal(
  id: RemoteAccessActionId,
  facts: RemoteAccessFacts,
  run: RemoteAccessRunState,
): RemoteAccessGoal | null {
  switch (id) {
    case "sign-in":
      return "turn-on";
    case "reset-key":
      return "reset-key";
    case "remove-link":
      return "remove-link";
    case "repair-link":
      return "repair-link";
    case "try-again": {
      // Try again does what the screen it was pressed on is about: the failure it shows, or
      // for a connection that stalled, the step that is missing. That step's refusal, if any,
      // is what the screen says next.
      if (run.kind === "failed") return run.goal;
      const standing = standingGoal(facts);
      if (standing) return standing.goal;
      const { state } = remoteAccessView(facts, run);
      if (state !== "connect-stalled") return null;
      return facts.status?.access.mode === "connect" ? "repair-route" : "turn-on";
    }
  }
}

/** How long a step may take to show up in the state this runner reads. */
const settleMilliseconds = 2 * 60_000;

/**
 * Runs one goal's missing steps. The run checks for abort before every step
 * and after every await, so stopping (or starting another goal) ends the steps
 * not yet sent; a change the Host already accepted is the Host's to finish and
 * is never presented as cancelled.
 */
export class RemoteAccessRunner {
  #port: RemoteAccessPort;
  readonly #request: (
    intent: PersonalRemoteAdministrationIntent,
  ) => Promise<PersonalRemoteAdministrationOperation>;
  readonly #settleMilliseconds: number;
  readonly #listeners = new Set<() => void>();
  readonly #waiters = new Set<() => void>();
  #facts: RemoteAccessFacts;
  #state: RemoteAccessRunState = idle;
  #run: AbortController | null = null;
  /** A request the Host has not answered yet; it may still be admitted. */
  #admitting: Promise<void> | null = null;
  /**
   * A request whose answer never arrived, with the operation the status showed
   * before it: the Host may hold it though the status doesn't show it yet.
   */
  #unanswered: { readonly before: string | null } | null = null;
  /**
   * A change the Host admitted that the observed status does not show yet,
   * with the operation the status showed before it.
   */
  #unseen: {
    readonly before: string | null;
    readonly operation: PersonalRemoteAdministrationOperation;
  } | null = null;

  constructor(options: {
    readonly facts: RemoteAccessFacts;
    readonly port: RemoteAccessPort;
    readonly request: (
      intent: PersonalRemoteAdministrationIntent,
    ) => Promise<PersonalRemoteAdministrationOperation>;
    readonly settleMilliseconds?: number;
  }) {
    this.#facts = options.facts;
    this.#port = options.port;
    this.#request = options.request;
    this.#settleMilliseconds = options.settleMilliseconds ?? settleMilliseconds;
  }

  getSnapshot = (): RemoteAccessRunState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Feeds live state (and the current port); waiting steps re-check on every call. */
  update(facts: RemoteAccessFacts, port: RemoteAccessPort = this.#port): void {
    this.#facts = facts;
    this.#port = port;
    if (this.#unseen && operationId(facts) !== this.#unseen.before) this.#unseen = null;
    if (this.#unanswered && operationId(facts) !== this.#unanswered.before) this.#unanswered = null;
    // A failure stops standing once what it tried is true anyway.
    if (
      this.#state.kind === "failed" &&
      nextRemoteAccessStep(this.#state.goal, this.#current(), this.#port).kind === "done"
    )
      this.#set(idle);
    for (const waiter of this.#waiters) waiter();
  }

  start(goal: RemoteAccessGoal): void {
    this.#run?.abort();
    const controller = new AbortController();
    this.#run = controller;
    void this.#execute(goal, controller.signal);
  }

  /** Ends the steps not yet sent. */
  stop(): void {
    this.#run?.abort();
    this.#run = null;
    this.#set(idle);
  }

  /** The observed facts, plus a change the Host admitted that they don't show yet. */
  #current(): RemoteAccessFacts {
    const unseen = this.#unseen;
    const status = this.#facts.status;
    if (!unseen || !status) return this.#facts;
    return { ...this.#facts, status: { ...status, operation: unseen.operation } };
  }

  async #execute(goal: RemoteAccessGoal, signal: AbortSignal): Promise<void> {
    const tried = new Set<RemoteAccessRunStep>();
    let step: RemoteAccessRunStep = "checking";
    try {
      // A request still waiting on the Host may yet be admitted: decide only
      // once it is answered, so Cancel turns off what it actually started.
      if (this.#admitting) {
        step = "request";
        this.#set({ kind: "running", goal, step });
        await abortable(this.#admitting, signal);
      }
      for (;;) {
        signal.throwIfAborted();
        let next = nextRemoteAccessStep(goal, this.#current(), this.#port);
        // Off is the only way to know a change the Host may hold is not left running.
        if (
          next.kind === "done" &&
          goal === "turn-off" &&
          this.#unanswered &&
          !tried.has("request")
        )
          next = {
            kind: "request",
            intent: { action: "configure", mode: "off", privateOrigin: null },
          };
        if (next.kind === "done") break;
        if (next.kind === "blocked") throw new RemoteAccessPortError(next.message);
        step = next.kind;
        this.#set({ kind: "running", goal, step });
        if (next.kind === "checking") {
          await this.#until(
            () => this.#facts.status !== null || this.#facts.statusUnreadable,
            signal,
          );
          continue;
        }
        // A step that is still missing after it ran will not appear by
        // running it again; the person is told instead of looping.
        if (tried.has(next.kind))
          throw new RemoteAccessPortError(
            stepFailureSentence(next.kind, computerName(this.#facts)),
          );
        tried.add(next.kind);
        if (next.kind === "request") {
          const { intent } = next;
          try {
            await this.#send(intent);
          } catch (error) {
            // The failure it would try again was replaced. Once the status shows
            // what replaced it, this run ends: the person sees that instead.
            if (
              intent.action !== "recover" ||
              !(error instanceof HostClientRequestError) ||
              error.reason !== personalRemoteAdministrationChangedReason
            )
              throw error;
            signal.throwIfAborted();
            await this.#until(() => operationId(this.#facts) !== intent.operationId, signal);
            break;
          }
          signal.throwIfAborted();
          // Busy until the Host's own state shows the change, so the view
          // never flashes back to what it was before.
          await this.#until(
            () =>
              this.#unseen === null ||
              nextRemoteAccessStep(goal, this.#facts, this.#port).kind === "done",
            signal,
          ).catch(() => signal.throwIfAborted());
          break;
        }
        if (next.kind === "sign-in") {
          await this.#port.signIn?.(signal);
          signal.throwIfAborted();
          await this.#until(
            () => this.#facts.signedIn !== false || remoteAccessLink(this.#facts) === "linked",
            signal,
          );
        } else if (next.kind === "repair") {
          await this.#port.repair?.(signal);
          signal.throwIfAborted();
          await this.#until(() => remoteAccessLink(this.#facts) !== "needs-repair", signal);
        } else {
          const from = remoteAccessLink(this.#facts);
          await this.#port.link({ activating: next.kind === "resume", signal });
          signal.throwIfAborted();
          await this.#until(() => remoteAccessLink(this.#facts) !== from, signal);
        }
      }
      signal.throwIfAborted();
      this.#set(idle);
    } catch (error) {
      if (signal.aborted) return;
      this.#set({
        kind: "failed",
        goal,
        message:
          step === "request" || error instanceof RemoteAccessPortError
            ? remoteAccessFailureMessage(error)
            : stepFailureSentence(step, computerName(this.#facts)),
      });
    } finally {
      if (this.#run?.signal === signal) this.#run = null;
    }
  }

  /**
   * Sends a change and remembers what the Host admitted until the observed
   * status moves past it, whether or not the run that sent it is still going.
   */
  #send(intent: PersonalRemoteAdministrationIntent): Promise<void> {
    const before = operationId(this.#facts);
    const sent = this.#request(intent).then(
      (operation) => {
        // The Host admits nothing beside a pending change but Off, which replaces it.
        this.#unanswered = null;
        if (operationId(this.#facts) === before) this.#unseen = { before, operation };
      },
      (error: unknown) => {
        if (!isHostRefusal(error)) this.#unanswered = { before };
        throw error;
      },
    );
    const admitting = sent.then(
      () => undefined,
      () => undefined,
    );
    this.#admitting = admitting;
    void admitting.then(() => {
      if (this.#admitting === admitting) this.#admitting = null;
    });
    return sent;
  }

  #until(ready: () => boolean, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (ready()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        this.#waiters.delete(check);
        settle();
      };
      const check = () => {
        if (ready()) finish(resolve);
      };
      const aborted = () => finish(() => reject(signal.reason));
      const timer = setTimeout(
        () => finish(() => reject(new Error("The step never showed up in the computer's state."))),
        this.#settleMilliseconds,
      );
      signal.addEventListener("abort", aborted, { once: true });
      this.#waiters.add(check);
    });
  }

  #set(state: RemoteAccessRunState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

function operationId(facts: RemoteAccessFacts): string | null {
  return facts.status?.operation?.id ?? null;
}

function abortable(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    void promise.then(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    });
  });
}
