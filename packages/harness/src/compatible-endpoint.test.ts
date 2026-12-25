import { expect, it, onTestFinished, vi } from "vitest";
import {
  CompatibleEndpointConfigSchema,
  CompatibleEndpointTimeoutError,
  discoverCompatibleEndpointModels,
} from "./compatible-endpoint.js";

it("waits for an address as long as its account may, up to a minute", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const config = CompatibleEndpointConfigSchema.parse({
    answerTimeoutMs: 60_000,
    baseUrl: "https://ai.acme.com/v1",
  });
  expect(CompatibleEndpointConfigSchema.safeParse({ answerTimeoutMs: 60_001 }).success).toBe(false);
  const takes = (ms: number) =>
    discoverCompatibleEndpointModels(
      config,
      { kind: "none" },
      {
        fetchModels: (_input, init) =>
          new Promise((resolve, reject) => {
            setTimeout(() => resolve(Response.json({ data: [{ id: "acme-large" }] })), ms);
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
        timeoutMs: config.answerTimeoutMs!,
      },
    );
  const slow = takes(40_000);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(await slow).toMatchObject([{ nativeModelId: "acme-large" }]);
  const never = expect(takes(90_000)).rejects.toThrow(CompatibleEndpointTimeoutError);
  await vi.advanceTimersByTimeAsync(60_000);
  await never;
});
