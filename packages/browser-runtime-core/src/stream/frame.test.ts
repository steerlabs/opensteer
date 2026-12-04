import { describe, expect, it } from "vitest";
import { jpeg } from "../test-support/fakes.js";
import { readImageDimensions } from "./frame.js";

describe("image dimensions", () => {
  it("reads JPEG and PNG dimensions without decoding pixels", () => {
    const png = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
    png.writeUInt32BE(800, 16);
    png.writeUInt32BE(600, 20);
    expect(readImageDimensions(jpeg(1_024, 768), "jpeg")).toEqual({ height: 768, width: 1_024 });
    expect(readImageDimensions(png, "png")).toEqual({ height: 600, width: 800 });
    expect(readImageDimensions(Buffer.from("not an image"), "jpeg")).toBeNull();
  });
});
