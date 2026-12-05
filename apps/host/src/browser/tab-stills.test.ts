import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { TabStills, type TabPictureSource } from "./tab-stills.js";

async function picture(width: number, height: number, format: "jpeg" | "png" = "jpeg") {
  const image = sharp({ create: { background: "#3a6", channels: 3, height, width } });
  return format === "jpeg" ? image.jpeg().toBuffer() : image.png().toBuffer();
}

const poster = (data: Buffer): TabPictureSource => ({ data, kind: "poster" });

describe("a tab's still", () => {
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

  it("never enlarges a small picture, and takes what an agent looked at as it came", async () => {
    const stills = new TabStills();
    const png = await picture(390, 844, "png");
    stills.keep("phone", "doc-1", { base64: png.toString("base64"), kind: "capture" });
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
