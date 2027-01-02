import {
  cloudComputerDeleteConfirmation,
  giftFileDeadline,
  type CloudComputerListResponse,
  type CloudComputerPreparationStep,
  type CloudComputerReasonCode,
  type CloudComputerView,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import type {
  DesktopCloudComputerActInput,
  DesktopCloudComputerActResult,
  DesktopCloudComputerFailure,
  DesktopCloudComputerReadResult,
} from "@opensteer/protocol/desktop";
import {
  cloudComputerFailure,
  type CloudComputerAccount,
} from "../connections/account-cloud-computers.js";
import {
  cloudComputerLapseSentence,
  cloudComputerPriceLine,
  cloudComputerReasonSentence,
  cloudComputerStepLabel,
  cloudComputerSuspendWarning,
  cloudWords,
  localTrafficReset,
  personalLinuxStatus,
} from "./cloud-computer-copy.js";

export type CloudComputerPlan = CloudComputerListResponse["plan"];
export type CloudComputerTone = "neutral" | "good" | "attention" | "bad";

/** The plan as a person reads it: its price in its own currency, with its interval. */
export interface CloudComputerPlanView {
  readonly personalLinux?: true;
  /** What is sold now gets a browser. */
  readonly browser?: true;
  readonly name: string;
  readonly price: string;
  /** "$20.00 a month", or the price alone when the plan has no interval. */
  readonly line: string;
}

export function cloudComputerPlanView(
  plan: CloudComputerPlan,
  locale?: string,
): CloudComputerPlanView {
  return {
    name: plan.name,
    ...cloudComputerPriceLine(plan, locale),
    ...(plan.personalLinux ? { personalLinux: true } : {}),
    ...(plan.browser ? { browser: true } : {}),
  };
}

/** One preparation step the Account reports, in its words and state. */
export interface CloudComputerStepView {
  readonly id: CloudComputerPreparationStep["id"];
  readonly label: string;
  readonly state: CloudComputerPreparationStep["state"];
}

export interface CloudComputerStatusView {
  readonly label: string;
  readonly tone: CloudComputerTone;
  /** Why the computer needs attention, or what the owner must do next. */
  readonly reason: string | null;
}

export interface CloudComputerBrowserIpView {
  readonly label: string;
  readonly detail: string;
  readonly tone: CloudComputerTone;
}

/** One Cloud Computer as its status page shows it. */
export interface CloudComputerDetail {
  readonly given?: true;
  readonly silent?: true;
  readonly personalLinux?: true;
  /** It gets no browser, so it has no browser profiles either. */
  readonly noBrowser?: true;
  readonly canResubscribe?: true;
  readonly workspace?: LinuxWorkspace;
  readonly id: CloudComputerView["id"];
  readonly status: CloudComputerStatusView;
  /** The Account's code for `status.reason`, so a screen can word a reason its own way. */
  readonly reasonCode: CloudComputerReasonCode | null;
  /** Its https address, once it is ready. */
  readonly address: string | null;
  /** The address without its scheme, for a row. */
  readonly host: string | null;
  readonly browserIp: CloudComputerBrowserIpView | null;
  /** The Home this computer is, once the Account has pinned its identity; how it is opened. */
  readonly deploymentId: string | null;
  /** Existing Home where the owner must approve the move. */
  readonly transferFrom?: string;
  /** Where it runs and when it renews: each only when known. */
  readonly region: string | null;
  readonly renews: string | null;
  readonly renewalNotice?: string;
  /** When its billing lapsed: the day it is deleted, with all on it, unless billing recovers. */
  readonly lapse: string | null;
  /** Off because Opensteer moved to another computer: kept until that day, in case it returns. */
  readonly left?: true;
  /** That day alone, for a screen that says it without the billing. */
  readonly lapseDeletesOn: string | null;
  /** The Account's setup steps while preparing; null when it reports none. */
  readonly steps: readonly CloudComputerStepView[] | null;
  readonly canSuspend: boolean;
  /** What suspending ends, for its confirmation. */
  readonly suspendWarning: string;
  readonly canResume: boolean;
  /** False while a deletion waits on the payment provider: only that state shows. */
  readonly canDelete: boolean;
}

export type CloudComputerScreen =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly failure: DesktopCloudComputerFailure }
  /**
   * None yet: what it is and, while checkout sells one, its price (`plan`, from the
   * Account's offer; null when nothing is for sale). `waiting` once checkout was opened here.
   */
  | {
      readonly kind: "offer";
      readonly plan: CloudComputerPlanView | null;
      readonly waiting: boolean;
      readonly deleted: boolean;
      readonly deletedGiven?: true;
    }
  | {
      readonly kind: "preparing";
      readonly computer: CloudComputerDetail;
      readonly plan: CloudComputerPlanView;
    }
  | {
      /** Ready, suspended or needing attention: its status page. */
      readonly kind: "computer";
      readonly computer: CloudComputerDetail;
      readonly plan: CloudComputerPlanView;
    };

