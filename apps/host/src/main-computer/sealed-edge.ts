import { finished, Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from "fastify";
import { hostApiWhileSealed } from "../server/host-api-registration.js";
import { normalizeHostError } from "../server/http-errors.js";
import type { SealedHome, WhileSealed } from "./sealed-home.js";

const reads = (why: string): WhileSealed => ({ kind: "reads", why });
const ownRule = (why: string): WhileSealed => ({ kind: "own-rule", why });
const narrows = (why: string): WhileSealed => ({ kind: "narrows", why });
const refused = (why: string, as?: "oauth" | "service"): WhileSealed =>
  as ? { kind: "refused", why, as } : { kind: "refused", why };

const discovery = reads("discovery and metadata: says who this Home is, changes nothing");
const runnerLane = reads(
  "a Runner's own connection: the seal's drain needs the terminal evidence it carries, and an enrollment it redeems reads the seal where it writes",
);
const runLane = reads(
  "a Run's or an automation's own bridge: the seal stops Runs and automations before the snapshot, and nothing new starts",
);
const viewerLane = reads(
  "a live lane: every send that leaves the Home asks `SealedHome.admit` and is refused while sealed",
);
const signingIn = reads(
  "signing in: a session made while moving is not on the other computer, which asks to sign in again",
);
const appPage = reads("loads a page of an app or plugin; its other methods are refused");
const preflight = reads("a browser's CORS preflight: answers headers, runs nothing");
const outsideEvent = refused(
  "an outside service's event: the service delivers it again once Opensteer answers",
  "service",
);
const appChange = refused("an app's or plugin's own page changing something of its own");

/**
 * Every HTTP route this Home serves, other than its RPC methods (`hostApiWhileSealed` classifies
 * those from the registry), and what it does while the Home is sealed for a move. A route that is
 * not here is refused while sealed: a new route must say what it is before it is let through.
 * `sealed-edge.integration.test.ts` enumerates a real Home's routes against this list.
 */
export const routesWhileSealed: ReadonlyMap<string, WhileSealed> = new Map([
  ["GET /.well-known/oauth-authorization-server", discovery],
  ["GET /.well-known/oauth-authorization-server/oauth/mcp", discovery],
  ["GET /.well-known/oauth-protected-resource", discovery],
  ["GET /.well-known/oauth-protected-resource/internal/v1/mcp", discovery],
  ["GET /.well-known/oauth-protected-resource/mcp", discovery],
  ["GET /.well-known/opensteer", discovery],
  ["GET /.well-known/opensteer/personal-access-route", discovery],
  [
    "GET /*",
    reads("loads Opensteer's own page: changes nothing, and says itself that Opensteer is moving"),
  ],
  ["GET /healthz", reads("health: says whether this Home is up")],
  ["GET /ready", reads("health: says whether this Home is up")],
  ["GET /internal/app-certificate", reads("reads this Home's app certificate")],
  ["GET /internal/v1/apps/tunnel", reads("a hosted app's own server tunnel: carries its pages")],
  ["GET /internal/v1/browser-actions/:sessionId", runnerLane],
  ["GET /internal/v1/browser-backend/:sessionId", runnerLane],
  ["GET /internal/v1/browser-cdp", runLane],
  ["GET /internal/v1/browser-cdp/:sessionId", runLane],
  [
    "GET /internal/v1/browser-sources/connect",
    reads("a browser extension already added dialing in: a device's own connection"),
  ],
  ["GET /internal/v1/computer-plugin-packages/:digest", reads("downloads a package")],
  ["GET /internal/v1/plugin-cache/:digest", reads("downloads a package")],
  ["GET /internal/v1/runners", runnerLane],
  ["GET /internal/v1/runners/agent-phone-update", runnerLane],
  ["GET /internal/v1/runners/auxiliary/:module", runnerLane],
  ["GET /internal/v1/trigger-cdp", runLane],
  ["GET /internal/v1/watch-cdp", runLane],
  ["GET /internal/v1/triggers/revisions/:revisionId/script", reads("reads a script")],
  ["GET /maintenance/v1/desktop-update", reads("reads whether the Mac app has an update")],
  ["GET /media/:token/:name", reads("reads media")],
  ["GET /mcp", reads("an agent's MCP event stream: carries no change")],
  ["GET /internal/v1/mcp", reads("an agent's MCP event stream: carries no change")],
  ["DELETE /mcp", reads("ends an agent's MCP transport session, held in memory")],
  ["DELETE /internal/v1/mcp", reads("ends an agent's MCP transport session, held in memory")],
  [
    "POST /mcp",
    ownRule(
      "connected agents' tools: a direct tool goes through AgentWorkService.run(), which refuses while the Home is held and mints no session or operation while sealed; opensteer_command through the command door",
    ),
  ],
  ["POST /internal/v1/mcp", ownRule("the agents' tools, as POST /mcp")],
  ["POST /internal/v1/agent-tools/call", ownRule("the agents' tools, as POST /mcp")],
  ["GET /v1/plugin-pages/:appId/:theme/:token/*", appPage],
  ["OPTIONS /v1/plugin-pages/:appId/:theme/:token/*", preflight],
  ["OPTIONS /hooks/v1/:routeKey", preflight],
  ["OPTIONS /hooks/v1/plugins/:plugin/:subscription", preflight],
  ["OPTIONS /internal/v1/browser-sources/pair", preflight],
  ["OPTIONS /internal/v1/browser-sources/pair/challenge", preflight],
  ["OPTIONS /oauth/mcp/register", preflight],
  ["OPTIONS /oauth/mcp/token", preflight],
  ...["DELETE", "PATCH", "POST", "PUT", "QUERY", "TRACE"].map(
    (method) => [`${method} /v1/plugin-pages/:appId/:theme/:token/*`, appChange] as const,
  ),
  ...["DELETE", "GET", "PATCH", "POST", "PUT"].map(
    (method) => [`${method} /hooks/v1/:routeKey`, outsideEvent] as const,
  ),
  ...["DELETE", "GET", "PATCH", "POST", "PUT", "QUERY", "TRACE"].map(
    (method) => [`${method} /hooks/v1/plugins/:plugin/:subscription`, outsideEvent] as const,
  ),
  [
    "GET /v1/company/callback",
    refused(
      "joins a company, which the other computer would not know; the person starts again there",
    ),
  ],
  ["GET /v1/auth/oidc/callback", signingIn],
  ["GET /v1/auth/session", reads("reads the signed-in session")],
  ["GET /v1/browser-sessions/:sessionId/connect", viewerLane],
  ["GET /v1/browser/connect/:ticket", viewerLane],
  [
    "GET /v1/realtime",
    reads("the apps' live updates: subscriptions and acknowledgements, held in memory"),
  ],
  [
    "GET /v1/desktop-supervisor",
    reads("the Mac app's supervisor lane: this Home tells it what to do, it changes nothing here"),
  ],
  ["GET /v1/local-bootstrap", reads("reads what the Mac app on this computer needs to start")],
  ["GET /v1/personal-remote-access", reads("reads how this computer is reached")],
  ["GET /v1/plugin-oauth/client-metadata.json", reads("OAuth client metadata")],
  ["GET /v1/runner/attachments", reads("a Run reads its attachments")],
  ["GET /v1/runner/attachments/:attachmentId/content", reads("a Run reads its attachments")],
  ["GET /v1/runner/file-transfers/:id", runLane],
  [
    "GET /v1/runner/agent-home-handover/:seedId",
    reads("a moved-in Agent home on its way to its main computer; the copy here stays as it was"),
  ],
  [
    "PUT /v1/runner/file-transfers/:id",
    reads(
      "a Run's file bytes on their way to its peer, kept nowhere; Runs end before the snapshot",
    ),
  ],
  ["GET /v1/tabs/:tabId/preview/:ref", reads("reads a tab's picture")],
  [
    "POST /internal/v1/browser-agent/pages/bind",
    reads("a Runner binding a page it opened for a Run that the drain waits for"),
  ],
  [
    "POST /internal/v1/browser-sources/pair/challenge",
    reads("signs the extension's challenge with the invitation's key; writes nothing"),
  ],
  [
    "POST /maintenance/v1/archive",
    reads("the owner's own download of their whole Opensteer; reads only"),
  ],
  [
    "GET /maintenance/v1/transfers/:transferId/archive",
    reads("the move's own sealed archive, for the computer it moves to; reads a file only"),
  ],
  [
    "GET /maintenance/v1/transfers/:transferId/copies/:copy",
    reads(
      "the move's own files, sealed, for the computers it moves to; writes only its own record",
    ),
  ],
  [
    "DELETE /v1/personal-remote-access/executor/main-computer-lease",
    reads("the move's own: releasing the main computer's lease at sign-out, held by the Account"),
  ],
  [
    "POST /v1/personal-remote-access/executor/main-computer-lease/renew",
    reads("the move's own: wakes the lease renewal, which is outbound"),
  ],
  ...[
    "account-link/proof",
    "account-link/consume",
    "account-link/resume",
    "account-unlink/remove-link",
    "account-unlink/revoke-sessions",
  ].map(
    (step) =>
      [
        `POST /v1/personal-remote-access/${step}`,
        ownRule("sends the person's command through the command door, which keeps its rule"),
      ] as const,
  ),
  [
    "POST /v1/runner/leave",
    narrows("a device's own sign-out with its own key: removes only that device"),
  ],
  [
    "POST /oauth/mcp/token",
    refused(
      "a code exchange or refresh changes tokens the other computer would not know; OAuth clients retry temporarily_unavailable",
      "oauth",
    ),
  ],
  [
    "POST /oauth/mcp/register",
    refused("registers an OAuth client the other computer would not know", "oauth"),
  ],
] as const satisfies readonly (readonly [string, WhileSealed])[]);

/** What this route does while sealed; undefined when it says nothing (refused). */
export function whileSealed(method: string, url: string): WhileSealed | undefined {
  if (url.startsWith("/v1/rpc/")) return hostApiWhileSealed(url.slice("/v1/rpc/".length));
  return routesWhileSealed.get(`${method === "HEAD" ? "GET" : method} ${url}`);
}

const retryAfterSeconds = "5";

async function refuse(
  request: FastifyRequest,
  reply: FastifyReply,
  rule: WhileSealed | undefined,
  error: unknown,
): Promise<FastifyReply> {
  const normalized = normalizeHostError(error);
  void reply.header("cache-control", "no-store");
  if (normalized.error.retryable) void reply.header("retry-after", retryAfterSeconds);
  if (rule?.kind === "refused" && rule.as === "oauth" && normalized.error.retryable)
    return reply.code(503).send({
      error: "temporarily_unavailable",
      error_description: normalized.error.message,
    });
  if (rule?.kind === "refused" && rule.as === "service" && normalized.error.retryable)
    return reply.code(503).send({ error: normalized.error });
  const path = (request.url ?? "").split("?", 1)[0] ?? "";
  return reply
    .code(normalized.status)
    .send(
      path.startsWith("/v1/rpc/")
        ? { error: normalized.error, ok: false }
        : { error: normalized.error },
    );
}

/**
 * One HTTP request's place in the seal's counter. It is counted from before it reads the seal
 * until its handler has settled, its response has ended (sent, failed, or the client gone), and
 * what the response streams has closed: an answer may still change something while it is sent.
 * A client that disconnects while any of that goes on does not release it: the change may still
 * commit, so the drain waits for it. One abandoned before its handler started is released at
 * once, and admitted again (or refused, if sealed by then) should Fastify still start its
 * handler.
 */
class Counted {
  #release: (() => void) | undefined;
  #running = false;
  #streaming = false;
  #ended = false;

  readonly #sealedHome: SealedHome;
  readonly #narrows: boolean;
  readonly #what: string;

  constructor(sealedHome: SealedHome, rule: WhileSealed | undefined, what: string) {
    this.#sealedHome = sealedHome;
    this.#narrows = rule?.kind === "narrows";
    this.#what = what;
    this.#release = sealedHome.enter(what);
  }

  /**
   * The handler starts: counted again if its request was abandoned, unless sealed by now (false:
   * it must not run).
   */
  start(): boolean {
    this.#release ??= this.#narrows
      ? this.#sealedHome.enter(this.#what)
      : this.#sealedHome.admit(this.#what);
    this.#running = this.#release !== undefined;
    return this.#running;
  }

  /** The handler returned, handed back its reply, or threw. What it returned may be the answer. */
  settled(answer?: unknown): void {
    if (answer instanceof Readable) this.streams(answer);
    this.#running = false;
    this.#releaseWhenOver();
  }

  /** The response sends this stream: whatever makes its bytes is at work until it closes. */
  streams(payload: Readable): void {
    this.#streaming = true;
    finished(payload, () => {
      this.#streaming = false;
      this.#releaseWhenOver();
    });
  }

  /** The response finished, failed, or its connection closed. */
  ended(): void {
    this.#ended = true;
    this.#releaseWhenOver();
  }

  #releaseWhenOver(): void {
    if (this.#ended && !this.#running && !this.#streaming) this.release();
  }

  release(): void {
    this.#release?.();
    this.#release = undefined;
  }
}

const wrapped = Symbol("sealed-home-counted");

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * The one gate for every HTTP request while this Home is sealed for a move, before any route
 * runs (after the superseded gate). A request that can change what the other computer adopts is
 * counted in the one counter the seal's drain waits on (`Counted`); while sealed it is refused,
 * retryably, unless its route says otherwise (`whileSealed`). A route that `narrows` is counted
 * and let through: its handler stops the move (`SealedHome.beforeNarrowing`) only once it knows
 * the caller, so this gate never stops a move. A WebSocket is never counted: an upgrade is
 * admitted or refused here, and each send on it asks `SealedHome.admit` itself.
 *
 * Fastify has no hook for "the handler settled": an async handler that resolves `undefined` after
 * its client disconnected sends nothing, so no `onSend`, `onError` or `onResponse` follows it.
 * So every route's handler is wrapped (`onRoute`, installed before any route is registered) and
 * marks its own start and settling; `onResponse` (the response finished or failed) and the raw
 * response's `close` (also fired when the client goes away) mark the end of the response. Nor does
 * the promise of a handler that hands back its reply settle, ever, once its client left in the
 * middle of the answer (`Reply.then` waits for an end that doesn't come): it did its own work, so
 * asking the reply for its end counts as settling.
 */
export function installSealedHomeGate(app: FastifyInstance, sealedHome: SealedHome | undefined) {
  if (!sealedHome) return;
  const counted = new WeakMap<FastifyRequest, Counted>();
  app.addHook("onRoute", (route) => {
    const handler = route.handler as RouteHandlerMethod & { [wrapped]?: true };
    if (handler[wrapped]) return;
    const counting = function (
      this: FastifyInstance,
      request: FastifyRequest,
      reply: FastifyReply,
    ) {
      const count = counted.get(request);
      if (!count) return handler.call(this, request, reply);
      if (!count.start())
        return sealedHome.refusal().then((error) => {
          throw error;
        });
      const { then } = reply;
      // oxlint-disable-next-line unicorn/no-thenable -- a Reply is one already; this only listens in.
      reply.then = (fulfilled, rejected) => {
        count.settled();
        then.call(reply, fulfilled, rejected);
      };
      // A synchronous handler stays synchronous: one that sends later from a callback must not
      // be turned into a promise Fastify would answer with an empty body.
      let result: unknown;
      try {
        result = handler.call(this, request, reply);
      } catch (error) {
        count.settled();
        throw error;
      }
      if (!isThenable(result)) {
        count.settled(result);
        return result;
      }
      return result.then(
        (value) => {
          count.settled(value);
          return value;
        },
        (error: unknown) => {
          count.settled();
          throw error;
        },
      );
    } as RouteHandlerMethod & { [wrapped]?: true };
    counting[wrapped] = true;
    route.handler = counting;
  });
  app.addHook("onRequest", async (request, reply) => {
    const url = request.routeOptions.url;
    // No route answers it: the not-found handler changes nothing.
    if (url === undefined) return;
    const rule = whileSealed(request.method, url);
    if (rule?.kind === "reads") return;
    if (request.headers.upgrade !== undefined) {
      if (!sealedHome.sealed()) return;
      return refuse(request, reply, rule, await sealedHome.refusal());
    }
    const count = new Counted(sealedHome, rule, `${request.method} ${url}`);
    if (!sealedHome.sealed() || rule?.kind === "narrows") {
      counted.set(request, count);
      // Its client may be gone before this gate was reached: `close` has come then, and never again.
      if (reply.raw.destroyed) count.ended();
      else reply.raw.once("close", () => count.ended());
      return;
    }
    count.release();
    // Its handler decides, and counts what it lets through itself.
    if (rule?.kind === "own-rule") return;
    return refuse(request, reply, rule, await sealedHome.refusal());
  });
  app.addHook("onSend", async (request, _reply, payload) => {
    if (payload instanceof Readable) counted.get(request)?.streams(payload);
  });
  app.addHook("onResponse", async (request) => counted.get(request)?.ended());
}
