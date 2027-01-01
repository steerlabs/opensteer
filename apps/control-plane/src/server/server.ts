import { registerAgentDirectoryRoutes } from "../agent-directory/routes.js";
import type { AgentDirectoryReader } from "../agent-directory/store.js";
import {
  registerCloudComputerRoutes,
  type CloudComputerRouteOptions,
} from "../cloud-computers/routes.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import Fastify, { type FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import {
  installAccountCookieTransition,
  type AccountCookieStage,
} from "./account-cookie-transition.js";
import { decodeBasicCredentials, parseAccessTokenAuthorization } from "@better-auth/core/oauth2";
import { z } from "zod";
import {
  companySignInHint,
  ControlPlaneAccountIdSchema,
  HostedOAuthAttemptIdSchema,
} from "@opensteer/control-plane-protocol";
import {
  foldEmail,
  opensteerDesktopOAuthClientId,
  opensteerMobileOAuthClientId,
} from "@opensteer/core";
import type {
  ConnectOperationCompletion,
  ControlPlaneErrorReason,
  NotificationDevicePlatform,
} from "@opensteer/control-plane-protocol";
import { accountConsentPresentation, maximumOAuthQueryLength } from "../account/account-oauth.js";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
  verifyOAuthQueryParams,
} from "@better-auth/oauth-provider";
import {
  controlPlaneAuthPath,
  freshAccountSessionMilliseconds,
  isRecentAccountAuthentication,
  signInFailedPath,
  type ControlPlaneAuth,
  type ControlPlaneAuthenticator,
} from "../auth/auth.js";
import { parseSignInProvider } from "../auth/sign-in-provider.js";
import { answersOnLoopback, browserAppScope } from "../cloud-computers/browser-app.js";
import { cloudComputerAgreePortalPath } from "../cloud-computers/portal-pages.js";
import {
  companyCallbackPath,
  companySignInErrors,
  shortReason,
} from "../companies/company-sign-in.js";
import type { CompanyStore } from "../companies/company-store.js";
import { brandMark, escapeHtml, frame, type BrowserPageFonts } from "@opensteer/shared/browserPage";
import { isLoadedAhead } from "@opensteer/shared/loadedAhead";
import { parseForm, requireExactOrigin, secureBrowserResponse } from "../portal/browser-http.js";
import { ControlPlaneError } from "./errors.js";
import { loadPageFonts } from "../portal/page-fonts.js";
import {
  accountFrontDoorBody,
  browserPagePolicyWithScript,
  companyAccountExistsBody,
  companySignInBody,
  companySignInProblemBody,
  companySignInProblems,
  connectCompanyBody,
  type CompanySignInProblem,
  consentBody,
  desktopReturnPage,
  errorPageBody,
  sendBrowserPage,
  appReviewSignInBody,
  signInBody,
  signInEndedBody,
  signInEndedTitle,
  unavailableSignInBody,
} from "../portal/pages.js";
import { browserPlatform } from "../portal/platform.js";
import { registerControlPlaneRoutes, toWebHeaders } from "../portal/routes.js";
import { registerNotificationRoutes } from "../notifications/notification-routes.js";
import type { ControlPlaneNotificationStore } from "../notifications/notification-store.js";
import { AccountDeletionService } from "../account/account-deletion.js";
import type { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { appleOrigin, type AppleSignInConfig } from "../auth/apple-sign-in.js";
import { createPortalRouter, type PortalRouter } from "../portal/portal.js";
import type { PortalSessionStore } from "../portal/portal-sessions.js";
import type { ControlPlaneStore } from "../database/store.js";
import type { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import type { AccountProfiles } from "../account/account-profiles.js";
import {
  hostedOAuthLaunchReturnTo,
  registerHostedOAuthBrokerRoutes,
} from "../auth/hosted-oauth-broker-routes.js";
import type { HostedOAuthBrokerService } from "../auth/hosted-oauth-broker-service.js";
import {
  registerTelemetryRoutes,
  type TelemetryIngestStore,
} from "../telemetry/telemetry-routes.js";
import type { TelemetryForwarder } from "../telemetry/posthog-forwarder.js";
import {
  registerMainComputerRoutes,
  type MainComputerRouteDependencies,
} from "../main-computer/routes.js";
import {
  registerHostedAppPublishTokenRoute,
  type HostedAppsPublishingBridge,
} from "../hosted-apps/publish-token.js";

const maxHttpBodyBytes = 1 * 1_024 * 1_024;
const OAuthClientBodySchema = z.object({ client_id: z.string() });
/** How Google and Apple say that the person chose not to sign in. */
const declinedAtProvider = new Set(["access_denied", "user_cancelled_authorize"]);
/** What Better Auth reports when a browser came back to a sign-in that is over or isn't its own. */
const lapsedSignInErrors = new Set(["state_mismatch", "state_not_found", "invalid_state"]);
const companySignInProblemByError = new Map<string, CompanySignInProblem>([
  [companySignInErrors.refused, companySignInProblems.refused],
  [companySignInErrors.companyAccount, companySignInProblems.companyAccount],
  // The SSO plugin's word for a provider at an address the Account may not call.
  ["discovery_failed", companySignInProblems.unreachable],
]);
const UiFormSchema = z
  .strictObject({
    /** Signing in the old way once, to connect a company sign-in next. */
    connect: z.literal("1").optional(),
    oauth_query: z.string().max(maximumOAuthQueryLength).optional(),
    switch_account: z.literal("1").optional(),
    return_to: z.string().min(1).max(262_656).optional(),
  })
  .refine((value) => !(value.oauth_query && value.return_to), {
    message: "Account sign-in has conflicting return targets",
  });
const AppReviewFormSchema = UiFormSchema.safeExtend({
  email: z.string().max(320),
  password: z.string().max(4_096),
});
const CompanySignInFormSchema = UiFormSchema.safeExtend({ email: z.string().max(320) });
const ConsentFormSchema = z.strictObject({
  /** Continue as the account signed in, or sign in as someone else. */
  decision: z.enum(["accept", "switch"]),
  oauth_query: z.string().min(1).max(maximumOAuthQueryLength),
});

export async function createControlPlaneServer(
  dependencies: {
    readonly accountCookieStage?: AccountCookieStage;
    readonly appleSignIn?: AppleSignInConfig;
    readonly appReviewSignIn?: boolean;
    readonly auth: ControlPlaneAuth;
    readonly authenticator: ControlPlaneAuthenticator;
    readonly connectLifecycle: ConnectLifecycleService;
    readonly companies?: CompanyStore;
    readonly hostedOAuthBroker?: HostedOAuthBrokerService;
    readonly cloudComputers?: CloudComputerRouteOptions;
    readonly mainComputer?: MainComputerRouteDependencies;
    readonly agentDirectory?: AgentDirectoryReader;
    readonly desktopDownloadUrl?: string;
    readonly iosAppUrl?: string;
    readonly androidAppUrl?: string;
    readonly portalOrigin: URL;
    readonly notifications?: ControlPlaneNotificationStore;
    readonly notificationPlatforms?: readonly NotificationDevicePlatform[];
    readonly publicOrigin: URL;
    readonly personalRemoteAccount?: PersonalRemoteAccountService;
    readonly portalSessions?: PortalSessionStore;
    readonly store: ControlPlaneStore;
    readonly accountProfiles?: AccountProfiles;
    readonly telemetry?: {
      readonly store: TelemetryIngestStore;
      readonly forwarder?: TelemetryForwarder;
    };
    readonly hostedAppsBridge?: HostedAppsPublishingBridge;
  },
  options: { readonly logger?: boolean | Record<string, unknown> } = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: maxHttpBodyBytes,
    // OAuth callbacks carry one-use codes and opaque state in the URL. Request-line logging is
    // disabled for the whole narrow Account process so no logger configuration can capture them.
    disableRequestLogging: true,
    logger: options.logger ?? false,
    requestIdHeader: false,
    // A release stops this process while the router still sends requests on connections it holds
    // open. They are answered, and each answer asks the router to close its connection.
    return503OnClosing: false,
  });
  installAccountCookieTransition(app, dependencies);
  app.addContentTypeParser(
    ["application/octet-stream", "application/x-www-form-urlencoded", "text/plain"],
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );

  const pageFonts = loadPageFonts();
  const fonts = pageFonts.hrefs;

  const sendErrorPage = (
    request: FastifyRequest,
    reply: FastifyReply,
    failure: { readonly message: string; readonly status: number },
  ) => {
    const page = errorPageBody({
      // Every failure has a way on: the portal when this process runs one,
      // otherwise the Account's own front door.
      back: portal
        ? {
            href: portal.ownsRequest(request) ? "/" : `${portal.origin.origin}/`,
            label: "Go to Opensteer",
          }
        : { href: "/", label: "Go to your Opensteer account" },
      ...failure,
    });
    void reply
      .status(failure.status)
      .send(sendBrowserPage(reply, { body: page.body, fonts, title: page.title }));
  };

  app.setNotFoundHandler((request, reply) => {
    if (isPageNavigation(request)) {
      sendErrorPage(request, reply, { message: "Route was not found", status: 404 });
      return;
    }
    void reply.status(404).send({
      error: "Not Found",
      message: "Route was not found",
      statusCode: 404,
    });
  });

  app.setErrorHandler((error, request, reply) => {
    const normalized = normalizeHttpError(error);
    if (normalized.status >= 500)
      request.log.error(
        { route: request.routeOptions.url, status: normalized.status, code: normalized.code },
        "request failed",
      );
    if (isPageNavigation(request)) {
      sendErrorPage(request, reply, normalized);
      return;
    }
    void reply.status(normalized.status).send({
      error: {
        code: normalized.code,
        message: normalized.message,
        ...(normalized.reason ? { reason: normalized.reason } : {}),
        ...(normalized.completedOperation
          ? { completedOperation: normalized.completedOperation }
          : {}),
      },
    });
  });

  // This process serves two hostnames. The Account host is the authorization
  // server and nothing else; the explicit portal origin is the web portal.
  // Which one answered a request is decided by its Host header, before any
  // request is rewritten onto the Account public origin. The machine API under
  // /v1 and /healthz belongs to neither browser vhost and stays host-agnostic.
  const afterDelete = dependencies.cloudComputers?.kickBilling;
  const accountDeletion = new AccountDeletionService({
    ...(afterDelete ? { afterDelete } : {}),
    ...(dependencies.appleSignIn ? { appleSignIn: dependencies.appleSignIn } : {}),
    auth: dependencies.auth,
    connectLifecycle: dependencies.connectLifecycle,
    ...(dependencies.cloudComputers
      ? {
          deleting: (tx, accountId) =>
            dependencies.cloudComputers!.store.browserOnly.deleting(tx, accountId),
        }
      : {}),
    ...(dependencies.hostedAppsBridge
      ? {
          destroyHostedApps: (accountId) =>
            dependencies.hostedAppsBridge!.destroyAccountApps(accountId),
        }
      : {}),
    store: dependencies.store,
  });
  // Render and accept the same methods, including on the broker's account switch.
  const authOptions = dependencies.auth.options;
  const methods = {
    googleSignIn: Boolean(authOptions?.socialProviders?.google),
    appleSignIn: Boolean(dependencies.appleSignIn && authOptions?.socialProviders?.apple),
    appReviewSignIn: Boolean(
      dependencies.appReviewSignIn &&
      authOptions?.plugins?.some((plugin) => plugin.id === "app-review"),
    ),
    companySignIn: Boolean(
      dependencies.companies &&
      authOptions?.plugins?.some((plugin) => plugin.id === "company-sign-in"),
    ),
  };
  const portal = dependencies.portalSessions
    ? createPortalRouter({
        accountDeletion,
        ...methods,
        auth: dependencies.auth,
        routeOwner: (origin) => dependencies.connectLifecycle.routeOwner(origin),
        ...(dependencies.iosAppUrl ? { iosAppUrl: dependencies.iosAppUrl } : {}),
        ...(dependencies.androidAppUrl ? { androidAppUrl: dependencies.androidAppUrl } : {}),
        ...(dependencies.desktopDownloadUrl
          ? { desktopDownloadUrl: dependencies.desktopDownloadUrl }
          : {}),
        fonts,
        ...(dependencies.cloudComputers
          ? {
              cloudComputers: dependencies.cloudComputers.store,
              browserAppName: dependencies.cloudComputers.browserApps?.apps.find(
                (app) => !app.ended,
              )?.name,
              ...(dependencies.cloudComputers.websiteOrigin
                ? { websiteOrigin: dependencies.cloudComputers.websiteOrigin }
                : {}),
            }
          : {}),
        portalOrigin: dependencies.portalOrigin,
        portalSessions: dependencies.portalSessions,
        ...(dependencies.personalRemoteAccount
          ? { personalRemoteAccount: dependencies.personalRemoteAccount }
          : {}),
        publicOrigin: dependencies.publicOrigin,
        store: dependencies.store,
      })
    : undefined;
  // A page here loads when it is opened, never ahead of that.
  app.addHook("onRequest", async (request, reply) => {
    if (isLoadedAhead(request.headers))
      return reply.code(503).header("cache-control", "no-store").send();
  });
  // Here, where every response leaves, so that no route can send a browser to the desktop app
  // and leave its tab on the page before.
  app.addHook("onSend", async (_request, reply, payload) => {
    const page = desktopReturnPage(reply, fonts);
    secureBrowserResponse(reply);
    return page ?? payload;
  });

  app.get("/healthz", async (_request, reply) => {
    // The public image stamp identifies this serving process, even after a rollback.
    const source = process.env.OPENSTEER_SOURCE_REVISION;
    void reply.header("cache-control", "no-store");
    if (source && /^[0-9a-f]{40}$/u.test(source))
      void reply.header("Opensteer-Source-Revision", source);
    return { ok: true };
  });
  pageFonts.register(app);
  registerControlPlaneRoutes(app, { ...dependencies, accountDeletion });
  registerHostedAppPublishTokenRoute(app, {
    store: dependencies.store,
    ...(dependencies.hostedAppsBridge ? { bridge: dependencies.hostedAppsBridge } : {}),
  });
  registerNotificationRoutes(app, dependencies);
  if (dependencies.mainComputer)
    registerMainComputerRoutes(
      app,
      dependencies.mainComputer,
      dependencies.authenticator,
      dependencies.connectLifecycle,
    );
  if (dependencies.telemetry) {
    registerTelemetryRoutes(app, {
      store: dependencies.telemetry.store,
      ...(dependencies.telemetry.forwarder ? { forwarder: dependencies.telemetry.forwarder } : {}),
    });
  }
  if (dependencies.agentDirectory) {
    registerAgentDirectoryRoutes(app, {
      agentDirectory: dependencies.agentDirectory,
      auth: dependencies.auth,
      publicOrigin: dependencies.publicOrigin,
    });
  }
  if (dependencies.cloudComputers) {
    registerCloudComputerRoutes(app, {
      ...dependencies.cloudComputers,
      ...(dependencies.mainComputer?.transfers
        ? { transfers: dependencies.mainComputer.transfers }
        : {}),
      authenticator: dependencies.authenticator,
      authenticateHostCredential: (authorization) =>
        dependencies.store.authenticateHostCredential(authorization),
    });
  }
  if (dependencies.hostedOAuthBroker) {
    registerHostedOAuthBrokerRoutes(app, {
      ...methods,
      authenticator: dependencies.authenticator,
      auth: dependencies.auth,
      broker: dependencies.hostedOAuthBroker,
      fonts,
      store: dependencies.store,
    });
  }
  registerAccountPages(app, { ...dependencies, ...methods, fonts }, portal);
  portal?.register(app);

  const requireAccountHost = accountHostGuard(portal);
  const authorizationMetadata = oauthProviderAuthServerMetadata(dependencies.auth);
  const oidcMetadata = oauthProviderOpenIdConfigMetadata(dependencies.auth);
  app.get("/.well-known/oauth-authorization-server", async (request, reply) => {
    requireAccountHost(request);
    return sendWebResponse(
      reply,
      await authorizationMetadata(toFetchRequest(request, dependencies.publicOrigin)),
    );
  });
  app.get("/.well-known/openid-configuration", async (request, reply) => {
    requireAccountHost(request);
    return sendWebResponse(
      reply,
      await oidcMetadata(toFetchRequest(request, dependencies.publicOrigin)),
    );
  });

  const authHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    requireAccountHost(request);
    assertAuthorizeRequestSecurity(request, dependencies.publicOrigin);
    const url = new URL(request.url, dependencies.publicOrigin);
    // Better Auth's own sign-out clears the cookie even when ending the session failed. A browser
    // signs out at `/sign-out`, which ends the session first.
    if (url.pathname === `${controlPlaneAuthPath}/sign-out`)
      throw new ControlPlaneError("not_found", "Not found");
    // Of the SSO plugin, a browser needs only a company's callback: `/sign-in/company` starts the
    // sign-in, and the operator's command manages the companies.
    const companyCallback = url.pathname.startsWith(
      `${controlPlaneAuthPath}${companyCallbackPath}`,
    );
    if (!companyCallback && /\/sso(?:\/|$)/u.test(url.pathname))
      throw new ControlPlaneError("not_found", "Not found");
    if (companyCallback || url.pathname.startsWith(`${controlPlaneAuthPath}/callback/`)) {
      void reply.header("cache-control", "no-store");
      if (request.method === "POST") {
        if (!dependencies.appleSignIn || url.pathname !== `${controlPlaneAuthPath}/callback/apple`)
          throw new ControlPlaneError("bad_request", "Invalid sign-in callback");
        const parameters = appleCallbackParameters(request.body);
        if (request.headers.origin === appleOrigin) {
          // Repost from Account so the browser sends its SameSite=Lax state cookie. The
          // provider's code and state stay in the POST body instead of a Location header.
          const nonce = randomBytes(16).toString("base64");
          const fields = Array.from(
            parameters,
            ([key, value]) => `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`,
          ).join("");
          return sendBrowserPage(reply, {
            body: `${frame({
              bare: true,
              art: brandMark("large"),
              title: "Signing in",
              content: `<form id="callback" method="post" action="${url.pathname}">${fields}<noscript><button class="btn btn--primary btn--large" type="submit">Continue</button></noscript></form>`,
            })}<script nonce="${nonce}">document.getElementById("callback").submit()</script>`,
            fonts,
            // No `form-action`: it would also hold where the answer goes on to, the app or the
            // website that asked, and leave the browser here.
            policy: browserPagePolicyWithScript(nonce),
            title: "Signing in · Opensteer",
          });
        }
        requireExactOrigin(request, dependencies.publicOrigin.origin);
        url.search = parameters.toString();
      } else if (request.method === "GET") {
        const error = url.searchParams.get("error");
        if (error !== null) url.searchParams.set("error", closedProviderError(error));
        url.searchParams.delete("error_description");
      } else {
        throw new ControlPlaneError("bad_request", "Invalid sign-in callback");
      }
      const headers = toWebHeaders(request.headers);
      headers.delete("content-length");
      headers.delete("content-type");
      return sendWebResponse(reply, await dependencies.auth.handler(new Request(url, { headers })));
    }
    // UserInfo answers a signed access token only while the Account API would: its app's grant
    // still stands, or the browser session it was issued to does. However the token is sent.
    if (url.pathname === `${controlPlaneAuthPath}/oauth2/userinfo`) {
      for (const token of userInfoAccessTokens(request)) {
        if (!signedAccessToken.test(token)) continue;
        try {
          await dependencies.authenticator.authenticate(
            new Headers({ authorization: `Bearer ${token}` }),
          );
        } catch (error) {
          if (!(error instanceof ControlPlaneError)) throw error;
          return reply
            .code(401)
            .header("cache-control", "no-store")
            .header("www-authenticate", 'Bearer error="invalid_token"')
            .send({ error: "invalid_token", error_description: "The access token is not valid" });
        }
      }
    }
    const authorize = url.pathname === `${controlPlaneAuthPath}/oauth2/authorize`;
    const token = url.pathname === `${controlPlaneAuthPath}/oauth2/token`;
    const recent = authorize ? recentSignInRequest(request, url) : undefined;
    const issue = () =>
      dependencies.auth.handler(toFetchRequest(request, dependencies.publicOrigin, recent));
    const formClient =
      (authorize || token) && request.method === "POST"
        ? OAuthClientBodySchema.safeParse(
            Buffer.isBuffer(request.body) || typeof request.body === "string"
              ? parseForm(request.body)
              : request.body,
          ).data?.client_id
        : undefined;
    const basicClient = token ? basicClientId(request.headers.authorization) : undefined;
    const candidates = [
      basicClient,
      formClient,
      authorize ? url.searchParams.get("client_id") : undefined,
    ];
    const clientId = candidates.find((client) => client?.startsWith("occ_"));
    if (clientId && candidates.some((candidate) => candidate && candidate !== clientId))
      throw new ControlPlaneError("bad_request", "Conflicting OAuth client identities");
    if (clientId && dependencies.cloudComputers) {
      const unagreed = await dependencies.cloudComputers.store.unagreed("oidcClientId", clientId);
      if (unagreed) {
        if (authorize) {
          const current = await dependencies.auth.api.getSession({
            headers: toWebHeaders(request.headers),
          });
          if (current?.user?.id) {
            void reply.header("cache-control", "no-store");
            const standing = await dependencies.cloudComputers.store.beforeStart(
              unagreed.accountId,
            );
            if (current.user.id === unagreed.accountId && standing?.id === unagreed.id)
              return reply.redirect(
                new URL(cloudComputerAgreePortalPath, dependencies.portalOrigin).toString(),
                303,
              );
            throw new ControlPlaneError(
              "conflict",
              "Open the Opensteer website first and agree to a few points before you start.",
            );
          }
        } else {
          void reply.header("cache-control", "no-store");
          throw new ControlPlaneError(
            "conflict",
            "Open the Opensteer website first and agree to a few points before you start.",
          );
        }
      }
    }
    const response = await issue();
    void reply.header("cache-control", "no-store");
    return sendWebResponse(reply, response);
  };
  app.all(controlPlaneAuthPath, authHandler);
  app.all(`${controlPlaneAuthPath}/*`, authHandler);
  await app.ready();
  return app;
}

