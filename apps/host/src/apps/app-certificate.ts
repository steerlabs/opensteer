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
 * How long the Home's eligible set answers before it is read again. The suffix is public, so a
 * flood of well-shaped names can come from anyone: it costs at most one read a second, keeps no
 * state per name, and never stands between a real app and its yes. A just-published app is seen
 * at the next ask (asks are rare: at once, or under a flood within the second).
 */
const eligibleFor = 1_000;

export function registerAppCertificateRoute(
  app: FastifyInstance,
  options: {
    /** A Home without an app host suffix has no app address to certify. */
    readonly suffix?: string;
    /** The ids this Home certifies now: `appCertificateNames`. */
    readonly eligible: () => Promise<ReadonlySet<string>>;
  },
): void {
  let held: { readonly ids: ReadonlySet<string>; readonly at: number } | undefined;
  let reading: Promise<ReadonlySet<string>> | undefined;
  // Asks that arrive together share one read; a failed read keeps nothing.
  const current = (): Promise<ReadonlySet<string>> => {
    if (held && Date.now() - held.at < eligibleFor) return Promise.resolve(held.ids);
    reading ??= options
      .eligible()
      .then(
        (ids) => {
          held = { ids, at: Date.now() };
          return ids;
        },
        (error: unknown) => {
          held = undefined;
          throw error;
        },
      )
      .finally(() => {
        reading = undefined;
      });
    return reading;
  };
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
    let ids: ReadonlySet<string>;
    try {
      ids = await current();
    } catch (error) {
      request.log.warn({ err: error }, "App certificate question was not answered");
      return reply.code(503).send();
    }
    return reply.code(ids.has(appId) ? 204 : 404).send();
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
 * The ids this Home certifies: its published apps that are not being deleted, and, when the plugin
 * engine has ever kept state, its active plugins whose package recorded for that version has a
 * page. A handful of ids, read at most once a second; the engine itself stays asleep.
 */
export function appCertificateNames(
  database: Kysely<DatabaseSchema>,
  pluginPage: (plugin: string, activeVersion: string) => Promise<boolean>,
): () => Promise<ReadonlySet<string>> {
  return async () => {
    const apps = await database
      .selectFrom("apps")
      .select("apps.id")
      .where("apps.latestVersion", ">", 0)
      .where("apps.deleting", "=", false)
      .execute();
    const ids = new Set<string>(apps.map(({ id }) => id));
    const { rows: present } = await sql<{
      present: boolean;
    }>`select to_regclass('plugin_engine.plugin_engine_apps') is not null as present`.execute(
      database,
    );
    if (!present[0]?.present) return ids;
    const { rows } = await sql<{
      id: string;
      version: string;
    }>`select id, active_deployment as version from plugin_engine.plugin_engine_apps where active_deployment is not null`.execute(
      database,
    );
    for (const { id, version } of rows) if (await pluginPage(id, version)) ids.add(id);
    return ids;
  };
}
