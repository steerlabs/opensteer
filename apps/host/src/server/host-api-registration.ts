import { rejectDuplicateCredentialHeaders } from "../identity/request-credential-headers.js";
import { bindAnonymousClientAddress } from "../identity/anonymous-client-address.js";
import {
  HostApiErrorSchema,
  appCommandVariants,
  rpcFailure,
  unsupportedHostFeature,
  expectedMutationSessionHeader,
  hostApi,
  type HostApiCommand,
  type HostApiHandlers,
  type HostApiScope,
  type HostApiServerContext,
  type RpcDeclaration,
  type RpcResult,
} from "@opensteer/protocol";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { OpensteerError, unsupportedVersionReason } from "@opensteer/core";
import { attachmentMaxBytes, presenceHeader } from "@opensteer/core";
import {
  socketPartsParameter,
  socketSendsParameter,
  type ScopedClientMessage,
} from "@opensteer/protocol/personal-sync";
import {
  apiCurrentQueryParameter,
  apiVersionQueryParameter,
  hostApiCurrentHeader,
  hostApiVersion,
  hostApiVersionHeader,
  minimumHostApiVersion,
  minimumServedApiVersion,
  negotiatedHostApiVersion,
} from "@opensteer/deployment-authority";
import { unversionedRoute } from "./unversioned-route.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthenticatedHostSession, HostAuthenticator } from "../identity/auth.js";
import { errorStatus, normalizeHostError } from "./http-errors.js";
import { afterResponse } from "./after-response.js";
import type { WhileSealed } from "../main-computer/sealed-home.js";
import { requestAbortSignal } from "./request-abort-signal.js";

export const hostApiScopes = {
  "personal.shell.get": "session",
  "personal.readiness.get": "session",
  "tasks.search": "session",
  "tasks.page": "session",
  "thread.snapshot.get": "session",
  "thread.items.page": "session",
  "node.items.page": "session",
  "thread.overlays.page": "session",
  "transcript.item.get": "session",
  "resources.detail.get": "session",
  "attention.get": "session",
  "needsYou.get": "session",
  "browser.searchSuggestions.get": "session",
  "browser.contextCandidate.get": "session",
  "browser.tabIcon.get": "session",
  "browser.tabStill.get": "session",
  "browser.hosted.open": "mutation",
  "browser.hosted.hint": "mutation",
  "browser.history.get": "session",
  "browser.history.icons.get": "session",
  "agentPhone.target.get": "session",
  "tabs.get": "session",
  "tabs.state": "session",
  "ui.get": "session",
  "company.get": "session",
  "attachment.upload": "mutation",
  "attachment.get": "session",
  "attachment.content": "session",
  "browser.password-sign-in.get": "mutation",
  "browser.sources.get": "session",
  "browser.sources.inspect": "mutation",
  "auth.config": "public",
  "auth.native.complete": "exact-origin",
  "auth.oidc.begin": "exact-origin",
  "auth.password.recover": "exact-origin",
  "auth.password.signIn": "exact-origin",
  "auth.password.signUp": "exact-origin",
  "auth.setup.claim": "exact-origin",
  "auth.setup.exchange": "exact-origin",
  "auth.signOut": "mutation",
  "channel.connection.check": "mutation",
  "channels.get": "session",
  "connections.list": "session",
  "connections.authorization.get": "session",
  "connections.authorizations.list": "session",
  "connections.attempts.list": "session",
  "connections.activity": "session",
  "personal.remoteAccess.get": "session",
  "personal.accountLink.get": "session",
  "computer.apps.approved": "session",
  "computer.apps.installed": "mutation",
  "skills.list": "session",
  "plugins.installed.list": "session",
  "plugins.installed.page": "session",
  "plugins.get": "session",
  "plugins.hosted.logs": "session",
  "plugins.server.secrets.list": "session",
  "plugins.skills.list": "session",
  "plugins.versions.list": "session",
  "task.preview": "mutation",
  "plugins.page.view": "session",
  "plugins.call": "mutation",
  "plugins.catalog.list": "session",
  "plugins.catalog.get": "session",
  "plugins.icons.get": "session",
  "plugins.accounts.list": "session",
  "plugins.account.review": "session",
  "plugins.schedule.runs": "session",
  "plugins.workflow.runs": "session",
  "plugins.webhook.setup.get": "session",
  "commands.dispatch": "mutation",
  "assignment.get": "session",
  "harness.authentication.get": "session",
  "automaticModels.get": "session",
  "harness.catalog.refresh": "mutation",
  "harness.modelServers.discover": "mutation",
  "harness.mcpServers.list": "mutation",
  "voice.start": "mutation",
  "voice.open": "mutation",
  "voice.renew": "mutation",
  "voice.say": "mutation",
  "voice.stop": "mutation",
  "voice.context": "mutation",
  "plugin.authorization.get": "session",
  "plugin.authorization.methods": "session",
  "computer.app.windows": "mutation",
  "access.get": "session",
  "machines.list": "session",
  "machines.wakeWorkspace": "mutation",
  "problems.get": "session",
  "mainComputer.change.preview": "session",
  "machines.workspaceRunning": "session",
  "machines.services.list": "session",
  "machine.access.history": "session",
  "requests.list": "session",
  "requests.read": "session",
  "tasks.list": "session",
  "run.attempts.list": "session",
  "sessions.list": "session",
  "asset.urls": "session",
  "file.open": "session",
  "file.search": "session",
  "file.put": "mutation",
  "file.content": "session",
  "thread.assignments.list": "session",
  "thread.backgroundWork.get": "session",
  "thread.browserUsage.get": "session",
  "thread.inputQueue.get": "session",
  "thread.message.revisions.list": "session",
  "thread.messages.list": "session",
  "thread.requests.list": "session",
  "references.resolve": "session",
  "triggers.get": "session",
  "triggers.list": "session",
} satisfies Record<keyof typeof hostApi, HostApiScope>;