function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
}

function workspaceDetail(workspace: LinuxWorkspace, locale?: string): LinuxWorkspace {
  const { trafficNotice, trafficToday } = workspace;
  if (!trafficNotice || !trafficToday?.until) return workspace;
  return {
    ...workspace,
    trafficNotice: localTrafficReset(trafficNotice, locale, trafficToday.until),
  };
}

export function cloudComputerDetail(view: CloudComputerView, locale?: string): CloudComputerDetail {
  const explained = view.status === "suspended" || view.status === "needs_attention";
  const reason = explained
    ? (cloudComputerReasonSentence(view.reasonCode) ?? localTrafficReset(view.reason, locale))
    : null;
  const status: CloudComputerStatusView =
    view.status === "ready"
      ? view.silent
        ? {
            label: cloudWords("cloud.status.not-responding"),
            tone: "attention",
            reason: cloudWords("cloud.reason.not-responding"),
          }
        : view.personalLinux
          ? personalLinuxStatus(view.workspace)
          : { label: cloudWords("cloud.status.running"), tone: "good", reason: null }
      : view.status === "waiting-for-opensteer"
        ? {
            label: "Waiting for Opensteer",
            tone: "neutral",
            reason: cloudWords("cloud.move.waiting"),
          }
        : view.status === "preparing"
          ? { label: cloudWords("cloud.status.preparing"), tone: "neutral", reason: null }
          : view.status === "suspended"
            ? { label: cloudWords("cloud.status.suspended"), tone: "neutral", reason }
            : view.status === "needs_attention"
              ? { label: cloudWords("cloud.status.attention"), tone: "attention", reason }
              : { label: "Deleted", tone: "neutral", reason: null };
  const deletionPending =
    view.status === "needs_attention" && view.reasonCode === "cloud-computer-deletion-pending";
  const notHosted = view.ownBrowser || view.noBrowser;
  const browserIp: CloudComputerBrowserIpView | null = notHosted
    ? null
    : view.egress === "assigned"
      ? {
          label: cloudWords("cloud.ip.assigned"),
          detail: cloudWords("cloud.ip.assignedDetail"),
          tone: "good",
        }
      : view.egress === "pending"
        ? {
            label: cloudWords("cloud.ip.pending"),
            detail: cloudWords("cloud.ip.pendingDetail"),
            tone: "neutral",
          }
        : {
            label: cloudWords("cloud.ip.paused"),
            detail: cloudWords("cloud.ip.pausedDetail"),
            tone: "bad",
          };
  const address = view.status === "ready" ? view.address : null;
  const deadline = (iso: string) => (view.given ? giftFileDeadline(iso, locale) : day(iso, locale));
  return {
    id: view.id,
    ...(view.given ? { given: true as const } : {}),
    ...(view.status === "ready" && view.silent ? { silent: true as const } : {}),
    ...(view.personalLinux ? { personalLinux: true } : {}),
    ...(view.noBrowser ? { noBrowser: true as const } : {}),
    ...(view.canResubscribe ? { canResubscribe: true } : {}),
    ...(view.status === "ready" && view.workspace
      ? { workspace: workspaceDetail(view.workspace, locale) }
      : {}),
    status,
    reasonCode: explained ? (view.reasonCode ?? null) : null,
    address,
    host: address === null ? null : hostOf(address),
    browserIp,
    deploymentId: view.deploymentId ?? null,
    ...(view.status === "waiting-for-opensteer" ? { transferFrom: view.adoptsDeploymentId } : {}),
    region: view.region?.label ?? null,
    ...(view.renewalFailed
      ? {
          renewalNotice: view.billingGraceUntil
            ? `Renewal failed. Payment due by ${new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(view.billingGraceUntil))} at ${view.billingGraceUntil.slice(11, 16)} UTC.`
            : view.canResubscribe
              ? "Renewal failed. Your computer is paused and charges have stopped."
              : "Renewal failed. Check your subscription.",
        }
      : {}),
    renews: view.renewsAt ? cloudWords("cloud.renews", { date: day(view.renewsAt, locale) }) : null,
    lapse: cloudComputerLapseSentence(view, deadline),
    ...(view.left ? { left: true } : {}),
    lapseDeletesOn: view.lapseDeletesAt ? deadline(view.lapseDeletesAt) : null,
    steps:
      view.status === "preparing" && view.steps && view.steps.length > 0
        ? view.steps.map((step) => ({
            id: step.id,
            label: cloudComputerStepLabel(step.id),
            state: step.state,
          }))
        : null,
    canSuspend: !deletionPending && (view.status === "ready" || view.status === "needs_attention"),
    suspendWarning: cloudComputerSuspendWarning(view),
    // Its person brings back a given one that Opensteer left, and only the operator one that ended.
    canResume:
      view.status === "suspended" &&
      !view.canResubscribe &&
      (view.canReturn === true || !(view.given && view.lapseDeletesAt)),
    canDelete: !deletionPending,
  };
}

