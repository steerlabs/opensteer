import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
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
      "connected agents' tools: a direct tool goes through AgentSessionService.run(), which refuses while the Home is held and mints no session or operation while sealed; opensteer_command through the command door",
    ),
  ],
  ["POST /internal/v1/mcp", ownRule("the agents' tools, as POST /mcp")],
  ["POST /internal/v1/agent-tools/call", ownRule("the agents' tools, as POST /mcp")],
  ["GET /v1/apps/:appId/:theme/:token/*", appPage],
  ["GET /v1/plugin-pages/:appId/:theme/:token/*", appPage],
  ["OPTIONS /v1/apps/:appId/:theme/:token/*", preflight],
  ["OPTIONS /v1/plugin-pages/:appId/:theme/:token/*", preflight],
  ["OPTIONS /hooks/v1/:routeKey", preflight],
  ["OPTIONS /hooks/v1/plugins/:plugin/:subscription", preflight],
  ["OPTIONS /internal/v1/browser-sources/pair", preflight],
  ["OPTIONS /internal/v1/browser-sources/pair/challenge", preflight],
  ["OPTIONS /oauth/mcp/register", preflight],
  ["OPTIONS /oauth/mcp/token", preflight],
  ...["DELETE", "PATCH", "POST", "PUT", "QUERY", "TRACE"].flatMap((method) => [
    [`${method} /v1/apps/:appId/:theme/:token/*`, appChange] as const,
    [`${method} /v1/plugin-pages/:appId/:theme/:token/*`, appChange] as const,
  ]),
  ...["DELETE", "GET", "PATCH", "POST", "PUT"].map(
    (method) => [`${method} /hooks/v1/:routeKey`, outsideEvent] as const,
  ),
  ...["DELETE", "GET", "PATCH", "POST", "PUT", "QUERY", "TRACE"].map(
    (method) => [`${method} /hooks/v1/plugins/:plugin/:subscription`, outsideEvent] as const,
  ),
  ["GET /v1/auth/oidc/callback", signingIn],
  ["GET /v1/auth/session", reads("reads the signed-in session")],
  ["POST /v1/auth/account-adoption/proofs", signingIn],
  ["POST /v1/auth/account-adoption/proofs/:proofId/consume", signingIn],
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
 * The one gate for every HTTP request while this Home is sealed for a move, before any route
 * runs (after the superseded gate). A request that can change what the other computer adopts is
 * counted from before it reads the seal until its response is sent, in the one counter the seal's
 * drain waits on; while sealed it is refused, retryably, unless its route says otherwise
 * (`whileSealed`). A WebSocket is never counted: an upgrade is admitted or refused here, and each
 * send on it asks `SealedHome.admit` itself.
 */
export function installSealedHomeGate(app: FastifyInstance, sealedHome: SealedHome | undefined) {
  if (!sealedHome) return;
  const releases = new WeakMap<FastifyRequest, () => void>();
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
    const release = sealedHome.enter();
    releases.set(request, release);
    reply.raw.once("close", release);
    if (!sealedHome.sealed()) return;
    try {
      if (rule?.kind === "own-rule") {
        // Its handler decides, and counts what it lets through itself.
        release();
        return;
      }
      if (rule?.kind === "narrows") {
        await sealedHome.stopMove();
        return;
      }
      throw await sealedHome.refusal();
    } catch (error) {
      release();
      return refuse(request, reply, rule, error);
    }
  });
  app.addHook("onResponse", async (request) => releases.get(request)?.());
}
