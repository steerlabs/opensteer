import { createId } from "@opensteer/core";
import { createBrowserSessionId } from "@opensteer/protocol";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { TabStills } from "./tab-stills.js";

async function picture(width: number, height: number, format: "jpeg" | "png" = "jpeg") {
  const image = sharp({ create: { background: "#3a6", channels: 3, height, width } });
  return format === "jpeg" ? image.jpeg().toBuffer() : image.png().toBuffer();
}

const poster = (data: Buffer) => ({ data, kind: "poster" as const });
const target = {
  ownerId: createId("user"),
  generation: 1,
  page: { sessionId: createBrowserSessionId(), url: "https://example.test/" },
};

describe("a tab's still", () => {
  it("joins concurrent requests for a missing picture and bounds the work across tabs", async () => {
    const accept = vi.fn();
    const stills = new TabStills({ onKeep: accept });
    const gate = Promise.withResolvers<string>();
    const capture = vi.fn(() => gate.promise);
    const fill = (tab: string) => stills.fill(tab, "doc", target, capture, () => true);
    const pending = ["a", "b", "a", "c", "d"].map(fill);
    await fill("e");
    expect(capture).toHaveBeenCalledTimes(4);
    gate.resolve("picture");
    await Promise.all(pending);
    expect(accept).toHaveBeenCalledTimes(4);
    await fill("e");
    expect(accept).toHaveBeenCalledTimes(5);
  });

  it("lets protection, navigation and newer pictures supersede an outstanding capture", async () => {
    const accept = vi.fn();
    const stills = new TabStills({ onKeep: accept });
    const gate = Promise.withResolvers<string>();
    const capture = vi.fn(() => gate.promise);
    const fill = (tab: string) => stills.fill(tab, "doc", target, capture, () => true);
    const pending = ["locked", "navigating", "streaming"].map(fill);
    await Promise.resolve();
    expect(capture).toHaveBeenCalledTimes(3);
    stills.settle("locked", null, target.ownerId, { persist: true, protect: true });
    stills.unsuppress("locked", target.ownerId);
    stills.settle("navigating", "next");
    stills.keep("streaming", "doc", poster(Buffer.from([1])));
    gate.resolve("old");
    await Promise.all(pending);
    expect(accept).not.toHaveBeenCalled();
    stills.settle("locked", null, target.ownerId, { persist: true, protect: true });
    await fill("locked");
    expect(capture).toHaveBeenCalledTimes(3);
    capture.mockRejectedValueOnce(new Error("busy"));
    await fill("another");
    await fill("another");
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each(["navigation", "replacement"])(
    "can replace an in-flight capture after %s",
    async (change) => {
      const onKeep = vi.fn();
      const stills = new TabStills({ onKeep });
      const old = Promise.withResolvers<string>();
      let current = true;
      const request = stills.fill(
        "tab",
        "first",
        target,
        () => old.promise,
        () => current,
      );
      await Promise.resolve();
      if (change === "navigation") stills.settle("tab", "second");
      else current = false;
      await stills.fill(
        "tab",
        change === "navigation" ? "second" : "first",
        target,
        async () => "new",
        () => true,
      );
      old.resolve("old");
      await request;
      expect(onKeep).toHaveBeenCalledOnce();
      expect(onKeep.mock.calls[0]![1]).toEqual({ kind: "preview", base64: "new" });
    },
  );

  it("drops in-flight writes on navigation, protection and eviction", async () => {
    const current: Array<() => boolean> = [];
    const stills = new TabStills({
      onKeep: (_tab, _source, _target, isCurrent) => {
        current.push(isCurrent);
      },
    });
    const keep = (doc: string) =>
      stills.fill(
        "tab",
        doc,
        target,
        async () => "picture",
        () => true,
      );
    await keep("first");
    expect(current[0]!()).toBe(true);
    stills.settle("tab", "second");
    expect(current[0]!()).toBe(false);
    await keep("second");
    expect(current[1]!()).toBe(true);
    stills.settle("tab", null, target.ownerId, { persist: true, protect: true });
    await keep("second");
    expect(current).toHaveLength(2);
    expect(current[1]!()).toBe(false);
    stills.unsuppress("tab", target.ownerId);
    await keep("second");
    stills.keep("other", "doc", poster(Buffer.alloc(24 * 1024 * 1024)));
    await stills.flush();
    expect(current).toHaveLength(3);
    expect(current[2]!()).toBe(false);
  });

  it("does not return a picture if the document changed during encoding", async () => {
    const stills = new TabStills();
    stills.keep("a", "doc-1", poster(await picture(800, 600)));
    const pending = stills.read("a", undefined);
    stills.settle("a", "doc-2");
    expect(await pending).toBeNull();
  });

  it("is the last picture carried, downscaled to a card and named by a revision", async () => {
    const stills = new TabStills();
    stills.keep("tab-a", "doc-1", poster(await picture(1280, 800)));
    const still = await stills.read("tab-a", undefined);
    if (still === null || still === "unchanged") throw new Error("expected a still");
    expect(still).toMatchObject({ height: 320, width: 512 });
    expect(still.image).toMatch(/^data:image\/jpeg;base64,/u);
    // Asked again with what the reader holds, it sends no picture.
    expect(await stills.read("tab-a", still.revision)).toBe("unchanged");
  });

  it("leaves a small checked picture at its original size", async () => {
    const stills = new TabStills();
    const png = await picture(390, 844, "png");
    await stills.fill(
      "phone",
      "doc-1",
      target,
      async () => png.toString("base64"),
      () => true,
    );
    expect(await stills.read("phone", undefined)).toMatchObject({ height: 844, width: 390 });
  });

  it("gives a newer picture a new revision", async () => {
    const stills = new TabStills();
    stills.keep("tab-a", "doc-1", poster(await picture(640, 400)));
    const first = await stills.read("tab-a", undefined);
    stills.keep("tab-a", "doc-1", poster(await picture(640, 400)));
    const second = await stills.read("tab-a", (first as { revision: string }).revision);
    expect(second).not.toBe("unchanged");
    expect((second as { revision: string }).revision).not.toBe(
      (first as { revision: string }).revision,
    );
  });

  it("has none for a tab nothing was carried for", async () => {
    expect(await new TabStills().read("tab-a", undefined)).toBeNull();
  });

  it("drops a picture of another document, and of a closed tab", async () => {
    const stills = new TabStills();
    const data = await picture(640, 400);
    stills.keep("tab-a", "doc-1", poster(data));
    stills.settle("tab-a", "doc-1");
    expect(await stills.read("tab-a", undefined)).not.toBeNull();
    stills.settle("tab-a", "doc-2");
    expect(await stills.read("tab-a", undefined)).toBeNull();
    stills.keep("tab-b", "doc-1", poster(data));
    stills.settle("tab-b", null);
    expect(await stills.read("tab-b", undefined)).toBeNull();
  });

  it("forgets a picture it cannot read rather than serve it", async () => {
    const stills = new TabStills();
    stills.keep("tab-a", "doc-1", poster(Buffer.from("not a picture")));
    expect(await stills.read("tab-a", undefined)).toBeNull();
    expect(await stills.read("tab-a", undefined)).toBeNull();
  });

  it("keeps the most recently carried pictures within its memory", async () => {
    const stills = new TabStills();
    const large = Buffer.concat([await picture(64, 64), Buffer.alloc(9 * 1024 * 1024)]);
    for (const tab of ["a", "b", "c"]) stills.keep(tab, "doc", poster(large));
    expect(await stills.read("a", undefined)).toBeNull();
    expect(await stills.read("b", undefined)).not.toBeNull();
    expect(await stills.read("c", undefined)).not.toBeNull();
  });
});
