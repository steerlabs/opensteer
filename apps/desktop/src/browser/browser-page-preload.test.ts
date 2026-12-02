import { build } from "esbuild";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parsePasskeyProviderConfig, parseWakeSeedItems } from "./page-restore-seed.js";

describe("browser-page-preload validation & bundle hygiene", () => {
  it("accepts only strict [string, string] tuples for wake-seed items", () => {
    expect(parseWakeSeedItems([])).toEqual([]);
    expect(
      parseWakeSeedItems([
        ["k1", "v1"],
        ["k2", ""],
      ]),
    ).toEqual([
      ["k1", "v1"],
      ["k2", ""],
    ]);
    expect(parseWakeSeedItems(null)).toBeNull();
    expect(parseWakeSeedItems("nope")).toBeNull();
    expect(parseWakeSeedItems([["only-one"]])).toBeNull();
    expect(parseWakeSeedItems([["a", "b", "c"]])).toBeNull();
    expect(parseWakeSeedItems([["a", 123]])).toBeNull();
    expect(parseWakeSeedItems([[null, "b"]])).toBeNull();
  });

  it("validates passkey provider binding and reply names strictly", () => {
    const hex64 = "a".repeat(64);
    expect(
      parsePasskeyProviderConfig(
        JSON.stringify({ bindingName: `b_${hex64}`, replyName: `r_${hex64}` }),
      ),
    ).toEqual({ bindingName: `b_${hex64}`, replyName: `r_${hex64}` });
    expect(parsePasskeyProviderConfig("{invalid")).toBeNull();
    expect(parsePasskeyProviderConfig("[]")).toBeNull();
    expect(
      parsePasskeyProviderConfig(
        JSON.stringify({ bindingName: `r_${hex64}`, replyName: `r_${hex64}` }),
      ),
    ).toBeNull();
    expect(
      parsePasskeyProviderConfig(
        JSON.stringify({ bindingName: `b_${"a".repeat(63)}`, replyName: `r_${hex64}` }),
      ),
    ).toBeNull();
    expect(
      parsePasskeyProviderConfig(
        JSON.stringify({ bindingName: `b_${"A".repeat(64)}`, replyName: `r_${hex64}` }),
      ),
    ).toBeNull();
  });

  it("bundles browser-page-preload.cjs with zero zod modules and stays compact", async () => {
    const entry = path.resolve(import.meta.dirname, "browser-page-preload.ts");
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      format: "cjs",
      platform: "node",
      external: ["electron"],
      metafile: true,
      write: false,
    });
    const inputs = Object.keys(result.metafile.inputs);
    const zodInputs = inputs.filter((input) => /(^|\/)zod(\/|$)/u.test(input));
    expect(zodInputs).toEqual([]);
    const outputBytes = result.outputFiles[0]?.contents.byteLength ?? 0;
    expect(outputBytes).toBeGreaterThan(0);
    expect(outputBytes).toBeLessThan(150 * 1024);
  });
});
