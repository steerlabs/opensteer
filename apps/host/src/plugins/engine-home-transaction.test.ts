import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import {
  homeParameter,
  homeStoreLoader,
  HomeStoreLoader,
  loadHomeStores,
} from "./engine-home-transaction.js";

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
  await Effect.runPromise(
    loadHomeStores.pipe(
      Effect.provideService(HomeStoreLoader, homeStoreLoader(phase).load),
      Effect.ignore,
    ),
  );
  expect(phase).toHaveBeenCalledExactlyOnceWith("home-store-load", expect.any(String));
});

it("reports and fails a missing Home store for registry, workflow and schedule transactions", async () => {
  const phase = vi.fn();
  await expect(
    Effect.runPromise(
      loadHomeStores.pipe(Effect.provideService(HomeStoreLoader, homeStoreLoader(phase).load)),
    ),
  ).rejects.toThrow();
  expect(phase).toHaveBeenCalledExactlyOnceWith("home-store-load", expect.any(String));
});

it("joins one pending load even when a transaction arrives before the idle timer", async () => {
  const phase = vi.fn();
  const stores = homeStoreLoader(phase);
  stores.setIdle(true);
  const first = stores.load();
  expect(stores.load()).toBe(first);
  await expect(first).rejects.toThrow();
  expect(phase).toHaveBeenCalledTimes(1);
});

it("defers background loading during requests and preserves its failure for the next transaction", async () => {
  const phase = vi.fn();
  const stores = homeStoreLoader(phase);
  vi.useFakeTimers();
  try {
    stores.setIdle(true);
    vi.advanceTimersByTime(80);
    stores.setIdle(false);
    vi.advanceTimersByTime(200);
    expect(vi.getTimerCount()).toBe(0);
    stores.setIdle(true);
    vi.advanceTimersByTime(99);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() =>
    expect(phase).toHaveBeenCalledExactlyOnceWith("home-store-load", expect.any(String)),
  );
  const failure = await stores.load().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  const next = await Effect.runPromise(
    loadHomeStores.pipe(
      Effect.provideService(HomeStoreLoader, stores.load),
      Effect.catch((error) => Effect.succeed(error)),
    ),
  );
  expect(next).toBe(failure);
  expect(phase).toHaveBeenCalledTimes(1);
});
