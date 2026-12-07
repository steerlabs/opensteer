import {
  OpensteerError,
  type DeploymentId,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { RequestStore } from "@opensteer/database";
import type {
  BrowserSurfaceId,
  PasswordSignInAvailability,
  SavedLoginResult,
  SavedLoginUnavailableReason,
  UseCardResult,
} from "@opensteer/protocol";
import type { PersonalHostAccessRouteEnvelope } from "@opensteer/deployment-authority";
import type { BrowserService, BrowserSignInTarget } from "./browser-service.js";
import type { PasswordSignInService, SessionSignInScope } from "./password-sign-in-service.js";
import {
  PasswordsOffers,
  passwordsOfferKey,
  type PasswordsOffer,
  type PasswordsOfferOutcome,
} from "./passwords-offers.js";
import { admitSignIn, parseSignInSite, signInSiteRefusal } from "./sign-in-admission.js";

interface AgentCall {
  readonly ownerId: UserId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly deploymentId: DeploymentId;
  readonly callId: string;
  readonly reason: string;
  readonly site: string;
  /** Set by this service from the Run's lineage; callers never supply it. */
  readonly scope?: string;
}

export type SavedLoginInput = AgentCall & {
  /** Omitted for a genuine Mac or phone app. */
  readonly tabId?: BrowserSurfaceId;
  /** Whether the calling Runner can fill a released login into a browser field. */
  readonly loginFill: boolean;
};

export type CardUseInput = AgentCall & { readonly tabId: BrowserSurfaceId };

type Passwords = Pick<
  PasswordSignInService,
  "join" | "probe" | "probeCard" | "replayResult" | "request" | "requestCard"
> &
  Partial<Pick<PasswordSignInService, "requestForSession" | "replaySessionResult">>;

/**
 * Agents' way into Opensteer Passwords: saved logins and cards, each released
 * through the person's approval into one target. It also watches sign-ins that
 * found Passwords lacking, and tells the agent once the person fixes that.
 */
export class SavedLoginService {
  readonly #passwords: Passwords;
  readonly #browser: Pick<BrowserService, "signInTarget">;
  readonly #requests: Pick<RequestStore, "findByCallIdentity" | "hasPendingDurableRequest">;
  readonly #refusesSite: (site: string) => Promise<boolean>;
  readonly #onLoginSaved: (offer: PasswordsOffer) => Promise<void>;
  readonly #stoppedByPerson: (threadId: ThreadId) => Promise<boolean>;
  readonly #lineageScope: (ownerId: UserId, runId: RunId) => Promise<string | undefined>;
  readonly #appVault: (ownerId: UserId) => Promise<RunnerId | null>;
  readonly #now: () => number;
  readonly #offers: PasswordsOffers;
  readonly #calls = new Map<string, number[]>();
  readonly #turns = new Map<string, Promise<unknown>>();
  readonly #signIns = new Map<string, Promise<void>>();

  constructor(options: {
    readonly passwords: Passwords;
    readonly browser: Pick<BrowserService, "signInTarget">;
    readonly requests: Pick<RequestStore, "findByCallIdentity" | "hasPendingDurableRequest">;
    readonly canonicalOrigin: string;
    /** A networked Home's app host suffix: the sites of its apps are refused as its own. */
    readonly appHostSuffix?: string | undefined;
    readonly currentRoute: () => Promise<PersonalHostAccessRouteEnvelope | null>;
    /** Tells a Thread the login its agent was missing now exists. */
    readonly onLoginSaved: (offer: PasswordsOffer) => Promise<void>;
    /** Whether the person stopped the Thread's newest Run themselves. */
    readonly stoppedByPerson: (threadId: ThreadId) => Promise<boolean>;
    /**
     * The scope a fill for this Run must not leave: for a connected agent's lineage, its
     * connection, grant revision and execution; undefined for the person's own work.
     */
    readonly lineageScope?: (ownerId: UserId, runId: RunId) => Promise<string | undefined>;
    /**
     * The Mac whose vault serves a genuine Mac or phone app (no browser tab): the Home's own
     * computer, or null when that computer is not a Mac with Passwords.
     */
    readonly appVault: (ownerId: UserId) => Promise<RunnerId | null>;
    readonly onError?: (error: unknown) => void;
    readonly now?: () => number;
  }) {
    this.#passwords = options.passwords;
    this.#browser = options.browser;
    this.#requests = options.requests;
    this.#refusesSite = signInSiteRefusal(options);
    this.#onLoginSaved = options.onLoginSaved;
    this.#stoppedByPerson = options.stoppedByPerson;
    this.#lineageScope = options.lineageScope ?? (async () => undefined);
    this.#appVault = options.appVault;
    this.#now = options.now ?? Date.now;
    this.#offers = new PasswordsOffers({
      now: this.#now,
      onError: options.onError ?? (() => {}),
      probe: (offer) => this.#passwords.probe(offer.ownerId, offer.vaultRunnerId, offer.site),
      wake: (offer) => this.#wake(offer),
    });
  }

  async useSessionCredential(input: {
    readonly credential: "login" | "card";
    readonly scope: SessionSignInScope;
    readonly target: BrowserSignInTarget;
    readonly reason: string;
    readonly site: string;
    readonly ownerId: UserId;
    readonly taskId: ThreadId;
  }) {
    const site = parseSignInSite(input.site);
    const target = input.target;
    if (await this.#refusesSite(site)) return unavailable(site, "not-allowed");
    const vaultRunnerId = browserVault(target, input.credential);
    if (!vaultRunnerId) return unavailable(site, "no-passwords-in-this-browser");
    if (!this.#passwords.requestForSession) return unavailable(site, "unsupported");
    if (!(await input.scope.authorized(input.scope.tabGeneration)))
      return unavailable(site, "stopped");
    // Before the person answers, a connected agent sees the same whether or not this Mac has a
    // login or card for the site: with none, the person is not asked something that cannot
    // succeed, and the call waits as an unanswered approval does until its deadline ends it.
    if (input.credential === "card") {
      const available = await this.#passwords.probeCard(input.ownerId, vaultRunnerId);
      if (available === "no-card") return asIfUnanswered(input.scope.signal);
      if (available !== "has-card")
        return { status: "unavailable" as const, site, reason: available };
    } else {
      const available = await this.#passwords.probe(input.ownerId, vaultRunnerId, site);
      if (available === "no-login") return asIfUnanswered(input.scope.signal);
      if (available !== "has-login") return unavailable(site, availabilityReason(available));
    }
    return this.#passwords.requestForSession({
      ...(input.credential === "card" ? { credential: "card" as const } : {}),
      vaultRunnerId,
      site,
      ownerId: input.ownerId,
      reason: input.reason,
      deploymentId: target.deploymentId,
      threadId: input.taskId,
      callId: input.scope.operationId,
      scope: input.scope.operationId,
      direct: input.scope,
      sessionId: target.sessionId,
      surfaceId: target.tabId,
      admitStart: () => this.#admit(input.scope.sessionId, target.sessionId, site),
    });
  }

  replaySessionCredential(operationId: string) {
    return this.#passwords.replaySessionResult?.(operationId);
  }

  async useSavedLogin(unscoped: SavedLoginInput): Promise<SavedLoginResult> {
    const scope = await this.#lineageScope(unscoped.ownerId, unscoped.runId);
    const input = { ...unscoped, ...(scope ? { scope } : {}) };
    const site = parseSignInSite(input.site);
    if (await this.#refusesSite(site)) return unavailable(site, "not-allowed");
    const target =
      input.tabId === undefined
        ? null
        : await this.#browser.signInTarget({
            agentBindingId: `run:${input.runId}`,
            ownerId: input.ownerId,
            tabId: input.tabId,
          });
    if (input.tabId !== undefined && !target?.live) return unavailable(site, "session-closed");
    const vaultRunnerId =
      target === null ? await this.#appVault(input.ownerId) : browserVault(target, "login");
    // Sign-ins and their offers are one Mac's vault's: another Mac's never waits on or wakes them.
    const key = offerKey(input.threadId, vaultRunnerId, site);
    const result = (this.#turns.get(key) ?? Promise.resolve()).then(async () => {
      const result = await this.#signIn({ ...input, site }, target, vaultRunnerId);
      if (vaultRunnerId)
        this.#offers.note(
          {
            ownerId: input.ownerId,
            runId: input.runId,
            tabId: input.tabId ?? null,
            site,
            threadId: input.threadId,
            vaultRunnerId,
          },
          result,
        );
      return result;
    });
    const settled = Promise.allSettled([this.#signIns.get(key), result]).then(() => undefined);
    this.#signIns.set(key, settled);
    void settled.then(() => {
      if (this.#signIns.get(key) === settled) this.#signIns.delete(key);
    });
    return result;
  }

  async useCard(unscoped: CardUseInput): Promise<UseCardResult> {
    const scope = await this.#lineageScope(unscoped.ownerId, unscoped.runId);
    const input = { ...unscoped, ...(scope ? { scope } : {}) };
    const site = parseSignInSite(input.site);
    const unavailable = (reason: Extract<UseCardResult, { status: "unavailable" }>["reason"]) => ({
      status: "unavailable" as const,
      site,
      reason,
    });
    if (await this.#refusesSite(site)) return unavailable("not-allowed");
    const check = (sessionId?: BrowserSignInTarget["sessionId"]) =>
      this.#browser.signInTarget({
        agentBindingId: `run:${input.runId}`,
        ownerId: input.ownerId,
        tabId: input.tabId,
        ...(sessionId ? { sessionId } : {}),
      });
    const target = await check();
    if (!target?.live) return unavailable("session-closed");
    const vaultRunnerId = browserVault(target, "card");
    if (!vaultRunnerId) return unavailable("no-passwords-in-this-browser");
    const frozenInput = {
      ...input,
      sessionId: target.sessionId,
      surfaceId: target.tabId,
      vaultRunnerId,
    };
    const availability = await this.#passwords.probeCard(input.ownerId, vaultRunnerId);
    const current = await check(target.sessionId);
    if (
      !current?.live ||
      current.sessionId !== target.sessionId ||
      current.tabId !== target.tabId ||
      current.computer?.runnerId !== vaultRunnerId
    )
      return unavailable("session-closed");
    switch (availability) {
      case "has-card":
        break;
      case "unsupported":
      case "runtime-outdated":
        return unavailable(availability);
      case "no-card":
        return unavailable("no-saved-card");
      case "off":
        return unavailable("passwords-off");
      case "not-set-up":
        return unavailable("passwords-not-set-up");
      default:
        return unavailable("passwords-not-responding");
    }
    if (!current.cardFill) return unavailable("no-passwords-in-this-browser");
    const result = await this.#passwords.requestCard({
      ...frozenInput,
      site,
      admitStart: () => this.#admit(input.runId, input.deploymentId, site),
    });
    const after = await check(target.sessionId);
    if (
      !after?.live ||
      after.sessionId !== target.sessionId ||
      after.tabId !== target.tabId ||
      !after.cardFill ||
      after.computer?.runnerId !== vaultRunnerId
    )
      return unavailable("session-closed");
    return result;
  }

  /** One pass over the sign-ins waiting on Passwords; a timer runs it while any wait. */
  sweepOffers(): Promise<void> {
    return this.#offers.sweep();
  }

  /** A removed Mac's vault answers nothing more: the sign-ins waiting on it end with it. */
  forgetVault(runnerId: RunnerId): void {
    this.#offers.forgetVault(runnerId);
  }

  close(): void {
    this.#offers.close();
  }

  async #signIn(
    input: SavedLoginInput & { readonly site: string },
    target: BrowserSignInTarget | null,
    vaultRunnerId: RunnerId | null,
  ): Promise<SavedLoginResult> {
    const { site } = input;
    const sessionId = target?.sessionId ?? null;
    const check = async () => {
      if (target === null) return;
      const current = await this.#browser.signInTarget({
        ownerId: input.ownerId,
        agentBindingId: `run:${input.runId}`,
        sessionId: target.sessionId,
        ...(input.tabId ? { tabId: input.tabId } : {}),
      });
      if (!current?.live)
        throw new OpensteerError({
          code: "conflict",
          message: "This sign-in tab has closed or changed browser. Select its tab again.",
        });
    };
    await check();
    const call = vaultRunnerId
      ? {
          ...input,
          vaultRunnerId,
          arrivedAt: Date.now(),
          ...(target ? { sessionId: target.sessionId, surfaceId: target.tabId } : {}),
        }
      : null;
    const fillsHere = sessionId === null || (input.loginFill && !!target?.live);
    const joined = call && fillsHere ? this.#passwords.join(call) : null;
    if (joined) return joined;
    const prior = await this.#requests.findByCallIdentity({
      callId: input.callId,
      originatingRunId: input.runId,
    });
    if (prior) {
      if (
        prior.payload.kind !== "browser.password-sign-in" ||
        prior.payload.scope !== "personal" ||
        prior.payload.site !== site
      )
        throw new OpensteerError({
          code: "conflict",
          message: "This call already asked for a different site.",
        });
      return this.#passwords.replayResult(prior, input.deploymentId, input.scope);
    }
    if (sessionId !== null) {
      if (!target?.live) return unavailable(site, "session-closed");
      if (!call) return unavailable(site, "no-passwords-in-this-browser");
      if (!input.loginFill) return unavailable(site, "runtime-outdated");
    }
    if (!call) return unavailable(site, "unsupported");
    const availability = await this.#passwords.probe(input.ownerId, call.vaultRunnerId, site);
    await check();
    if (availability !== "has-login") return unavailable(site, availabilityReason(availability));
    return this.#passwords.request({
      ...call,
      admitStart: () => this.#admit(input.runId, sessionId ?? input.deploymentId, site),
    });
  }

  /** Wakes the agent an offer belongs to, unless the person stopped it or its Run still waits on them. */
  #wake(offer: PasswordsOffer): Promise<PasswordsOfferOutcome> {
    const key = passwordsOfferKey(offer);
    const signIns = this.#signIns.get(key);
    return this.#inTurn(key, async () => {
      await signIns;
      if (!this.#offers.isCurrent(offer)) return "ended";
      if (await this.#stoppedByPerson(offer.threadId)) return "ended";
      // The Run's outcomes arrive together: a newer Run now would release them early.
      if (
        await this.#requests.hasPendingDurableRequest({ except: [], originatingRunId: offer.runId })
      )
        return "held";
      await this.#onLoginSaved(offer);
      return "ended";
    });
  }

  /** In-memory, so a restart forgets it; the admission ledger still bounds each Run. */
  #admit(runId: string, target: string, site: string): boolean {
    return admitSignIn(this.#calls, this.#now(), { runId, target, site });
  }

  /** Runs `operation` after every earlier operation with the same key settles. */
  #inTurn<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#turns.get(key) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.#turns.set(key, settled);
    void settled.then(() => {
      if (this.#turns.get(key) === settled) this.#turns.delete(key);
    });
    return result;
  }
}

