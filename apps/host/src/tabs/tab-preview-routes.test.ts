import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import type { TabId, UserId } from "@opensteer/core";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { registerTabPreviewRoutes } from "./tab-preview-routes.js";
import { TabPreviewService, type TabPreviewRepository } from "./tab-preview-service.js";
import { normalizeHostError } from "../server/http-errors.js";

const ownerA = "usr_00000000-0000-4000-8000-000000000001" as UserId;
const ownerB = "usr_00000000-0000-4000-8000-000000000002" as UserId;
const tab1 = "tab_00000000-0000-4000-8000-000000000001" as TabId;

class InMemoryRepo implements TabPreviewRepository {
  readonly rows = new Map<
    string,
    { ownerId: UserId; tabId: TabId; generation: number; ref: string | null }
  >();
  seed(ownerId: UserId, tabId: TabId, generation = 1) {
    this.rows.set(`${ownerId}:${tabId}`, { ownerId, tabId, generation, ref: null });
  }
  async setPreview(
    ownerId: UserId,
    tabId: TabId,
    input: { readonly generation?: number | undefined; readonly ref: string },
  ) {
    const row = this.rows.get(`${ownerId}:${tabId}`);
    if (!row || (input.generation !== undefined && row.generation !== input.generation))
      return { updated: false, previousRef: null };
    const previousRef = row.ref;
    row.ref = input.ref;
    return { updated: previousRef !== input.ref, previousRef };
  }
  async clearPreview(ownerId: UserId, tabId: TabId) {
    const row = this.rows.get(`${ownerId}:${tabId}`);
    if (!row) return null;
    const prev = row.ref;
    row.ref = null;
    return prev;
  }
  async hasPreview(ownerId: UserId, tabId: TabId, ref: string) {
    return this.rows.get(`${ownerId}:${tabId}`)?.ref === ref;
  }
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("tab preview HTTP routes", () => {
  it("uploads binary image via PUT and serves immutable owner-scoped WebP via GET", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-tab-preview-routes-"));
    dirs.push(dir);
    const repo = new InMemoryRepo();
    repo.seed(ownerA, tab1, 3);
    const tabPreviews = new TabPreviewService({ repository: repo, dataDirectory: dir });
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      const normalized = normalizeHostError(error);
      return reply.code(normalized.status).send({ error: normalized.error });
    });
    registerTabPreviewRoutes(app, {
      authenticator: {
        authenticateSession: async (headers) => ({
          user: { id: headers.authorization === "Bearer user-b" ? ownerB : ownerA },
        }),
      },
      tabPreviews,
    });

    const jpeg = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 22, g: 140, b: 90 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();

    const put = await app.inject({
      method: "PUT",
      url: `/v1/tabs/${tab1}/preview`,
      headers: {
        authorization: "Bearer user-a",
        "content-type": "image/jpeg",
        "x-tab-generation": "3",
      },
      payload: jpeg,
    });
    expect(put.statusCode).toBe(200);
    const body = put.json() as { preview: { ref: string; width: number; height: number } };
    expect(body.preview.width).toBe(512);
    expect(body.preview.height).toBe(384);

    const getOwner = await app.inject({
      method: "GET",
      url: `/v1/tabs/${tab1}/preview/${body.preview.ref}`,
      headers: { authorization: "Bearer user-a" },
    });
    expect(getOwner.statusCode).toBe(200);
    expect(getOwner.headers["content-type"]).toBe("image/webp");
    expect(getOwner.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(getOwner.headers["x-content-type-options"]).toBe("nosniff");
    expect(getOwner.rawPayload.byteLength).toBeGreaterThan(30);

    // Unowned caller gets identical 404 not_found.
    const getOther = await app.inject({
      method: "GET",
      url: `/v1/tabs/${tab1}/preview/${body.preview.ref}`,
      headers: { authorization: "Bearer user-b" },
    });
    expect(getOther.statusCode).toBe(404);

    // Valid x-tab-url and x-tab-document-id headers succeed; invalid headers are rejected with 400.
    const putWithUrl = await app.inject({
      method: "PUT",
      url: `/v1/tabs/${tab1}/preview`,
      headers: {
        authorization: "Bearer user-a",
        "content-type": "image/jpeg",
        "x-tab-generation": "3",
        "x-tab-url": "https://example.com/page",
        "x-tab-document-id": "doc-abc-123",
      },
      payload: jpeg,
    });
    expect(putWithUrl.statusCode).toBe(200);

    const putBadUrl = await app.inject({
      method: "PUT",
      url: `/v1/tabs/${tab1}/preview`,
      headers: {
        authorization: "Bearer user-a",
        "content-type": "image/jpeg",
        "x-tab-url": "javascript:alert(1)",
      },
      payload: jpeg,
    });
    expect(putBadUrl.statusCode).toBe(400);

    const putBadDocumentId = await app.inject({
      method: "PUT",
      url: `/v1/tabs/${tab1}/preview`,
      headers: {
        authorization: "Bearer user-a",
        "content-type": "image/jpeg",
        "x-tab-document-id": "x".repeat(257),
      },
      payload: jpeg,
    });
    expect(putBadDocumentId.statusCode).toBe(400);

    await app.close();
  });
});
