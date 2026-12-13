import { hkdfSync } from "node:crypto";
import { expect, test } from "vitest";
import { hostHandleKey } from "./index.js";

test("derives the handle key only from a set credential key, apart from the engine's", () => {
  const root = new Uint8Array(32).fill(9);
  const key = hostHandleKey(root);
  expect(key).toHaveLength(32);
  expect(hostHandleKey(new Uint8Array(32).fill(9))).toEqual(key);
  const engine = hkdfSync("sha256", root, "", "opensteer/plugin-engine/credentials/v1", 32);
  expect(Buffer.from(key).equals(Buffer.from(engine))).toBe(false);
  for (const unusable of [new Uint8Array(32), new Uint8Array(16).fill(9), new Uint8Array(33)])
    expect(() => hostHandleKey(unusable)).toThrow(/credential key/u);
});