const readPost: WhileSealed = {
  kind: "reads",
  why: "a read sent as POST with the mutation scope: its handler writes nothing",
};
const rpcSigningIn: WhileSealed = {
  kind: "reads",
  why: "signing in: a session made while moving is not on the other computer, which asks to sign in again",
};

/**
 * The RPC methods that do not do what their scope says while the Home is sealed for a move: a
 * `mutation` or `exact-origin` method listed here is let through (every other is refused,
 * retryably, before it runs); a `session` method listed here writes and is refused.
 *
 * Audited as reads (writing nothing the other computer would miss): every `session` and `public`
 * method not listed here, and the `mutation` reads below (`apps.view` and `plugins.page.view` keep
 * a page token in memory only; the others ask a device or the browser extension and write nothing).
 */
const hostApiChangesWhileSealed: Partial<Record<keyof typeof hostApi, WhileSealed>> = {
  "commands.dispatch": {
    kind: "own-rule",
    why: "the command door: a change waits, one that only narrows ends the move first, the move's own commands pass",
  },
  "auth.native.complete": rpcSigningIn,
  "auth.oidc.begin": rpcSigningIn,
  "auth.password.recover": rpcSigningIn,
  "auth.password.signIn": rpcSigningIn,
  "auth.password.signUp": rpcSigningIn,
  "auth.setup.claim": rpcSigningIn,
  "auth.setup.exchange": rpcSigningIn,
  "auth.signOut": { kind: "narrows", why: "ends the person's own session: removes only" },
  // Once the engine is signed in, it discards the engine's model list and schedules it read again.
  "harness.authentication.get": {
    kind: "refused",
    why: "discards an AI engine's model list once it is signed in",
  },
  "browser.password-sign-in.get": readPost,
  "browser.sources.inspect": readPost,
  "computer.app.windows": readPost,
  "harness.modelServers.discover": readPost,
  "harness.mcpServers.list": readPost,
  "computer.apps.installed": readPost,
};

/**
 * What an RPC method does while this Home is sealed for a move, from the registry: what
 * `hostApiChangesWhileSealed` says; otherwise a method whose scope admits no change (`session`,
 * `public`) reads and any other is refused. An unknown name says nothing (refused).
 */
export function hostApiWhileSealed(name: string): WhileSealed | undefined {
  if (!Object.hasOwn(hostApi, name)) return undefined;
  const method = name as keyof typeof hostApi;
  const scope =
    method in hostApiScopes ? hostApiScopes[method as keyof typeof hostApiScopes] : "session";
  const listed = hostApiChangesWhileSealed[method];
  if (listed) return listed;
  if (scope === "session" || scope === "public")
    return { kind: "reads", why: `its ${scope} scope admits no change` };
  return undefined;
}