/** Account routes exist on the Account host alone; the apex is the portal's. */
function accountHostGuard(portal: PortalRouter | undefined): (request: FastifyRequest) => void {
  return (request) => {
    if (portal?.ownsRequest(request)) {
      throw new ControlPlaneError("not_found", "Route was not found");
    }
  };
}

/**
 * The Account host serves authentication moments only: the authorization
 * server, its sign-in page, and its consent page. It is no longer a
 * destination, so its root sends the browser to the portal that is.
 */
function registerAccountPages(
  app: FastifyInstance,
  dependencies: {
    readonly googleSignIn: boolean;
    readonly appleSignIn: boolean;
    readonly appReviewSignIn: boolean;
    readonly companySignIn: boolean;
    readonly auth: ControlPlaneAuth;
    /** Its apps' names, for the page that signs a person in to one. */
    readonly cloudComputers?: Pick<CloudComputerRouteOptions, "browserApps">;
    readonly companies?: CompanyStore;
    readonly fonts: BrowserPageFonts;
    readonly hostedOAuthBroker?: HostedOAuthBrokerService;
    readonly publicOrigin: URL;
    readonly store: ControlPlaneStore;
  },
  portal: PortalRouter | undefined,
): void {
  const { auth, fonts, publicOrigin, store } = dependencies;
  const { googleSignIn, appleSignIn, appReviewSignIn } = dependencies;
  const companies = dependencies.companySignIn ? dependencies.companies : undefined;
  const sendAccountPage = (reply: FastifyReply, title: string, body: string) =>
    sendBrowserPage(reply, { body, fonts, title });
  const sendSignInEndedPage = (reply: FastifyReply, expired = true) =>
    sendAccountPage(
      reply.code(400),
      `${signInEndedTitle(expired)} · Opensteer`,
      signInEndedBody({ expired, platform: browserPlatform(reply.request.headers) }),
    );
  const requireAccountHost = accountHostGuard(portal);
  /**
   * Signs this browser out of its Account session. Better Auth's sign-out clears the cookie even
   * when deleting the session fails, which would leave that session, and every tab it opened,
   * standing with nothing left to end them. So the session ends here first, in one statement,
   * and a failure leaves the browser signed in to try again.
   */
  const signOutOfAccount = async (request: FastifyRequest): Promise<Response> => {
    const current = await auth.api.getSession({ headers: toWebHeaders(request.headers) });
    if (current)
      await store.revokeAccountSession(
        ControlPlaneAccountIdSchema.parse(current.user.id),
        current.session.id,
      );
    return callAuth(auth, request, publicOrigin, "/sign-out", {});
  };
  app.get("/", async (request, reply) => {
    void reply.header("cache-control", "no-store");
    if (portal?.ownsRequest(request)) return portal.home(request, reply);
    if (portal) return reply.redirect(`${portal.origin.origin}/`, 302);
    return sendAccountPage(reply, "Opensteer account", accountFrontDoorBody());
  });

  /** Where a sign-in goes on to, as another of these pages' own address carries it. */
  const targetQuery = ({ returnTo, oauthQuery }: SignInTarget) =>
    returnTo ? new URLSearchParams({ return_to: returnTo.href }).toString() : oauthQuery;
  const unavailable = (reply: FastifyReply, returnTo: URL | null, oauthQuery: string) => {
    const query = targetQuery({ returnTo, oauthQuery });
    return sendAccountPage(
      reply.code(404),
      "Sign in · Opensteer",
      unavailableSignInBody(query ? `/sign-in?${query}` : "/sign-in"),
    );
  };
  const signInRequest = (request: FastifyRequest) => {
    requireAccountHost(request);
    const signInUrl = new URL(request.url, publicOrigin);
    if (signInUrl.searchParams.getAll("return_to").length > 1) {
      throw new ControlPlaneError("bad_request", "Hosted OAuth sign-in return is invalid");
    }
    const returnTo = hostedOAuthLaunchReturnTo(
      signInUrl.searchParams.get("return_to"),
      publicOrigin,
    );
    const providerHint = parseSignInProvider(signInUrl.searchParams.get("login_hint"));
    return {
      returnTo,
      oauthQuery: returnTo ? "" : rawQuery(request.url),
      ...(providerHint ? { providerHint } : {}),
    };
  };
  app.get("/sign-in", async (request, reply) => {
    const input = signInRequest(request);
    // An explicit choice goes straight to the provider. A stale choice falls
    // back to the available methods without changing the signed query.
    const asked = new URLSearchParams(input.oauthQuery).get("provider");
    if (asked === companySignInHint && companies) return sendCompanySignInPage(reply, input);
    const chosen = parseSignInProvider(asked);
    if (chosen && (chosen === "google" ? googleSignIn : appleSignIn))
      return continueWithProvider(request, reply, { ...input, provider: chosen });
    return sendSignInPage(reply, input);
  });
  const unavailablePage = async (request: FastifyRequest, reply: FastifyReply) => {
    const { returnTo, oauthQuery } = signInRequest(request);
    return unavailable(reply, returnTo, oauthQuery);
  };
  if (!googleSignIn) app.get("/sign-in/google", unavailablePage);
  if (!appleSignIn) app.get("/sign-in/apple", unavailablePage);
  app.get(
    "/sign-in/app-review",
    appReviewSignIn
      ? async (request, reply) => sendAppReviewSignInPage(reply, signInRequest(request))
      : unavailablePage,
  );
  /**
   * Where a sign-in that failed ends. The app that asked is told, as OAuth has it, so it stops
   * waiting; only a sign-in that lapsed, or one with no request this server signed, ends here.
   */
  app.get(signInFailedPath, async (request, reply) => {
    requireAccountHost(request);
    void reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const parameters = new URL(request.url, publicOrigin).searchParams;
    const error = parameters.get("error") ?? "";
    const oauthQuery = parameters.get("request") ?? "";
    const company = parameters.get("company") ?? "";
    request.log.warn(
      {
        reason: /^\w{1,64}$/u.test(error) ? error : "unknown",
        ...(/^company\.[a-z0-9-]{1,40}$/u.test(company)
          ? { company, detail: shortReason(parameters.get("error_description") ?? "") }
          : {}),
      },
      "Account sign-in did not finish",
    );
    if (companies) {
      const target = {
        oauthQuery,
        returnTo: hostedOAuthLaunchReturnTo(parameters.get("return_to"), publicOrigin),
      };
      // The person can do something about these; the app that asked goes on waiting for them.
      if (error === companySignInErrors.accountExists)
        return sendAccountPage(
          // Its forms post back here, which checks their origin: `no-referrer` would send none.
          reply.header("referrer-policy", "same-origin"),
          "Sign in · Opensteer",
          companyAccountExistsBody({
            googleSignIn,
            appleSignIn,
            hiddenFields: `${signInHiddenFields(target.returnTo, oauthQuery)}<input type="hidden" name="connect" value="1">`,
          }),
        );
      const problem = companySignInProblemByError.get(error);
      if (problem)
        return sendAccountPage(
          reply,
          "Sign in · Opensteer",
          companySignInProblemBody(problem, `/sign-in/company?${targetQuery(target)}`),
        );
    }
    const lapsed = lapsedSignInErrors.has(error);
    const signed =
      !lapsed && (await verifyOAuthQueryParams(oauthQuery, (await auth.$context).secret));
    if (!signed) return sendSignInEndedPage(reply, lapsed || oauthQuery !== "");
    return reply.redirect(
      refusedAuthorizationAnswer(
        oauthQuery,
        publicOrigin,
        error === "access_denied" ? error : "server_error",
      ),
    );
  });
  const signInHiddenFields = (returnTo: URL | null, oauthQuery: string) =>
    returnTo
      ? `<input type="hidden" name="return_to" value="${escapeHtml(returnTo.toString())}">`
      : `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">`;
  const sendAppReviewSignInPage = (
    reply: FastifyReply,
    input: { returnTo: URL | null; oauthQuery: string; failure?: string },
  ) =>
    sendAccountPage(
      reply,
      "Sign in · Opensteer",
      appReviewSignInBody({
        hiddenFields: signInHiddenFields(input.returnTo, input.oauthQuery),
        ...(input.failure ? { failure: input.failure } : {}),
      }),
    );
  const sendSignInPage = (
    reply: FastifyReply,
    input: {
      returnTo: URL | null;
      oauthQuery: string;
      providerHint?: "apple" | "google";
    },
  ) => {
    const oauthParams = new URLSearchParams(input.oauthQuery);
    // Only a re-verification asks for a fresh sign-in (`max_age=0`); every app sign-in sends
    // `prompt=login`, a first one included, so that alone isn't "Confirm it's you".
    const reauthorization = oauthParams.get("max_age") === "0";
    const providerHint = input.providerHint ?? parseSignInProvider(oauthParams.get("login_hint"));
    const title = reauthorization ? "Confirm it’s you · Opensteer" : "Sign in · Opensteer";
    const browserApp = dependencies.cloudComputers?.browserApps?.apps.find(
      (one) => one.clientId === oauthParams.get("client_id"),
    );
    const body = signInBody({
      hiddenFields: signInHiddenFields(input.returnTo, input.oauthQuery),
      reauthorization,
      googleSignIn,
      appleSignIn,
      appReviewSignIn,
      ...(companies ? { companySignInHref: `/sign-in/company?${targetQuery(input)}` } : {}),
      ...(input.returnTo ? { hostedOAuth: true } : {}),
      ...(browserApp ? { browserApp: browserApp.name } : {}),
      ...(providerHint ? { providerHint } : {}),
    });
    return sendAccountPage(reply, title, body);
  };

  app.post("/sign-out", async (request, reply) => {
    requireAccountHost(request);
    void reply.header("cache-control", "no-store");
    requireExactOrigin(request, publicOrigin.origin);
    const response = await signOutOfAccount(request);
    copySetCookies(reply, response);
    if (!response.ok) throw new ControlPlaneError("unauthorized", "Sign out failed");
    return reply.redirect("/", 303);
  });

  const signInWith =
    (provider: "apple" | "google" | "app-review", enabled: boolean) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      requireAccountHost(request);
      void reply.header("cache-control", "no-store");
      requireExactOrigin(request, publicOrigin.origin);
      const fields = parseForm(request.body);
      // A stale switch form must never sign the current account out.
      if (!enabled) {
        const { return_to, oauth_query } = fields;
        const target = UiFormSchema.parse({ return_to, oauth_query });
        return unavailable(
          reply,
          hostedOAuthLaunchReturnTo(target.return_to, publicOrigin),
          target.oauth_query ?? "",
        );
      }
      const form =
        provider === "app-review" ? AppReviewFormSchema.parse(fields) : UiFormSchema.parse(fields);
      const returnTo = hostedOAuthLaunchReturnTo(form.return_to, publicOrigin);
      if (form.switch_account) {
        if (!returnTo || !dependencies.hostedOAuthBroker)
          throw new ControlPlaneError("bad_request", "Hosted OAuth sign-in return is invalid");
        const attemptId = HostedOAuthAttemptIdSchema.parse(returnTo.pathname.split("/").at(-1));
        const inspection = await dependencies.hostedOAuthBroker.inspectLaunch(
          attemptId,
          returnTo.searchParams.get("ticket")!,
        );
        if (inspection.status !== "ready" || inspection.finish === "app")
          throw new ControlPlaneError("bad_request", "Hosted OAuth sign-in return is invalid");
        const signedOut = await signOutOfAccount(request);
        copySetCookies(reply, signedOut);
        if (!signedOut.ok) throw new ControlPlaneError("unauthorized", "Sign out failed");
      }
      if (provider !== "app-review")
        return continueWithProvider(request, reply, {
          provider,
          returnTo,
          oauthQuery: form.oauth_query ?? "",
          switchAccount: Boolean(form.switch_account),
          connect: Boolean(form.connect),
        });
      const { email, password } = AppReviewFormSchema.parse(fields);
      const response = await callAuth(
        auth,
        request,
        publicOrigin,
        "/sign-in/app-review",
        {
          email,
          password,
          callbackURL: returnTo?.toString() ?? publicOrigin.origin,
          ...(form.oauth_query ? { oauth_query: form.oauth_query } : {}),
        },
        Boolean(form.switch_account),
      );
      copySetCookies(reply, response);
      if (form.oauth_query && (await signedQueryRefused(response)))
        return restartAuthorization(reply, form.oauth_query);
      if (response.status === 401 || response.status === 429) {
        return sendAppReviewSignInPage(reply.code(response.status), {
          returnTo,
          oauthQuery: form.oauth_query ?? "",
          failure:
            response.status === 429
              ? "Too many attempts. Try again in a minute."
              : "Email or password is incorrect.",
        });
      }
      if (!response.ok) return sendWebResponse(reply, response);
      const payload = ConsentRedirectResponseSchema.parse(await response.json());
      if (!payload.url) throw new ControlPlaneError("unauthorized", "Sign-in could not be started");
      return reply.redirect(payload.url);
    };
  /** The page for a failed sign-in, which carries the app's request so the app can be told. */
  function signInFailedUrl(oauthQuery: string): string {
    return pageCarrying(signInFailedPath, { returnTo: null, oauthQuery });
  }
  /** A page that is handed a sign-in's target whole, beside parameters of its own. */
  function pageCarrying(path: string, { returnTo, oauthQuery }: SignInTarget): string {
    const url = new URL(path, publicOrigin);
    if (returnTo) url.searchParams.set("return_to", returnTo.href);
    else url.searchParams.set("request", oauthQuery);
    return url.toString();
  }
  /**
   * On to the provider's own sign-in, carrying the app's authorization request. The app or the
   * sign-in page asks for it; either way the provider still asks the person which account.
   */
  async function continueWithProvider(
    request: FastifyRequest,
    reply: FastifyReply,
    input: {
      readonly provider: "apple" | "google";
      readonly returnTo: URL | null;
      readonly oauthQuery: string;
      readonly switchAccount?: boolean;
      /** Go on to connecting a company sign-in; the app's request waits until that is done. */
      readonly connect?: boolean;
    },
  ) {
    void reply.header("cache-control", "no-store");
    const response = await callAuth(
      auth,
      request,
      publicOrigin,
      "/sign-in/social",
      {
        provider: input.provider,
        ...(input.switchAccount && input.provider === "google"
          ? { additionalParams: { prompt: "select_account" } }
          : {}),
        callbackURL: input.connect
          ? pageCarrying("/sign-in/company/connect", input)
          : (input.returnTo?.toString() ?? publicOrigin.origin),
        ...(input.oauthQuery
          ? {
              errorCallbackURL: signInFailedUrl(input.oauthQuery),
              ...(input.connect ? {} : { oauth_query: input.oauthQuery }),
            }
          : {}),
      },
      Boolean(input.switchAccount),
    );
    copySetCookies(reply, response);
    if (input.oauthQuery && (await signedQueryRefused(response)))
      return restartAuthorization(reply, input.oauthQuery);
    const payload = AuthRedirectResponseSchema.parse(await response.json());
    if (!response.ok || !payload.url) {
      throw new ControlPlaneError("unauthorized", "Sign-in could not be started");
    }
    return reply.redirect(payload.url);
  }
  /**
   * A sign-in left open past its signed query's expiry, or one whose query does not verify,
   * starts the authorization again from the request it carried, for every provider; it never
   * ends on the JSON.
   */
  function restartAuthorization(
    reply: FastifyReply,
    oauthQuery: string,
    /** Parameters of the original request to leave out, such as the provider it chose. */
    without: readonly string[] = [],
  ) {
    const again = originalAuthorization(oauthQuery, without);
    return again ? reply.redirect(again, 303) : sendSignInEndedPage(reply);
  }
  function originalAuthorization(oauthQuery: string, without: readonly string[]): string | null {
    const original = new URLSearchParams(oauthQuery);
    for (const name of [...signedQueryParameters, ...without]) original.delete(name);
    return original.get("client_id")
      ? `${controlPlaneAuthPath}/oauth2/authorize?${original.toString()}`
      : null;
  }
  app.post("/sign-in/google", signInWith("google", googleSignIn));
  app.post("/sign-in/apple", signInWith("apple", appleSignIn));
  app.post("/sign-in/app-review", signInWith("app-review", appReviewSignIn));
  if (companies) registerCompanySignIn(companies);

  function sendCompanySignInPage(
    reply: FastifyReply,
    target: SignInTarget,
    tried?: { readonly email: string; readonly failure: string },
  ) {
    return sendAccountPage(
      reply,
      "Company sign-in · Opensteer",
      companySignInBody({
        // An app that asked for this very page gets the choice by asking again without it.
        backHref:
          originalAuthorization(target.oauthQuery, ["provider"]) ??
          `/sign-in?${targetQuery(target)}`,
        hiddenFields: signInHiddenFields(target.returnTo, target.oauthQuery),
        ...(tried ? { tried } : {}),
      }),
    );
  }

  function registerCompanySignIn(companies: CompanyStore): void {
    app.get("/sign-in/company", async (request, reply) =>
      sendCompanySignInPage(reply, signInRequest(request)),
    );
    app.post("/sign-in/company", async (request, reply) => {
      const { email, ...form } = CompanySignInFormSchema.parse(postedForm(request, reply));
      return continueWithCompany(request, reply, {
        ...postedTarget(form),
        email: foldEmail(email),
      });
    });
    app.get("/sign-in/company/connect", async (request, reply) => {
      requireAccountHost(request);
      const parameters = new URL(request.url, publicOrigin).searchParams;
      const target = {
        oauthQuery: parameters.get("request") ?? "",
        returnTo: hostedOAuthLaunchReturnTo(parameters.get("return_to"), publicOrigin),
      };
      const email = await justSignedIn(request);
      const company = email ? await companies.forEmail(email) : null;
      if (!email) return sendCompanySignInPage(reply, target);
      if (!company) return sendCompanySignInPage(reply, target, { email, failure: noCompany });
      return sendAccountPage(
        reply,
        `Connect ${company.name} · Opensteer`,
        connectCompanyBody({
          company: company.name,
          email,
          hiddenFields: signInHiddenFields(target.returnTo, target.oauthQuery),
        }),
      );
    });
    app.post("/sign-in/company/connect", async (request, reply) => {
      const target = postedTarget(UiFormSchema.parse(postedForm(request, reply)));
      const email = await justSignedIn(request);
      return email
        ? continueWithCompany(request, reply, { ...target, email, connect: true })
        : sendCompanySignInPage(reply, target);
    });

    const noCompany =
      "Company sign-in isn’t set up for this email: check the address, or sign in another way.";

    const postedForm = (request: FastifyRequest, reply: FastifyReply) => {
      requireAccountHost(request);
      void reply.header("cache-control", "no-store");
      requireExactOrigin(request, publicOrigin.origin);
      return parseForm(request.body);
    };
    const postedTarget = (form: z.infer<typeof UiFormSchema>): SignInTarget => ({
      oauthQuery: form.oauth_query ?? "",
      returnTo: hostedOAuthLaunchReturnTo(form.return_to, publicOrigin),
    });
    /** The Account somebody signed in to a moment ago in this browser. */
    const justSignedIn = async (request: FastifyRequest): Promise<string | null> => {
      const current = await auth.api.getSession({ headers: toWebHeaders(request.headers) });
      return current && isRecentAccountAuthentication(new Date(current.session.createdAt))
        ? current.user.email
        : null;
    };
    /** On to the company's own sign-in page. What it answers is checked when the browser returns. */
    const continueWithCompany = async (
      request: FastifyRequest,
      reply: FastifyReply,
      input: SignInTarget & { readonly email: string; readonly connect?: boolean },
    ) => {
      const company = await companies.forEmail(input.email);
      const failed = new URL(pageCarrying(signInFailedPath, input));
      if (company) failed.searchParams.set("company", company.id);
      const response = await callAuth(auth, request, publicOrigin, "/sign-in/sso", {
        // Asked for even when there is none, so that trying addresses meets the same limit.
        providerId: company?.id ?? "none",
        loginHint: input.email,
        callbackURL: input.returnTo?.toString() ?? publicOrigin.origin,
        errorCallbackURL: failed.toString(),
        ...(input.oauthQuery ? { oauth_query: input.oauthQuery } : {}),
        ...(input.connect ? { connect: true } : {}),
      });
      copySetCookies(reply, response);
      if (input.oauthQuery && (await signedQueryRefused(response)))
        return restartAuthorization(reply, input.oauthQuery);
      if (!response.ok) {
        // An address of the provider the Account can't use, as `check` tells the operator.
        if (company && response.status !== 429)
          request.log.warn(
            {
              company: company.id,
              reason: AuthErrorResponseSchema.safeParse(await response.json()).data?.code,
            },
            "Account sign-in did not finish",
          );
        return sendCompanySignInPage(
          reply.code(response.status === 429 ? 429 : company ? 502 : 400),
          input,
          {
            email: input.email,
            failure:
              response.status === 429
                ? "Too many attempts. Try again in a minute."
                : company
                  ? companySignInProblems.unreachable.detail
                  : noCompany,
          },
        );
      }
      const { url } = AuthRedirectResponseSchema.parse(await response.json());
      if (!url) throw new ControlPlaneError("unauthorized", "Sign-in could not be started");
      return reply.redirect(url);
    };
  }

  app.get("/consent", async (request, reply) => {
    requireAccountHost(request);
    const oauthQuery = rawQuery(request.url);
    const presentation = accountConsentPresentation(oauthQuery);
    if (!presentation) return sendSignInEndedPage(reply);
    const [session, client] = await Promise.all([
      auth.api.getSession({ headers: toWebHeaders(request.headers) }).catch(() => null),
      store.oauthClientPresentation(presentation.clientId),
    ]);
    const signInProvider = session
      ? await store.sessionSignInProvider(
          ControlPlaneAccountIdSchema.parse(session.user.id),
          session.session.id,
        )
      : undefined;
    const application =
      presentation.clientId === opensteerDesktopOAuthClientId
        ? "desktop"
        : presentation.clientId === opensteerMobileOAuthClientId
          ? "mobile"
          : undefined;
    return sendAccountPage(
      reply,
      client.official ? "Continue to Opensteer · Opensteer" : "Allow access · Opensteer",
      consentBody({
        account: session ? { email: session.user.email } : null,
        client: { ...client, ...(application ? { application } : {}) },
        deleting: presentation.deleting,
        grants: presentation.grants,
        oauthQuery,
        platform: browserPlatform(request.headers),
        ...(signInProvider ? { signInProvider } : {}),
      }),
    );
  });

  app.post("/consent", async (request, reply) => {
    requireAccountHost(request);
    void reply.header("cache-control", "no-store");
    requireExactOrigin(request, publicOrigin.origin);
    const parsedForm = ConsentFormSchema.safeParse(parseForm(request.body));
    if (!parsedForm.success) return sendSignInEndedPage(reply);
    const form = parsedForm.data;
    if (!accountConsentPresentation(form.oauth_query)) {
      return sendSignInEndedPage(reply);
    }
    if (form.decision === "switch") {
      // Someone else signs in: this browser signs out of the account, and the app's request
      // starts again at the choice of provider. The apps this account signed in stay signed in.
      const signedOut = await signOutOfAccount(request);
      copySetCookies(reply, signedOut);
      if (!signedOut.ok) throw new ControlPlaneError("unauthorized", "Sign out failed");
      return restartAuthorization(reply, form.oauth_query, ["login_hint", "provider"]);
    }
    const response = await callAuth(auth, request, publicOrigin, "/oauth2/consent", {
      accept: true,
      oauth_query: form.oauth_query,
    });
    copySetCookies(reply, response);
    if (!response.ok) {
      if (response.status >= 500) {
        throw new ControlPlaneError("internal", "Authorization service failed");
      }
      return sendSignInEndedPage(reply);
    }
    const payload = ConsentRedirectResponseSchema.safeParse(await response.json());
    if (!payload.success) {
      throw new ControlPlaneError("internal", "Authorization service response is invalid");
    }
    return reply.redirect(new URL(payload.data.url, publicOrigin).toString());
  });
}

