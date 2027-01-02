import { mustAgree, registerCloudComputerPortal } from "../cloud-computers/portal-routes.js";
import { BrowserTermsSchema } from "../cloud-computers/browser-only.js";
import {
  browserSignupBody,
  browserSignupBusyBody,
  browserSignupPath,
  browserSignupPrivacyPath,
} from "./browser-signup.js";
import { browserOrderRefusals, browserPlansBody } from "./browser-plans.js";
import { MinuteCounters } from "../cloud-computers/routes.js";
import { requestSourceAddress } from "../server/request-source-address.js";
import { registerBrowserStopPortal } from "../cloud-computers/browser-stop-portal.js";
import {
  cloudComputerAgreePortalPath,
  cloudComputerBillingPortalPath,
  cloudComputerCheckoutPortalPath,
  cloudComputerPortalPath,
  cloudComputerReason,
  cloudComputerSetupBody,
  setupProgress,
} from "../cloud-computers/portal-pages.js";
import type { CloudComputerStore } from "../cloud-computers/store.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createPublicHttpsFetch } from "@opensteer/access/host";
import {
  AccountDeploymentSchema,
  accountUnderstands,
  cloudComputerPriceLine,
  cloudWords,
  companySignInHint,
  IssuePersonalHostAccountLinkChallengeRequestSchema,
  CompletePersonalHostAccountLinkRequestSchema,
  ControlPlaneAccountIdSchema,
  destinationReady,
  IssueAccountHostSessionGrantResponseSchema,
  openableOpensteers,
  opensteerDestination,
  PersonalHostAccessRouteEnvelopeSchema,
  type AccountDeployment,
  type CloudComputerView,
  type ControlPlaneAccountId,
  type Opensteer,
} from "@opensteer/control-plane-protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DeploymentIdSchema, opensteerMobileClient } from "@opensteer/core";
import { sessionExchangePath } from "@opensteer/protocol";
import type { BrowserPageFonts } from "@opensteer/shared/browserPage";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import type { AccountDeletionService } from "../account/account-deletion.js";
import {
  controlPlaneAuthPath,
  isRecentAccountAuthentication,
  type ControlPlaneAuth,
} from "../auth/auth.js";
import {
  appendSetCookie,
  crossSiteFormReferrerPolicy,
  expiredCookie,
  parseForm,
  readCookie,
  requireExactOrigin,
  serializeCookie,
} from "./browser-http.js";
import { ControlPlaneError } from "../server/errors.js";
import type { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import {
  accountBody,
  accountDeletedBody,
  browserPagePolicyWithScript,
  cantOpenBody,
  chooseBody,
  deleteAccountBody,
  differentAccountBody,
  firstTaskKey,
  installBody,
  openingBody,
  openPhoneBody,
  personalLinkBody,
  portalRestartBody,
  sendBrowserPage,
  signingOutBody,
  startingBody,
  startingWindowMs,
  statePath,
  welcomeBody,
  whereBody,
  type SignedInAccount,
} from "./pages.js";
import { type PortalSession, type PortalSessionStore } from "./portal-sessions.js";
import type { ControlPlaneStore } from "../database/store.js";
import { browserPlatform, isHandheld } from "./platform.js";

/** First-party public client the portal uses against the Account host. */
export const portalOAuthClientId = "opensteer-portal";
/** Exactly what the portal reads and writes on the Account's behalf. */
export const portalOAuthScopes = ["openid", "deployments:read", "deployments:write"] as const;
export const portalSignInPath = "/auth/sign-in";
export const portalCallbackPath = "/auth/callback";
export const portalSignOutPath = "/auth/sign-out";
export const portalAccountPath = "/account";
export const portalDeleteAccountPath = "/account/delete";
export const portalInstallPath = "/install";
export const portalPersonalConnectPath = (deploymentId: string) =>
  `/deployments/${encodeURIComponent(deploymentId)}/connect`;
const portalFlowLifetimeMilliseconds = 10 * 60 * 1_000;
// Leave room for the session and other headers even when tabs abandon long return paths.
const portalFlowCookieBudget = 6 * 1_024;
const portalFlowState = /^[A-Za-z0-9_-]{43}$/u; // 32 random bytes in base64url
const renewalDay = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  timeZone: "UTC",
});
const maximumReturnPathLength = 512;
const silentSignInErrors = new Set([
  "login_required",
  "consent_required",
  "interaction_required",
  "account_selection_required",
]);

const SignInQuerySchema = z.strictObject({
  /**
   * Continue with Apple or Google: that provider's own sign-in comes next, never a page of
   * choices. A company's asks for the work email first.
   */
  provider: z.enum(["apple", "google", companySignInHint]).optional(),
  reauthenticate: z.literal("1").optional(),
  silent: z.literal("1").optional(),
  return: z.string().max(maximumReturnPathLength).optional(),
});
const BrowserSignupFormSchema = z.union([
  z.strictObject({ action: z.enum(["join", "leave"]), account: ControlPlaneAccountIdSchema }),
  z.strictObject({
    action: z.literal("signup"),
    account: ControlPlaneAccountIdSchema,
    adult: z.literal("yes"),
    usResident: z.literal("yes"),
    agree: z.literal("yes"),
    terms: BrowserTermsSchema,
  }),
]);
const BrowserOrderFormSchema = z.union([
  z.strictObject({ action: z.literal("cancel"), account: ControlPlaneAccountIdSchema }),
  z.strictObject({
    action: z.literal("buy"),
    account: ControlPlaneAccountIdSchema,
    adult: z.literal("yes"),
    usResident: z.literal("yes"),
    agree: z.literal("yes"),
    terms: BrowserTermsSchema,
    /** The plan and the price that the person saw. */
    plan: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}:\d{1,9}$/u)
      .transform((plan) => {
        const [id = "", amount] = plan.split(":");
        return { plan: id, amountMinor: Number(amount) };
      }),
  }),
]);
const CallbackQuerySchema = z.object({
  code: z.string().min(1).max(2_048).optional(),
  error: z.string().max(256).optional(),
  iss: z.string().max(2_048).optional(),
  state: z.string().max(2_048).optional(),
});
const FlowSchema = z.strictObject({
  /** Set when proving it's you: signing in as anyone else must change nothing. */
  expectedAccountId: ControlPlaneAccountIdSchema.optional(),
  expiresAt: z.number().int().positive(),
  returnPath: z.string().max(maximumReturnPathLength).optional(),
  state: z.string().min(16).max(256),
  verifier: z.string().min(43).max(128),
});
const TokenResponseSchema = z.object({ id_token: z.string().min(1) }).passthrough();
const StateQuerySchema = z.object({ deploymentId: DeploymentIdSchema.optional() });
const PersonalConnectParamsSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
});

type PortalFlow = z.infer<typeof FlowSchema>;

/** How long a Cloud Computer has to say that it is up, and how long that answer holds. */
const askHomeMs = 2_000;
const retryHomeMs = 2_000;
const askAgainMs = 3_000;

