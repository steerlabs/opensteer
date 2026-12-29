import { apiRead, protocolRoute, writeCookies } from "@opensteer/shared/browserCookies";
import type { AgentCommandActivity } from "@opensteer/core";
import type { CommandActivityOf, CommandActivitySpan } from "../../commands/activity.js";
import {
  agentOperationCursor,
  agentTasks,
  agentStops,
  findAgentOperation,
  latestAgentOperations,
  listAgentOperations,
} from "@opensteer/database";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { ConnectionCaller } from "../agent-caller.js";
import type { AgentConnectionId, AuthSessionId, UserId } from "@opensteer/core";
import { companyNotAllowedReason, AgentConnectionIdSchema, OpensteerError } from "@opensteer/core";
import {
  AgentConnectionConsentSchema,
  rpcSuccess,
  type AgentConnectionRoute,
  type HostApiHandlers,
  type HostApiCommand,
  type HostApiServerContext,
} from "@opensteer/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { exchangeRouteOrigin } from "../../access/session-exchange-routes.js";
import { edgeRouteClientAddress } from "../../identity/anonymous-client-address.js";
import {
  ConnectionOAuth,
  ConnectionOAuthError,
  ConnectionOAuthRedirectError,
  mcpBrowserCookie,
  mcpBrowserCookieSeconds,
  mcpSecureBrowserCookie,
  mcpIssuerPath,
  mcpLegacyResourceMetadataPath,
  mcpLegacyResourcePath,
  mcpScopes,
  mcpStatusPath,
  mcpResourcePath,
  mcpResourceMetadataPath,
  mcpServerMetadataPath,
  withConnectionIdentity,
} from "./connection-oauth.js";
import { connectionCredentialPrefix } from "./connection-authenticator.js";

export interface ConnectionRoutesOptions {
  readonly oauth: ConnectionOAuth;
  readonly canonicalOrigin: string;
  readonly loopbackOriginAliases: boolean;
  readonly remoteOrigin?: (() => Promise<string | null>) | undefined;
  readonly remoteOrigins?: (() => Promise<readonly string[]>) | undefined;
  /**
   * Whether one more unauthenticated sign-in request from this client address fits its limit
   * (`signInClientAddress`). Absent, nothing is limited (tests).
   */
  readonly admit?: (kind: ConnectionRouteLimit, address: string) => Promise<boolean>;
}
/** The unauthenticated sign-in endpoints that are limited per client address. */
export type ConnectionRouteLimit = "authorize" | "register" | "token";
/** Requests per minute from one client address. */
export const connectionRouteLimits: Readonly<Record<ConnectionRouteLimit, number>> = {
  authorize: 20,
  register: 20,
  token: 60,
};

async function allowedRemoteOrigins(options: ConnectionRoutesOptions): Promise<readonly string[]> {
  if (options.remoteOrigins) return options.remoteOrigins();
  const single = await options.remoteOrigin?.();
  return single ? [single] : [];
}