/** Where a sign-in goes on to: the page that asked for it, or an app's signed request. */
interface SignInTarget {
  readonly returnTo: URL | null;
  readonly oauthQuery: string;
}

const AuthErrorResponseSchema = z.object({ code: z.string().optional() });
const AuthRedirectResponseSchema = z.object({ url: z.url().optional() }).passthrough();
const ConsentRedirectResponseSchema = z
  .object({ redirect: z.literal(true), url: z.string().min(1) })
  .passthrough();

async function callAuth(
  auth: ControlPlaneAuth,
  request: FastifyRequest,
  publicOrigin: URL,
  path: string,
  body: unknown,
  omitCookies = false,
): Promise<Response> {
  const headers = toWebHeaders(request.headers);
  if (omitCookies) headers.delete("cookie");
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  headers.set("origin", publicOrigin.origin);
  return auth.handler(
    new Request(new URL(`${controlPlaneAuthPath}${path}`, publicOrigin), {
      body: JSON.stringify(body),
      headers,
      method: "POST",
    }),
  );
}

/**
 * The answer to an app whose person wasn't signed in (RFC 6749 section 4.1.2.1). The request's
 * signature says authorize already checked its client and the address it returns to.
 */
function refusedAuthorizationAnswer(
  signedQuery: string,
  publicOrigin: URL,
  error: "access_denied" | "server_error",
): string {
  const request = new URLSearchParams(signedQuery);
  const answer = new URL(request.get("redirect_uri") ?? "");
  answer.searchParams.set("error", error);
  const state = request.get("state");
  if (state) answer.searchParams.set("state", state);
  answer.searchParams.set("iss", publicOrigin.origin);
  return answer.toString();
}

