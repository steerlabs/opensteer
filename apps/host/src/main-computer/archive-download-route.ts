import { browserAction } from "@opensteer/shared/browserCookies";
import { PassThrough, type Writable } from "node:stream";
import { OpensteerError, type UserId } from "@opensteer/core";
import type { FastifyInstance } from "fastify";
import type { HostAuthenticator } from "../identity/auth.js";

export const archiveDownloadPath = "/maintenance/v1/archive";

/** `opensteer-2026-12-07.tar.gz`: the day it was written, in UTC. */
export function archiveDownloadFilename(now: Date): string {
  return `opensteer-${now.toISOString().slice(0, 10)}.tar.gz`;
}

/**
 * The person's own copy of their whole Opensteer, as a plain (unencrypted) archive streamed as it
 * is written: signed in as the owner, never an agent (an agent's MCP token is refused by the
 * session check, and no tool or command reaches this route). It holds the credential key, so the
 * Host only streams it while still main and forbids caching.
 */
export function registerArchiveDownload(
  app: FastifyInstance,
  auth: Pick<HostAuthenticator, "authenticateSession">,
  /** Refuses anyone but this Opensteer's owner (`requirePersonalOwner`). */
  requireOwner: (userId: UserId) => Promise<void>,
  /** False once Opensteer moved to another computer, or this one sealed and finished its move. */
  stillMain: () => Promise<boolean>,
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
          // Fastify stages the archive headers on both reply and the raw response.
          // Clear both before the first byte so it can send the wake refusal as JSON.
          if (
            !reply.raw.headersSent &&
            error instanceof OpensteerError &&
            error.code === "folder_unavailable"
          ) {
            const wake = error.cause;
            if (
              wake instanceof OpensteerError &&
              ((wake.code === "conflict" && wake.reason === "workspace-stopped") ||
                (wake.code === "runner_offline" && wake.reason === "workspace-wake-notice"))
            ) {
              reply.removeHeader("content-disposition");
              reply.raw.removeHeader("content-disposition");
              reply.removeHeader("content-type");
              reply.raw.removeHeader("content-type");
              body.destroy(
                new OpensteerError({
                  code: "conflict",
                  message: `${wake.message} This didn’t change your saved files. Try the download again when Linux is running.`,
                }),
              );
              return;
            }
          }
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
