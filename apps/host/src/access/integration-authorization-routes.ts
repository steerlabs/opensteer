import { writeCookies } from "@opensteer/shared/browserCookies";
import { renderBrowserPage, statusPageBody } from "@opensteer/shared/browserPage";
import {
  integrationAuthorizationBrowserReturn,
  IntegrationAuthorizationAttemptIdSchema,
} from "@opensteer/integration-core";
import type {
  IntegrationAuthAttemptFailureReason,
  IntegrationAuthAttemptFlow,
} from "@opensteer/integration-core/ports";
import { OpensteerError, type DeploymentId } from "@opensteer/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { unversionedRoute } from "../server/unversioned-route.js";
import { z } from "zod";
import type { HostAuthenticator } from "../identity/auth.js";
import {
  integrationAuthAttemptLifetimeMilliseconds,
  type IntegrationAuthAttemptLifecycle,
} from "../access/integration-auth-attempt-service.js";

const AttemptParamsSchema = z.strictObject({
  attemptId: IntegrationAuthorizationAttemptIdSchema,
});
const LaunchQuerySchema = z.strictObject({
  ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
});

export interface IntegrationAuthorizationRpcOptions {
  readonly attempts: IntegrationAuthAttemptLifecycle;
  readonly authenticator: HostAuthenticator;
  readonly deploymentId: DeploymentId;
  readonly plugins?: import("../plugins/plugin-oauth-service.js").PluginOAuthService;
}

export function registerIntegrationAuthorizationRoutes(
  app: FastifyInstance,
  options: IntegrationAuthorizationRpcOptions,
): void {
  app.get<{ Params: { attemptId: string } }>(
    "/v1/integration-authorizations/:attemptId/launch",
    // A browser tab opens it; the one-use ticket is its authority.
    { config: { ...unversionedRoute, browser: "protocol" } },
    async (request, reply) => {
      const { attemptId } = AttemptParamsSchema.parse(request.params);
      const { ticket } = LaunchQuerySchema.parse(request.query);
      await options.plugins?.validateLaunch(attemptId);
      const launched = await options.attempts.launch({ id: attemptId, launchTicket: ticket });
      if (!launched) throw unavailableAttempt();
      // A sign-in through the Account service launches from any origin that
      // reaches this Host; its ticket is the authority. One the provider returns
      // to this Host's own callback is finished only by the browser holding the
      // binding cookie set here, so it launches on that callback's origin and is
      // refused before the provider elsewhere. Its ticket is spent either way: a
      // launch from another origin could never have completed it.
      const returnsHere = returnsToHost(launched, options.authenticator.publicOrigin);
      if (returnsHere) {
        options.authenticator.requireCanonicalSurface(request.headers);
        writeCookies(
          reply,
          authorizationBindingCookie(
            attemptId,
            launched.browserBinding,
            new URL(options.authenticator.publicOrigin).protocol === "https:",
          ),
        );
      }
      return reply
        .header("cache-control", "no-store")
        .header("pragma", "no-cache")
        .header("referrer-policy", "no-referrer")
        .code(303)
        .redirect(launched.authorizationUrl);
    },
  );
}

interface ResultPage {
  readonly title: string;
  readonly detail: string;
}

interface OAuthCallbackOutcome {
  readonly failureReason?: IntegrationAuthAttemptFailureReason;
  readonly returnPath: string;
  readonly status: "completed" | "denied" | "failed";
  readonly surface: "desktop" | "native" | "web";
  /** What the page says where it ends in the browser; absent, the words for a connected account. */
  readonly page?: ResultPage;
}

/**
 * Registers one sign-in callback. The step order is security-bearing: read the opaque
 * state, identify the attempt, require the launch cookie, then claim the attempt (which spends the
 * state exactly once) before any response validation or token exchange runs.
 */