export function registerHostApi(
  app: FastifyInstance,
  authenticator: HostAuthenticator,
  handlers: Partial<HostApiHandlers>,
  options: HostApiRegistrationOptions = {},
): void {
  for (const name of Object.keys(hostApi) as (keyof typeof hostApi)[])
    registerHostApiMember(app, authenticator, handlers, name, options);
  // Static RPC routes take precedence. Newer apps can distinguish a missing
  // method from a missing resource without guessing from a framework 404.
  app.route({
    config: { browser: "protocol" },
    method: ["GET", "POST"],
    url: "/v1/rpc/:method",
    onRequest: checkRpcRequest,
    errorHandler: (error, _request, reply) => {
      const { status, error: normalized } = normalizeHostError(error);
      void reply.status(status).send(rpcFailure(normalized));
    },
    handler: async (_request, reply) =>
      reply
        .status(404)
        .header("cache-control", "no-store")
        .send(rpcFailure(unsupportedHostFeature)),
  });
}

async function checkRpcRequest(request: FastifyRequest) {
  requireNegotiatedVersion(request);
  await rejectDuplicateCredentialHeaders(request);
}

function registerHostApiMember<Name extends keyof typeof hostApi>(
  app: FastifyInstance,
  authenticator: HostAuthenticator,
  handlers: Partial<HostApiHandlers>,
  name: Name,
  options: HostApiRegistrationOptions,
): void {
  const declaration = hostApi[name];
  // Some read-only RPCs carry a body. Use the same scope for cookie
  // admission and authentication, independent of their transport verb.
  const scope =
    name in hostApiScopes ? hostApiScopes[name as keyof typeof hostApiScopes] : "session";
  const binaryRequest = "binaryRequest" in declaration && declaration.binaryRequest === true;
  const guards = new WeakMap<
    FastifyRequest,
    NonNullable<ReturnType<NonNullable<HostApiRegistrationOptions["guardResponse"]>>>
  >();
  app.route({
    config: {
      browser: scope === "session" ? "api" : scope === "public" ? "protocol" : "action",
    },
    onSend: (request, reply, payload, done) => {
      const guard = guards.get(request);
      if (reply.statusCode < 400 && guard && !guard.current()) {
        done(new OpensteerError({ code: "forbidden", message: "Content access changed." }));
        return;
      }
      done(null, payload);
    },
    onResponse: async (request) => guards.get(request)?.release(),
    // Every refusal, from the version gate and body parsing through
    // authentication to the handler, is a result of the call in the envelope
    // the client parses, never the root handler's different shape.
    errorHandler: (error, request, reply) => {
      const normalized = normalizeHostError(error);
      if (normalized.status >= 500) request.log.error({ err: error }, "rpc failed");
      else if (name === "commands.dispatch" || normalized.error.reason)
        // Reasons are stable codes; messages and payloads can carry addresses.
        request.log.info(
          {
            rpc: name,
            code: normalized.error.code,
            reason: normalized.error.reason ?? null,
            cause: refusalCause(error),
          },
          "rpc refused",
        );
      void reply
        .status(normalized.status)
        .header("cache-control", "no-store")
        .send({
          error: HostApiErrorSchema.parse(normalized.error),
          ok: false,
        });
    },
    onRequest: checkRpcRequest,
    handler: async (request, reply) => {
      const authenticated = await authenticateScope(authenticator, scope, request);
      const expected = request.headers[expectedMutationSessionHeader];
      if (
        name === "commands.dispatch" &&
        expected !== undefined &&
        expected !== authenticated?.session.id
      ) {
        throw new OpensteerError({
          code: "forbidden",
          reason: "session-changed",
          message: "This request belongs to another sign-in.",
        });
      }
      if (binaryRequest && request.headers["content-type"] !== "application/octet-stream") {
        throw new OpensteerError({
          code: "bad_request",
          message: "Attachment upload requires application/octet-stream",
        });
      }
      const context = createContext(authenticated, request, reply, binaryRequest);
      bindAnonymousClientAddress(context, request);
      const input = rpcInput(name, declaration, request);
      if (
        name === "commands.dispatch" &&
        replacesGrant(input as HostApiCommand) &&
        (negotiatedHostApiVersion(request.headers) ?? 0) < minimumHostApiVersion
      )
        throw new OpensteerError(unsupportedHostFeature);
      // Sign-out admits the session before revoking it and returns an empty receipt.
      const guard =
        authenticated &&
        name !== "commands.dispatch" &&
        name !== "auth.signOut" &&
        options.guardResponse?.(authenticated.session.id);
      if (guard) {
        guards.set(request, guard);
        reply.raw.once("close", guard.release);
      }
      const handler = handlers[name];
      if (!handler) throw new OpensteerError(unsupportedHostFeature);
      await options.admit?.(name, input, context);
      const output = await handler(input, context);
      if (output.ok && guard && authenticated)
        await options.revalidateResponse?.(context, authenticated);
      if (output.ok && options.projectResponse && !declaration.stream) {
        return sendResult(
          declaration,
          { ok: true, data: await options.projectResponse(name, output.data, context) },
          request,
          reply,
        );
      }
      return sendResult(declaration, output, request, reply);
    },
    method: declaration.method,
    ...(declaration.method === "POST"
      ? { bodyLimit: binaryRequest ? attachmentMaxBytes : 1 * 1_024 * 1_024 }
      : {}),
    url: `/v1/rpc/${name}`,
  });
}

