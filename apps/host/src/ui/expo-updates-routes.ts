import type { FastifyInstance, FastifyReply } from "fastify";
import { OpensteerError, type AuthSessionId, type UserId } from "@opensteer/core";
import type { HostAuthenticator } from "../identity/auth.js";
import { unversionedRoute } from "../server/unversioned-route.js";
import {
  answerExpoUpdatesRequest,
  applicableManifest,
  issueMobileUiUpdatesKey,
  mobileUiUpdatesCredentialPath,
  mobileUiUpdatesFilesPath,
  mobileUiUpdatesKeyHeader,
  mobileUiUpdatesPath,
  prepareMobileUiBuild,
  readExpoUpdatesRequest,
  readMobileUiPhone,
  readMobileUiUpdatesKey,
  refuseExpoUpdatesRequest,
  type ActiveMobileUiBuild,
  type ExpoUpdatesResponse,
  type MobileUiBuildFile,
  type MobileUiBuildSource,
  type PreparedMobileUiBuild,
} from "./expo-updates.js";

export interface MobileUiUpdateRoutesOptions {
  readonly authenticator: Pick<HostAuthenticator, "authenticateSession">;
  readonly sessions: {
    isSessionCurrent(sessionId: AuthSessionId, userId: UserId): Promise<boolean>;
  };
  readonly requireOwner: (userId: UserId) => Promise<void>;
  readonly signingKey: Buffer;
  readonly builds: MobileUiBuildSource;
}

/**
 * Three routes, all unversioned: the native updater cannot state the API epoch, and a build the
 * Home no longer accepts is never served (`compatible`), so no epoch has to be negotiated.
 *
 * - `GET /v1/ui/mobile/expo/credential`, with the owner session: the headers the app hands
 *   expo-updates (stable for that session, so a downloaded build stays launchable) and the build
 *   this phone should run, from the `expo-platform` and `expo-runtime-version` it states.
 * - `GET /v1/ui/mobile/expo`, with that key: the Expo Updates answer. A key that no longer names
 *   the owner's live session is told the standard interface: the update server is where a phone
 *   signed out, removed or disconnected elsewhere learns it, natively, at its next launch.
 * - `GET /v1/ui/mobile/expo/files/:buildId/*`, with that key: the active build's files.
 *
 * Each phone the owner signs in on reports its runtime version on the first two, which is how
 * the Home knows what a build has to be made for.
 */
export function registerMobileUiUpdateRoutes(
  app: FastifyInstance,
  options: MobileUiUpdateRoutesOptions,
): void {
  const prepared = new Map<string, Promise<PreparedMobileUiBuild>>();
  const prepare = (build: ActiveMobileUiBuild): Promise<PreparedMobileUiBuild> => {
    let held = prepared.get(build.buildId);
    if (!held) {
      held = prepareMobileUiBuild(build, (file) => readAll(options.builds, file));
      held.catch(() => prepared.delete(build.buildId));
      prepared.set(build.buildId, held);
      // Only the active build is ever asked for; the last few cover activations in flight.
      for (const key of prepared.keys()) if (prepared.size > 4) prepared.delete(key);
    }
    return held;
  };

  /** The owner a key names while its session lives; null when it names nobody any more. */
  const keyOwner = async (
    headers: Parameters<HostAuthenticator["authenticateSession"]>[0],
  ): Promise<UserId | null> => {
    const key = readMobileUiUpdatesKey(
      options.signingKey,
      firstHeader(headers[mobileUiUpdatesKeyHeader]),
    );
    if (!key || !(await options.sessions.isSessionCurrent(key.sessionId, key.userId))) return null;
    try {
      await options.requireOwner(key.userId);
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "forbidden") return null;
      throw error;
    }
    return key.userId;
  };
  const owner = async (headers: Parameters<HostAuthenticator["authenticateSession"]>[0]) => {
    const userId = await keyOwner(headers);
    if (userId === null) throw unauthorized();
    return userId;
  };

  app.get(mobileUiUpdatesCredentialPath, { config: unversionedRoute }, async (request, reply) => {
    const session = await options.authenticator.authenticateSession(request.headers);
    await options.requireOwner(session.user.id);
    const phone = readMobileUiPhone(request.headers);
    if ("status" in phone)
      throw new OpensteerError({ code: "bad_request", message: phone.message });
    options.builds.sawRuntime(phone.platform, phone.runtimeVersion);
    const active = await options.builds.active(session.user.id);
    const manifest = applicableManifest(phone, active ? await prepare(active) : null);
    void reply.header("cache-control", "no-store");
    return {
      requestHeaders: {
        [mobileUiUpdatesKeyHeader]: issueMobileUiUpdatesKey(options.signingKey, {
          id: session.id,
          userId: session.user.id,
        }),
      },
      // The build this phone should run; null is the standard interface, which needs no updater.
      buildId: manifest ? active!.buildId : null,
    };
  });

  app.get(mobileUiUpdatesPath, { config: unversionedRoute }, async (request, reply) => {
    const parsed = readExpoUpdatesRequest(request.headers);
    if ("status" in parsed)
      return send(reply, refuseExpoUpdatesRequest(parsed.status, parsed.message));
    const userId = await keyOwner(request.headers);
    // The same answer as a Home with no build: it tells a stranger nothing, and it takes away
    // only what the key no longer grants.
    if (userId === null) return send(reply, answerExpoUpdatesRequest(parsed, null));
    options.builds.sawRuntime(parsed.platform, parsed.runtimeVersion);
    const active = await options.builds.active(userId);
    return send(reply, answerExpoUpdatesRequest(parsed, active ? await prepare(active) : null));
  });

  app.get<{ Params: { buildId: string; "*": string } }>(
    `${mobileUiUpdatesFilesPath}/:buildId/*`,
    { config: unversionedRoute },
    async (request, reply) => {
      const userId = await owner(request.headers);
      const active = await options.builds.active(userId);
      const file =
        active?.buildId === request.params.buildId
          ? active.files.get(request.params["*"])
          : undefined;
      if (!file) throw new OpensteerError({ code: "not_found", message: "File not found" });
      return reply
        .header("content-type", file.contentType)
        .header("cache-control", "private, max-age=31536000, immutable")
        .send(options.builds.open(file));
    },
  );
}

function send(reply: FastifyReply, response: ExpoUpdatesResponse): FastifyReply {
  return reply.status(response.status).headers(response.headers).send(response.body);
}

async function readAll(builds: MobileUiBuildSource, file: MobileUiBuildFile): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of builds.open(file)) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function firstHeader(value: string | number | readonly string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : typeof value === "string" ? value : undefined;
}

function unauthorized(): OpensteerError {
  return new OpensteerError({ code: "unauthorized", message: "Mobile UI update key is invalid" });
}
