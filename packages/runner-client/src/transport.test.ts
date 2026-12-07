import { describe, expect, it } from "vitest";
import { validateRunnerTransport } from "./transport.js";

describe("Runner transport policy", () => {
  it("requires HTTPS for every non-loopback production Runner", () => {
    expect(() =>
      validateRunnerTransport({
        hostOrigin: new URL("http://host:4310"),
        mode: "production",
      }),
    ).toThrow(/HTTPS/);
    expect(() =>
      validateRunnerTransport({
        hostOrigin: new URL("http://127.0.0.1:4310"),
        mode: "production",
      }),
    ).not.toThrow();
    expect(() =>
      validateRunnerTransport({
        hostOrigin: new URL("https://gateway:8443"),
        mode: "production",
      }),
    ).not.toThrow();
  });
});