/**
 * Replaces what an agent or a plugin may use. What a grant leaves out is allowed, and an app older
 * than `minimumHostApiVersion` leaves out the limits it doesn't know, so it can't send one.
 */
function replacesGrant(command: HostApiCommand): boolean {
  return (
    command.type === "plugins.connection.set" ||
    (command.type === "connection.update" && command.grant !== undefined)
  );
}

function refusalCause(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof OpensteerError ? cause.reason : undefined;
}

function rpcInput<Declaration extends RpcDeclaration>(
  name: keyof typeof hostApi,
  declaration: Declaration,
  request: FastifyRequest,
): z.output<Declaration["payload"]> {
  const raw: unknown =
    declaration.method === "POST" && !declaration.binaryRequest
      ? request.body
      : JSON.parse(z.strictObject({ input: z.string().max(262_144) }).parse(request.query).input);
  // Only the outer RPC object is extensible. Keep the original schema (including
  // refinements), nested proofs, grants, selectors and the query envelope strict.
  const schema = declaration.payload;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data as z.output<Declaration["payload"]>;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw parsed.error;
  let object = schema;
  if (name === "commands.dispatch") {
    if (!("type" in raw) || typeof raw.type !== "string") throw parsed.error;
    const variants = appCommandVariants(raw.type);
    if (!variants.length) throw new OpensteerError(unsupportedHostFeature);
    const row = commandTable[raw.type as CommandType];
    // Never discard part of an approval, a secret-bearing or
    // plugin operation (whose caller context the Home alone supplies), or turn one
    // variant of an operation into another.
    if (
      raw.type.startsWith("plugins.") ||
      row.requiresHumanApproval ||
      row.answersAsk ||
      row.secretFields ||
      row.personOnHome ||
      variants.length !== 1
    )
      throw parsed.error;
    object = variants[0]!;
  } else if (
    name.startsWith("auth.") ||
    name.startsWith("plugins.") ||
    name === "browser.password-sign-in.get" ||
    declaration.binaryRequest
  )
    throw parsed.error;
  // Preserve keys from every variant so a mixed selector still fails validation.
  const variants: readonly unknown[] = object instanceof z.ZodUnion ? object.options : [object];
  if (!variants.every((variant) => variant instanceof z.ZodObject)) throw parsed.error;
  const entries = Object.entries(raw);
  const known = entries.filter(([key]) =>
    variants.some((variant) => Object.hasOwn(variant.shape, key)),
  );
  if (known.length === entries.length) throw parsed.error;
  return schema.parse(Object.fromEntries(known)) as z.output<Declaration["payload"]>;
}