/** Headers select an allowed route and its kind (`local` vs `remote`), never the owner or consent. */
export async function connectionRequestTarget(
  request: FastifyRequest,
  options: ConnectionRoutesOptions,
): Promise<{ readonly origin: string; readonly route: AgentConnectionRoute }> {
  const origin = exchangeRouteOrigin(request);
  const url = new URL(origin);
  if (
    typeof request.headers.host !== "string" ||
    request.headers.host.toLowerCase() !== url.host.toLowerCase()
  )
    throw forbiddenRoute();
  const canonical = new URL(options.canonicalOrigin);
  if (origin === options.canonicalOrigin) {
    const local =
      url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return { origin, route: local ? "local" : "remote" };
  }
  if (
    options.loopbackOriginAliases &&
    url.protocol === "http:" &&
    url.port === canonical.port &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    return { origin, route: "local" };
  if (url.protocol === "https:" && (await allowedRemoteOrigins(options)).includes(origin))
    return { origin, route: "remote" };
  throw forbiddenRoute();
}

/** Headers select an allowed route, never the owner or their consent. */
export async function connectionRequestOrigin(
  request: FastifyRequest,
  options: ConnectionRoutesOptions,
): Promise<string> {
  return (await connectionRequestTarget(request, options)).origin;
}
/**
 * The client address a sign-in request counts against, as far as the route it arrived by vouches
 * for it: the tunnel's edge writes `cf-connecting-ip` only on the account route (Remote access),
 * so only there is it believed; a request on the Home's own origin is counted by its socket.
 */
async function signInClientAddress(
  request: FastifyRequest,
  origin: string,
  options: ConnectionRoutesOptions,
): Promise<string> {
  const throughEdge =
    origin !== options.canonicalOrigin && (await allowedRemoteOrigins(options)).includes(origin);
  return edgeRouteClientAddress(request, throughEdge);
}
function forbiddenRoute() {
  return new OpensteerError({
    code: "forbidden",
    message: "The MCP connection route is not available.",
  });
}

export function registerConnectionRoutes(
  app: FastifyInstance,
  options: ConnectionRoutesOptions,
): void {
  const { oauth } = options;
  app.addHook("onClose", async () => oauth.close());
  const getTarget = (request: FastifyRequest) => connectionRequestTarget(request, options);
  const getOrigin = (request: FastifyRequest) => connectionRequestOrigin(request, options);
  app.addHook("onRequest", async (request, reply) => {
    const path = request.routeOptions.url;
    const isPublicPath = path === mcpResourcePath;
    const isLegacyPath = path === mcpLegacyResourcePath;
    if (!isPublicPath && !isLegacyPath) return;
    const header = request.headers.authorization;
    const isConnectionBearer =
      typeof header === "string" &&
      /^Bearer /i.test(header) &&
      header.slice(7).startsWith(connectionCredentialPrefix);
    // On `/internal/v1/mcp`, Runs and programs reach this path with internal tokens; pass those
    // through untouched. On public `/mcp`, only connected agents (`ost_mcp_`) are ever accepted.
    if (isLegacyPath && header && !isConnectionBearer) return;
    const target = await getTarget(request);
    const { origin, route } = target;
    const metadataPath = isPublicPath ? mcpResourceMetadataPath : mcpLegacyResourceMetadataPath;
    const recordAttempt = async (
      reason: "no-credential" | "rejected-credential" | "other-credential",
    ) => {
      const address = await signInClientAddress(request, origin, options);
      const userAgent =
        typeof request.headers["user-agent"] === "string"
          ? request.headers["user-agent"]
          : undefined;
      oauth.attempts.record({ address, userAgent, route, reason });
    };
    if (!header) {
      await recordAttempt("no-credential");
      return reply
        .code(401)
        .header("www-authenticate", challenge(origin, metadataPath))
        .send({ error: "unauthorized" });
    }
    if (!isConnectionBearer) {
      await recordAttempt("other-credential");
      return reply
        .code(401)
        .header("www-authenticate", challenge(origin, metadataPath))
        .send({ error: "unauthorized" });
    }
    // Route-kind binding is checked once for this request; the MCP handler
    // forwards this caller through authInfo, never through a transport session.
    try {
      const connection = await oauth.authenticator.authenticate(header.slice(7), route);
      const caller: ConnectionCaller = {
        ...connection,
        kind: "connection",
        key: `connection:${connection.connectionId}`,
        // Its row as every authenticated connection carries it: the consent it gave decides what
        // it is listed and what it may call, by one predicate (B5).
        agentConnection: {
          agentConnectionId: connection.connectionId,
          grant: connection.grant,
          grantRevision: connection.grantRevision,
          consentVersion: connection.consentVersion,
          accessMode: connection.accessMode,
          bridgeSenders: null,
        },
      };
      (request.raw as typeof request.raw & { auth?: AuthInfo }).auth = {
        token: header.slice(7),
        clientId: caller.key,
        scopes: [],
        extra: { caller, connectionOrigin: origin },
      };
    } catch (error) {
      // Its sign-in is good, so asking for another one would only send the agent around in circles.
      if (error instanceof OpensteerError && error.reason === companyNotAllowedReason)
        return reply.code(403).send({ error: "access_denied", error_description: error.message });
      await recordAttempt("rejected-credential");
      return reply
        .code(401)
        .header("www-authenticate", challenge(origin, metadataPath))
        .send({ error: "unauthorized" });
    }
  });
  const rootMetadataPath = "/.well-known/oauth-authorization-server";
  const serverMetadataPaths = [mcpServerMetadataPath];
  if (!app.hasRoute({ method: "GET", url: rootMetadataPath }))
    serverMetadataPaths.push(rootMetadataPath);
  app.addHook("onSend", async (request, reply, payload) => {
    const path = request.routeOptions.url;
    if (
      path === mcpResourceMetadataPath ||
      path === mcpLegacyResourceMetadataPath ||
      serverMetadataPaths.includes(path ?? "") ||
      path === "/.well-known/oauth-protected-resource" ||
      path === `${mcpIssuerPath}/register` ||
      path === `${mcpIssuerPath}/token`
    ) {
      reply.header("access-control-allow-origin", "*");
    }
    if ((path === mcpResourcePath || path === mcpLegacyResourcePath) && reply.statusCode === 401) {
      const metadataPath =
        path === mcpResourcePath ? mcpResourceMetadataPath : mcpLegacyResourceMetadataPath;
      reply.header("www-authenticate", challenge(await getOrigin(request), metadataPath));
    }
    return payload;
  });
  for (const path of [mcpResourceMetadataPath, "/.well-known/oauth-protected-resource"])
    app.get(path, apiRead(), async (request, reply) => {
      const origin = await getOrigin(request);
      return reply.header("cache-control", "no-store").send({
        resource: origin + mcpResourcePath,
        authorization_servers: [origin + mcpIssuerPath],
        bearer_methods_supported: ["header"],
        resource_name: "Opensteer",
        scopes_supported: [...mcpScopes],
      });
    });
  app.get(mcpLegacyResourceMetadataPath, apiRead(), async (request, reply) => {
    const origin = await getOrigin(request);
    return reply.header("cache-control", "no-store").send({
      resource: origin + mcpLegacyResourcePath,
      authorization_servers: [origin + mcpIssuerPath],
      bearer_methods_supported: ["header"],
      resource_name: "Opensteer",
      scopes_supported: [...mcpScopes],
    });
  });
  for (const path of serverMetadataPaths)
    app.get(path, apiRead(), async (request, reply) => {
      const issuer = (await getOrigin(request)) + mcpIssuerPath;
      return reply.header("cache-control", "no-store").send({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [...mcpScopes],
        authorization_response_iss_parameter_supported: true,
      });
    });
  // Keep OAuth errors and responses away from generic error serializers and logs.
  app.register(async (routes) => {
    for (const path of [`${mcpIssuerPath}/register`, `${mcpIssuerPath}/token`])
      routes.options(path, protocolRoute(), async (_request, reply) =>
        reply
          .header("access-control-allow-methods", "POST, OPTIONS")
          .header("access-control-allow-headers", "Content-Type")
          .code(204)
          .send(),
      );
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof ConnectionOAuthRedirectError)
        return reply
          .header("cache-control", "no-store")
          .header("referrer-policy", "no-referrer")
          .redirect(error.redirect, 303);
      const status =
        error instanceof ConnectionOAuthError
          ? error.status
          : error instanceof OpensteerError && error.code === "unauthorized"
            ? 401
            : error instanceof OpensteerError && error.code === "forbidden"
              ? 403
              : 400;
      return reply
        .code(status)
        .header("cache-control", "no-store")
        .header("referrer-policy", "no-referrer")
        .send({ error: error instanceof ConnectionOAuthError ? error.error : "invalid_request" });
    });
    const admit = async (kind: ConnectionRouteLimit, address: string) => {
      if (options.admit && !(await options.admit(kind, address)))
        throw new ConnectionOAuthError("temporarily_unavailable", 429);
    };
    const addressOf = (request: FastifyRequest, origin: string) =>
      signInClientAddress(request, origin, options);
    routes.post(
      `${mcpIssuerPath}/register`,
      { config: { browser: "action" }, bodyLimit: 16_384 },
      async (request, reply) => {
        const origin = await getOrigin(request);
        const address = await addressOf(request, origin);
        await admit("register", address);
        oauth.attempts.signInStarted(address);
        return reply
          .code(201)
          .header("cache-control", "no-store")
          .send(oauth.register(request.body));
      },
    );
    routes.get(`${mcpIssuerPath}/authorize`, apiRead(), async (request, reply) => {
      const parameters = new URL(request.url, options.canonicalOrigin).searchParams;
      const { origin, route } = await getTarget(request);
      const address = await addressOf(request, origin);
      await admit("authorize", address);
      oauth.attempts.signInStarted(address);
      // A new binding for each sign-in: a value this browser already sends is never reused.
      const started = await oauth.authorize(origin, uniqueParameters(parameters), address, route);
      writeCookies(reply, setBrowserCookie(origin, started.browser));
      return reply
        .header("cache-control", "no-store")
        .header("referrer-policy", "no-referrer")
        .redirect(started.location, 303);
    });
    // Only the browser that started a sign-in, by its cookie, reads it or finishes it: a request
    // id alone (from a link, a QR code or a log) learns nothing and gets no code. Redemption
    // still needs PKCE.
    routes.get(
      `${mcpIssuerPath}/complete`,
      { config: { browser: "mcp-return" } },
      async (request, reply) => {
        const input = z
          .object({ request: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
          .parse(uniqueParameters(new URL(request.url, options.canonicalOrigin).searchParams));
        const origin = await getOrigin(request);
        const redirect = oauth.complete(
          input.request,
          origin,
          browserCookie(request, origin) ?? "",
        );
        return reply
          .header("cache-control", "no-store")
          .header("referrer-policy", "no-referrer")
          .redirect(redirect, 303);
      },
    );
    // The page that started a sign-in reads its code here, and waits here for the person's
    // answer on any device; each request is held a bounded while by a bounded number of waiters.
    routes.get(mcpStatusPath, apiRead(), async (request, reply) => {
      const input = z
        .object({
          request: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
          wait: z.literal("1").optional(),
        })
        .parse(uniqueParameters(new URL(request.url, options.canonicalOrigin).searchParams));
      const origin = await getOrigin(request);
      const gone = new AbortController();
      const abandon = () => gone.abort();
      // The response closing before it was written means the page went away.
      reply.raw.once("close", abandon);
      try {
        const status = await oauth.status(
          input.request,
          origin,
          browserCookie(request, origin) ?? "",
          input.wait === "1",
          await addressOf(request, origin),
          gone.signal,
        );
        return reply
          .header("cache-control", "no-store")
          .header("referrer-policy", "no-referrer")
          .send(status);
      } finally {
        reply.raw.off("close", abandon);
      }
    });
    routes.post(
      `${mcpIssuerPath}/token`,
      { config: { browser: "action" }, bodyLimit: 24_576 },
      async (request, reply) => {
        const { origin, route } = await getTarget(request);
        await admit("token", await addressOf(request, origin));
        const media = request.headers["content-type"]?.split(";", 1)[0];
        const body: unknown =
          media === "application/x-www-form-urlencoded" && Buffer.isBuffer(request.body)
            ? uniqueParameters(
                new URLSearchParams(new TextDecoder("utf8", { fatal: true }).decode(request.body)),
              )
            : media === "application/json"
              ? request.body
              : undefined;
        return reply
          .header("cache-control", "no-store")
          .header("pragma", "no-cache")
          .send(await oauth.exchange(origin, body, route));
      },
    );
  });
}
/** The binding cookie's name on this origin: `__Host-` on HTTPS, the path-scoped one on HTTP. */
function browserCookieName(origin: string): string {
  return new URL(origin).protocol === "https:" ? mcpSecureBrowserCookie : mcpBrowserCookie;
}
/** The sign-in browser cookie this request carries on its origin, if it carries exactly one. */
function browserCookie(request: FastifyRequest, origin: string): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== "string") return undefined;
  const name = browserCookieName(origin);
  const values = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
  return values.length === 1 ? values[0] : undefined;
}
/**
 * The browser binding: HttpOnly so no page script reads it, SameSite=Lax so another site's page
 * never sends it with a request of its own, kept for as long as its sign-in can still be finished
 * (`mcpBrowserCookieSeconds`). On HTTPS a `__Host-` cookie: Secure, `Path=/`, no Domain, so only
 * this exact host sets it. On a loopback Home, which is plain HTTP, scoped to the sign-in path.
 */
