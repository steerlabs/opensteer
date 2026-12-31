import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  includedEnvironment,
  includedKey,
  storeIncluded,
  assertIncludedChoice,
  includedError,
} from "./included-ai.js";
import { includedGrant, relayCertificate as certificate } from "./test-fixtures/included-grant.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

afterEach(() => void vi.useRealTimers());

it("checks both title and task selections and keeps grant text out of errors", () => {
  const model = { providerId: "opensteer-included", modelId: "claude-haiku-5-5" };
  expect(() => assertIncludedChoice(true, model)).not.toThrow();
  expect(() => assertIncludedChoice(false, model)).toThrow();
  expect(() => assertIncludedChoice(true, { ...model, providerId: "anthropic" })).toThrow();
  expect(() => assertIncludedChoice(true, { ...model, nativeModelId: "other" })).toThrow();
  expect(() => assertIncludedChoice(true, { ...model, modelId: "other" })).toThrow();
  expect(includedError("private body and ticket")).not.toContain("private");
  expect(includedError("private body and ticket")).not.toMatch(/\bwait\b/iu);
  expect(includedError("private body and ticket")).toContain(
    "Sign in with your plan or add an API key",
  );
  expect(includedError("INCLUDED_AI_LIMIT")).toBe("INCLUDED_AI_LIMIT");
  expect(includedError("INCLUDED_AI_ENDED")).toBe("INCLUDED_AI_ENDED");
});

it.runIf(process.platform === "linux")(
  "keeps only a rotating grant in a tmpfs Pi profile",
  async () => {
    const profile = "fixture";
    expect(() => includedEnvironment(profile)).toThrow();
    const now = Math.floor(Date.now() / 1000);
    const data = {
      name: "Haiku 5.5 · included",
      model: "claude-haiku-5-5",
      origin: "https://10.0.0.1:4000",
      ca: certificate(),
      token:
        "ia1.cc_00000000-0000-4000-8000-000000000001." +
        now +
        "." +
        (now + 600) +
        "." +
        "a".repeat(43),
    };
    await expect(
      storeIncluded(profile, JSON.stringify({ ...data, model: "other" })),
    ).rejects.toThrow();
    await expect(
      storeIncluded(profile, JSON.stringify({ ...data, origin: "https://example.org" })),
    ).rejects.toThrow();
    await expect(
      storeIncluded(
        profile,
        JSON.stringify({
          ...data,
          token: data.token.replace("." + (now + 600) + ".", "." + (now - 1) + "."),
        }),
      ),
    ).rejects.toThrow();
    for (const ca of [
      certificate("IP:10.0.0.1", true),
      certificate("IP:10.0.0.2"),
      certificate("IP:10.0.0.1,DNS:other.invalid"),
      certificate("IP:10.0.0.1", false, "/CN=other.invalid"),
    ]) {
      await expect(storeIncluded(profile, JSON.stringify({ ...data, ca }))).rejects.toThrow(
        "Invalid included AI lease.",
      );
      expect(() => includedEnvironment(profile)).toThrow();
    }
    await storeIncluded(profile, JSON.stringify(data));
    const env = includedEnvironment(profile);
    expect(env.PI_CODING_AGENT_DIR).toMatch(/^\/dev\/shm\//u);
    const read = (file: string) => readFile(join(env.PI_CODING_AGENT_DIR, file), "utf8");
    expect(await read("relay.pem")).toBe(data.ca);
    expect(await read("auth.json")).toContain(data.token);
    expect(await read("models.json")).not.toContain(data.token);
    expect(await read("models.json")).toContain(data.origin);
    const token = data.token.slice(0, -1) + "b";
    await storeIncluded(profile, JSON.stringify({ ...data, token }));
    expect(await read("auth.json")).toContain(token);
    expect(await read("auth.json")).not.toContain(data.token);
    expect(() => includedEnvironment("some other account")).toThrow();
  },
);

it.runIf(process.platform === "linux")(
  "lets whatever comes after a long sleep wait for the newest key",
  async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const profile = "slept";
    // Nothing to wait for before the first key: its hand-over looks at the engine itself.
    await includedKey(profile);
    await storeIncluded(profile, includedGrant("a"));
    await includedKey(profile);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect(() => includedEnvironment(profile)).toThrow("Waiting for included AI");
    const opened: string[] = [];
    const uses = ["title", "look", "message"].map(async (use) => {
      await includedKey(profile);
      const { PI_CODING_AGENT_DIR: home } = includedEnvironment(profile);
      expect(await readFile(join(home, "auth.json"), "utf8")).toContain("b".repeat(43));
      opened.push(use);
    });
    await new Promise(setImmediate);
    expect(opened).toEqual([]);
    await storeIncluded(profile, includedGrant("b"));
    await Promise.all(uses);
    expect(opened).toHaveLength(3);
    // A stopped Run doesn't wait on.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const stop = new AbortController();
    const stopped = includedKey(profile, stop.signal);
    stop.abort();
    await stopped;
  },
);

it.runIf(process.platform === "linux")(
  "ends a hand-over that a sleep cut off before the next one",
  async () => {
    const profile = "cut off";
    await storeIncluded(profile, includedGrant("b"));
    const write = vi.mocked(writeFile).getMockImplementation()!;
    const asleep = Promise.withResolvers<void>();
    const cutOff = Promise.withResolvers<void>();
    vi.mocked(writeFile).mockImplementationOnce(async (...file) => {
      cutOff.resolve();
      await asleep.promise;
      return write(...file);
    });
    const older = storeIncluded(profile, includedGrant("c"));
    await cutOff.promise;
    const newer = storeIncluded(profile, includedGrant("d"));
    // Time enough for the newer one, were it not to wait.
    for (let turn = 0; turn < 100; turn++) await readFile("/dev/null");
    asleep.resolve();
    await expect(storeIncluded(profile, "broken")).rejects.toThrow("Invalid included AI lease.");
    await Promise.all([older, newer]);
    const { PI_CODING_AGENT_DIR: home } = includedEnvironment(profile);
    expect(await readFile(join(home, "auth.json"), "utf8")).toContain("d".repeat(43));
  },
);
