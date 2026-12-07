import { PassThrough, type Writable } from "node:stream";
import type { UserId } from "@opensteer/core";
import type { FastifyInstance } from "fastify";
import type { HostAuthenticator } from "../identity/auth.js";

export const archiveDownloadPath = "/maintenance/v1/archive";

/** `opensteer-2026-12-07.tar`: the day it was written, in UTC. */
export function archiveDownloadFilename(now: Date): string {
  return `opensteer-${now.toISOString().slice(0, 10)}.tar`;
}

/**
 * The person's own copy of their whole Opensteer, as a plain (unencrypted) archive streamed as it
 * is written: signed in as the owner, never an agent (an agent's MCP token is refused by the
 * session check, and no tool or command reaches this route). It holds the credential key, so it
 * is sent only to the owner and never cached. Written live (`quiesced: false`).
 */
export function registerArchiveDownload(
  app: FastifyInstance,
  auth: Pick<HostAuthenticator, "authenticateSession">,
  /** Refuses anyone but this Opensteer's owner (`requirePersonalOwner`). */
  requireOwner: (userId: UserId) => Promise<void>,
  exportArchive: (output: Writable) => Promise<unknown>,
  now: () => Date = () => new Date(),
): void {
  // A POST, so a page elsewhere cannot start an export with the person's cookie.
  app.post(archiveDownloadPath, async (request, reply) => {
    const session = await auth.authenticateSession(request.headers, { mutation: true });
    await requireOwner(session.user.id);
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
      .type("application/x-tar")
      .send(body);
  });
}
