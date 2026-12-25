import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { CommandType } from "@opensteer/protocol/command-table";
import type { FastifyInstance } from "fastify";
import { openConnections, trackIdleConnections } from "../server/connection-drain.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { installUpgradeGate, refuseRequest, type GateRefusal } from "../server/refusing-gate.js";
import { canonicalRequestPathname } from "../server/runner-ingress.js";
import { companyCallbackPath, type CompanyService } from "./company-service.js";

/**
 * What a Home answers while it waits for its company: a locked computer whose Home has not joined,
 * or was ended (`companyGateClosed`). The person may see how things stand, join, and sign out, and
 * nothing else, from anywhere. A route that is not here is refused, so a new one is too. Beside
 * those three this is only what they need: who the person is, the app that shows it, and the
 * computer's own processes, whose Runner brings the end of the work it still had.
 */
const answered: ReadonlySet<string> = new Set([
  // The app itself, which holds nothing of the person's, and whether this Home is up.
  "GET /*",
  "GET /v1/ui/builds/:buildId/manifest",
  "GET /v1/ui/builds/:buildId/files/*",
  "GET /healthz",
  "GET /ready",
  "GET /.well-known/opensteer",
  "GET /.well-known/opensteer/personal-access-route",
  // Joining: to the company's server, and back.
  "GET /v1/integration-authorizations/:attemptId/launch",
  `GET ${companyCallbackPath}`,
  // Who the person is: signing in to this Home and to the Account, and out.
  "GET /v1/auth/oidc/callback",
  "GET /v1/auth/session",
  "POST /v1/auth/session-exchange",
  // An installed app at a Home's own address keeps its sign-in by OAuth: it begins in the browser,
  // is renewed whenever its access token is over, first of all when the app starts, and ends.
  "GET /v1/auth/native/oauth2/authorize",
  "POST /v1/auth/native/oauth2/token",
  "POST /v1/auth/native/oauth2/revoke",
  "GET /v1/local-bootstrap",
  "GET /v1/personal-remote-access",
  ...["proof", "consume", "resume"].map(
    (step) => `POST /v1/personal-remote-access/account-link/${step}`,
  ),
  ...["revoke-sessions", "remove-link"].map(
    (step) => `POST /v1/personal-remote-access/account-unlink/${step}`,
  ),
  // Where this computer is reached: its app says that it still is, so the person's other devices
  // find this gate and not a computer that seems to be off, or takes that away. The Home lets it do
  // nothing else there: a new address needs the person's own command, which waits here.
  "PUT /v1/personal-remote-access",
  "PUT /v1/personal-remote-access/connect-projection",
  "DELETE /v1/personal-remote-access/connect-resource",
  "DELETE /v1/personal-remote-access/executor/main-computer-lease",
  "POST /v1/personal-remote-access/executor/main-computer-lease/renew",
  // The computer's own processes.
  "GET /v1/desktop-supervisor",
  "GET /maintenance/v1/desktop-update",
  "POST /v1/runner/leave",
  `GET ${hostInternalRoutePaths.runners}`,
  "GET /internal/v1/runners/auxiliary/:module",
  ...[
    "company.get",
    "auth.config",
    "auth.native.complete",
    "auth.oidc.begin",
    "auth.password.recover",
    "auth.password.signIn",
    "auth.password.signUp",
    "auth.setup.claim",
    "auth.setup.exchange",
    "auth.signOut",
    "personal.accountLink.get",
    // Whether this computer's own processes are up, for the app that starts them.
    "personal.readiness.get",
  ].flatMap((name) => [`GET /v1/rpc/${name}`, `POST /v1/rpc/${name}`]),
  // The command door says which (`companyGateCommands`).
  "POST /v1/rpc/commands.dispatch",
]);

/** The person's commands at the gate. */
export const companyGateCommands: ReadonlySet<CommandType> = new Set<CommandType>([
  "company.join",
  "company.cancel",
  "personal.accountLink.approve",
  "personal.accountLink.complete",
  "personal.accountLink.resume",
  "personal.accountLink.unlink",
]);

const answeredUpgrades = [
  "/v1/desktop-supervisor",
  hostInternalRoutePaths.runners,
  "/internal/v1/runners/auxiliary/",
];
/** Read as the listeners behind the gate read it. What cannot be read is nobody's door. */
const answersUpgrade = (url: string | undefined) => {
  const path = canonicalRequestPathname(url);
  return answeredUpgrades.some((one) => (one.endsWith("/") ? path?.startsWith(one) : path === one));
};

const refusalOf = (gate: CompanyGate): GateRefusal => {
  const { code, message, reason } = gate.refusal();
  return { code, message, reason, retryable: false };
};

export type CompanyGate = Pick<CompanyService, "closed" | "refusal" | "onGateClosed">;

/** A plugin's page has an address of its own, whose every path is the plugin's. */
type IsPluginPage = (request: IncomingMessage) => boolean;
/** The sockets of upgrades, and whether one is the computer's own. All others end with the gate. */
const upgraded = new WeakMap<Duplex, "own" | "live">();

/**
 * Stands before every route. As it closes, every connection ends that carries live updates, a
 * screen, a shell, a stream or an answer still to come. What the gate would answer anyway takes its
 * time, for it may be the very click that closed it, and its connection ends with it: whatever else
 * was asked on that one came before the gate closed. A connection at rest stays: the app asks its
 * next question over it, which meets the gate.
 */
export function installCompanyGate(
  app: FastifyInstance,
  gate: CompanyGate | undefined,
  isPluginPage: IsPluginPage,
): void {
  if (!gate) return;
  trackIdleConnections(app.server);
  /** The route each request asked for, also of those under way as the gate closes. */
  const routes = new WeakMap<IncomingMessage, string>();
  const answersAnyway = (request: IncomingMessage) =>
    answered.has(routes.get(request) ?? "") && !isPluginPage(request);
  app.addHook("onRequest", (request, reply, done) => {
    const method = request.method === "HEAD" ? "GET" : request.method;
    routes.set(request.raw, `${method} ${request.routeOptions.url ?? ""}`);
    if (!gate.closed || answersAnyway(request.raw)) return done();
    void refuseRequest(request, reply, refusalOf(gate));
  });
  const stop = gate.onGateClosed(() => {
    for (const [socket, answer] of openConnections(app.server)) {
      const upgrade = upgraded.get(socket);
      if (upgrade === "own") continue;
      if (upgrade || (answer && !answersAnyway(answer.req))) socket.destroy();
      else if (answer?.headersSent) socket.destroySoon();
      else answer?.setHeader("connection", "close");
    }
  });
  app.addHook("onClose", async () => stop());
}

/** The same for every WebSocket. */
export function installCompanyUpgradeGate(
  app: FastifyInstance,
  gate: CompanyGate | undefined,
  isPluginPage: IsPluginPage,
): void {
  if (!gate) return;
  installUpgradeGate(app.server, (request, socket) => {
    const own = answersUpgrade(request.url) && !isPluginPage(request);
    if (!own && gate.closed) return refusalOf(gate);
    upgraded.set(socket, own ? "own" : "live");
    return null;
  });
}