interface PortalDependencies {
  readonly accountDeletion: AccountDeletionService;
  readonly auth: ControlPlaneAuth;
  /** True when the Account offers Sign in with Apple. */
  readonly appleSignIn?: boolean;
  readonly googleSignIn?: boolean;
  readonly companySignIn?: boolean;
  readonly appReviewSignIn?: boolean;
  /** Present when this Account offers Cloud Computers. */
  readonly cloudComputers?: CloudComputerStore;
  readonly browserAppName?: string | undefined;
  /** Asks a Cloud Computer's address whether it answers; replaceable for tests. */
  readonly fetchHome?: typeof fetch;
  readonly websiteOrigin?: URL;
  /** Where the computer app downloads from; without it no page offers a download. */
  readonly desktopDownloadUrl?: string;
  readonly iosAppUrl?: string;
  readonly androidAppUrl?: string;
  /** The app's typefaces, when this process serves them. */
  readonly fonts?: BrowserPageFonts;
  /**
   * The account an Opensteer's own address (its Connect route) belongs to, when it is one; a
   * page there may sign that account out of this browser.
   */
  readonly routeOwner?: (origin: string) => Promise<ControlPlaneAccountId | null>;
  readonly portalOrigin: URL;
  readonly portalSessions: PortalSessionStore;
  readonly personalRemoteAccount?: PersonalRemoteAccountService;
  readonly publicOrigin: URL;
  readonly store: ControlPlaneStore;
}

export interface PortalRouter {
  /** Canonical origin of the portal vhost, and the only allowed form origin. */
  readonly origin: URL;
  /** True when this request arrived on the configured portal host. */
  ownsRequest(request: FastifyRequest): boolean;
  /** Registers the portal-only routes; `GET /` is dispatched by the server. */
  register(app: FastifyInstance): void;
  home(request: FastifyRequest, reply: FastifyReply): Promise<string | FastifyReply>;
}

/**
 * The web portal. It is a browser client of the Account authorization
 * server rather than a second authority: the authorization dance proves which
 * Account is at the keyboard, the resulting tokens are discarded inside the
 * callback, and every later read goes straight to the control-plane database
 * with the Account identity that callback established.
 *
 * `GET /` takes a signed-in person straight to their one Opensteer, or says why it can't open
 * and what fixes it; with none yet it asks where their agents should run. `destination.ts`
 * decides which; the account page lives at `/account`.
 */