function day(iso: string, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(iso));
}

/** The person's one Cloud Computer: the newest that isn't deleted. */
export function currentCloudComputer(
  computers: readonly CloudComputerView[],
): CloudComputerView | null {
  return computers.find((computer) => computer.status !== "deleted") ?? null;
}

export function cloudComputerScreen(input: {
  readonly read: CloudComputerReadState;
  readonly checkoutOpened: boolean;
  readonly deleted: boolean | "given";
  readonly locale?: string;
}): CloudComputerScreen {
  const { read } = input;
  if (read.kind === "loading") return { kind: "loading" };
  if (read.kind === "failed") return { kind: "failed", failure: read.failure };
  const plan = cloudComputerPlanView(read.data.plan, input.locale);
  const current = currentCloudComputer(read.data.computers);
  if (current === null)
    return {
      kind: "offer",
      // A price for buying comes only from what checkout sells now.
      plan: read.data.offer ? cloudComputerPlanView(read.data.offer, input.locale) : null,
      waiting: input.checkoutOpened,
      deleted: Boolean(input.deleted),
      ...(input.deleted === "given" ? { deletedGiven: true as const } : {}),
    };
  const computer = cloudComputerDetail(current, input.locale);
  if (current.status === "preparing") return { kind: "preparing", computer, plan };
  return { kind: "computer", computer, plan };
}

/**
 * Where checkout and billing happen: the Opensteer website, where the Account is
 * signed in. The Account takes checkout only from its own website session, never
 * from an app's token, so an app opens these pages in the system browser.
 */
export function cloudComputerWebsite(
  portalOrigin: string,
  page: "checkout" | "billing" | "home" | "account",
): string {
  const path =
    page === "account"
      ? "/account"
      : page === "checkout"
        ? "/cloud-computer/checkout"
        : page === "billing"
          ? "/cloud-computer/billing"
          : "/cloud-computer";
  return new URL(path, portalOrigin).toString();
}

