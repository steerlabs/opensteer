import { describe, expect, it } from "vitest";
import { homeParameter } from "./engine-home-transaction.js";

describe("a Home store parameter in the engine's transaction", () => {
  it("writes a plain object as JSON text, as the Home's own driver does", () => {
    expect(homeParameter({ plugin: "3", tab: "1" })).toBe('{"plugin":"3","tab":"1"}');
  });

  it("passes dates, bytes, arrays and scalars through unchanged", () => {
    const at = new Date();
    const bytes = Buffer.from("x");
    const list = ["a", "b"];
    for (const value of [at, bytes, list, "text", 1, 1n, true, null, undefined])
      expect(homeParameter(value)).toBe(value);
  });
});