export function createPortalRouter(dependencies: PortalDependencies): PortalRouter {
  const origin = dependencies.portalOrigin;
  const { auth, fonts, portalSessions, publicOrigin, store } = dependencies;
  const secure = origin.protocol === "https:";
  const sessionCookieName = secure ? "__Host-opensteer.portal" : "opensteer.portal";
  const legacyFlowCookie = secure ? "__Host-opensteer.portal-flow" : "opensteer.portal-flow";
  const flowPrefix = `${legacyFlowCookie}.`;
  const callbackUri = portalCallbackUri(origin);

  const sessionCookie = (token: string, expiresAt: Date) =>
    serializeCookie(sessionCookieName, token, {
      maxAgeSeconds: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1_000)),
      secure,
    });
  const clearSessionCookie = () => expiredCookie(sessionCookieName, { secure });

  // Tabs share the browser's cookies. Each sign-in must survive another tab starting or
  // finishing its own, even when both starts saw exactly the same incoming cookies.
  function startFlow(request: FastifyRequest, reply: FastifyReply, flow: PortalFlow): void {
    const value = Buffer.from(JSON.stringify(flow)).toString("base64url");
    const cookie = serializeCookie(flowPrefix + flow.state, value, {
      maxAgeSeconds: Math.floor(portalFlowLifetimeMilliseconds / 1_000),
      secure,
    });
    // Browsers normally send same-path cookies oldest first. Keep the newest that fit.
    let bytes = cookie.length;
    for (const entry of (request.headers.cookie ?? "").split(";").reverse()) {
      const separator = entry.indexOf("=");
      if (separator === -1) continue;
      const name = entry.slice(0, separator).trim();
      if (!name.startsWith(flowPrefix) || !portalFlowState.test(name.slice(flowPrefix.length)))
        continue;
      bytes += entry.length + 1;
      if (bytes > portalFlowCookieBudget)
        void reply.header("set-cookie", expiredCookie(name, { secure }));
    }
    void reply.header("set-cookie", cookie);
  }

  async function readSession(
    request: FastifyRequest,
    reply: FastifyReply,
    recordedOnly = false,
  ): Promise<PortalSession | undefined> {
    const token = readCookie(request, sessionCookieName);
    if (!token) return undefined;
    const session = await portalSessions.read(token, undefined, recordedOnly);
    if (!session) {
      appendSetCookie(reply, clearSessionCookie());
      return undefined;
    }
    appendSetCookie(reply, sessionCookie(token, session.expiresAt));
    return session;
  }

  const signedIn = (session: PortalSession): SignedInAccount => ({
    email: session.email,
    signOutAction: portalSignOutPath,
  });
  const cloudHref = dependencies.cloudComputers ? cloudComputerPortalPath : null;
  /** What this person can buy a Cloud Computer for now; null while they can't. */
  const cloudOffer = async (accountId: ControlPlaneAccountId) =>
    (await dependencies.cloudComputers?.offerFor(accountId).catch(() => null)) ?? null;

  /** Whether a text comes before this person's Cloud Computer, being made or ready. */
  const beforeStart = async (accountId: ControlPlaneAccountId) =>
    dependencies.cloudComputers !== undefined &&
    (await mustAgree(dependencies.cloudComputers, accountId));

  /** The account's Opensteers that can be opened, and where `/` goes from them. */
  async function destinationFor(accountId: ControlPlaneAccountId) {
    const [deployments, computers] = await Promise.all([
      store.listDeployments(accountId),
      // Only to tell a Cloud Computer from a computer, and to follow one being set up: when
      // this read fails, every Opensteer is told by what its own record says.
      dependencies.cloudComputers?.listForAccount(accountId).catch(() => null) ??
        ([] as readonly CloudComputerView[]),
    ]);
    const opensteers = openableOpensteers(deployments, computers);
    return { computers, opensteers, destination: opensteerDestination(opensteers, computers) };
  }

  /** The Cloud Computer that runs, or is about to run, this Opensteer. */
  const cloudOf = (computers: readonly CloudComputerView[] | null, deploymentId: string) =>
    computers?.find(
      (computer) => computer.status !== "deleted" && computer.deploymentId === deploymentId,
    );

  /**
   * When this person started it, while that can still be why it doesn't answer. One being set up
   * for the first time has a page of its own until it is ready.
   */
  async function startOf(accountId: ControlPlaneAccountId, computer: CloudComputerView) {
    const { deletion, id, status } = computer;
    if (deletion || (status !== "ready" && status !== "preparing")) return null;
    const at = await dependencies.cloudComputers?.startRequestedAt(
      accountId,
      id,
      status === "ready",
    );
    return at && Date.now() - at.getTime() < startingWindowMs ? at : null;
  }

  const fetchHome =
    dependencies.fetchHome ??
    createPublicHttpsFetch({ maxResponseBytes: 1_024, timeoutMs: askHomeMs });
  const asked = new Map<
    string,
    { readonly at: number | null; readonly answer: Promise<boolean> }
  >();

  /**
   * Whether a browser sent to this Opensteer now would find it. Connect can still count a Cloud
   * Computer as there, or count it again, while its address has only a gateway's error to show, so
   * all tabs share one check of the address in the person's own directory before opening.
   */
  async function answers(
    { entry, reach }: Opensteer,
    cloud: CloudComputerView | undefined,
    start: Date | null,
  ): Promise<boolean> {
    if ("cant" in reach) return false;
    const address =
      reach.open === "origin"
        ? reach.origin
        : entry.reachability === "routed" &&
          PersonalHostAccessRouteEnvelopeSchema.safeParse(entry.connectRoute).data?.document.route
            .origin;
    if (!cloud || !address) return true;
    const now = Date.now();
    for (const [key, { at }] of asked) if (at !== null && now - at >= askAgainMs) asked.delete(key);
    const key = [entry.id, address, start?.getTime()].join(" ");
    const known = asked.get(key);
    if (known) return known.answer;
    const ask = () =>
      fetchHome(new URL("/healthz", address), {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(askHomeMs),
      }).then(
        (response) => {
          void response.body?.cancel().catch(() => undefined);
          // A gateway says 5xx for a Home that isn't there. Any other word is not taken for silence.
          return response.status < 500;
        },
        // Not even a gateway answered, so this may be the Account's own trouble. Only somebody who
        // has just pressed waits for it; everybody else is sent there as if nobody had asked.
        () => start === null,
      );
    const answer = ask().then(async (up) => {
      // A gateway can miss a running Home. Someone who just pressed Resume already has a
      // page that keeps asking, so only a returning visitor waits for a second answer here.
      if (up || start !== null) return up;
      await new Promise((resolve) => setTimeout(resolve, retryHomeMs));
      return ask();
    });
    // Count the lifetime of an answer from when it arrives. Even a slow pair of requests
    // belongs to all the tabs that opened while it was pending.
    asked.set(key, { at: null, answer });
    try {
      return await answer;
    } finally {
      asked.set(key, { at: Date.now(), answer });
    }
  }

  function sendStarting(
    reply: FastifyReply,
    session: PortalSession,
    deploymentId: string,
    start: Date,
  ): string {
    const nonce = randomBytes(18).toString("base64url");
    return sendBrowserPage(reply, {
      body: startingBody({
        account: signedIn(session),
        accountHref: portalAccountPath,
        deploymentId,
        elapsedMs: Math.max(0, Date.now() - start.getTime()),
        nonce,
      }),
      fonts,
      policy: browserPagePolicyWithScript(nonce, ["connect-src 'self'"]),
      title: "Your Cloud Computer is starting · Opensteer",
    });
  }

  async function renderDestination(
    request: FastifyRequest,
    reply: FastifyReply,
    session: PortalSession,
  ): Promise<string | FastifyReply> {
    const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
    if (await beforeStart(accountId)) return reply.redirect(cloudComputerAgreePortalPath, 303);
    const { computers, destination } = await destinationFor(accountId);
    const account = signedIn(session);
    switch (destination.kind) {
      case "where":
        return renderWhere(request, reply, session, accountId);
      case "cloud-setup": {
        const { deploymentId } = destination.computer;
        const start = await startOf(accountId, destination.computer);
        if (deploymentId && start) return sendStarting(reply, session, deploymentId, start);
        const nonce = randomBytes(18).toString("base64url");
        return sendBrowserPage(reply, {
          body: cloudComputerSetupBody({
            account: { ...account, accountHref: portalAccountPath },
            computer: destination.computer,
            firstTask: { key: firstTaskKey(session.accountId), nonce, statePath },
          }),
          fonts,
          policy: browserPagePolicyWithScript(nonce, ["connect-src 'self'"]),
          title: "Setting up your Cloud Computer · Opensteer",
        });
      }
      case "cloud-stopped":
        return sendCantOpen(reply, account, {
          cloudOffered: false,
          cloudReason: cloudComputerReason(destination.computer),
          computer: null,
          kind: "cloud",
          reason: "cloud-stopped",
        });
      case "cant-open":
      case "open":
        return openOrSayWhy(reply, session, destination.opensteer, computers);
      case "choose":
        return sendBrowserPage(reply, {
          body: chooseBody({
            account,
            accountHref: portalAccountPath,
            connectPath: portalPersonalConnectPath,
            opensteers: destination.opensteers,
          }),
          fonts,
          title: "Choose which Opensteer to open · Opensteer",
        });
    }
  }

  /**
   * Opens one of the account's Opensteers, or says why it can't, by the shared classifier's word
   * on it: from `/` and from any page that posts to open it again alike.
   */
  async function openOrSayWhy(
    reply: FastifyReply,
    session: PortalSession,
    opensteer: Opensteer,
    computers: readonly CloudComputerView[] | null,
  ): Promise<string | FastifyReply> {
    const { computer, entry, kind } = opensteer;
    const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
    const cloud = cloudOf(computers, entry.id);
    const start = cloud ? await startOf(accountId, cloud) : null;
    const answered = await answers(opensteer, cloud, start);
    if (cloud && start) {
      if (!answered) return sendStarting(reply, session, entry.id, start);
      await dependencies.cloudComputers?.finishStart(accountId, cloud.id, start);
    }
    const reach =
      answered || "cant" in opensteer.reach
        ? opensteer.reach
        : ({ cant: "not-responding" } as const);
    if ("cant" in reach) {
      return sendCantOpen(reply, signedIn(session), {
        ...(reach.cant === "unreachable" || reach.cant === "not-responding"
          ? { retry: { deploymentId: entry.id, nonce: randomBytes(18).toString("base64url") } }
          : {}),
        ...(cloud && (cloud.status === "suspended" || cloud.status === "needs_attention")
          ? { cloudReason: cloudComputerReason(cloud) }
          : {}),
        cloudOffered: reach.cant === "asleep" && (await cloudOffer(accountId)) !== null,
        computer,
        kind,
        reason: reach.cant,
      });
    }
    if (reach.open === "origin") return reply.redirect(reach.origin, 303);
    // The classifier reads only a record this parses.
    return openPersonal(reply, session, AccountDeploymentSchema.parse(entry));
  }

  function sendCantOpen(
    reply: FastifyReply,
    account: SignedInAccount,
    input: Omit<Parameters<typeof cantOpenBody>[0], "account" | "accountHref" | "cloudHref">,
  ): string {
    return sendBrowserPage(reply, {
      body: cantOpenBody({ account, accountHref: portalAccountPath, cloudHref, ...input }),
      ...(input.retry
        ? { policy: browserPagePolicyWithScript(input.retry.nonce, ["connect-src 'self'"]) }
        : {}),
      fonts,
      title: "Opensteer can’t open · Opensteer",
    });
  }

  /** Signed in with no Opensteer yet: where should the agents run? */
  async function renderWhere(
    request: FastifyRequest,
    reply: FastifyReply,
    session: PortalSession,
    accountId: ControlPlaneAccountId,
  ) {
    const offer = await cloudOffer(accountId);
    const nonce = randomBytes(18).toString("base64url");
    return sendBrowserPage(reply, {
      body: whereBody({
        account: signedIn(session),
        checkoutHref: offer ? cloudComputerCheckoutPortalPath : null,
        cloudPrice: offer
          ? {
              price: cloudComputerPriceLine(offer, "en-US").price,
              interval: offer.interval ?? null,
            }
          : null,
        downloadUrl: dependencies.desktopDownloadUrl ?? null,
        nonce,
        platform: browserPlatform(request.headers),
      }),
      fonts,
      policy: browserPagePolicyWithScript(nonce, ["connect-src 'self'"]),
      title: "Where should your agents run? · Opensteer",
    });
  }

  /**
   * Signed out: the welcome. A silent sign-in that found nobody signed in lands here too,
   * because "nobody is signed in" is the ordinary signed-out moment.
   */
  function renderWelcome(request: FastifyRequest, reply: FastifyReply): string {
    const platform = browserPlatform(request.headers);
    const getAppHref = isHandheld(platform)
      ? platform === "android"
        ? dependencies.androidAppUrl
        : dependencies.iosAppUrl
      : dependencies.desktopDownloadUrl;
    return sendBrowserPage(reply, {
      signedOut: true,
      body: welcomeBody({
        appleSignIn: dependencies.appleSignIn === true,
        googleSignIn: dependencies.googleSignIn === true,
        companySignIn: dependencies.companySignIn === true,
        appReviewSignIn: dependencies.appReviewSignIn === true,
        ...(getAppHref ? { getAppHref } : {}),
        signInPath: portalSignInPath,
      }),
      fonts,
      preconnect: publicOrigin.origin,
      title: "Opensteer",
    });
  }

  /** A one-use grant for this account at that computer's route, posted there from this page. */
  async function openPersonal(
    reply: FastifyReply,
    session: PortalSession,
    deployment: AccountDeployment,
  ): Promise<string> {
    // The classifier opens only an Opensteer reached through its route there.
    if (deployment.reachability !== "routed" || !deployment.connectRoute)
      throw new Error("Only an Opensteer reached through its route opens there");
    const service = dependencies.personalRemoteAccount;
    if (!service) {
      throw new ControlPlaneError(
        "unavailable",
        "Opening Opensteer from the website isn’t available right now.",
      );
    }
    const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
    const issued = IssueAccountHostSessionGrantResponseSchema.parse(
      await service.issueSessionGrant(
        accountId,
        deployment.id,
        {
          clientSurface: "browser",
          expectedAuthority: deployment.authorityEnvelope.document,
          expectedRoute: deployment.connectRoute,
          portalOrigin: origin.origin,
          targetKind: "personal-connect",
        },
        session.accountSessionCreatedAt,
        session.accountSessionId,
      ),
    );
    const routeOrigin = deployment.connectRoute.document.route.origin;
    const nonce = randomBytes(18).toString("base64url");
    // Opensteer's address takes the grant only from this site's origin.
    void reply.header("referrer-policy", crossSiteFormReferrerPolicy);
    return sendBrowserPage(reply, {
      body: openingBody({
        action: new URL(sessionExchangePath, routeOrigin).toString(),
        // The grant is good once: opening again from this page asks this site for a new one.
        again: portalPersonalConnectPath(deployment.id),
        grant: issued.grant,
        firstTaskKey: firstTaskKey(session.accountId),
        name: deployment.name,
        nonce,
      }),
      fonts,
      policy: browserPagePolicyWithScript(nonce, [`form-action 'self' ${routeOrigin}`]),
      title: "Opening Opensteer",
    });
  }

  async function renderAccount(reply: FastifyReply, session: PortalSession): Promise<string> {
    const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
    const [{ computers, opensteers }, browser] = await Promise.all([
      destinationFor(accountId),
      dependencies.cloudComputers?.browserOnly.has(accountId) ?? false,
    ]);
    const computer = computers?.find((candidate) => candidate.status !== "deleted");
    const plan = dependencies.cloudComputers?.plan;
    return sendBrowserPage(reply, {
      body: accountBody({
        account: signedIn(session),
        ...(session.signInProvider ? { signInProvider: session.signInProvider } : {}),
        opensteer: opensteers.length > 1 ? "choose" : (opensteers[0] ?? null),
        browser,
        connectPath: portalPersonalConnectPath,
        cloud:
          computer && plan
            ? {
                plan: computer.given
                  ? cloudWords("cloud.given")
                  : cloudComputerPriceLine(plan, "en-US").line,
                renews:
                  !computer.given && computer.renewsAt
                    ? `renews ${renewalDay.format(new Date(computer.renewsAt))}`
                    : null,
                billingHref: computer.given ? null : cloudComputerBillingPortalPath,
                pageHref: cloudComputerPortalPath,
              }
            : null,
        deleteHref: portalDeleteAccountPath,
      }),
      fonts,
      title: "Your Opensteer account",
    });
  }

  async function renderDeleteAccount(
    reply: FastifyReply,
    session: PortalSession,
    again?: "failed" | "signed-in-again",
  ): Promise<string> {
    const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
    const [owned, computers, browser, deletionView] = await Promise.all([
      dependencies.store.ownedDeployments(accountId),
      dependencies.cloudComputers?.listForAccount(accountId) ?? [],
      // `listForAccount` leaves out whoever has a browser and no computer.
      dependencies.cloudComputers?.browserOnly.has(accountId) ?? false,
      dependencies.store.accountDeletionView(accountId),
    ]);
    const live = computers.filter((computer) => computer.status !== "deleted");
    const cloudDeployments = new Set(computers.flatMap(({ deploymentId }) => deploymentId ?? []));
    return sendBrowserPage(reply, {
      body: deleteAccountBody({
        action: portalDeleteAccountPath,
        computers: owned
          .filter(
            (deployment) =>
              deployment.reachability === "routed" && !cloudDeployments.has(deployment.id),
          )
          .map((deployment) => deployment.name),
        confirm: deleteConfirmation(session),
        email: session.email,
        ...(again ? { again } : {}),
        keepHref: portalAccountPath,
        mainComputerCurrent: deletionView.mainComputerCurrent,
        // A Cloud Computer is said for itself, never as a server that stops signing people in.
        servers: owned
          .filter(
            (deployment) =>
              deployment.reachability !== "routed" && !cloudDeployments.has(deployment.id),
          )
          .map((deployment) => deployment.name),
        cloudComputer: live.length > 0,
        given: live.length > 0 && live.every((computer) => computer.given),
        browser,
      }),
      fonts,
      title: "Delete your account · Opensteer",
    });
  }

  function renderRestart(reply: FastifyReply): string {
    return sendBrowserPage(reply.code(400), {
      body: portalRestartBody(portalSignInPath),
      fonts,
      title: "Start sign-in again · Opensteer",
    });
  }

  async function establishSession(
    request: FastifyRequest,
    reply: FastifyReply,
    flow: PortalFlow,
    code: string,
  ): Promise<FastifyReply | string> {
    const identity = await proveAccountIdentity(code, flow.verifier);
    if (flow.expectedAccountId && identity.accountId !== flow.expectedAccountId) {
      return sendBrowserPage(reply.code(409), {
        body: differentAccountBody(flow.returnPath ?? "/"),
        fonts,
        title: "That’s a different account · Opensteer",
      });
    }
    // This browser's earlier sign-in ends in the same transaction as this one begins, and the
    // Account session that proved it. The Opensteer tabs it opened stay open for the same person
    // and close for anyone else.
    const created = await portalSessions.signIn({
      accountId: identity.accountId,
      accountSessionId: identity.accountSessionId,
      replacing: readCookie(request, sessionCookieName),
    });
    appendSetCookie(reply, sessionCookie(created.token, created.expiresAt));
    return reply.redirect(flow.returnPath ?? "/", 303);
  }

  /**
   * Exchanges the authorization code inside this process. The verifier never
   * leaves the server, the tokens never reach the browser, and nothing but the
   * proven Account identity outlives this call.
   *
   * The call is made directly and not as a web request. A web request is counted by the address it
   * comes from, and this one comes from no person's: every sign-in here would share one count. The
   * person was counted by their own address when their browser asked to sign in.
   */
  async function proveAccountIdentity(code: string, verifier: string) {
    const response = await auth.api.oauth2Token({
      asResponse: true,
      body: {
        client_id: portalOAuthClientId,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: callbackUri,
      },
      headers: new Headers(),
    });
    if (!response.ok) {
      throw new ControlPlaneError("unauthorized", "Portal authorization could not be completed");
    }
    const { id_token: idToken } = TokenResponseSchema.parse(await response.json());
    const verified = await jwtVerify(idToken, createLocalJWKSet(await auth.api.getJwks()), {
      algorithms: ["EdDSA"],
      audience: portalOAuthClientId,
      issuer: publicOrigin.origin,
    });
    return {
      accountId: ControlPlaneAccountIdSchema.parse(verified.payload.sub),
      accountSessionId: z.string().min(1).max(255).parse(verified.payload.sid),
    };
  }

  return {
    origin,

    ownsRequest(request: FastifyRequest): boolean {
      return requestHostname(request) === origin.host;
    },

    async home(request, reply) {
      void reply.header("cache-control", "no-store");
      const session = await readSession(request, reply);
      if (session) return renderDestination(request, reply, session);
      return renderWelcome(request, reply);
    },

    register(app: FastifyInstance): void {
      const guard = (request: FastifyRequest) => {
        if (requestHostname(request) !== origin.host) {
          throw new ControlPlaneError("not_found", "Route was not found");
        }
      };

      const admission = dependencies.cloudComputers?.browserOnly;
      if (admission) {
        const name = dependencies.browserAppName ?? "Browser";
        app.get(browserSignupPrivacyPath, async (request, reply) => {
          guard(request);
          if (!admission.legacyPage && !(await admission.signupOffer()))
            return reply.callNotFound();
          const website = dependencies.websiteOrigin ?? "https://opensteer.com";
          return reply.redirect(new URL("/cloud/privacy", website).href, 302);
        });

        const reads = new MinuteCounters(600);
        app.get(browserSignupPath, async (request, reply) => {
          guard(request);
          if (!reads.allow(requestSourceAddress(request) ?? request.ip)) return busy(reply, 429);
          const signup = await admission.signupOffer();
          if (!signup && !admission.legacyPage) return reply.callNotFound();
          const session = await readSession(request, reply, true);
          const signIn = {
            name,
            apple: dependencies.appleSignIn === true,
            google: dependencies.googleSignIn === true,
            signInPath: portalSignInPath,
            sold: admission.sold,
            ...(signup
              ? { signup, website: dependencies.websiteOrigin ?? new URL("https://opensteer.com") }
              : {}),
          };
          let body: string;
          if (admission.sold && session?.signInProvider) {
            // Back from the card page: what was paid is there at once, without waiting for an event.
            if (Object.hasOwn((request.query ?? {}) as object, "checkout"))
              await orders
                .look(session.accountId)
                .catch((error: unknown) => request.log.warn({ err: error }, "Order not settled"));
            return renderPlans(reply, session);
          }
          if (session?.signInProvider) {
            const { accountId } = session;
            const access = await admission.access(accountId);
            const full =
              !signup &&
              access.access === "invitation" &&
              !access.waiting &&
              (await admission.waitingFull());
            if (signup && access.waiting) void reply.header("refresh", "30");
            body = browserSignupBody({ ...signIn, person: { accountId, access, full } });
          } else {
            body = browserSignupBody(signIn);
          }
          return sendBrowserPage(reply, {
            body,
            fonts,
            title: signup ? `${name} · Opensteer` : `${name} waiting list · Opensteer`,
          });
        });

        const orders = dependencies.cloudComputers!.browserOrders;
        const renderPlans = async (
          reply: FastifyReply,
          session: PortalSession,
          notice?: string,
        ) => {
          const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
          const [access, offer, order] = await Promise.all([
            admission.access(accountId),
            orders.offer(),
            orders.view(accountId),
          ]);
          if (order?.state === "paid") void reply.header("refresh", "5");
          return sendBrowserPage(reply, {
            body: browserSignupBody({
              name,
              apple: dependencies.appleSignIn === true,
              google: dependencies.googleSignIn === true,
              signInPath: portalSignInPath,
              sold: true,
              person: { accountId, access, full: false },
              plans: (account, privacy) =>
                browserPlansBody({
                  name,
                  account,
                  privacy,
                  website: dependencies.websiteOrigin ?? new URL("https://opensteer.com"),
                  path: browserSignupPath,
                  person: { accountId, access },
                  order,
                  ...offer,
                  tax: dependencies.cloudComputers!.tax,
                  notice,
                }),
            }),
            fonts,
            title: `${name} · Opensteer`,
          });
        };
        const order = async (reply: FastifyReply, session: PortalSession, body: unknown) => {
          const form = BrowserOrderFormSchema.parse(parseForm(body));
          // A second tab may have switched accounts since the person saw this address.
          if (form.account !== session.accountId) return reply.redirect(browserSignupPath, 303);
          let notice: string;
          try {
            if (form.action === "cancel") {
              await orders.look(form.account, true);
              return reply.redirect(browserSignupPath, 303);
            }
            const result = await orders.buy(
              form.account,
              session.signInProvider!,
              { terms: form.terms, adult: true, usResident: true },
              form.plan,
            );
            if ("url" in result) return reply.redirect(result.url, 303);
            notice = browserOrderRefusals[result.refused];
          } catch (error) {
            if (!(error instanceof ControlPlaneError)) throw error;
            if (error.code !== "conflict" && error.code !== "unavailable") throw error;
            void reply.code(error.code === "conflict" ? 409 : 503);
            notice =
              error.code === "conflict"
                ? error.message
                : "We can’t reach the payment page right now. You weren’t charged. Try again in a few minutes.";
          }
          return renderPlans(reply, session, notice);
        };

        const addresses = new MinuteCounters(1_200);
        const people = new MinuteCounters(20);
        const signups = new MinuteCounters(120);
        const busy = (reply: FastifyReply, status: 429 | 503) => {
          admission.refuseSignup();
          void reply.status(status).header("retry-after", status === 429 ? "60" : "5");
          const title = `${name} waiting list · Opensteer`;
          return sendBrowserPage(reply, { body: browserSignupBusyBody(name), fonts, title });
        };
        app.post(browserSignupPath, { bodyLimit: 512 }, async (request, reply) => {
          guard(request);
          void reply.header("cache-control", "no-store");
          requireExactOrigin(request, origin.origin);
          if (!addresses.allow(requestSourceAddress(request) ?? request.ip))
            return busy(reply, 429);
          if (!admission.legacyPage && !(await admission.signupOffer()))
            return reply.callNotFound();
          const session = await readSession(request, reply, true);
          if (!session?.signInProvider) return reply.redirect(browserSignupPath, 303);
          if (!people.allow(session.accountId)) return busy(reply, 429);
          if (admission.sold) return order(reply, session, request.body);
          const form = BrowserSignupFormSchema.parse(parseForm(request.body));
          // A second tab may have switched accounts since the person saw this address.
          if (form.account === session.accountId)
            try {
              if (form.action === "signup") {
                if (!signups.allow(requestSourceAddress(request) ?? request.ip))
                  return busy(reply, 429);
                if (
                  !(await admission.signup(session.accountId, session.signInProvider, {
                    terms: form.terms,
                    adult: true,
                    usResident: true,
                  }))
                )
                  admission.refuseSignup();
              } else await admission.line(session.accountId, "browser", form.action === "join");
            } catch (error) {
              if (error instanceof ControlPlaneError && error.code === "unavailable")
                return busy(reply, 503);
              throw error;
            }
          return reply.redirect(browserSignupPath, 303);
        });
      }

      registerCloudComputerPortal(app, {
        accountPath: portalAccountPath,
        cloudComputers: dependencies.cloudComputers,
        starting: async (reply, session, computer) => {
          const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
          const { deploymentId } = computer;
          const start = await startOf(accountId, computer);
          if (!deploymentId || !start) return null;
          const opensteer = openableOpensteers(await store.listDeployments(accountId), [
            computer,
          ]).find(({ entry }) => entry.id === deploymentId);
          if (!opensteer || !(await answers(opensteer, computer, start)))
            return sendStarting(reply, session, deploymentId, start);
          await dependencies.cloudComputers?.finishStart(accountId, computer.id, start);
          return null;
        },
        openHome: async (accountId, deploymentId) => {
          const home = await store.deploymentForAccount(accountId, deploymentId);
          // Opened at its stable Opensteer address and signed in by the Account, as a Mac is.
          return home?.lifecycle === "active" && home.reachability === "routed"
            ? portalPersonalConnectPath(home.id)
            : null;
        },
        fonts,
        guard,
        downloadUrl: dependencies.desktopDownloadUrl,
        portalOrigin: origin,
        readSession,
        signIn: {
          appleSignIn: dependencies.appleSignIn === true,
          companySignIn: dependencies.companySignIn === true,
          googleSignIn: dependencies.googleSignIn === true,
        },
        signInPath: portalSignInPath,
        signOutPath: portalSignOutPath,
      });

      registerBrowserStopPortal(app, {
        auth,
        cloudComputers: dependencies.cloudComputers,
        fonts,
        ownsRequest: (request) => requestHostname(request) === origin.host,
        portalOrigin: origin,
        portalSessions,
        sessionCookieName,
        signInPath: portalSignInPath,
        signOutPath: portalSignOutPath,
      });

      app.get("/mac", async (request, reply) => {
        guard(request);
        return reply.redirect(dependencies.desktopDownloadUrl ?? "/", 302);
      });

      app.get("/open", async (request, reply) => {
        guard(request);
        const nonce = randomBytes(18).toString("base64url");
        return sendBrowserPage(reply, {
          body: openPhoneBody({
            nonce,
            platform: browserPlatform(request.headers),
            scheme: opensteerMobileClient.applicationId,
            ...(dependencies.iosAppUrl ? { iosAppUrl: dependencies.iosAppUrl } : {}),
            ...(dependencies.androidAppUrl ? { androidAppUrl: dependencies.androidAppUrl } : {}),
          }),
          fonts,
          policy: browserPagePolicyWithScript(nonce),
          title: "Use Opensteer on this phone · Opensteer",
        });
      });

      const signInReturning = (reply: FastifyReply, returnPath: string) =>
        reply.redirect(`${portalSignInPath}?${new URLSearchParams({ return: returnPath })}`, 303);

      app.get(portalAccountPath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        const session = await readSession(request, reply);
        if (!session) return signInReturning(reply, portalAccountPath);
        return renderAccount(reply, session);
      });

      // After the download starts: how to install it here, while the page waits for Opensteer.
      app.get(portalInstallPath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        const session = await readSession(request, reply);
        if (!session) return signInReturning(reply, portalInstallPath);
        const nonce = randomBytes(18).toString("base64url");
        return sendBrowserPage(reply, {
          body: installBody({
            account: signedIn(session),
            downloadUrl: dependencies.desktopDownloadUrl ?? null,
            nonce,
            platform: browserPlatform(request.headers),
          }),
          fonts,
          policy: browserPagePolicyWithScript(nonce, ["connect-src 'self'"]),
          title: "Install Opensteer · Opensteer",
        });
      });

      // What a waiting page asks every few seconds: would `/` open Opensteer now?
      app.get(statePath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        const { deploymentId } = StateQuerySchema.parse(request.query);
        const session = await readSession(request, reply);
        if (!session) return deploymentId ? { opening: "stop" } : { ready: false, signedOut: true };
        const expected = request.headers["x-opensteer-first-task"];
        if (!deploymentId && expected !== undefined && expected !== firstTaskKey(session.accountId))
          return { ready: false, signedOut: true };
        const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
        const { computers, destination } = await destinationFor(accountId);
        // Unlike a new installation, a tab returning after a switch waits only for its
        // own Opensteer. A different sign-in, another computer or a chooser must not open it.
        if (deploymentId) {
          // Resumed after a long time away, it is listed as being set up until it is heard.
          if (
            destination.kind === "cloud-setup" &&
            destination.computer.deploymentId === deploymentId
          )
            return { opening: "waiting" };
          if (!("opensteer" in destination) || destination.opensteer.entry.id !== deploymentId)
            return { opening: "stop" };
        }
        const opensteer = "opensteer" in destination ? destination.opensteer : undefined;
        const cloud = opensteer && cloudOf(computers, opensteer.entry.id);
        const start = cloud ? await startOf(accountId, cloud) : null;
        const answered = opensteer !== undefined && (await answers(opensteer, cloud, start));
        if (deploymentId) {
          if (answered) return { opening: "open" };
          const reach = opensteer?.reach;
          const stopped =
            reach && "cant" in reach && (reach.cant === "paused" || reach.cant === "cloud-stopped");
          return { opening: stopped ? "stop" : "waiting" };
        }
        // Made, and not answering yet: the page that asked for a first task keeps the person there.
        if (cloud?.status === "ready" && start && !answered)
          return { ready: false, making: setupProgress(cloud) };
        // Their Cloud Computer is being made: `/` follows that from here on, and asks how far it is.
        return {
          ready:
            destination.kind === "cloud-setup" ||
            (destinationReady(destination) && (!opensteer || answered)),
          ...(destination.kind === "cloud-setup"
            ? { making: setupProgress(destination.computer) }
            : {}),
        };
      });

      app.get("/personal-host-link", async (request, reply) => {
        guard(request);
        const query = z
          .strictObject({
            origin: z.url(),
            nonce: z.string().uuid(),
            understands: z.union([z.string(), z.array(z.string())]).optional(),
          })
          .parse(request.query);
        const parent = new URL(query.origin);
        if (parent.origin !== query.origin || !["http:", "https:"].includes(parent.protocol))
          throw new ControlPlaneError("bad_request", "Invalid return origin");
        const session = await readSession(request, reply);
        if (!session)
          return reply.redirect(
            `${portalSignInPath}?return=${encodeURIComponent(request.url)}`,
            302,
          );
        const nonce = randomBytes(18).toString("base64url");
        const scriptParameters = {
          origin: query.origin,
          nonce: query.nonce,
          oneOpensteer: accountUnderstands(request.url, "one-opensteer"),
        };
        void reply.header("referrer-policy", "no-referrer");
        return sendBrowserPage(reply, {
          body: personalLinkBody({
            account: { email: session.email },
            computerOrigin: query.origin,
            nonce,
            script: personalLinkScript(JSON.stringify(scriptParameters).replace(/</gu, "\\u003c")),
          }),
          fonts,
          policy: browserPagePolicyWithScript(nonce, ["connect-src 'self'"]),
          title: "Link this computer · Opensteer",
        });
      });
      app.post("/personal-host-link/challenge", async (request, reply) => {
        guard(request);
        requireExactOrigin(request, origin.origin);
        const session = await readSession(request, reply);
        if (!session || !dependencies.personalRemoteAccount)
          throw new ControlPlaneError("unauthorized", "Sign in to your Opensteer account first.");
        const result = await dependencies.personalRemoteAccount.issueLinkChallenge(
          ControlPlaneAccountIdSchema.parse(session.accountId),
          IssuePersonalHostAccountLinkChallengeRequestSchema.parse(request.body),
          { allowLegacyMultiDeployment: !accountUnderstands(request.url, "one-opensteer") },
        );
        return reply.header("cache-control", "no-store").send(result);
      });
      app.post("/personal-host-link/complete", async (request, reply) => {
        guard(request);
        requireExactOrigin(request, origin.origin);
        const session = await readSession(request, reply);
        if (!session || !dependencies.personalRemoteAccount)
          throw new ControlPlaneError("unauthorized", "Sign in to your Opensteer account first.");
        const result = await dependencies.personalRemoteAccount.completeLink(
          ControlPlaneAccountIdSchema.parse(session.accountId),
          CompletePersonalHostAccountLinkRequestSchema.parse(request.body),
          { allowLegacyMultiDeployment: !accountUnderstands(request.url, "one-opensteer") },
        );
        return reply.header("cache-control", "no-store").send(result);
      });

      app.get(portalSignInPath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        const query = SignInQuerySchema.parse(request.query);
        const verifier = randomBytes(32).toString("base64url");
        const returnPath = safeReturnPath(query.return);
        const proving = query.reauthenticate ? await readSession(request, reply) : undefined;
        const flow: PortalFlow = {
          ...(proving
            ? { expectedAccountId: ControlPlaneAccountIdSchema.parse(proving.accountId) }
            : {}),
          expiresAt: Date.now() + portalFlowLifetimeMilliseconds,
          state: randomBytes(32).toString("base64url"),
          verifier,
          ...(returnPath ? { returnPath } : {}),
        };
        const authorize = new URL(`${controlPlaneAuthPath}/oauth2/authorize`, publicOrigin);
        // The registered redirect URI is exact and path-free. Deep-link intent
        // rides in the opaque state instead, where the callback can validate it
        // as a same-origin relative path before trusting it.
        authorize.search = new URLSearchParams({
          client_id: portalOAuthClientId,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          redirect_uri: callbackUri,
          response_type: "code",
          scope: portalOAuthScopes.join(" "),
          state: flow.state,
          ...(query.silent === "1" ? { prompt: "none" } : {}),
          // A chosen provider is honoured even where this browser is still signed in as someone.
          ...(query.provider ? { prompt: "login", provider: query.provider } : {}),
          ...(query.reauthenticate ? { max_age: "0", prompt: "login" } : {}),
        }).toString();
        startFlow(request, reply, flow);
        return reply.redirect(authorize.toString(), 302);
      });

      app.get(portalCallbackPath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        const query = CallbackQuerySchema.parse(request.query);
        if (!query.state || !portalFlowState.test(query.state)) return renderRestart(reply);
        const name = flowPrefix + query.state;
        const value = readCookie(request, name);
        // A sign-in started before the update can still finish with its original cookie.
        const flow = readFlow(value ?? readCookie(request, legacyFlowCookie));
        // State binds the answer to this browser's request; `iss` binds it to
        // the one authorization server the portal ever asks.
        if (!flow || !matchesState(flow.state, query.state)) return renderRestart(reply);
        appendSetCookie(
          reply,
          expiredCookie(value === undefined ? legacyFlowCookie : name, { secure }),
        );
        if (query.iss !== undefined && query.iss !== publicOrigin.origin) {
          return renderRestart(reply);
        }
        if (query.error) {
          // A silent refusal returns to the ordinary signed-out page.
          if (silentSignInErrors.has(query.error)) return renderWelcome(request, reply);
          // The person declined at the provider: back to the front door, as whoever they were.
          if (query.error === "access_denied") return reply.redirect("/", 303);
          return renderRestart(reply);
        }
        if (!query.code) return renderRestart(reply);
        try {
          return await establishSession(request, reply, flow, query.code);
        } catch (error) {
          if (error instanceof ControlPlaneError && error.status < 500) {
            return renderRestart(reply);
          }
          throw error;
        }
      });

      app.post(portalSignOutPath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        // Opensteer at its own address signs its owner out here too. Its post comes from that
        // address; the same post again from this site, below, names it in the form.
        const from = request.headers.origin;
        const route = (from === origin.origin ? parseForm(request.body).route : from) || undefined;
        const owner = route ? await dependencies.routeOwner?.(route) : undefined;
        if (route && !owner)
          throw new ControlPlaneError("forbidden", "Request origin is not allowed");
        if (!route) requireExactOrigin(request, origin.origin);
        const token = readCookie(request, sessionCookieName);
        if (route && !token && from !== origin.origin) {
          // Its post leaves this site's cookie behind: the same post again, from here, carries it.
          const nonce = randomBytes(18).toString("base64url");
          return sendBrowserPage(reply, {
            body: signingOutBody({ action: portalSignOutPath, nonce, route }),
            fonts,
            policy: browserPagePolicyWithScript(nonce, ["form-action 'self'"]),
            title: "Signing out · Opensteer",
          });
        }
        // An Opensteer signs out only its owner: whoever else signed in here since stays.
        if (route && token && (await portalSessions.read(token))?.accountId !== owner)
          return reply.redirect("/", 303);
        // One sign-out is authoritative: the Account session that proved this portal session
        // ends, and with it every portal session it proved and every tab it opened.
        if (token) await portalSessions.signOut(token);
        appendSetCookie(reply, clearSessionCookie());
        return reply.redirect("/", 303);
      });

      const deleteAccountSignIn = new URLSearchParams({ return: portalDeleteAccountPath });
      const provenSessionOrRedirect = async (request: FastifyRequest, reply: FastifyReply) => {
        const session = await readSession(request, reply);
        if (!session) {
          void reply.redirect(`${portalSignInPath}?${deleteAccountSignIn.toString()}`, 303);
          return undefined;
        }
        if (!isRecentAccountAuthentication(session.accountSessionCreatedAt)) {
          void reply.redirect(
            `${portalSignInPath}?reauthenticate=1&${deleteAccountSignIn.toString()}`,
            303,
          );
          return undefined;
        }
        return session;
      };

      app.get(portalDeleteAccountPath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        const session = await provenSessionOrRedirect(request, reply);
        return session ? renderDeleteAccount(reply, session) : reply;
      });

      app.post(portalDeleteAccountPath, async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        requireExactOrigin(request, origin.origin);
        const session = await provenSessionOrRedirect(request, reply);
        if (!session) return reply;
        // A page left open across a sign-in, perhaps to another account, deletes nothing: it
        // shows the confirmation again, for whoever is signed in now.
        const confirm = parseForm(request.body).confirm ?? "";
        if (!matchesState(deleteConfirmation(session), confirm))
          return renderDeleteAccount(reply.code(409), session, "signed-in-again");
        const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
        // Said on the page that follows: its cancellation and removal finish after the Account.
        const live = ((await dependencies.cloudComputers?.listForAccount(accountId)) ?? []).filter(
          (computer) => computer.status !== "deleted",
        );
        const browser = (await dependencies.cloudComputers?.browserOnly.has(accountId)) ?? false;
        try {
          await dependencies.accountDeletion.delete(accountId);
        } catch (error) {
          if (!(error instanceof ControlPlaneError)) throw error;
          return renderDeleteAccount(reply.code(error.status), session, "failed");
        }
        // Reading the session refreshed its cookie; only the expiry may reach the browser.
        void reply.removeHeader("set-cookie");
        appendSetCookie(reply, clearSessionCookie());
        return sendBrowserPage(reply, {
          body: accountDeletedBody({
            browser,
            cloudComputer: live.length > 0,
            given: live.length > 0 && live.every((computer) => computer.given),
          }),
          fonts,
          title: "Account deleted · Opensteer",
        });
      });

      app.post("/deployments/:deploymentId/connect", async (request, reply) => {
        guard(request);
        void reply.header("cache-control", "no-store");
        requireExactOrigin(request, origin.origin);
        const session = await readSession(request, reply);
        if (!session) return reply.redirect(portalSignInPath, 303);
        const { deploymentId } = PersonalConnectParamsSchema.parse(request.params);
        const accountId = ControlPlaneAccountIdSchema.parse(session.accountId);
        if (await beforeStart(accountId)) return reply.redirect(cloudComputerAgreePortalPath, 303);
        const { computers, opensteers } = await destinationFor(accountId);
        const opensteer = opensteers.find(({ entry }) => entry.id === deploymentId);
        // One this account can't open at all any more: the home says what it can.
        if (!opensteer) return reply.redirect("/", 303);
        return openOrSayWhy(reply, session, opensteer, computers);
      });
    },
  };
}

