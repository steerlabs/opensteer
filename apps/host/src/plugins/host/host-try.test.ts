import { expect, test, vi } from "vitest";
import type { AgentCaller } from "../../mcp/agent-caller.js";
import type { PluginAuthority } from "../plugin-authority.js";
import { HostTry } from "./host-try.js";

const caller = { kind: "run", key: "run:a", accessMode: "approval-required" } as AgentCaller;
const call = { caller, operationKey: "draft", input: { path: "draft" } };
const authority = {
  admit: () => ({ caller: "a", mode: "ask" as const }),
  authorize: async () => ({ allowed: true }),
} satisfies Pick<PluginAuthority, "admit" | "authorize">;
const selfOrigin = "https://home.example";

test("a network allowance and a revoked caller are refused before reading the folder", async () => {
  const folder = vi.fn(async () => ({ files: [] }));
  const draft = new HostTry({ selfOrigin, folder });
  await expect(
    draft.run({ ...call, input: { ...call.input, allowNetwork: true } }, authority),
  ).rejects.toThrow(/Auto or Full/u);
  await expect(
    draft.run(call, { ...authority, authorize: async () => ({ allowed: false }) }),
  ).rejects.toThrow(/no longer/u);
  expect(folder).not.toHaveBeenCalled();
});

test("a caller gets one try at a time and a failed read releases it", async () => {
  const pending = Promise.withResolvers<never>();
  const folder = vi.fn(async () => ({ files: [] })).mockImplementationOnce(() => pending.promise);
  const draft = new HostTry({ selfOrigin, folder });
  const first = draft.run(call, authority);
  await expect(draft.run(call, authority)).rejects.toThrow(/already running/u);
  pending.reject(new Error("folder missing"));
  await expect(first).rejects.toThrow("folder missing");
  expect(await draft.run(call, authority)).toMatchObject({
    build: { ok: false, errors: [expect.stringContaining("package.json")] },
  });
  expect(folder).toHaveBeenCalledTimes(2);
});

test("classic code stays in its existing format", async () => {
  const folder = async () => ({
    files: [
      {
        path: "package.json",
        content: JSON.stringify({ name: "classic", dependencies: { apps: "0.0.1-beta.138" } }),
      },
    ],
  });
  const draft = new HostTry({ selfOrigin, folder });
  expect(await draft.run(call, authority)).toMatchObject({
    build: { ok: false, errors: [expect.stringContaining("existing plugins")] },
  });
});

test("cancelling a try during a slow read frees the caller without starting workerd", async () => {
  const reading = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<{ files: [] }>();
  const folder = vi
    .fn(async () => ({ files: [] }))
    .mockImplementationOnce(() => {
      reading.resolve();
      return pending.promise;
    });
  const draft = new HostTry({ selfOrigin, folder });
  const controller = new AbortController();
  const first = draft.run({ ...call, signal: controller.signal }, authority);
  await reading.promise;
  controller.abort(new Error("task cancelled"));
  await expect(first).rejects.toThrow("task cancelled");
  expect(await draft.run(call, authority)).toMatchObject({ build: { ok: false } });
  pending.resolve({ files: [] });
});
