import { expect, it, vi } from "vitest";
import { BillingPasses } from "./billing-passes.js";

function passes() {
  const urgent = vi.fn<(onError: (error: unknown) => void) => Promise<boolean>>(async () => true);
  const reads = vi.fn<(onError: (error: unknown) => void) => Promise<void>>(async () => {});
  const onError = vi.fn();
  const onClean = vi.fn();
  return {
    urgent,
    reads,
    onError,
    onClean,
    instance: new BillingPasses({ urgent, reads, onError, onClean }),
  };
}

/** Lets every pass that waits for nothing finish. */
const idle = () => new Promise<void>((resolve) => setImmediate(resolve));

it("keeps running the urgent pass on time while the reads of a slow Stripe go on", async () => {
  const f = passes();
  const slow = Promise.withResolvers<void>();
  f.reads.mockReturnValueOnce(slow.promise);
  f.instance.run();
  await idle();
  f.instance.run();
  await idle();
  expect(f.urgent).toHaveBeenCalledTimes(2);
  expect(f.reads).toHaveBeenCalledOnce();
  // Nobody is told all is well before the reads end.
  expect(f.onClean).not.toHaveBeenCalled();
  slow.resolve();
  await idle();
  expect(f.onClean).toHaveBeenCalled();
  f.instance.run();
  await idle();
  expect(f.reads).toHaveBeenCalledTimes(2);
});

it("runs one urgent pass at a time, and the reads after it", async () => {
  const f = passes();
  const slow = Promise.withResolvers<boolean>();
  f.urgent.mockReturnValueOnce(slow.promise);
  f.instance.run();
  await idle();
  f.instance.run();
  expect(f.urgent).toHaveBeenCalledOnce();
  expect(f.reads).not.toHaveBeenCalled();
  slow.resolve(true);
  await idle();
  expect(f.reads).toHaveBeenCalledOnce();
});

it("closes once what runs has ended, and starts nothing more", async () => {
  const f = passes();
  const slow = Promise.withResolvers<boolean>();
  f.urgent.mockReturnValueOnce(slow.promise);
  f.instance.run();
  let closed = false;
  const closing = f.instance.close().then(() => (closed = true));
  await idle();
  expect(closed).toBe(false);
  slow.resolve(true);
  await closing;
  f.instance.run();
  await idle();
  expect(f.urgent).toHaveBeenCalledOnce();
  expect(f.reads).not.toHaveBeenCalled();
});

it.each<[string, (f: ReturnType<typeof passes>) => void, number]>([
  [
    "an urgent step fails",
    (f) => f.urgent.mockImplementationOnce(async (say) => (say("x"), true)),
    1,
  ],
  ["the urgent pass throws", (f) => f.urgent.mockRejectedValueOnce(new Error("x")), 1],
  ["another replica runs the urgent pass", (f) => f.urgent.mockResolvedValueOnce(false), 0],
  ["a read fails", (f) => f.reads.mockImplementationOnce(async (say) => say("x")), 1],
  ["the reads throw", (f) => f.reads.mockRejectedValueOnce(new Error("x")), 1],
])("does not say all is well when %s", async (_, arrange, errors) => {
  const f = passes();
  arrange(f);
  f.instance.run();
  await idle();
  expect(f.reads).toHaveBeenCalledOnce();
  expect(f.onClean).not.toHaveBeenCalled();
  expect(f.onError).toHaveBeenCalledTimes(errors);
  f.instance.run();
  await idle();
  expect(f.onClean).toHaveBeenCalledOnce();
});