/** The typed word that confirms a delete, and what the Account takes for it. */
export function cloudComputerDeleteInput(
  id: CloudComputerView["id"],
  typed: string,
): DesktopCloudComputerActInput | null {
  return typed.trim().toLowerCase() === cloudWords("cloud.delete.word")
    ? { action: "delete", id, confirmation: cloudComputerDeleteConfirmation(id) }
    : null;
}

/** Which kind of Home this is, for where a Cloud Computer is offered. */
export type CloudComputerHomeKind = "mac" | "server" | "cloud";

export function cloudComputerHomeKind(input: {
  readonly exposure: "loopback" | "networked" | undefined;
  readonly publicOrigin: string | undefined;
  /** Addresses of the person's ready Cloud Computers, when known. */
  readonly cloudAddresses: readonly string[];
}): CloudComputerHomeKind {
  if (input.exposure !== "networked") return "mac";
  const origin = input.publicOrigin ? safeOrigin(input.publicOrigin) : null;
  return origin !== null && input.cloudAddresses.some((address) => safeOrigin(address) === origin)
    ? "cloud"
    : "server";
}
function safeOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** The "Not now" on the asleep suggestion: it comes back after two weeks, no sooner. */
export const cloudSuggestionQuietMs = 14 * 24 * 60 * 60_000;
export function cloudSuggestionAllowed(dismissedAt: number | null, now: number): boolean {
  return dismissedAt === null || now - dismissedAt >= cloudSuggestionQuietMs;
}

/* ------------------------------------------------------------------------- *
 * The store: one read, re-read while something is under way.
 * ------------------------------------------------------------------------- */

export type CloudComputerReadState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly data: CloudComputerListResponse;
    }
  | { readonly kind: "failed"; readonly failure: DesktopCloudComputerFailure };

/**
 * Whether the Account already lists an Opensteer that is none of its Cloud Computers: a
 * checkout would then be refused (`account-opensteer-exists`), so the offer says why instead
 * of selling one. Reads only what the app already holds: the Account's directory and the
 * Account's own Cloud Computer views.
 */
export function accountOpensteerElsewhere(
  listed: readonly { readonly id: string; readonly source: string }[],
  views: { readonly computers: readonly CloudComputerView[] } | null,
): boolean {
  const cloudHomes = new Set<string>();
  for (const view of views?.computers ?? [])
    if (view.deploymentId) cloudHomes.add(view.deploymentId);
  return listed.some(
    (deployment) => deployment.source === "account" && !cloudHomes.has(deployment.id),
  );
}

export interface CloudComputerSnapshot {
  readonly screen: CloudComputerScreen;
  /** The action under way, if one is. */
  readonly pending: DesktopCloudComputerActInput["action"] | null;
  /** The Account's answer to the last action, in its own words. */
  readonly actionFailure: string | null;
  /**
   * Checkout was opened from this app and is still being followed: until the person turns
   * back, or the watch ends after `cloudCheckoutWatchMs`. The one fact every screen that waits
   * on checkout reads.
   */
  readonly checkoutFollowed: boolean;
  /** The Account's views, for saying which kind of Home a Deployment is; null until read. */
  readonly views: { readonly computers: readonly CloudComputerView[] } | null;
}

export type CloudComputerSchedule = (run: () => void, ms: number) => () => void;
const defaultSchedule: CloudComputerSchedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/** How often the status is read again while it is preparing or checkout is open. */
export const cloudComputerPollMs = 5_000;
/** Checkout left open longer than this stops being watched; returning reads again. */
export const cloudCheckoutWatchMs = 30 * 60_000;

type ListListener = (
  computers: readonly CloudComputerView[],
  startedAfterSubscribe: boolean,
) => void;