function sendResult<Declaration extends RpcDeclaration>(
  declaration: Declaration,
  output: RpcResult<unknown, z.output<Declaration["error"]>>,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (!output.ok) {
    const error = HostApiErrorSchema.parse(output.error);
    return reply
      .status(errorStatus(error))
      .header("cache-control", "no-store")
      .send({ error, ok: false });
  }
  if (declaration.stream) {
    const stream = z
      .strictObject({
        bytes: z.instanceof(Uint8Array),
        metadata: z.record(z.string(), z.unknown()),
      })
      .parse(output.data);
    const metadata = stream.metadata;
    if (typeof metadata.contentType === "string") void reply.type(metadata.contentType);
    if (typeof metadata.etag === "string") void reply.header("etag", metadata.etag);
    if (typeof metadata.modifiedAt === "string") {
      void reply.header("last-modified", new Date(metadata.modifiedAt).toUTCString());
    }
    void reply
      .header("content-disposition", "attachment")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("x-content-type-options", "nosniff")
      .header("x-opensteer-file-size", String(metadata.sizeBytes))
      .header("x-opensteer-file-truncated", String(metadata.truncated));
    applyCachePolicy(reply);
    if (isUnchanged(request, reply)) return reply.status(304).send();
    return reply.send(Buffer.from(stream.bytes));
  }
  applyCachePolicy(reply);
  if (isUnchanged(request, reply)) return reply.status(304).send();
  return reply.send(output);
}

/**
 * Every rpc reply carries one person's data through whatever proxy fronts this
 * Deployment, so nothing may be stored unless the handler issued a validator —
 * which is precisely the statement that revalidating is worthwhile.
 */
function applyCachePolicy(reply: FastifyReply): void {
  void reply.header("cache-control", reply.hasHeader("etag") ? "private, no-cache" : "no-store");
}

/** A validator is only worth issuing if the Host honours it on the way back in. */
function isUnchanged(request: FastifyRequest, reply: FastifyReply): boolean {
  const etag = reply.getHeader("etag");
  return typeof etag === "string" && request.headers["if-none-match"] === etag;
}

/**
 * The version gate, run before anything else this route does.
 *
 * It precedes authentication, the origin comparison and the payload parse on
 * purpose: a caller outside this Host's window may be sending a payload whose
 * fields no longer mean what this tree thinks they mean, so no part of it is
 * dispatched. A missing version is refused like one outside the window.
 */
export function requireNegotiatedVersion(request: FastifyRequest): void {
  if (negotiatedHostApiVersion(request.headers) !== null) return;
  const stated = request.headers[hostApiVersionHeader];
  const current = request.headers[hostApiCurrentHeader];
  const serves = `Opensteer protocol ${minimumServedApiVersion} through ${hostApiVersion}`;
  const detail =
    typeof stated === "string"
      ? `This deployment serves ${serves}; the caller stated ${stated}${typeof current === "string" ? ` through ${current}` : ""}.`
      : `This deployment serves ${serves} and the caller stated none.`;
  throw new OpensteerError({
    code: "bad_request",
    message: `Update Opensteer to connect to this Host. ${detail}`,
    reason: unsupportedVersionReason,
  });
}

async function authenticateScope(
  authenticator: HostAuthenticator,
  scope: HostApiScope,
  request: FastifyRequest,
): Promise<AuthenticatedHostSession | null> {
  if (scope === "exact-origin") authenticator.requireExactOrigin(request.headers);
  if (scope === "session") {
    return authenticator.authenticateSessionContext(request.headers);
  }
  if (scope === "mutation") {
    return authenticator.authenticateSessionContext(request.headers, { mutation: true });
  }
  return null;
}

/** A Host API call's context: the same for a route that sends the person's command to the door. */
export function createContext(
  authenticated: AuthenticatedHostSession | null,
  request: FastifyRequest,
  reply: FastifyReply,
  binaryRequest: boolean,
): HostApiServerContext {
  const binaryBody = binaryRequest ? z.instanceof(Buffer).parse(request.body) : null;
  return {
    ...(binaryBody
      ? {
          binaryBody: (async function* () {
            yield binaryBody;
          })(),
        }
      : {}),
    afterResponse: (effect) => afterResponse(reply, effect),
    headers: request.headers,
    requestId: request.id,
    requestUrl: request.url,
    session: authenticated?.session ?? null,
    setHeader: (name, value) => {
      void reply.header(name, value);
    },
    signal: requestAbortSignal(request.raw, reply.raw),
    surface: authenticated?.surface ?? null,
  };
}