/** An access token this issuer signed; UserInfo checks any other kind against its own records. */
const signedAccessToken = /^[\w-]+\.[\w-]+\.[\w-]+$/u;

/**
 * Every access token UserInfo reads, read the way it reads them: the Authorization header's under
 * any scheme or none, and a posted form's.
 */
function userInfoAccessTokens(request: FastifyRequest): string[] {
  const header = parseAccessTokenAuthorization(request.headers.authorization)?.token;
  const posted = request.method === "POST" ? parseForm(request.body).access_token : undefined;
  return [header, posted].filter((token): token is string => Boolean(token));
}

function toFetchRequest(request: FastifyRequest, publicOrigin: URL, requestUrl?: URL): Request {
  const method = request.method.toUpperCase();
  const headers = toWebHeaders(request.headers);
  const body =
    method === "GET" || method === "HEAD" ? undefined : serializeRequestBody(request.body);
  if (body !== undefined && !Buffer.isBuffer(request.body) && typeof request.body !== "string") {
    headers.delete("content-length");
  }
  return new Request(requestUrl ?? new URL(request.raw.url ?? request.url, publicOrigin), {
    ...(body === undefined ? {} : { body }),
    headers,
    method,
  });
}

function serializeRequestBody(body: unknown) {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return new Uint8Array(body);
  if (typeof body === "string") return body;
  return JSON.stringify(body);
}

