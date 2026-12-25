import { expect, it } from "vitest";
import "./logger.js";

it("lives on when nobody can write its log", () => {
  for (const stream of [process.stdout, process.stderr])
    expect(() => stream.emit("error", new Error("ENOSPC: no space left on device"))).not.toThrow();
});