function setBrowserCookie(origin: string, value: string): string {
  const secure = new URL(origin).protocol === "https:";
  return [
    `${browserCookieName(origin)}=${value}`,
    `Path=${secure ? "/" : mcpIssuerPath}`,
    `Max-Age=${mcpBrowserCookieSeconds}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
function challenge(origin: string, metadataPath: string = mcpResourceMetadataPath) {
  return `Bearer resource_metadata="${origin}${metadataPath}"`;
}
function uniqueParameters(parameters: URLSearchParams): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of parameters) {
    if (Object.hasOwn(result, key)) throw new ConnectionOAuthError("invalid_request");
    Object.defineProperty(result, key, { value, enumerable: true });
  }
  return result;
}

export function createConnectionRpcHandlers(
  oauth: ConnectionOAuth,
  /** The commands agents sent through the door: activity's second source (C5). */
  commandActivityOf?: (
    input: { readonly userId: UserId } & CommandActivityOf & CommandActivitySpan,
  ) => Promise<readonly AgentCommandActivity[]>,
): Pick<
  HostApiHandlers,
  | "connections.list"
  | "connections.authorization.get"
  | "connections.authorizations.list"
  | "connections.attempts.list"
  | "connections.activity"
> {
  // One page of an agent's operations, with the door's commands of the same span beside them.
  const page = async (
    userId: UserId,
    connectionId: AgentConnectionId,
    before: string | undefined,
  ) => {
    const cursor = optionalBefore(before);
    const operations = await listAgentOperations(oauth.store.database, {
      userId,
      connectionId,
      limit: 50,
      forOwner: true,
      ...cursor,
    });
    if (!commandActivityOf) return { ...operations, commands: [] };
    // A page that goes on stops at its oldest operation: older commands come with the next page.
    const oldest = operations.nextBefore ? operations.operations.at(-1)?.createdAt : undefined;
    const commands = await commandActivityOf({
      userId,
      connectionId,
      ...cursor,
      ...(oldest ? { since: new Date(oldest) } : {}),
    });
    return { ...operations, commands: [...commands] };
  };
  return {
    "connections.activity": async (input, context) => {
      const userId = requireOwner(context).user.id;
      const connectionId = AgentConnectionIdSchema.parse(input.connectionId);
      if (!input.operationId) return rpcSuccess(await page(userId, connectionId, input.before));
      const row = await findAgentOperation(oauth.store.database, {
        userId,
        agentConnectionId: connectionId,
        identity: { id: input.operationId },
      });
      if (!row)
        throw new OpensteerError({ code: "not_found", message: "Operation is unavailable." });
      return rpcSuccess({ calls: row.calls, operations: [], commands: [], nextBefore: null });
    },
    "connections.list": async (input, context) => {
      const userId = requireOwner(context).user.id;
      const listed = await oauth.store.list(userId, { includeRevoked: true });
      const connected = (row: (typeof listed)[number]) =>
        row.state === "active" || row.state === "paused";
      const connectionIds = listed.map(({ id }) => id);
      const activeIds = listed.filter(connected).map(({ id }) => id);
      const stoppedIds = listed
        .filter((row) => connected(row) && row.stoppedAt)
        .map((row) => row.id);
      const [latest, tasks, stops] = await Promise.all([
        latestAgentOperations(oauth.store.database, { userId, connectionIds }),
        activeIds.length ? agentTasks(oauth.store.database, userId, activeIds).execute() : [],
        stoppedIds.length ? agentStops(oauth.store.database, userId, stoppedIds).execute() : [],
      ]);
      const stopped = new Map(
        stops.map(({ id, tasks, automations }) => [id, { tasks, automations }]),
      );
      const connections = listed.map((connection) => ({
        ...withConnectionIdentity(connection),
        latestOperation: latest.get(connection.id) ?? null,
        stoppedWork: stopped.get(connection.id),
        tasks: tasks
          .filter((task) => task.connectionId === connection.id)
          .map(({ id, title }) => ({ id, title })),
      }));
      if (!connections.length) {
        const removed = await oauth.store.database
          .selectFrom("agentConnections")
          .select("id")
          .where("userId", "=", userId)
          .where("removedAt", "is not", null)
          .where("connectedAt", "is not", null)
          .executeTakeFirst();
        if (removed)
          return rpcSuccess({ connections: [], endedConnections: [], previouslyConnected: true });
      }
      return rpcSuccess(
        input.includeRevoked
          ? { connections, endedConnections: [] }
          : {
              // A paused chat is still connected: it waits, and comes back with what it holds.
              connections: connections.filter(connected),
              endedConnections: connections.filter((connection) => !connected(connection)),
            },
      );
    },
    "connections.authorizations.list": async (_input, context) =>
      rpcSuccess({ authorizations: await oauth.pending(requireOwner(context).user.id) }),
    "connections.attempts.list": async (input, context) => {
      await oauth.store.requireOwner(requireOwner(context).user.id);
      return rpcSuccess({
        attempts: [...oauth.attempts.list(input.since ? new Date(input.since) : undefined)],
      });
    },
    "connections.authorization.get": async (input, context) => {
      const ownerId = requireOwner(context).user.id;
      return rpcSuccess(
        AgentConnectionConsentSchema.parse(await oauth.consent(input.requestId, ownerId)),
      );
    },
  };
}
/** A connection with how the Home words who asked, from what it recorded at consent. */
export type ConnectionCommand = Extract<
  HostApiCommand,
  {
    type:
      | "connection.revoke"
      | "connection.authorize"
      | "connection.update"
      | "connection.remove"
      | "connection.uncertain.acknowledge"
      | "connection.intent.create"
      | "connection.token.create";
  }
>;
export function isConnectionCommand(command: HostApiCommand): command is ConnectionCommand {
  return (
    command.type === "connection.revoke" ||
    command.type === "connection.authorize" ||
    command.type === "connection.update" ||
    command.type === "connection.remove" ||
    command.type === "connection.uncertain.acknowledge" ||
    command.type === "connection.intent.create" ||
    command.type === "connection.token.create"
  );
}
/** What a connection change leaves for the runtime once it committed. */
export interface ConnectionCommandEffects {
  /** Stops the lineage's durable work: Requests, queued inputs, Runs and automations. */
  readonly stopLineage?: (
    userId: UserId,
    connectionId: string,
    reason: "disconnect" | "narrowed",
  ) => Promise<void>;
}
export function connectionCommandEffects(options: {
  readonly store: Pick<import("@opensteer/database").OpensteerStore, "driveConnectionCleanups">;
  readonly closeLineage: (connectionId: string, revision?: number) => Promise<void>;
  readonly stopper?: NonNullable<
    Parameters<import("@opensteer/database").OpensteerStore["driveConnectionCleanups"]>[0]
  >["stopper"];
  readonly onFailure: (error: unknown, connectionId?: string) => void;
  /**
   * After a lineage was stopped: abort this process's work for sessions that ended. `cause` is
   * the cleanup's own reason, which the work it cuts reads (a Disconnect, an expiry, a narrowing).
   */
  readonly afterStop?: (
    connectionId: string,
    reason: "disconnect" | "narrowed",
    cause: "revoked" | "expired" | "narrowed",
  ) => Promise<void>;
}): Required<ConnectionCommandEffects> & { readonly driveCleanups: () => Promise<void> } {
  const listeningSince = Date.now();
  const drive = async (connectionId?: string) => {
    const { failures } = await options.store.driveConnectionCleanups({
      listeningSince,
      ...(connectionId ? { connectionId } : {}),
      ...(options.stopper ? { stopper: options.stopper } : {}),
      onCleanup: async ({ connectionId, reason, minimumGrantRevision }) => {
        const narrowed = reason === "narrowed";
        await options.closeLineage(connectionId, narrowed ? minimumGrantRevision : undefined);
        await options.afterStop?.(connectionId, narrowed ? "narrowed" : "disconnect", reason);
      },
    });
    for (const error of failures) options.onFailure(error);
  };
  return {
    driveCleanups: () => drive(),
    // The person waits for this one: every other agent's cleanup is the maintenance's to drive.
    stopLineage: (_userId, connectionId) => drive(connectionId),
  };
}
export async function handleConnectionCommand(
  oauth: ConnectionOAuth,
  command: ConnectionCommand,
  context: HostApiServerContext,
  effects: ConnectionCommandEffects = {},
  /** What the person said yes to, where they allowed an agent's change. */
  compared?: string,
) {
  const session = requireOwner(context);
  return connectionCommand(
    oauth,
    command,
    { userId: session.user.id, sessionId: session.id, compared },
    effects,
  );
}

/**
 * A connection command as the owner: the person on their session, or an agent the command door
 * admitted (`sessionId` null), which never reaches a consent, the person's own answer.
 */
export async function connectionCommand(
  oauth: ConnectionOAuth,
  command: ConnectionCommand,
  owner: {
    readonly userId: UserId;
    readonly sessionId: AuthSessionId | null;
    readonly compared?: string | undefined;
  },
  effects: ConnectionCommandEffects = {},
) {
  const session = { user: { id: owner.userId } };
  switch (command.type) {
    case "connection.revoke":
      // Authority ends when this commits; a retry still finishes stopping the lineage.
      await oauth.store.revoke(session.user.id, command.connectionId, {
        dismissNotices: owner.sessionId !== null,
      });
      await effects.stopLineage?.(session.user.id, command.connectionId, "disconnect");
      return { type: "connection.revoke" as const };
    case "connection.update": {
      if (
        command.newBrowser &&
        (!owner.sessionId || owner.compared !== undefined || !command.grant)
      )
        throw new OpensteerError({
          code: "forbidden",
          message: "Only you can make a browser for an agent.",
        });
      const { connection, narrowed } = await oauth.store.update(session.user.id, {
        ...(command.newBrowser
          ? {
              newBrowser: oauth.browserForEdit(
                session.user.id,
                command.connectionId,
                command.newBrowser.homeRunnerId,
              ),
            }
          : {}),
        connectionId: command.connectionId,
        expectedRevision: command.expectedRevision,
        compared: owner.compared,
        // The person's own screen says it; a proposal's words are its agent's.
        sawSignInWarning:
          command.sawSignInWarning === true &&
          owner.sessionId !== null &&
          owner.compared === undefined,
        ...(command.label !== undefined ? { label: command.label } : {}),
        ...(command.accessMode !== undefined ? { accessMode: command.accessMode } : {}),
        ...(command.grant !== undefined ? { grant: command.grant } : {}),
      });
      if (narrowed) await effects.stopLineage?.(session.user.id, command.connectionId, "narrowed");
      // The connection as the list draws it (a chat with its account, who is you, its tasks), so
      // a screen that keeps this answer loses nothing until its next read.
      const listed = (await oauth.store.list(session.user.id, { includeRevoked: true })).find(
        ({ id }) => id === connection.id,
      );
      return {
        type: "connection.update" as const,
        connection: withConnectionIdentity(listed ?? connection),
      };
    }
    case "connection.remove":
      await oauth.store.remove(session.user.id, command.connectionId);
      await effects.stopLineage?.(session.user.id, command.connectionId, "disconnect");
      return { type: "connection.remove" as const };
    case "connection.uncertain.acknowledge":
      await oauth.store.acknowledgeUncertain(session.user.id, command.connectionId);
      return { type: "connection.uncertain.acknowledge" as const };
    case "connection.authorize":
      if (owner.sessionId === null)
        throw new OpensteerError({ code: "internal", message: "A consent is the person's answer" });
      return oauth.decide(command, session.user.id, owner.sessionId);
    case "connection.intent.create":
      return {
        type: "connection.intent.create" as const,
        ...(await oauth.expect(session.user.id, command.agent)),
      };
    case "connection.token.create":
      // What the person read is theirs to say, never an agent's.
      return oauth.createToken(
        session.user.id,
        owner.sessionId === null ? { ...command, sawSignInWarning: undefined } : command,
      );
  }
}
function requireOwner(context: HostApiServerContext) {
  if (!context.session || context.session.user.disabledAt !== null)
    throw new OpensteerError({
      code: "unauthorized",
      message: "Sign in to manage connected agents.",
    });
  return context.session;
}

function optionalBefore(before: string | undefined) {
  const cursor = agentOperationCursor(before);
  return cursor ? { before: cursor } : {};
}
