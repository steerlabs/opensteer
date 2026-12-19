import { afterEach, expect, it, vi } from "vitest";
import { createId, ThreadIdSchema } from "@opensteer/core";
import { AssetVariantSchema, type AssetUrlsInput } from "@opensteer/protocol";
import { z } from "zod";
import { AssetUrlStore, assetImageUrl } from "./asset-urls.js";

const stores: AssetUrlStore[] = [];
afterEach(() => {
  stores.forEach((store) => store.dispose());
  stores.length = 0;
  vi.useRealTimers();
});
function setup() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const thread = createId("thread");
  const other = createId("thread");
  let origin = "https://first.example";
  let invalidate: () => void = () => {};
  let revision = 1;
  const read = vi.fn(async (input: AssetUrlsInput) => ({
    ok: true as const,
    data: {
      assets: input.assets.map(({ path, source = { kind: "path", path: path! }, variant }) => ({
        status: "ok" as const,
        url: `/media/token-${revision}/${variant}-${encodeURIComponent(source.kind === "path" ? source.path : source.kind === "attachment" ? source.attachmentId : source.imageId)}`,
        expiresAt: new Date(Date.now() + 8 * 60 * 60_000).toISOString(),
        revision: String(revision),
        width: 100,
        height: 80,
        mediaType: "image/png" as const,
      })),
    },
  }));
  const store = new AssetUrlStore(async (input) => (await read(input)).data, {
    origin: async () => origin,
    subscribe: (listener) => {
      invalidate = listener;
      return () => {};
    },
  });
  stores.push(store);
  return {
    store,
    read,
    thread,
    other,
    overwrite: () => revision++,
    rebase: () => {
      origin = "https://second.example";
      invalidate();
    },
  };
}
it("batches at most 32 per task, separates tasks, and deduplicates in-flight and cached metadata", async () => {
  const { store, read, thread, other } = setup();
  const first = store.get("deployment", thread, "/0.png", "preview");
  expect(store.get("deployment", thread, "/0.png", "preview")).toBe(first);
  await Promise.all([
    first,
    ...Array.from({ length: 34 }, (_, i) =>
      store.get("deployment", thread, `/${i}.png`, "preview"),
    ),
    store.get("deployment", other, "/0.png", "preview"),
  ]);
  expect(read.mock.calls.map(([input]) => input.assets.length)).toEqual([32, 1, 2]);
  await store.get("deployment", thread, "/0.png", "preview");
  expect(read).toHaveBeenCalledTimes(3);
});
it("re-mints before use once an address is within five minutes of expiry", async () => {
  const { store, read, thread } = setup();
  await store.get("d", thread, "/a.png", "preview");
  await vi.advanceTimersByTimeAsync(8 * 60 * 60_000 - 4 * 60_000);
  const renewed = store.get("d", thread, "/a.png", "preview");
  expect(read).toHaveBeenCalledTimes(1);
  await renewed;
  expect(read).toHaveBeenCalledTimes(2);
});
it("re-confirms on a new mount so an overwritten, re-shown file updates", async () => {
  const { store, read, thread, overwrite } = setup();
  const changed = vi.fn();
  store.subscribe(changed);
  await store.get("d", thread, "/a.png", "preview");
  store.confirm("d", thread, "/a.png", "preview");
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  changed.mockClear();
  overwrite();
  await vi.advanceTimersByTimeAsync(5_000);
  store.confirm("d", thread, "/a.png", "preview");
  store.confirm("d", thread, "/a.png", "preview");
  await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 1_000 });
  expect(read).toHaveBeenCalledTimes(2);
  expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({ revision: "2" });
});
it("asks once while a background re-confirmation is in flight", async () => {
  const { store, read, thread } = setup();
  await store.get("d", thread, "/a.png", "preview");
  await vi.advanceTimersByTimeAsync(31_000);
  let release: () => void = () => {};
  read.mockImplementationOnce(
    (input) =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            ok: true,
            data: {
              assets: input.assets.map(() => ({
                status: "ok" as const,
                url: "/media/token-1/a.png",
                expiresAt: new Date(Date.now() + 8 * 60 * 60_000).toISOString(),
                revision: "1",
                width: 100,
                height: 80,
                mediaType: "image/png" as const,
              })),
            },
          });
      }),
  );
  await store.get("d", thread, "/a.png", "preview");
  await vi.advanceTimersByTimeAsync(0);
  await store.get("d", thread, "/a.png", "preview");
  await vi.advanceTimersByTimeAsync(0);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
});
it("does not remember a failed call as an unavailable image", async () => {
  const { store, read, thread } = setup();
  read.mockRejectedValueOnce(new Error("offline"));
  expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({
    status: "unavailable",
  });
  expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({ status: "ok" });
  expect(read).toHaveBeenCalledTimes(2);
});
it("renders a cached address at once and re-confirms it in the background after 30 s", async () => {
  const { store, read, thread, overwrite } = setup();
  const changed = vi.fn();
  store.subscribe(changed);
  await store.get("d", thread, "/a.png", "preview");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({ revision: "1" });
  expect(read).toHaveBeenCalledTimes(1);
  overwrite();
  await vi.advanceTimersByTimeAsync(11_000);
  expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({ revision: "1" });
  await vi.waitFor(
    async () =>
      expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({ revision: "2" }),
    { timeout: 1_000 },
  );
  expect(changed).toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(2);
});
it("invalidates and re-mints only once on load failure, allowing another attempt for new output", async () => {
  const { store, read, thread, overwrite } = setup();
  await store.get("d", thread, "/a.png", "preview");
  overwrite();
  expect(await store.loadFailed("d", thread, "/a.png", "preview")).toBe(true);
  expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({ revision: "2" });
  expect(await store.loadFailed("d", thread, "/a.png", "preview")).toBe(false);
  expect(read).toHaveBeenCalledTimes(2);
  expect(await store.image("d", thread, "/a.png", "preview")).toBeNull();
  overwrite();
  await vi.advanceTimersByTimeAsync(31_000);
  await store.get("d", thread, "/a.png", "preview");
  await vi.waitFor(
    async () =>
      expect(await store.get("d", thread, "/a.png", "preview")).toMatchObject({ revision: "3" }),
    { timeout: 1_000 },
  );
  expect(await store.loadFailed("d", thread, "/a.png", "preview")).toBe(true);
});
it("rebases cached metadata after attachment invalidation without minting again", async () => {
  const { store, read, thread, rebase } = setup();
  const changed = vi.fn();
  store.subscribe(changed);
  expect((await store.image("d", thread, "/a.png", "preview"))?.source).toContain(
    "https://first.example/media/",
  );
  changed.mockClear();
  rebase();
  expect(changed).toHaveBeenCalledTimes(1);
  expect((await store.image("d", thread, "/a.png", "preview"))?.source).toContain(
    "https://second.example/media/",
  );
  expect(read).toHaveBeenCalledTimes(1);
});
it("binds desktop URLs to the minting Deployment", () => {
  expect(
    assetImageUrl("deployment-a", "/media/token/photo%20one.png", "https://ignored.example", true),
  ).toBe("app://opensteer/media/deployment-a/token/photo%20one.png");
});
it("keeps desktop media on the Home UI's own origin when the page runs there", () => {
  const origin = "app://home-ui-00000000-0000-4000-8000-00000000000a";
  vi.stubGlobal("location", { origin });
  try {
    expect(
      assetImageUrl("deployment-a", "/media/token/a.png", "https://ignored.example", true),
    ).toBe(`${origin}/media/deployment-a/token/a.png`);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("re-mints when time jumps past expiry and isolates Deployment metadata", async () => {
  const { store, read, thread } = setup();
  await store.get("first", thread, "/a.png", "preview");
  await store.get("second", thread, "/a.png", "preview");
  expect(read).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 9 * 60 * 60_000);
  await store.get("first", thread, "/a.png", "preview");
  expect(read).toHaveBeenCalledTimes(3);
});

it("settles every item when the RPC fails, and asks again on the next use", async () => {
  const { store, read, thread } = setup();
  read.mockRejectedValueOnce(new Error("offline"));
  expect(await store.image("d", thread, "/a.png", "preview")).toBeNull();
  expect(await store.image("d", thread, "/a.png", "preview")).toMatchObject({ revision: "1" });
});

it("mints nothing for invisible rows or rows released before the batch, preserving legacy image paths", async () => {
  const { store, read, thread } = setup();
  await store.get("d", thread, "~/legacy%20image.png", "preview", false, { enabled: false });
  const controller = new AbortController();
  const cancelled = store.get("d", thread, "relative/image.png", "preview", false, {
    signal: controller.signal,
  });
  controller.abort();
  await cancelled;
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
  await store.get("d", thread, "file:///home/a%2520b.png", "preview");
  // Paths go in the shape every Host in the API window reads.
  expect(read.mock.calls[0]![0].assets[0]).toEqual({
    path: "file:///home/a%2520b.png",
    variant: "preview",
  });
});
it("includes FileSource kind and variant in identity and only notifies the affected image", async () => {
  const { store, read, thread } = setup();
  const id = createId("attachment");
  const path = { kind: "path" as const, path: id },
    attachment = { kind: "attachment" as const, attachmentId: id };
  const changedPath = vi.fn(),
    changedAttachment = vi.fn();
  store.subscribeImage("d", thread, path, "preview", changedPath);
  store.subscribeImage("d", thread, attachment, "preview", changedAttachment);
  await store.get("d", thread, path, "preview");
  expect(changedPath).toHaveBeenCalledTimes(1);
  expect(changedAttachment).not.toHaveBeenCalled();
  await Promise.all([
    store.get("d", thread, attachment, "preview"),
    store.get("d", thread, path, "original"),
  ]);
  expect(read).toHaveBeenCalledTimes(3);
  // The path batch stays readable by a Host from before `source`.
  const batches = read.mock.calls.slice(1).map(([input]) => input);
  const attachmentBatch = batches.find((input) => input.assets[0]!.source);
  const pathBatch = batches.find((input) => input.assets[0]!.path);
  expect(attachmentBatch!.assets).toEqual([{ source: attachment, variant: "preview" }]);
  expect(pathBatch).toEqual({ threadId: thread, assets: [{ path: id, variant: "original" }] });
  expect(
    z
      .strictObject({
        threadId: ThreadIdSchema,
        assets: z.array(z.strictObject({ path: z.string().min(1), variant: AssetVariantSchema })),
      })
      .safeParse(pathBatch).success,
  ).toBe(true);
});
it("drops late mint answers after ownership reset and preserves retained subscriptions", async () => {
  const { store, read, thread } = setup();
  const response = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
  read.mockReturnValueOnce(response.promise);
  const listener = vi.fn();
  store.subscribeImage("d", thread, "/old.png", "preview", listener);
  const old = store.get("d", thread, "/old.png", "preview");
  await vi.advanceTimersByTimeAsync(0);
  store.reset();
  expect(await old).toEqual({ status: "unavailable", reason: "missing" });
  response.resolve({
    ok: true,
    data: {
      assets: [
        {
          status: "ok",
          url: "/media/late/old.png",
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          revision: "old-owner",
          width: 100,
          height: 80,
          mediaType: "image/png",
        },
      ],
    },
  });
  await store.get("d", thread, "/old.png", "preview");
  expect(listener).toHaveBeenCalledTimes(2);
  expect(await store.get("d", thread, "/old.png", "preview")).toMatchObject({ status: "ok" });
});
it("coalesces simultaneous stale-image failures into one explicit refresh", async () => {
  const { store, read, thread } = setup();
  await store.get("d", thread, "/image.png", "preview");
  const [one, two] = await Promise.all([
    store.loadFailed("d", thread, "/image.png", "preview"),
    store.loadFailed("d", thread, "/image.png", "preview"),
  ]);
  expect(one && two).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(await store.loadFailed("d", thread, "/image.png", "preview")).toBe(false);
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps the Device update refusal when resolving an image for display", async () => {
  const { store, thread, read } = setup();
  store.seed("d", thread, "/legacy.png", "preview", {
    status: "unavailable",
    reason: "unsupported",
    updateRequired: true,
  });
  await expect(store.imageResult("d", thread, "/legacy.png", "preview")).resolves.toEqual({
    status: "unavailable",
    reason: "unsupported",
    updateRequired: true,
  });
  expect(read).not.toHaveBeenCalled();
});

it("keeps identical paths on different runs separate and can explicitly refresh a failed load", async () => {
  const { store, read, thread } = setup();
  const a = { kind: "path", path: "report.mp4", runId: createId("run") } as const,
    b = { ...a, runId: createId("run") };
  await Promise.all([a, b].map((source) => store.get("d", thread, source, "media")));
  expect(read.mock.calls[0]?.[0].assets).toEqual([
    { source: a, variant: "media" },
    { source: b, variant: "media" },
  ]);
  await store.loadFailed("d", thread, a, "media");
  expect(await store.loadFailed("d", thread, a, "media")).toBe(false);
  expect(await store.get("d", thread, a, "media", true)).toMatchObject({ status: "ok" });
  expect(await store.get("d", thread, b, "media")).toMatchObject({ status: "ok" });
  expect(read).toHaveBeenCalledTimes(3);
});