export function registerOAuthCallbackRoute<Id, Prepared>(
  app: FastifyInstance,
  options: {
    readonly attemptIdSchema: z.ZodType<Id, unknown>;
    readonly authenticator: HostAuthenticator;
    readonly deploymentId?: DeploymentId;
    readonly handle: (input: {
      readonly attemptId: Id;
      readonly browserBinding: string;
      readonly parameters: URLSearchParams;
      readonly prepared: Prepared;
      readonly state: string;
    }) => Promise<OAuthCallbackOutcome>;
    readonly identify: (state: string) => Promise<unknown>;
    readonly path: string;
    readonly prepare: (request: FastifyRequest) => Prepared;
    /** What the page says of a sign-in that is over, unknown, or another browser's. */
    readonly over?: ResultPage;
  },
): void {
  const fail = (reply: FastifyReply) =>
    failIntegrationAuthorizationBrowser(reply, null, options.over);
  // The provider redirects the person's browser here.
  app.get(
    options.path,
    { config: { ...unversionedRoute, browser: "integration-return" } },
    async (request, reply) => {
      options.authenticator.requireCanonicalSurface(request.headers);
      const prepared = options.prepare(request);
      const parameters = new URL(request.url, "https://opensteer.invalid").searchParams;
      let state: string;
      try {
        state = callbackState(parameters);
      } catch {
        return fail(reply);
      }
      const parsedId = options.attemptIdSchema.safeParse(await options.identify(state));
      if (!parsedId.success) return fail(reply);
      const attemptId = parsedId.data;
      const browserBinding = readIntegrationAuthorizationBinding(
        request.headers.cookie,
        String(attemptId),
        new URL(options.authenticator.publicOrigin).protocol === "https:",
      );
      if (!browserBinding) return fail(reply);
      try {
        const result = await options.handle({
          attemptId,
          browserBinding,
          parameters,
          prepared,
          state,
        });
        if (result.status === "failed") {
          request.log.warn(
            { attemptId, failureReason: result.failureReason ?? "exchange-failed" },
            "Sign-in callback failed",
          );
        }
        return finishIntegrationAuthorizationBrowser(reply, {
          attemptId: String(attemptId),
          ...(options.deploymentId ? { deploymentId: options.deploymentId } : {}),
          publicOrigin: options.authenticator.publicOrigin,
          ...(result.failureReason ? { failureReason: result.failureReason } : {}),
          returnPath: result.returnPath,
          status: result.status,
          surface: result.surface,
          ...(result.page ? { page: result.page } : {}),
        });
      } catch {
        request.log.warn({ attemptId }, "Sign-in callback failed");
        clearIntegrationAuthorizationBinding(
          reply,
          String(attemptId),
          options.authenticator.publicOrigin,
        );
        return fail(reply);
      }
    },
  );
}

export function readIntegrationAuthorizationBinding(
  cookieHeader: string | readonly string[] | undefined,
  attemptId: string,
  secure: boolean,
): string | null {
  const header = typeof cookieHeader === "string" ? cookieHeader : cookieHeader?.[0];
  if (!header) return null;
  const name = authorizationBindingCookieName(attemptId, secure);
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : null;
  }
  return null;
}