export class CloudComputerClient {
  readonly #account: CloudComputerAccount;
  readonly #current: () => boolean;
  readonly #schedule: CloudComputerSchedule;
  readonly #now: () => number;
  readonly #locale: string | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #listListeners = new Map<ListListener, number>();
  #read: CloudComputerReadState = { kind: "loading" };
  #checkoutOpenedAt: number | null = null;
  #checkoutAttempt = 0;
  #transferWatch: { id: string; until: number } | null = null;
  #deleted: boolean | "given" = false;
  #pending: CloudComputerSnapshot["pending"] = null;
  #actionFailure: string | null = null;
  #snapshot: CloudComputerSnapshot;
  #cancelPoll: (() => void) | null = null;
  #generation = 0;
  #reading: number | null = null;
  #checkedAt: number | null = null;
  #starts = 0;

  constructor(options: {
    readonly account: CloudComputerAccount;
    /** A native confirmation or browser handoff may outlive the signed-in person. */
    readonly current?: () => boolean;
    readonly schedule?: CloudComputerSchedule;
    readonly now?: () => number;
    readonly locale?: string;
  }) {
    this.#account = options.account;
    this.#current = options.current ?? (() => true);
    this.#schedule = options.schedule ?? defaultSchedule;
    this.#now = options.now ?? Date.now;
    this.#locale = options.locale;
    this.#snapshot = this.#compute();
  }

  getSnapshot = (): CloudComputerSnapshot => this.#snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Only successful reads. A read already in flight can finish after a listener joins. */
  subscribeToLists(listener: ListListener): () => void {
    this.#listListeners.set(listener, this.#generation);
    return () => {
      this.#listListeners.delete(listener);
    };
  }

