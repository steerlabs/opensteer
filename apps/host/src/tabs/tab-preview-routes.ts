import { OpensteerError, TabIdSchema, type UserId } from "@opensteer/core";
import { storablePageUrl } from "@opensteer/database";
import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import { unversionedRoute } from "../server/unversioned-route.js";
import { TAB_PREVIEW_MAX_INPUT_BYTES, type TabPreviewService } from "./tab-preview-service.js";

const safeRef = /^[A-Za-z0-9_-]{1,128}$/u;

export interface TabPreviewRoutesAuthenticator {
  authenticateSession(
    headers: IncomingMessage["headers"],
    options?: { readonly mutation?: boolean },
  ): Promise<{ readonly user: { readonly id: UserId } }>;
}

function notFound(): never {
  throw new OpensteerError({ code: "not_found", message: "Tab preview not found." });
}

/**
 * Direct authenticated HTTP routes for content-addressed tab previews:
 * - `GET /v1/tabs/:tabId/preview/:ref` — immutable binary WebP, zero extra RPC round-trips
 * - `PUT /v1/tabs/:tabId/preview` — unified binary upload (local phone tabs & producers)
 */
export function registerTabPreviewRoutes(
  app: FastifyInstance,
  options: {
    readonly authenticator: TabPreviewRoutesAuthenticator;
    readonly tabPreviews: TabPreviewService;
  },
): void {
  void app.register(async (scoped) => {
    scoped.addContentTypeParser(
      ["image/webp", "image/jpeg", "image/png"],
      { parseAs: "buffer", bodyLimit: TAB_PREVIEW_MAX_INPUT_BYTES },
      (_request, body, done) => done(null, body),
    );

    scoped.get<{ Params: { tabId: string; ref: string } }>(
      "/v1/tabs/:tabId/preview/:ref",
      { config: { ...unversionedRoute, browser: "api" } },
      async (request, reply) => {
        const session = await options.authenticator.authenticateSession(request.headers);
        const parsedTab = TabIdSchema.safeParse(request.params.tabId);
        const ref = request.params.ref;
        if (!parsedTab.success || !safeRef.test(ref)) notFound();

        const bytes = await options.tabPreviews.get(session.user.id, parsedTab.data, ref);
        if (!bytes) notFound();

        return reply
          .header("content-type", "image/webp")
          .header("cache-control", "private, max-age=31536000, immutable")
          .header("x-content-type-options", "nosniff")
          .header("vary", "authorization, cookie")
          .send(bytes);
      },
    );

    scoped.put<{ Params: { tabId: string } }>(
      "/v1/tabs/:tabId/preview",
      {
        config: { ...unversionedRoute, browser: "action" },
        bodyLimit: TAB_PREVIEW_MAX_INPUT_BYTES,
      },
      async (request, reply) => {
        const session = await options.authenticator.authenticateSession(request.headers, {
          mutation: true,
        });
        const parsedTab = TabIdSchema.safeParse(request.params.tabId);
        if (!parsedTab.success) notFound();

        const body = request.body;
        if (!Buffer.isBuffer(body) || body.byteLength === 0) {
          throw new OpensteerError({
            code: "bad_request",
            message: "Tab preview body must be an image.",
          });
        }

        const rawGeneration = request.headers["x-tab-generation"];
        let generation: number | undefined;
        if (typeof rawGeneration === "string" && rawGeneration.trim() !== "") {
          const parsed = Number.parseInt(rawGeneration, 10);
          if (!Number.isSafeInteger(parsed) || parsed < 1) {
            throw new OpensteerError({
              code: "bad_request",
              message: "Invalid tab generation header.",
            });
          }
          generation = parsed;
        }

        const rawUrl = request.headers["x-tab-url"];
        let url: string | undefined;
        if (typeof rawUrl === "string" && rawUrl.trim() !== "") {
          if (!storablePageUrl(rawUrl)) {
            throw new OpensteerError({
              code: "bad_request",
              message: "Invalid tab URL header.",
            });
          }
          url = rawUrl;
        }

        const rawDocumentId = request.headers["x-tab-document-id"];
        let documentId: string | undefined;
        if (typeof rawDocumentId === "string" && rawDocumentId.trim() !== "") {
          const hasControlChar = [...rawDocumentId].some((ch) => {
            const code = ch.charCodeAt(0);
            return code < 0x20 || code === 0x7f;
          });
          if (rawDocumentId.length > 256 || hasControlChar) {
            throw new OpensteerError({
              code: "bad_request",
              message: "Invalid tab document header.",
            });
          }
          documentId = rawDocumentId;
        }

        const preview = await options.tabPreviews.put(session.user.id, parsedTab.data, {
          bytes: body,
          generation,
          url,
          documentId,
          force: true,
        });
        if (!preview) return reply.code(204).send();
        return reply.code(200).send({ preview });
      },
    );
  });
}