function appleCallbackParameters(body: unknown): URLSearchParams {
  const data = parseForm(body);
  const parameters = new URLSearchParams();
  for (const name of ["code", "state", "user", "iss", "device_id"]) {
    if (data[name] !== undefined) parameters.set(name, data[name]);
  }
  if (data.error !== undefined) parameters.set("error", closedProviderError(data.error));
  return parameters;
}

/** Better Auth copies a provider's error into its redirect, so it only ever gets one of ours. */
function closedProviderError(error: string): "access_denied" | "server_error" {
  return declinedAtProvider.has(error) ? "access_denied" : "server_error";
}

function basicClientId(authorization: string | undefined): string | undefined {
  if (!authorization) return;
  try {
    return decodeBasicCredentials(authorization).clientId;
  } catch {
    return undefined;
  }
}

async function sendWebResponse(reply: FastifyReply, response: Response): Promise<FastifyReply> {
  for (const [name, value] of response.headers.entries()) {
    const normalized = name.toLowerCase();
    if (normalized !== "set-cookie" && normalized !== "content-length") {
      void reply.header(name, value);
    }
  }
  copySetCookies(reply, response);
  const bytes = Buffer.from(await response.arrayBuffer());
  return reply.status(response.status).send(bytes);
}

function copySetCookies(reply: FastifyReply, response: Response): void {
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) void reply.header("set-cookie", cookies);
}