  /** Reads while observed; the last observer leaving stops any re-reading. */
  start(): () => void {
    if (this.#starts++ === 0) void this.refresh();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.#starts === 0) {
        this.#cancelPoll?.();
        this.#cancelPoll = null;
        this.#generation++;
      }
    };
  }

  /** A settings page can join an existing observer long after it read the Account.
   * Never supersede a slower read or a mutation from a periodic status check. */
  checkSettings = (): void => {
    if (this.#reading === this.#generation || this.#pending !== null) return;
    const age = this.#checkedAt === null ? Infinity : this.#now() - this.#checkedAt;
    if (age < 0 || age >= cloudComputerPollMs) void this.refresh();
  };

  /** Reads the Account again: on return to the app, after checkout, or on Try again. */
  refresh = async (): Promise<void> => {
    if (!this.#current()) return;
    const generation = ++this.#generation;
    this.#cancelPoll?.();
    this.#cancelPoll = null;
    this.#reading = generation;
    this.#checkedAt = this.#now();
    let result: DesktopCloudComputerReadResult;
    try {
      result = await this.#account.read();
    } catch (error) {
      // A native bridge can close before returning its usual typed result.
      result = { ok: false, failure: cloudComputerFailure(error) };
    }
    if (generation !== this.#generation || !this.#current()) return;
    this.#reading = null;
    this.#read = result.ok
      ? { kind: "ready", data: result.data }
      : { kind: "failed", failure: result.failure };
    // The watch is over: checkout is no longer followed, and nothing waits on it.
    if (this.#checkoutOpenedAt !== null && !this.#following()) this.#checkoutOpenedAt = null;
    this.#changed();
    if (result.ok) {
      for (const [listener, since] of this.#listListeners)
        listener(result.data.computers, generation > since);
    }
    const delay = this.#starts > 0 ? this.#pollDelay() : null;
    if (delay !== null) this.#cancelPoll = this.#schedule(() => void this.refresh(), delay);
  };

  /** A browser handoff can finish after the person chose a different computer. */
  openCheckout = async (open: () => Promise<unknown>): Promise<void> => {
    if (!this.#current()) return;
    const attempt = ++this.#checkoutAttempt;
    try {
      await open();
    } catch (error) {
      if (attempt === this.#checkoutAttempt && this.#current()) throw error;
      return;
    }
    if (attempt === this.#checkoutAttempt) this.checkoutOpened();
  };

  /** Checkout opened in the browser: watch for the computer it creates. */
  checkoutOpened = (): void => {
    if (!this.#current()) return;
    this.#checkoutOpenedAt = this.#now();
    this.#deleted = false;
    this.#changed();
    void this.refresh();
  };

  /** The person turned back from checkout: stop following it and stop reading for it. */
  stopFollowingCheckout = (): void => {
    this.#checkoutAttempt++;
    if (this.#checkoutOpenedAt === null) return;
    this.#checkoutOpenedAt = null;
    this.#generation++;
    this.#cancelPoll?.();
    this.#cancelPoll = null;
    this.#changed();
  };

  act = async (input: DesktopCloudComputerActInput): Promise<boolean> => {
    if (this.#pending !== null || !this.#current()) return false;
    const given =
      input.action === "delete" &&
      this.#read.kind === "ready" &&
      this.#read.data.computers.some((computer) => computer.id === input.id && computer.given);
    this.#pending = input.action;
    this.#actionFailure = null;
    this.#changed();
    let result: DesktopCloudComputerActResult;
    try {
      result = await this.#account.act(input);
    } catch (error) {
      result = { ok: false, failure: cloudComputerFailure(error) };
    }
    if (!this.#current()) return false;
    this.#pending = null;
    if (!result.ok) {
      this.#actionFailure = localTrafficReset(result.failure.message, this.#locale);
      this.#changed();
      return false;
    }
    if (this.#read.kind === "ready") {
      const computers = this.#read.data.computers.map((computer) =>
        computer.id === result.data.id ? result.data : computer,
      );
      this.#read = { ...this.#read, data: { ...this.#read.data, computers } };
    }
    if (input.action === "delete") this.#deleted = given || result.data.given ? "given" : true;
    this.#changed();
    void this.refresh();
    return true;
  };

  dismissFailure = (): void => {
    this.#actionFailure = null;
    this.#changed();
  };

  #pollDelay(): number | null {
    // One lost status read must not end the checkout watch. Only re-read the Account,
    // within the same watch and only on a connection failure. Never repeat checkout.
    if (
      this.#read.kind === "failed" &&
      this.#read.failure.kind === "unreachable" &&
      this.#following()
    )
      return cloudComputerPollMs;
    if (this.#read.kind !== "ready") return null;
    const current = currentCloudComputer(this.#read.data.computers);
    // The owner may start the move from another device, or leave it waiting indefinitely.
    // A manual check after the watch ends must not start a fresh watch for the same move.
    if (current?.status === "waiting-for-opensteer") {
      const now = this.#now();
      if (this.#transferWatch?.id !== current.id)
        this.#transferWatch = { id: current.id, until: now + 5 * 60_000 };
      return now < this.#transferWatch.until ? 30_000 : null;
    }
    this.#transferWatch = null;
    if (current?.status === "preparing") return cloudComputerPollMs;
    // It may only be restarting: it is back as soon as it is heard again.
    if (current?.status === "ready" && current.silent) return 30_000;
    // Only a visible settings page follows Linux. A desktop window may
    // observe this store for days just to tell a Cloud Home from a Mac.
    return current === null && this.#following() ? cloudComputerPollMs : null;
  }

  #following(): boolean {
    return (
      this.#checkoutOpenedAt !== null && this.#now() - this.#checkoutOpenedAt < cloudCheckoutWatchMs
    );
  }

  #compute(): CloudComputerSnapshot {
    return {
      screen: cloudComputerScreen({
        read: this.#read,
        checkoutOpened: this.#following(),
        deleted: this.#deleted,
        ...(this.#locale === undefined ? {} : { locale: this.#locale }),
      }),
      pending: this.#pending,
      actionFailure: this.#actionFailure,
      checkoutFollowed: this.#following(),
      views: this.#read.kind === "ready" ? { computers: this.#read.data.computers } : null,
    };
  }

  #changed(): void {
    this.#snapshot = this.#compute();
    this.#listeners.forEach((listener) => listener());
  }
}
