import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "@opensteer/database";
import { appIdFromAppHost, appOriginKey } from "@opensteer/shared/appFrame";

/**
 * The question the Home's own proxy asks before it obtains a certificate for an app's address:
 * `?domain=<host>` is answered 204 when that exact host names a published app or an active plugin
 * page of this Home, and 404 for anything else. It is the proxy's alone: asked over the loopback
 * listener by name, never through a proxy. A certificate can outlive the app, so the gateway still
 * decides each request on its own. The proxy takes any 2xx as yes, so every other outcome, a
 * failed read among them, is not one.
 */
export const appCertificatePath = "/internal/app-certificate";

/**
 * Reads of the database the question may cost: a burst of 20, then 10 a second. A flood of
 * well-shaped names that name nothing (each one new, so no cache of answers would hold it) is
 * answered 429 from here, without a read; the proxy asks again at the next handshake.
 */
const lookupBurst = 20;
const lookupsPerSecond = 10;

export function registerAppCertificateRoute(
  app: FastifyInstance,
  options: {
    /** A Home without an app host suffix has no app address to certify. */
    readonly suffix?: string;
    readonly eligible: (appId: string) => Promise<boolean>;
  },
): void {
  let tokens = lookupBurst;
  let filledAt = Date.now();
  app.get(appCertificatePath, async (request, reply) => {
    void reply.header("cache-control", "no-store");
    const domain = (request.query as { readonly domain?: unknown }).domain;
    const suffix = options.suffix;
    const appId =
      suffix !== undefined && fromLoopbackListener(request) && typeof domain === "string"
        ? appIdFromAppHost(domain, suffix)
        : null;
    // Exactly as the gateway hands the name out: lower case, no port, no trailing dot.
    if (appId === null || domain !== `${appOriginKey(appId)}.${suffix}`)
      return reply.code(404).send();
    const now = Date.now();
    tokens = Math.min(lookupBurst, tokens + ((now - filledAt) / 1_000) * lookupsPerSecond);
    filledAt = now;
    if (tokens < 1) return reply.code(429).send();
    tokens -= 1;
    let eligible = false;
    try {
      eligible = await options.eligible(appId);
    } catch (error) {
      request.log.warn({ err: error }, "App certificate question was not answered");
      return reply.code(503).send();
    }
    return reply.code(eligible ? 204 : 404).send();
  });
}

/**
 * Straight from this machine to the loopback listener, by that listener's own name: the peer is
 * loopback, the Host is exactly `127.0.0.1:<port>`, and no proxy forwarded it. A request that came
 * through the public site carries forwarding headers and the Home's name; neither passes.
 */
function fromLoopbackListener(request: FastifyRequest): boolean {
  const socket = request.raw.socket;
  const peer = socket.remoteAddress;
  if (peer !== "127.0.0.1" && peer !== "::ffff:127.0.0.1") return false;
  if (request.headers.host !== `127.0.0.1:${socket.localPort}`) return false;
  return !Object.keys(request.headers).some(
    (name) =>
      name === "forwarded" ||
      name === "via" ||
      name === "x-real-ip" ||
      name.startsWith("x-forwarded-"),
  );
}

/**
 * One indexed read: a published app that is not being deleted, or, when the plugin engine has
 * ever kept state, the plugin's active version. A plugin has a page when the package recorded for
 * that version says so; the engine itself stays asleep.
 */
export function appCertificateEligibility(
  database: Kysely<DatabaseSchema>,
  pluginPage: (plugin: string, activeVersion: string) => Promise<boolean>,
): (appId: string) => Promise<boolean> {
  return async (appId) => {
    const found = await database
      .selectNoFrom((eb) => [
        eb
          .exists(
            eb
              .selectFrom("apps")
              .select("apps.id")
              .where("apps.id", "=", appId)
              .where("apps.latestVersion", ">", 0)
              .where("apps.deleting", "=", false),
          )
          .as("app"),
        sql<boolean>`to_regclass('plugin_engine.plugin_engine_apps') is not null`.as("plugins"),
      ])
      .executeTakeFirstOrThrow();
    if (found.app) return true;
    if (!found.plugins) return false;
    const { rows } = await sql<{
      version: string | null;
    }>`select active_deployment as version from plugin_engine.plugin_engine_apps where id = ${appId}`.execute(
      database,
    );
    const version = rows[0]?.version;
    return version ? pluginPage(appId, version) : false;
  };
}
