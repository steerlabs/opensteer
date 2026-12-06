import { describe, expect, it } from "vitest";
import {
  runnerHttpTransport,
  runnerTransportWebSocketUrl,
  runnerWebSocketTransport,
  validateRunnerTransport,
} from "./transport.js";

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
  });

  it("resolves primary and auxiliary HTTP and WebSocket routes against the validated Host origin", async () => {
    const policy = {
      hostOrigin: new URL("https://gateway:8443"),
      mode: "production" as const,
    };

    await expect(runnerHttpTransport(policy, "/internal/v1/runners")).resolves.toEqual({
      url: new URL("https://gateway:8443/internal/v1/runners"),
    });
    await expect(runnerWebSocketTransport(policy, "/internal/v1/runners")).resolves.toEqual({
      url: new URL("wss://gateway:8443/internal/v1/runners"),
    });
    await expect(
      runnerWebSocketTransport(policy, "/internal/v1/runners/auxiliary/browser"),
    ).resolves.toEqual({
      url: new URL("wss://gateway:8443/internal/v1/runners/auxiliary/browser"),
    });
    expect(runnerTransportWebSocketUrl(policy, "/internal/v1/media")).toEqual(
      new URL("wss://gateway:8443/internal/v1/media"),
    );
    await expect(runnerHttpTransport(policy, "https://other.example/steal")).rejects.toThrow(
      /left its Host origin/,
    );
    expect(() => runnerTransportWebSocketUrl(policy, "https://other.example/steal")).toThrow(
      /left its Host origin/,
    );
  });
});
