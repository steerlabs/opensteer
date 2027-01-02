import { createHash, randomBytes } from "node:crypto";
import {
  anonymousClientAddress as sessionExchangeClientAddress,
  forwardingProxy,
} from "../identity/anonymous-client-address.js";
import {
  AccountHostSessionGrantSchema,
  type AccountHostSessionClientSurface,
} from "@opensteer/control-plane-protocol";
import { OpensteerError, type PersonalRemoteSessionDelivery } from "@opensteer/core";
import {
  SessionExchangeCredentialSchema,
  SessionExchangeRequestSchema,
  SessionExchangeResponseSchema,
  SessionStandingSchema,
  sessionExchangePath,
  type SessionExchangeCredential,
  type SessionExchangeCredentialKind,
} from "@opensteer/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { copyResponseHeaders } from "../identity/identity-routes.js";
import { apiRead, writeCookies } from "@opensteer/shared/browserCookies";
import type {
  PersonalRemoteAccessService,
  PersonalRemoteSessionExchange,
} from "./personal-remote-access-service.js";

/**
 * Goes on to the page itself. What the person wrote on the website while their computer was made
 * comes behind the `#` of this address, which only their browser reads, and goes on with them.
 */
const returnHome = `try{
 const path=sessionStorage.getItem("opensteer:bookmark");
 sessionStorage.removeItem("opensteer:bookmark");
 if(path){
   const page=new URL(path,location.origin);
   if(page.origin===location.origin) { location.replace(page.href); return; }
 }
}catch{}`;
const openHome = 'location.replace("/"+(location.hash.startsWith("#job=")?location.hash:""))';

/** Bounds the one exchange body: the largest arm carries a signed grant and a
 * signed route envelope, nothing that grows with deployment size. */
const maximumSessionExchangeBodyBytes = 24 * 1_024;

interface SessionExchangeContext {
  readonly clientAddress: string;
  readonly delivery: PersonalRemoteSessionDelivery;
  /** Origin header: the portal for a form POST, absent for a native client. */
  readonly requestOrigin: string | undefined;
  /** The access route this request actually arrived on. */
  readonly routeOrigin: string | undefined;
  readonly surface: AccountHostSessionClientSurface;
  /** Names the device in the session list; it grants nothing. */
  readonly userAgent: string | null;
}

/**
 * The portal's form post carries only the grant: a browser has no verified
 * route envelope to pin, and the Host binds the grant to its own live route.
 * Native clients must pin the envelope, so the wire schema keeps it required.
 */
type BrowserAccountConnectGrantCredential = Omit<
  Extract<SessionExchangeCredential, { readonly kind: "account-connect-grant" }>,
  "expectedRoute"
>;

type SessionExchangeArm = (
  credential: SessionExchangeCredential | BrowserAccountConnectGrantCredential,
  context: SessionExchangeContext,
) => Promise<PersonalRemoteSessionExchange>;

export interface SessionExchangeDependencies {
  readonly retryPortal?: string | undefined;
  readonly personalRemoteAccess?:
    | Pick<
        PersonalRemoteAccessService,
        "accountSessionExchangeEnabled" | "exchangeAccountSessionGrant" | "signInStands"
      >
    | undefined;
}

/**
 * Every credential arm this Deployment can actually honour.
 *
 * Availability is derived from the services that exist, never from a flag a
 * caller can influence. A Personal Deployment linked to an Account issuer has
 * the Connect grant arm; a self-hosted Deployment that signs its own users in
 * has none.
 */
export function availableSessionExchangeArms(
  dependencies: SessionExchangeDependencies,
): ReadonlyMap<SessionExchangeCredentialKind, SessionExchangeArm> {
  const arms = new Map<SessionExchangeCredentialKind, SessionExchangeArm>();
  const personal = dependencies.personalRemoteAccess;
  if (personal?.accountSessionExchangeEnabled()) {
    arms.set("account-connect-grant", async (credential, context) => {
      if (credential.kind !== "account-connect-grant") throw armMismatch();
      return personal.exchangeAccountSessionGrant({
        clientAddress: context.clientAddress,
        expectedRoute: "expectedRoute" in credential ? credential.expectedRoute : undefined,
        grant: credential.grant,
        portalOrigin: context.surface === "browser" ? context.requestOrigin : undefined,
        routeOrigin: context.routeOrigin,
        surface: context.surface,
        userAgent: context.userAgent,
      });
    });
  }
  return arms;
}