/** The Mac whose vault fills this browser, or null when it is not on a Mac with Passwords. */
function browserVault(target: BrowserSignInTarget, credential: "login" | "card"): RunnerId | null {
  const fills = credential === "card" ? target.cardFill === true : target.signIn;
  return fills && target.computer ? target.computer.runnerId : null;
}

/** Ends exactly as a sign-in left unanswered does: when the operation's own signal aborts. */
async function asIfUnanswered(signal: AbortSignal): Promise<never> {
  signal.throwIfAborted();
  await new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  return signal.throwIfAborted() as never;
}

function offerKey(threadId: ThreadId, vaultRunnerId: RunnerId | null, site: string): string {
  return vaultRunnerId
    ? passwordsOfferKey({ threadId, vaultRunnerId, site })
    : `${threadId}\0\0${site}`;
}

function unavailable(site: string, reason: SavedLoginUnavailableReason): SavedLoginResult {
  return { status: "unavailable", site, reason };
}

function availabilityReason(
  availability: Exclude<PasswordSignInAvailability, "has-login">,
): SavedLoginUnavailableReason {
  switch (availability) {
    case "no-login":
      return "no-saved-login";
    case "off":
      return "passwords-off";
    case "not-set-up":
      return "passwords-not-set-up";
    case "unavailable":
      return "unsupported";
  }
}