export function clearIntegrationAuthorizationBinding(
  reply: FastifyReply,
  attemptId: string,
  publicOrigin: string,
): FastifyReply {
  const secure = new URL(publicOrigin).protocol === "https:";
  writeCookies(
    reply,
    `${authorizationBindingCookieName(attemptId, secure)}=; Path=${secure ? "/" : "/v1"}; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
  );
  return reply;
}

export function finishIntegrationAuthorizationBrowser(
  reply: FastifyReply,
  input: {
    readonly attemptId: string;
    readonly failureReason?: IntegrationAuthAttemptFailureReason;
    readonly deploymentId?: DeploymentId;
    readonly publicOrigin: string;
    readonly returnPath: string;
    readonly status: "completed" | "denied" | "failed";
    readonly surface: "desktop" | "native" | "web";
    readonly page?: ResultPage;
  },
) {
  clearIntegrationAuthorizationBinding(reply, input.attemptId, input.publicOrigin);
  const destination = integrationAuthorizationBrowserReturn({
    attemptId: input.attemptId,
    canonicalOrigin: input.publicOrigin,
    ...(input.deploymentId ? { deploymentId: input.deploymentId } : {}),
    returnPath: input.returnPath,
    surface: input.surface,
  });
  if (destination.kind === "redirect") {
    return reply
      .code(303)
      .header("cache-control", "no-store")
      .header("referrer-policy", "no-referrer")
      .redirect(destination.location);
  }
  if (destination.kind === "open-app") {
    // App-finish returns belong to Account; direct callbacks never carry a proof.
    throw new TypeError("A direct OAuth callback cannot request an Account app return");
  }
  const completed = input.status === "completed";
  return reply
    .code(completed ? 200 : 400)
    .header("cache-control", "no-store")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'")
    .header("content-type", "text/html; charset=utf-8")
    .header("referrer-policy", "no-referrer")
    .header("x-content-type-options", "nosniff")
    .send(
      resultPage(
        completed,
        input.failureReason === "provider-identity-already-connected" ? input.failureReason : null,
        input.page,
      ),
    );
}

export function failIntegrationAuthorizationBrowser(
  reply: FastifyReply,
  failureCode: "provider-identity-already-connected" | null = null,
  page?: ResultPage,
) {
  return reply
    .code(400)
    .header("cache-control", "no-store")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'")
    .header("content-type", "text/html; charset=utf-8")
    .header("referrer-policy", "no-referrer")
    .header("x-content-type-options", "nosniff")
    .send(resultPage(false, failureCode, page));
}

/** The one opaque state value that locates an attempt; provider extensions are read later. */
function callbackState(parameters: URLSearchParams): string {
  const states = parameters.getAll("state");
  if (states.length !== 1 || !/^[A-Za-z0-9_-]{43}$/u.test(states[0]!))
    throw new TypeError("The sign-in response state is invalid");
  return states[0]!;
}

/** Whether the stored authorization sends the browser back to this Host's own origin. */
function returnsToHost(
  launched: { readonly authorizationUrl: string; readonly flow: IntegrationAuthAttemptFlow },
  publicOrigin: string,
): boolean {
  const redirect = new URL(launched.authorizationUrl).searchParams.get(
    launched.flow === "company" ? "return" : "redirect_uri",
  );
  if (redirect === null) return false;
  try {
    return new URL(redirect).origin === new URL(publicOrigin).origin;
  } catch {
    return true;
  }
}

function authorizationBindingCookie(
  attemptId: string,
  browserBinding: string,
  secure: boolean,
): string {
  const maxAge = Math.ceil(integrationAuthAttemptLifetimeMilliseconds / 1_000);
  return `${authorizationBindingCookieName(attemptId, secure)}=${browserBinding}; Path=${secure ? "/" : "/v1"}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

function authorizationBindingCookieName(attemptId: string, secure: boolean): string {
  return `${secure ? "__Host-" : ""}opensteer_integration_authorization_${attemptId.replaceAll("-", "_")}`;
}

/**
 * Where a provider sign-in that cannot return to the app ends: in the same
 * skin as the Account's pages. This Host does not serve the app's fonts here,
 * so the page wears the platform's own.
 */
function resultPage(
  completed: boolean,
  failureCode: "provider-identity-already-connected" | null = null,
  page?: ResultPage,
): string {
  const title = page?.title ?? (completed ? "Connected" : "Not connected");
  return renderBrowserPage({
    body: statusPageBody(
      completed
        ? {
            detail: page?.detail ?? "Go back to Opensteer. You can close this tab.",
            mark: "check",
            title,
            tone: "ok",
          }
        : {
            detail:
              page?.detail ??
              (failureCode === "provider-identity-already-connected"
                ? "This account is already connected by another user. Ask them to disconnect it, or go back to Opensteer and connect with your own provider app."
                : "Go back to Opensteer to see why or try again. You can close this tab."),
            mark: "alert",
            title,
            tone: "warn",
          },
    ),
    title: `${title} · Opensteer`,
  });
}

function unavailableAttempt(): OpensteerError {
  return new OpensteerError({
    code: "not_found",
    message: "This sign-in is invalid, expired, or already used",
  });
}
