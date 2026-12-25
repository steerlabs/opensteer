import { afterEach, beforeEach, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  rename,
  rm,
  readdir,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import sharp from "sharp";
import { createId, ThreadIdSchema, UserIdSchema } from "@opensteer/core";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { TranscriptFiles } from "../threads/transcript-files.js";
import { AgentHomeFiles } from "../threads/agent-home-files.js";
import { HostOutputImageStore } from "../threads/host-output-images.js";
import { createInProcessHomeFilesTransport } from "../threads/home-files.test-support.js";
import { TranscriptFileAccess } from "../threads/transcript-file-access.js";
import type { AttachmentService } from "../attachments/attachment-service.js";
import { AssetService } from "./asset-service.js";

const owner = UserIdSchema.parse("usr_11111111-1111-4111-8111-111111111111");
const threadId = ThreadIdSchema.parse("thr_11111111-1111-4111-8111-111111111111");
let root: string;
let service: AssetService;
let app: ReturnType<typeof Fastify>;
let access: TranscriptFileAccess;
let home: AgentHomeFiles;
let sessionLive = true;
let threadLive = true;
const actor = { userId: owner, sessionId: "test-session" };
let now = 100_000_000;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "opensteer-media-"));
  for (const name of ["host", "runner/images", "home"])
    await mkdir(path.join(root, name), { recursive: true });
  now = 100_000_000;
  sessionLive = threadLive = true;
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
    admit: async ({ userId, threadId: id }) =>
      userId === owner && (id === null || (threadLive && id === threadId)),
    relativeToAgentHome: async () => true,
    outputImages: async () => [],
    outputImage: async () => null,
  });
  service = new AssetService({
    authSecret: "test-secret",
    dataDirectory: path.join(root, "host"),
    deploymentId: createId("deployment"),
    access,
    authorizeMedia: async ({ sessionId, userId }) =>
      sessionLive && sessionId === actor.sessionId && userId === owner,
    now: () => now,
  });
  app = Fastify({ routerOptions: { maxParamLength: 8192 } });
  installHostHttpBoundary(app);
  service.register(app);
  await sharp({ create: { width: 20, height: 10, channels: 3, background: "red" } })
    .png()
    .toFile(path.join(root, "home/a.png"));
});
afterEach(async () => {
  await app.close();
  access.close();
  home.close();
  await rm(root, { recursive: true, force: true });
});
it("reads an unpublished tool image from the producing Device while Main has no copy", async () => {
  const producer = createId("runner");
  const imageDirectory = path.join(root, "producer", "images");
  await mkdir(imageDirectory, { recursive: true });
  const bytes = await readFile(path.join(root, "home", "a.png"));
  const imagePath = path.join(
    imageDirectory,
    `${createHash("sha256").update(bytes).digest("hex")}.png`,
  );
  await writeFile(imagePath, bytes);
  const source = createInProcessHomeFilesTransport({
    runnerId: producer,
    dataDirectory: path.dirname(imageDirectory),
    agentHomePath: path.join(root, "home"),
  });
  const routedHome = new AgentHomeFiles({
    agentHome: home.options.agentHome,
    transport: source.transport,
  });
  const routed = new TranscriptFileAccess({
    ...access.options,
    home: routedHome,
    outputImage: async () => ({
      id: "image-1",
      path: imagePath,
      mediaType: "image/png",
      runnerId: producer,
    }),
  });
  try {
    const context = { userId: owner, threadId };
    const opened = await routed.resolve({ kind: "transcript-image", imageId: "image-1" }, context);
    expect(opened).not.toBeNull();
    expect(
      (await routed.read(opened!.resource, context, { full: true, maxBytes: bytes.length })).bytes,
    ).toEqual(bytes);
    await writeFile(imagePath, Buffer.alloc(bytes.length));
    await expect(
      routed.read(opened!.resource, context, { full: true, maxBytes: bytes.length }),
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    routedHome.close();
  }
});

async function mint(
  source = path.join(root, "home/a.png"),
  variant: "original" | "preview" = "original",
) {
  return (
    await service.urls(
      { threadId, assets: [{ source: { kind: "path", path: source }, variant }] },
      actor,
    )
  ).assets[0]!;
}
it("refuses non-owners before examining files", async () => {
  await expect(
    service.urls(
      { threadId, assets: [{ source: { kind: "path", path: "a.png" }, variant: "original" }] },
      { ...actor, userId: UserIdSchema.parse("usr_22222222-2222-4222-8222-222222222222") },
    ),
  ).rejects.toThrow("File unavailable");
});
it("resolves absolute, home, file URL and relative paths; refuses network authorities", async () => {
  const expected = await mint();
  for (const source of [
    "a.png",
    "./a.png",
    "~/a.png",
    pathToFileURL(path.join(root, "home/a.png")).href,
    pathToFileURL(path.join(root, "home/a.png")).href.replace("file:///", "file://localhost/"),
  ])
    expect(await mint(source)).toEqual(expected);
  for (const source of [
    "\\\\server\\a.png",
    "\\\\?\\UNC\\server\\a.png",
    "//server/a.png",
    "/\\server/a.png",
    "file://remote/a.png",
  ])
    expect(await mint(source)).toEqual({ status: "unavailable", reason: "missing" });
});
it("denies outside-home files, symlinks and unproven Runner cache paths", async () => {
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  for (const name of [
    "host/a.png",
    "runner/a.png",
    "runner/images/not-a-hash.png",
    `runner/images/${"a".repeat(64)}.png`,
  ])
    await writeFile(path.join(root, name), bytes);
  for (const name of ["host/a.png", "runner/a.png", "runner/images/not-a-hash.png"])
    expect(await mint(path.join(root, name))).toEqual({ status: "unavailable", reason: "missing" });
  expect(await mint(path.join(root, `runner/images/${"a".repeat(64)}.png`))).toHaveProperty(
    "status",
    "unavailable",
  );
  await symlink(path.join(root, "host/a.png"), path.join(root, "home/escape.png"));
  expect(await mint(path.join(root, "home/escape.png"))).toHaveProperty("reason", "missing");
  await writeFile(path.join(root, "home/a.txt"), bytes);
  expect(await mint(path.join(root, "home/a.txt"))).toHaveProperty("reason", "unsupported");
  expect(await mint("absent.png")).toHaveProperty("reason", "missing");
});
it("refuses symlinks and mints stable URLs; rejects replaced, expired and tampered capabilities", async () => {
  await symlink(path.join(root, "home/a.png"), path.join(root, "home/link.png"));
  const result = await mint();
  expect(await mint(path.join(root, "home/link.png"))).toHaveProperty("status", "unavailable");
  expect(await mint()).toEqual(result);
  if (result.status !== "ok") throw Error("Expected asset");
  expect((await app.inject(result.url)).statusCode).toBe(200);
  expect((await app.inject(result.url.replace("/media/", "/media/x"))).statusCode).toBe(404);
  now += 8 * 60 * 60 * 1000;
  expect((await app.inject(result.url)).statusCode).toBe(404);
  now -= 8 * 60 * 60 * 1000;
  await rename(path.join(root, "home/a.png"), path.join(root, "old.png"));
  await writeFile(path.join(root, "home/a.png"), "replacement");
  expect((await app.inject(result.url)).statusCode).toBe(404);
});
it("bounds static WebP previews, reuses disk previews and preserves GIF/SVG originals", async () => {
  await sharp({ create: { width: 2000, height: 1000, channels: 3, background: "red" } })
    .png()
    .toFile(path.join(root, "home/big.png"));
  const result = await mint(path.join(root, "home/big.png"), "preview");
  if (result.status !== "ok") throw Error("Expected asset");
  expect(result).toMatchObject({ width: 1280, height: 640, mediaType: "image/webp" });
  const response = await app.inject(result.url);
  expect(response.statusCode).toBe(200);
  expect(await sharp(response.rawPayload).metadata()).toMatchObject({
    width: 1280,
    height: 640,
    format: "webp",
  });
  const cache = path.join(
    root,
    "host/media-previews",
    (await readdir(path.join(root, "host/media-previews")))[0]!,
  );
  const before = await stat(cache);
  expect((await app.inject(result.url)).rawPayload).toEqual(response.rawPayload);
  expect((await stat(cache)).mtimeMs).toBe(before.mtimeMs);
  await writeFile(
    path.join(root, "home/a.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1000"/>',
  );
  const svg = await mint(path.join(root, "home/a.svg"), "preview");
  expect(svg).toHaveProperty("status", "unavailable");
  const svgOriginal = await mint(path.join(root, "home/a.svg"), "original");
  if (svgOriginal.status !== "ok") throw Error("Expected SVG original");
  const svgResponse = await app.inject(svgOriginal.url);
  expect(svgResponse.headers["content-security-policy"]).toContain("sandbox");
  expect(svgResponse.headers["content-type"]).toBe("image/svg+xml");
  const frames = Buffer.concat([Buffer.alloc(1600 * 2 * 3, 0), Buffer.alloc(1600 * 2 * 3, 255)]);
  const animated = await sharp(frames, {
    raw: { width: 1600, height: 4, pageHeight: 2, channels: 3 },
  })
    .gif({ delay: [100, 100] })
    .toBuffer();
  expect((await sharp(animated).metadata()).pages).toBe(2);
  await writeFile(path.join(root, "home/animated.gif"), animated);
  const gif = await mint(path.join(root, "home/animated.gif"), "preview");
  if (gif.status !== "ok") throw Error("Expected GIF");
  expect(gif.mediaType).toBe("image/webp");
  const thumbnail = await app.inject(gif.url);
  expect(thumbnail.rawPayload.length).toBeLessThanOrEqual(512 * 1024);
  expect(await sharp(thumbnail.rawPayload).metadata()).toMatchObject({
    format: "webp",
    width: 1280,
  });
  expect((await sharp(thumbnail.rawPayload).metadata()).pages ?? 1).toBe(1);
  const original = await mint(path.join(root, "home/animated.gif"), "original");
  if (original.status !== "ok") throw Error("Expected GIF original");
  expect(original.mediaType).toBe("image/gif");
  expect((await app.inject(original.url)).rawPayload).toEqual(animated);
});
it("keeps media capabilities out of request and error log output", async () => {
  await app.close();
  const logs: string[] = [];
  app = Fastify({
    routerOptions: { maxParamLength: 8192 },
    logger: {
      stream: {
        write: (line: string) => {
          logs.push(line);
        },
      },
    },
  });
  installHostHttpBoundary(app);
  service.register(app);
  const result = await mint();
  if (result.status !== "ok") throw Error("Expected asset");
  expect((await app.inject(result.url)).statusCode).toBe(200);
  expect((await app.inject(result.url.replace("/media/", "/media/tamper"))).statusCode).toBe(404);
  expect(logs.join("\n")).not.toContain(result.url.split("/")[2]);
  expect(logs.join("\n")).not.toContain(root);
  expect(logs.join("\n")).not.toContain("revision");
});

it("rejects v1 claims and rechecks session, thread and revision even with a cached preview", async () => {
  const f = await mint(path.join(root, "home/a.png"), "preview");
  if (f.status !== "ok") throw Error("Expected preview");
  expect(Date.parse(f.expiresAt) - now).toBeLessThanOrEqual(10 * 60 * 1000);
  expect((await app.inject(f.url)).statusCode).toBe(200);
  sessionLive = false;
  expect((await app.inject(f.url)).statusCode).toBe(404);
  sessionLive = true;
  threadLive = false;
  expect((await app.inject(f.url)).statusCode).toBe(404);
  threadLive = true;
  const payload = Buffer.from(
    JSON.stringify({ v: 1, path: path.join(root, "home/a.png"), exp: now + 60000 }),
  ).toString("base64url");
  const key = createHmac("sha256", "test-secret").update("opensteer-local-media-v1").digest();
  const signature = createHmac("sha256", key).update(payload).digest("base64url");
  expect((await app.inject(`/media/${payload}.${signature}/a.png`)).statusCode).toBe(404);
  const v2key = createHmac("sha256", "test-secret").update("opensteer-local-media-v2").digest();
  const v2signature = createHmac("sha256", v2key).update(payload).digest("base64url");
  expect((await app.inject(`/media/${payload}.${v2signature}/a.png`)).statusCode).toBe(404);
  const saved = now;
  now = Date.parse(f.expiresAt) - 1;
  expect((await app.inject(f.url)).statusCode).toBe(200);
  now++;
  expect((await app.inject(f.url)).statusCode).toBe(404);
  now = saved;
  await writeFile(path.join(root, "home/a.png"), "changed");
  expect((await app.inject(f.url)).statusCode).toBe(404);
});

it("caps high-entropy previews and preserves literal percent filenames without a second decode", async () => {
  const p = path.join(root, "home/noise%20image.png");
  const pixels = Buffer.alloc(1280 * 1280 * 3);
  randomBytes(1280 * 704 * 3).copy(pixels);
  await sharp(pixels, { raw: { width: 1280, height: 1280, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toFile(p);
  const image = await mint(p, "preview");
  if (image.status !== "ok") throw Error("Expected noisy preview");
  const response = await app.inject(image.url);
  expect(response.statusCode).toBe(200);
  expect(response.rawPayload.length).toBeLessThanOrEqual(512 * 1024);
  expect(await sharp(response.rawPayload).metadata()).toMatchObject({
    width: 1280,
    height: 1280,
    format: "webp",
  });
  expect(await mint(pathToFileURL(p).href, "preview")).toEqual(image);
  for (const source of [
    `file://${root}/home/../home/a.png`,
    `file://${root}/home/%2e%2e/home/a.png`,
  ])
    expect(await mint(source)).toHaveProperty("status", "unavailable");
});

it("previews a photo as large as phones take them", async () => {
  const file = path.join(root, "home/phone.jpg");
  await sharp({ create: { width: 8160, height: 6144, channels: 3, background: "red" } })
    .grayscale()
    .jpeg()
    .toFile(file);
  expect(await mint(file, "preview")).toMatchObject({ status: "ok", width: 1280, height: 964 });
});

it("preserves JPEG, WebP and AVIF originals and converts their previews to WebP", async () => {
  for (const format of ["jpeg", "webp", "avif"] as const) {
    const bytes = await sharp({ create: { width: 16, height: 8, channels: 3, background: "red" } })
      .toFormat(format)
      .toBuffer();
    const p = path.join(root, `home/format.${format}`);
    await writeFile(p, bytes);
    const original = await mint(p, "original");
    expect(original.status, format).toBe("ok");
    if (original.status !== "ok") throw Error("Expected original");
    expect((await app.inject(original.url)).rawPayload).toEqual(bytes);
    const preview = await mint(p, "preview");
    expect(preview).toMatchObject({ status: "ok", mediaType: "image/webp", width: 16, height: 8 });
  }
});

it("allows only the Home to frame a signed PDF", async () => {
  const file = path.join(root, "home", "paper.pdf");
  await writeFile(file, "%PDF-1.4");
  const {
    assets: [pdf],
  } = await service.urls(
    { threadId, assets: [{ source: { kind: "path", path: file }, variant: "media" }] },
    actor,
  );
  if (pdf?.status !== "ok") throw Error("Expected PDF");
  const response = await app.inject(pdf.url);
  expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'self'");
  expect(response.headers["x-frame-options"]).toBeUndefined();
  expect(response.headers["content-type"]).toBe("application/pdf");
  expect(response.headers["content-disposition"]).toBe("inline");
});

it("streams only the requested media bytes and pins them to one revision", async () => {
  const media = Buffer.alloc(1024 * 1024 + 13, 37);
  media.write("a-range-crossing", 512 * 1024 - 4);
  const file = path.join(root, "home", "clip.mp4");
  await writeFile(file, media);
  const {
    assets: [legacy, video],
  } = await service.urls(
    {
      threadId,
      assets: [
        { source: { kind: "path", path: file }, variant: "original" },
        { source: { kind: "path", path: file }, variant: "media" },
      ],
    },
    actor,
  );
  expect(legacy?.status).toBe("unavailable");
  if (video?.status !== "ok") throw Error("Expected a playable URL");
  expect(video.mediaType).toBe("video/mp4");
  const get = (range: string) => app.inject({ method: "GET", url: video.url, headers: { range } });
  const result = await get("bytes=10-800000");
  expect(result.statusCode).toBe(206);
  expect(result.headers["content-range"]).toBe("bytes 10-800000/" + media.length);
  expect(result.rawPayload.equals(media.subarray(10, 800001))).toBe(true);
  expect((await get("bytes=-12")).rawPayload.length).toBe(12);
  expect((await get("bytes=9999999-")).statusCode).toBe(416);
  expect((await get("bytes=0-10,20-40")).statusCode).toBe(416);
  expect((await app.inject(video.url)).rawPayload.equals(media)).toBe(true);
  now += 90 * 60 * 1000;
  expect((await get("bytes=40-50")).statusCode).toBe(206);
  sessionLive = false;
  expect((await get("bytes=40-50")).statusCode).toBe(404);
  sessionLive = true;
  await writeFile(file, "changed");
  expect((await get("bytes=0-1")).statusCode).toBe(404);
});

it("routes task reads and transfers to the authorized computer, including after reconnect", async () => {
  const producer = createId("runner"),
    runId = createId("run");
  let online = true;
  const dataDirectory = path.join(root, "away");
  const workspace = path.join(dataDirectory, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, "result.txt"), "laptop");
  await writeFile(path.join(root, "home", "result.txt"), "main");
  const transport = createInProcessHomeFilesTransport({
    runnerId: producer,
    dataDirectory,
    agentHomePath: path.join(root, "home"),
    online: () => online,
    relay: home.options.transport.relay,
  }).transport;
  const remote = new TranscriptFileAccess({
    ...access.options,
    home: new AgentHomeFiles({ agentHome: home.options.agentHome, transport }),
    taskRoot: async (context, id) =>
      context.threadId === threadId && id === runId
        ? { computerId: producer, root: { kind: "task", workspace: "away" } }
        : null,
  });
  const context = { threadId, userId: owner };
  const source = { kind: "path" as const, runId, path: "./result.txt" };
  const file = await remote.resolve(source, context);
  if (!file) throw Error("Expected task file");
  const read = () => remote.read(file.resource, context, { maxBytes: 100, full: true });
  expect((await read()).bytes.toString()).toBe("laptop");
  expect(
    await remote.resolve({ ...source, path: path.join(root, "home", "result.txt") }, context),
  ).toBeNull();
  expect(await remote.resolve({ ...source, runId: createId("run") }, context)).toBeNull();
  online = false;
  const files = new TranscriptFiles(remote, service);
  expect(await files.open({ threadId, source }, actor)).toEqual({
    status: "unavailable",
    offline: true,
  });
  await expect(read()).rejects.toThrow();
  online = true;
  expect((await read()).bytes.toString()).toBe("laptop");
  await symlink(path.join(root, "home"), path.join(workspace, "outside"), "dir");
  expect(await remote.resolve({ ...source, path: "outside/result.txt" }, context)).toBeNull();
  remote.options.home.close();
});