/**
 * What the OAuth provider adds to an authorization request when it signs it for
 * the sign-in page. Without them it is the request the client made, which
 * authorize checks again in full: client, redirect, scope, state and PKCE.
 */
const signedQueryParameters = ["sig", "exp", "ba_iat", "ba_pl", "ba_param"] as const;

/** The OAuth provider refused a sign-in's signed query: expired, or not its own. */
async function signedQueryRefused(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    body.error === "invalid_signature"
  );
}

function assertAuthorizeRequestSecurity(request: FastifyRequest, publicOrigin: URL): void {
  const url = new URL(request.raw.url ?? request.url, publicOrigin);
  if (request.method !== "GET" || url.pathname !== `${controlPlaneAuthPath}/oauth2/authorize`) {
    return;
  }
  const state = url.searchParams.get("state");
  const challenge = url.searchParams.get("code_challenge");
  if (!state || state.length < 16 || state.length > 2_048) {
    throw new ControlPlaneError("bad_request", "OAuth state is required");
  }
  if (
    url.searchParams.get("code_challenge_method") !== "S256" ||
    !challenge ||
    !/^[A-Za-z0-9_-]{43,128}$/u.test(challenge)
  ) {
    throw new ControlPlaneError("bad_request", "S256 PKCE is required");
  }
}

