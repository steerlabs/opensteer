import { browserAction } from "@opensteer/shared/browserCookies";
import { PassThrough, type Writable } from "node:stream";
import { OpensteerError, archiveDownloadPresenceAction, type UserId } from "@opensteer/core";
import type { FastifyInstance } from "fastify";
import type { HostAuthenticator } from "../identity/auth.js";
import type { PresenceCheck } from "../commands/presence.js";

export const archiveDownloadPath = "/maintenance/v1/archive";

/** `opensteer-2026-12-07.tar.gz`: the day it was written, in UTC. */
export function archiveDownloadFilename(now: Date): string {
  return `opensteer-${now.toISOString().slice(0, 10)}.tar.gz`;
}

/**
 * The person's own copy of their whole Opensteer, as a plain (unencrypted) archive streamed as it
 * is written: signed in as the owner, never an agent (an agent's MCP token is refused by the
 * session check, and no tool or command reaches this route). It holds the credential key, so it
 * is sent only to the owner present for exactly this (the door's one presence check, before a
 * byte is written), never from a Host Opensteer moved away from, and never cached. Written live
 * (`quiesced: false`).
 */
export function registerArchiveDownload(
  app: FastifyInstance,
  auth: Pick<HostAuthenticator, "authenticateSession">,
  /** Refuses anyone but this Opensteer's owner (`requirePersonalOwner`). */
  requireOwner: (userId: UserId) => Promise<void>,
  /** False once Opensteer moved to another computer, or this one sealed and finished its move. */
  stillMain: () => Promise<boolean>,
  presence: PresenceCheck,
  exportArchive: (output: Writable) => Promise<unknown>,
  now: () => Date = () => new Date(),
): void {
  // A POST, so a page elsewhere cannot start an export with the person's cookie.
  app.post(archiveDownloadPath, browserAction(), async (request, reply) => {
    const session = await auth.authenticateSession(request.headers, { mutation: true });
    await requireOwner(session.user.id);
    if (!(await stillMain()))
      throw new OpensteerError({
        code: "conflict",
        message: "Opensteer moved to another computer. Download a copy there.",
      });
    await presence.require({
      session,
      name: archiveDownloadPresenceAction,
      input: {},
      request: { headers: request.headers, requestId: request.id },
    });
    const body = new PassThrough();
    const abandon = () => body.destroy(new Error("The download was abandoned"));
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) abandon();
    });
    // Start exporting on the next tick so Fastify attaches its stream error listener first.
    queueMicrotask(() => {
      void Promise.resolve()
        .then(() => exportArchive(body))
        .catch((error: unknown) => {
          request.log.warn({ err: error }, "The Opensteer archive download failed");
          body.destroy(error instanceof Error ? error : new Error(String(error)));
        });
    });
    return reply
      .header("cache-control", "no-store")
      .header("content-disposition", `attachment; filename="${archiveDownloadFilename(now())}"`)
      .header("x-content-type-options", "nosniff")
      .type("application/gzip")
      .send(body);
  });
}