/**
 * Registers the single session-exchange contract, and only where at least one
 * arm exists. A Deployment with no exchangeable trust root does not answer on
 * this path at all, so "this Deployment cannot be entered with a credential"
 * is a routing fact rather than a per-handler check.
 *
 * Deliberately public: every arm's authority is the one-use, short-lived proof
 * in the body, which is exactly why no session can precede the call.
 */
export function registerSessionExchangeRoute(
  app: FastifyInstance,
  dependencies: SessionExchangeDependencies,
): void {
  const arms = availableSessionExchangeArms(dependencies);
  const personal = dependencies.personalRemoteAccess;
  if (arms.size === 0 || !personal) return;
  // A grant is still redeemed once. Only delivery to this browser can be repeated.
  const openings = new Map<
    string,
    { cookie: string; origin: string; result: Promise<Headers | null> }
  >();
  app.get(sessionExchangePath, apiRead(), async (request, reply) =>
    reply.header("cache-control", "no-store").send(
      SessionStandingSchema.parse({
        stands: await personal.signInStands(request.headers, sessionExchangeClientAddress(request)),
      }),
    ),
  );
  app.post(
    sessionExchangePath,
    {
      bodyLimit: maximumSessionExchangeBodyBytes,
      config: {
        browser: "protocol",
        // The Account portal submits a browser form, which cannot carry version headers.
        apiVersion: (request) =>
          mediaType(request.headers["content-type"]) === "application/x-www-form-urlencoded",
      },
    },
    async (request, reply) => {
      const media = mediaType(request.headers["content-type"]);
      const requestOrigin =
        typeof request.headers.origin === "string" ? request.headers.origin : undefined;
      const clientAddress = sessionExchangeClientAddress(request);
      // The route this request actually arrived on, read from the ingress the
      // Host already trusts rather than from anything the client states. A
      // native client sends no Origin at all, and a client-supplied one would
      // be the caller naming its own fence.
      const routeOrigin = exchangeRouteOrigin(request);
      const userAgent =
        typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : null;
      if (media === "application/x-www-form-urlencoded") {
        const form = parseSessionExchangeForm(request.body);
        if ("finish" in form) {
          if (!dependencies.retryPortal) throw invalidSessionExchangeForm();
          const entry = openings.get(form.finish);
          if (
            !entry ||
            requestOrigin !== entry.origin ||
            routeOrigin !== entry.origin ||
            !request.headers.cookie?.split(/; */u).includes(entry.cookie)
          )
            return reply.code(403).send();
          const headers = await entry.result;
          if (!headers || !openings.has(form.finish)) return reply.code(403).send();
          copyResponseHeaders(reply, headers);
          writeCookies(
            reply,
            `__Host-opensteer.open.${form.finish}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`,
          );
          return reply.header("cache-control", "no-store").code(204).send();
        }
        const { grant, wake } = form;
        if (wake && !dependencies.retryPortal) throw invalidSessionExchangeForm();
        const credential: BrowserAccountConnectGrantCredential = {
          grant: AccountHostSessionGrantSchema.parse(grant),
          kind: "account-connect-grant",
        };
        const arm = arms.get("account-connect-grant");
        if (!arm) throw unavailableArm("account-connect-grant");
        if (wake && dependencies.retryPortal && openings.size >= 64) return reply.code(503).send();
        const result = arm(credential, {
          clientAddress,
          delivery: "cookie",
          requestOrigin,
          routeOrigin,
          surface: "browser",
          userAgent,
        });
        const navigation =
          request.headers["sec-fetch-mode"] === "navigate" &&
          request.headers["sec-fetch-dest"] === "document";
        if (
          navigation &&
          wake &&
          routeOrigin &&
          requestOrigin &&
          requestOrigin === dependencies.retryPortal
        ) {
          const id = randomBytes(16).toString("hex");
          const cookie = `__Host-opensteer.open.${id}=${randomBytes(32).toString("hex")}`;
          openings.set(id, {
            cookie,
            origin: routeOrigin,
            result: result.then(
              (r) => r.headers,
              () => null,
            ),
          });
          setTimeout(() => openings.delete(id), 60_000).unref();
          writeCookies(reply, `${cookie}; Max-Age=60; Path=/; HttpOnly; Secure; SameSite=Strict`);
          const script = `(async()=>{
            for(let i=0;i<8;i++){
              try{
                const response=await fetch("${sessionExchangePath}",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:"finish=${id}",redirect:"error"});
                if(response.status===204){
                  try{sessionStorage.setItem("homeWake","${wake}")}catch{}
                  ${returnHome}${openHome};return
                }
                if(response.status<500)break;
              }catch{}
              await new Promise(done=>setTimeout(done,1000));
            }
            document.getElementById("status").textContent="Couldn’t finish connecting. Open Opensteer again from your Account.";
          })()`;
          return reply
            .header("cache-control", "no-store")
            .header("referrer-policy", "no-referrer")
            .header(
              "content-security-policy",
              `default-src 'none'; connect-src 'self'; script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
            )
            .type("text/html; charset=utf-8")
            .send(
              `<!doctype html><title>Opening Opensteer</title><p id="status">Still connecting. Leave this tab open and Opensteer will try again.</p><script>${script}</script>`,
            );
        }
        copyResponseHeaders(reply, (await result).headers);
        // A redirect keeps the Account's cross-site Fetch Metadata. The Home then
        // serves Standard even to someone who chose a custom interface. Finish a
        // top-level sign-in here so the Home opens its own page with its new cookie.
        if (navigation) {
          const script =
            wake && dependencies.retryPortal && requestOrigin === dependencies.retryPortal
              ? `(()=>{try{sessionStorage.setItem("homeWake","${wake}")}catch{}${returnHome}${openHome}})()`
              : openHome;
          const openHomeSource = `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
          return reply
            .header("cache-control", "no-store")
            .header("referrer-policy", "no-referrer")
            .header(
              "content-security-policy",
              `default-src 'none'; script-src ${openHomeSource}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
            )
            .type("text/html; charset=utf-8")
            .send(
              `<!doctype html><script>${script}</script><noscript><meta http-equiv="refresh" content="0; url=/"></noscript><title>Opening Opensteer</title><a href="/">Open Opensteer</a>`,
            );
        }
        return reply.header("cache-control", "no-store").redirect("/", 303);
      }
      if (media !== "application/json") throw badContentType();
      const body = SessionExchangeRequestSchema.parse(request.body);
      const credential = SessionExchangeCredentialSchema.parse(body.credential);
      const arm = arms.get(credential.kind);
      if (!arm) throw unavailableArm(credential.kind);
      const result = await arm(credential, {
        clientAddress,
        delivery: body.credentialDelivery,
        requestOrigin,
        routeOrigin,
        // The client declares the delivery it can hold, never the surface it
        // is. Naming the surface the declaration implies is what makes a
        // signed desktop grant asking for a header credential — or a phone's
        // grant asking for a cookie — fail the grant's own surface check.
        surface: jsonExchangeSurfaces[body.credentialDelivery],
        userAgent,
      });
      copyResponseHeaders(reply, result.headers);
      return reply.header("cache-control", "no-store").send(
        SessionExchangeResponseSchema.parse(
          result.issued.delivery === "header"
            ? {
                credential: result.issued.credential,
                credentialDelivery: "header",
                schemaVersion: 2,
                session: result.issued.session,
              }
            : {
                credentialDelivery: "cookie",
                schemaVersion: 2,
                session: result.issued.session,
              },
        ),
      );
    },
  );
}

/**
 * The signed client surface a JSON exchange is claiming, the inverse of the one
 * delivery rule. A `Record` of the delivery union means a new delivery cannot
 * be added without naming the surface that may ask for it, and
 * `session-exchange-routes.test.ts` pins the two directions to each other.
 */
export const jsonExchangeSurfaces = {
  cookie: "desktop",
  header: "native",
} as const satisfies Record<
  PersonalRemoteSessionDelivery,
  Exclude<AccountHostSessionClientSurface, "browser">
>;

function unavailableArm(kind: SessionExchangeCredentialKind): OpensteerError {
  return new OpensteerError({
    code: "not_found",
    message: `This Opensteer does not accept the ${kind} credential`,
  });
}

function armMismatch(): Error {
  return new Error("A session-exchange arm received a credential of another kind");
}

function mediaType(value: string | undefined): string {
  return value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function badContentType(): OpensteerError {
  return new OpensteerError({
    code: "bad_request",
    message: "Session exchange requires JSON or an application/x-www-form-urlencoded form",
  });
}

function parseSessionExchangeForm(
  body: unknown,
): { finish: string } | { grant: string; wake: string | null } {
  if (!Buffer.isBuffer(body) || body.byteLength > maximumSessionExchangeBodyBytes) {
    throw invalidSessionExchangeForm();
  }
  let serialized: string;
  try {
    serialized = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch (error) {
    throw new OpensteerError({
      cause: error,
      code: "bad_request",
      message: "Session exchange form is invalid",
    });
  }
  const form = new URLSearchParams(serialized);
  const finish = form.get("finish");
  if (finish && form.size === 1 && /^[a-f0-9]{32}$/u.test(finish)) return { finish };
  const wake = form.get("wake");
  if (
    (wake !== null && (!/^[a-f0-9]{64}$/u.test(wake) || form.getAll("wake").length !== 1)) ||
    [...form.keys()].some((key) => key !== "grant" && key !== "wake") ||
    form.getAll("grant").length !== 1
  ) {
    throw invalidSessionExchangeForm();
  }
  return { grant: form.get("grant") ?? "", wake };
}

function invalidSessionExchangeForm(): OpensteerError {
  return new OpensteerError({
    code: "bad_request",
    message: "Session exchange form is invalid",
  });
}

/**
 * The access route this request states it arrived on, from the request
 * authority and the forwarded protocol. Shared by both media types.
 *
 * **This is not peer authentication, and must not be read as any.** `Host` and
 * `X-Forwarded-Proto` are request headers: anything that can reach the
 * loopback listener at all can write them, so a caller already holding a valid
 * grant can redeem it without having traversed the HTTPS route.
 * Enforcing otherwise needs an authenticated ingress the Host does not have.
 * The forwarded protocol is believed only from the configured proxy on this
 * computer's loopback interface; from anywhere else the socket's own protocol
 * stands.
 *
 * What the comparison does buy, and why every arm keeps it: the exchange is
 * pinned to one signed route origin and generation, so the session it mints
 * carries that fence into `personalRemoteSessions` and dies with the next
 * rotation. The proofs themselves — the Account's signature over the grant, the
 * one-use `jti` tombstone, the envelope
 * hash and the generation equality — are what authorise the exchange, and none
 * of them depends on these headers.
 */
export function exchangeRouteOrigin(request: FastifyRequest): string {
  const host = request.headers.host;
  const forwardedProtocol =
    forwardingProxy(request) === "none" ? undefined : request.headers["x-forwarded-proto"];
  if (
    typeof host !== "string" ||
    host.length > 253 ||
    host.includes(",") ||
    (forwardedProtocol !== undefined && forwardedProtocol !== "https")
  ) {
    throw new OpensteerError({ code: "forbidden", message: "Connect route is invalid" });
  }
  const protocol = forwardedProtocol === "https" ? "https:" : `${request.protocol}:`;
  try {
    return new URL(`${protocol}//${host}`).origin;
  } catch (error) {
    throw new OpensteerError({
      cause: error,
      code: "forbidden",
      message: "Connect route is invalid",
    });
  }
}