/**
 * An app may open a person's cloud browser only on a sign-in from the last minutes, so a browser
 * left signed in to the Account days ago is no way to it. Whoever has just signed in notices
 * nothing. A request without a scope asks for all of its app's.
 */
function recentSignInRequest(request: FastifyRequest, url: URL): URL | undefined {
  const { body } = request;
  const post = request.method === "POST";
  const inUrl = (name: string) => url.searchParams.getAll(name);
  const query = inUrl("scope");
  // Each of them, whichever the sign-in server goes by. A body it cannot read here names none.
  const fields = new URLSearchParams(
    post && (typeof body === "string" || Buffer.isBuffer(body)) ? body.toString() : "",
  );
  const form = fields.getAll("scope");
  const here = [...inUrl("redirect_uri"), ...fields.getAll("redirect_uri")].some(answersOnLoopback);
  const own = (scope: string) => !scope.trim() || scope.split(/\s+/u).includes(browserAppScope);
  if (!here && (post ? form : query).length > 0 && ![...query, ...form].some(own)) return;
  if (post) throw new ControlPlaneError("bad_request", "Open this sign-in in a browser");
  const limit = freshAccountSessionMilliseconds / 1_000;
  const asked = url.searchParams.get("max_age") ?? "";
  const shorter = /^(?:0|[1-9]\d*)$/u.test(asked) && Number(asked) <= limit;
  const recent = new URL(url);
  recent.searchParams.set("max_age", shorter ? asked : String(limit));
  // An app that waits on this computer has no address of its own: the person says each time that
  // it is theirs (RFC 8252 §8.6).
  if (here) {
    const login = /\blogin\b/u.test(inUrl("prompt").join(" "));
    recent.searchParams.set("prompt", login ? "login consent" : "consent");
  }
  return recent;
}

