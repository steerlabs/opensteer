import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { homeParameter, loadHomeStores } from "./engine-home-transaction.js";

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

vi.mock("@opensteer/database/plugin-engine-stores", () => {
  throw new Error("Cannot load the store module");
});

it("reports a missing Home store before a page repair ignores its failed transaction", async () => {
  const phase = vi.fn();
  await Effect.runPromise(loadHomeStores(phase).pipe(Effect.ignore));
  expect(phase).toHaveBeenCalledExactlyOnceWith("home-store-load", expect.any(String));
});

it("reports and fails a missing Home store for registry, workflow and schedule transactions", async () => {
  const phase = vi.fn();
  await expect(Effect.runPromise(loadHomeStores(phase))).rejects.toThrow();
  expect(phase).toHaveBeenCalledExactlyOnceWith("home-store-load", expect.any(String));
});
