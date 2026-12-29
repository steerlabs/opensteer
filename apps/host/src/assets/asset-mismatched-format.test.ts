import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import sharp from "sharp";
import { createId, ThreadIdSchema, UserIdSchema } from "@opensteer/core";

import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import type { AttachmentService } from "../attachments/attachment-service.js";
import { AgentHomeFiles } from "../threads/agent-home-files.js";
import { createInProcessHomeFilesTransport } from "../threads/home-files.test-support.js";
import { HostOutputImageStore } from "../threads/host-output-images.js";
import { TranscriptFileAccess } from "../threads/transcript-file-access.js";
import { AssetService } from "./asset-service.js";

const owner = UserIdSchema.parse("usr_11111111-1111-4111-8111-111111111111");
const threadId = ThreadIdSchema.parse("thr_11111111-1111-4111-8111-111111111111");
const actor = { userId: owner, sessionId: "test-session" };

let root: string;
let service: AssetService;
let app: ReturnType<typeof Fastify>;
let access: TranscriptFileAccess;
let home: AgentHomeFiles;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "opensteer-asset-format-"));
  for (const name of ["host", "runner/images", "home"])
    await mkdir(path.join(root, name), { recursive: true });
  const runnerId = createId("runner");
  const homePath = path.join(root, "home");
  const { transport } = createInProcessHomeFilesTransport({
    agentHomePath: homePath,
    dataDirectory: path.join(root, "runner"),
    homeDirectory: homePath,
    runnerId,
  });
  home = new AgentHomeFiles({
    agentHome: async () => ({ computerId: runnerId, path: homePath }),
    transport,
  });
  access = new TranscriptFileAccess({
    home,
    attachments: {} as AttachmentService,
    outputImageStore: new HostOutputImageStore(path.join(root, "host")),
    admit: async ({ userId, threadId: id }) => userId === owner && (id === null || id === threadId),
    outputImages: async () => [],
    outputImage: async () => null,
  });
  service = new AssetService({
    authSecret: "test-secret",
    dataDirectory: path.join(root, "host"),
    deploymentId: createId("deployment"),
    access,
    authorizeMedia: async ({ sessionId, userId }) =>
      sessionId === actor.sessionId && userId === owner,
    now: () => 100_000_000,
  });
  app = Fastify({ routerOptions: { maxParamLength: 8192 } });
  installHostHttpBoundary(app);
  service.register(app);
});

afterEach(async () => {
  await app.close();
  access.close();
  home.close();
  await rm(root, { recursive: true, force: true });
});

async function mint(filePath: string, variant: "preview" | "original") {
  return (
    await service.urls(
      { threadId, assets: [{ source: { kind: "path", path: filePath }, variant }] },
      actor,
    )
  ).assets[0]!;
}

describe("serving raster images whose filename extension differs from their format", () => {
  it("previews a WebP saved as photo.jpg and serves the original with its detected image/webp type", async () => {
    const webpBytes = await sharp({
      create: { width: 24, height: 12, channels: 3, background: "blue" },
    })
      .webp()
      .toBuffer();
    const photoPath = path.join(root, "home/photo.jpg");
    await writeFile(photoPath, webpBytes);

    const preview = await mint(photoPath, "preview");
    expect(preview).toMatchObject({
      status: "ok",
      mediaType: "image/webp",
      width: 24,
      height: 12,
    });
    if (preview.status !== "ok") throw new Error("Expected preview URL");
    const previewResponse = await app.inject(preview.url);
    expect(previewResponse.statusCode).toBe(200);
    expect(previewResponse.headers["content-type"]).toBe("image/webp");
    expect(await sharp(previewResponse.rawPayload).metadata()).toMatchObject({
      format: "webp",
      width: 24,
      height: 12,
    });

    const original = await mint(photoPath, "original");
    expect(original).toMatchObject({
      status: "ok",
      mediaType: "image/webp",
      width: 24,
      height: 12,
    });
    if (original.status !== "ok") throw new Error("Expected original URL");
    const originalResponse = await app.inject(original.url);
    expect(originalResponse.statusCode).toBe(200);
    expect(originalResponse.headers["content-type"]).toBe("image/webp");
    expect(originalResponse.rawPayload).toEqual(webpBytes);
  });

  it("still refuses a raster image saved under a non-image filename", async () => {
    const webpBytes = await sharp({
      create: { width: 12, height: 12, channels: 3, background: "green" },
    })
      .webp()
      .toBuffer();
    const textPath = path.join(root, "home/notes.txt");
    await writeFile(textPath, webpBytes);

    expect(await mint(textPath, "preview")).toEqual({
      status: "unavailable",
      reason: "unsupported",
    });
    expect(await mint(textPath, "original")).toEqual({
      status: "unavailable",
      reason: "unsupported",
    });
  });

  it("keeps SVG strict in both directions", async () => {
    const webpBytes = await sharp({
      create: { width: 12, height: 12, channels: 3, background: "green" },
    })
      .webp()
      .toBuffer();
    const disguisedSvg = path.join(root, "home/photo.svg");
    await writeFile(disguisedSvg, webpBytes);
    expect(await mint(disguisedSvg, "preview")).toEqual({
      status: "unavailable",
      reason: "unsupported",
    });
    expect(await mint(disguisedSvg, "original")).toEqual({
      status: "unavailable",
      reason: "unsupported",
    });

    const svgInJpg = path.join(root, "home/vector.jpg");
    await writeFile(svgInJpg, '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>');
    expect(await mint(svgInJpg, "preview")).toHaveProperty("status", "unavailable");
    expect(await mint(svgInJpg, "original")).toHaveProperty("status", "unavailable");
  });
});