/**
 * A person's browser opening a page, as opposed to a script or an API client
 * asking for data: it gets a page back when something fails.
 */
function isPageNavigation(request: FastifyRequest): boolean {
  const mode = request.headers["sec-fetch-mode"];
  if (mode !== undefined) return mode === "navigate";
  return (request.headers.accept ?? "").startsWith("text/html");
}

function normalizeHttpError(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly reason?: ControlPlaneErrorReason;
  readonly completedOperation?: ConnectOperationCompletion;
  readonly status: number;
} {
  if (error instanceof z.ZodError) {
    return { code: "bad_request", message: "Request is invalid", status: 400 };
  }
  if (error instanceof ControlPlaneError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.reason ? { reason: error.reason } : {}),
      ...(error.completedOperation ? { completedOperation: error.completedOperation } : {}),
      status: error.status,
    };
  }
  // Fastify refuses a body it can't read before any route sees it. That is the sender's to mend.
  if (
    error instanceof Error &&
    "code" in error &&
    String(error.code).startsWith("FST_ERR_CTP_") &&
    "statusCode" in error &&
    typeof error.statusCode === "number" &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  )
    return { code: "bad_request", message: "Request is invalid", status: error.statusCode };
  return { code: "internal", message: "Internal server error", status: 500 };
}

function rawQuery(url: string): string {
  const marker = url.indexOf("?");
  return marker === -1 ? "" : url.slice(marker + 1);
}