export interface HostApiRegistrationOptions {
  /** Holds an answer to the sign-in that asked for it, while that sign-in lasts. */
  readonly guardResponse?: (sessionId: AuthenticatedHostSession["session"]["id"]) => {
    current(): boolean;
    release(): void;
  };
  readonly revalidateResponse?: (
    context: HostApiServerContext,
    authenticated: AuthenticatedHostSession,
  ) => Promise<void>;
  readonly admit?: (
    name: keyof typeof hostApi,
    input: unknown,
    context: HostApiServerContext,
  ) => Promise<void>;
  readonly projectResponse?: (
    name: keyof typeof hostApi,
    data: unknown,
    context: HostApiServerContext,
  ) => Promise<unknown>;
}

/** What belongs to a socket's upgrade, or to one call alone, and not to the messages sent on it. */
const notOfMessages = new RegExp(
  `^(?:connection|keep-alive|upgrade|te|trailer|transfer-encoding|expect|accept-encoding|content-.*|sec-websocket-.*|${expectedMutationSessionHeader}|${presenceHeader})$`,
  "u",
);

/**
 * Puts a message that arrives on an app's live socket through the door of `commands.dispatch` with the
 * socket's own credential: sign-in, origin, version, presence and replay are checked there anew, and
 * only there. Null for an app that did not ask in its URL, or whose address is not known: the address
 * decides whom a proxy's headers are believed from, so it is read once, while the socket has one.
 */
export function socketSends(app: FastifyInstance, handshake: FastifyRequest) {
  const { remoteAddress } = handshake.socket;
  const asked = new URL(handshake.url, "http://localhost").searchParams.has(socketSendsParameter);
  if (!asked || remoteAddress === undefined) return null;
  const headers = Object.fromEntries(
    Object.entries(handshake.headers).filter(([name]) => !notOfMessages.test(name)),
  );
  return async (
    message: Extract<ScopedClientMessage, { type: "client.send" }>,
  ): Promise<{ readonly status: number; readonly body: string }> => {
    const answer = await app.inject({
      method: "POST",
      url: "/v1/rpc/commands.dispatch",
      remoteAddress,
      headers: {
        ...headers,
        "content-type": "application/json",
        ...(message.expectedSessionId
          ? { [expectedMutationSessionHeader]: message.expectedSessionId }
          : {}),
        ...(message.presence ? { [presenceHeader]: message.presence } : {}),
      },
      payload: message.command,
    });
    return { status: answer.statusCode, body: answer.body };
  };
}

/** Whether the app asked in its URL for large messages in parts. */
export const asksForParts = (handshake: FastifyRequest): boolean =>
  new URL(handshake.url, "http://localhost").searchParams.has(socketPartsParameter);

export function carryWebSocketVersion(request: FastifyRequest): void {
  if (request.headers.upgrade?.toLowerCase() !== "websocket") return;
  const query = new URL(request.url, "http://localhost").searchParams;
  const carry = (parameter: string, header: string) => {
    const versions = query.getAll(parameter);
    if (!versions.length) return;
    const held = request.headers[header];
    request.headers[header] =
      versions.length === 1 && (held === undefined || held === versions[0])
        ? versions[0]
        : "invalid";
  };
  carry(apiVersionQueryParameter, hostApiVersionHeader);
  carry(apiCurrentQueryParameter, hostApiCurrentHeader);
}

/**
 * Every personal `/v1/` route refuses a caller on another epoch before
 * authentication, unless the route itself is declared `unversionedRoute`.
 * Rpc members run the same check per member.
 */
export function installPersonalVersionGate(app: FastifyInstance): void {
  app.addHook("onRequest", async (request) => {
    carryWebSocketVersion(request);
    if (!request.url.startsWith("/v1/") || request.url.startsWith("/v1/rpc/")) return;
    const exemption = request.routeOptions.config.apiVersion;
    if (
      exemption === unversionedRoute.apiVersion ||
      (typeof exemption === "function" && exemption(request))
    )
      return;
    requireNegotiatedVersion(request);
  });
}