/**
 * What a delete confirmation carries back: it names the account and the sign-in it was shown to,
 * and says nothing of either. Deleting also needs a recent sign-in, so it is short-lived too.
 */
function deleteConfirmation(session: PortalSession): string {
  return createHash("sha256")
    .update(`opensteer-delete-account\0${session.accountId}\0${session.accountSessionId}`)
    .digest("base64url");
}

export function portalCallbackUri(origin: URL): string {
  return new URL(portalCallbackPath, origin).toString();
}

function readFlow(value: string | undefined): PortalFlow | undefined {
  if (!value) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const flow = FlowSchema.safeParse(parsed);
  if (!flow.success || flow.data.expiresAt <= Date.now()) return undefined;
  return flow.data;
}

function matchesState(expected: string, received: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(received, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Deep-link intent is only ever a same-origin path on the portal itself. */
function safeReturnPath(value: string | undefined): string | undefined {
  if (!value || value.length > maximumReturnPathLength) return undefined;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return undefined;
  const unsafe = [...value].some(
    (character) =>
      character === "\\" || character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
  );
  if (unsafe) return undefined;
  return value;
}

function requestHostname(request: FastifyRequest): string {
  const host = request.headers.host ?? "";
  return normalizedApexDomain(host || ".");
}

function normalizedApexDomain(value: string): string {
  const lowered = value.trim().toLowerCase();
  return lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
}

/**
 * The portal reads a linked Personal Host exactly as the Desktop directory
 * does: a signed Connect route, and a liveness observation that has not
 * expired. One rule, one answer, wherever the place is listed.
 */
/**
 * The popup's half of linking a Personal Host. It trusts only messages from
 * the window that opened it, at the origin that window named, carrying the
 * nonce it was opened with; it asks the Account to issue a challenge only
 * after the person presses Link, and completes only the challenge it issued.
 */
function personalLinkScript(parameters: string): string {
  return `
  const parameters = ${parameters};
  const parent = window.opener;
  const root = document.getElementById('link');
  const title = document.getElementById('title');
  const allow = document.getElementById('allow');
  const titles = { linked: 'Linked', failed: 'Couldn\u2019t link', orphan: 'Link this computer' };
  let challenge = null;
  let accepted = false;
  let issuedChallengeId = null;
  let completed = false;
  const show = (state) => {
    root.dataset.state = state;
    for (const part of document.querySelectorAll('[data-when]')) part.hidden = !part.dataset.when.split(' ').includes(state);
    if (titles[state]) title.textContent = titles[state];
  };
  const suffix = parameters.oneOpensteer ? '?understands=one-opensteer' : '';
  const tell = (kind, result, error) => parent.postMessage({ kind, result, error, nonce: parameters.nonce }, parameters.origin);
  const post = async (path, input) => {
    const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), redirect: 'error' });
    if (!response.ok) {
      // The Account's refusal crosses to the app as its reason and sentence.
      const refused = (await response.json().catch(() => null))?.error;
      throw { reason: refused?.reason ?? null, message: refused?.message ?? 'Account linking did not finish.' };
    }
    return response.json();
  };
  const refusal = (error) => ({ reason: error?.reason ?? null, message: error?.message ?? null });
  window.addEventListener('message', async (event) => {
    if (event.source !== parent || event.origin !== parameters.origin || event.data?.nonce !== parameters.nonce) return;
    if (event.data.kind === 'challenge' && !accepted && !challenge) {
      challenge = event.data.input;
      title.textContent = 'Link ' + challenge.name;
      allow.disabled = false;
      show('ready');
    } else if (event.data.kind === 'complete' && accepted && issuedChallengeId && event.data.input?.proof?.document?.challenge?.id === issuedChallengeId) {
      try { const result = await post('/personal-host-link/complete' + suffix, event.data.input); completed = true; tell('complete', result); show('linked'); setTimeout(() => window.close(), 1500); }
      catch (error) { tell('complete', null, refusal(error)); show('failed'); }
    }
  });
  allow.onclick = async () => {
    if (!challenge || accepted) return;
    accepted = true;
    allow.disabled = true;
    show('linking');
    try { const result = await post('/personal-host-link/challenge' + suffix, challenge); issuedChallengeId = result.challengeId; tell('challenge', result); }
    catch (error) { tell('challenge', null, refusal(error)); show('failed'); }
  };
  window.addEventListener('pagehide', () => { if (parent && !completed) tell('cancelled'); });
  if (parent) tell('ready'); else show('orphan');
`;
}
