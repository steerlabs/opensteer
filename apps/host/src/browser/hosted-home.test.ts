import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { HostedAccount, PlacementQuestions } from "./hosted-home.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
it("keeps the Account's colours with their browsers, including zero and older answers", async () => {
  const account = new HostedAccount({} as never, new URL("https://account.test"));
  vi.spyOn(account, "call").mockResolvedValue({
    hosted: { browserId: "main" },
    browsers: [
      { browserId: "work", main: false, colour: 3 },
      { browserId: "main", main: true, colour: 0 },
      { browserId: "old", main: false },
    ],
  });
  expect((await account.placement(createId("runner")))?.browsers).toEqual([
    { browserId: "main", main: true, colour: 0 },
    { browserId: "work", main: false, colour: 3 },
    { browserId: "old", main: false },
  ]);
});

const same = { changed: false, settled: true };
/** Counts the questions, each answered by `answer`. */
function questions(answer: typeof same | undefined = same) {
  const ask = vi.fn(async (): Promise<typeof same | undefined> => answer);
  const asking = new PlacementQuestions(ask);
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    return ask.mock.calls.length;
  };
  return { ask, asking, pass };
}

it("asks the Account as seldom for a thousand refusals as for one", async () => {
  const { asking, pass } = questions();
  asking.now();
  const refuse = async (ms: number) => {
    for (let i = 0; i < ms / 100; i++) {
      asking.want();
      await pass(100);
    }
    return pass(0);
  };
  expect(await refuse(4_900)).toBe(1);
  expect(await refuse(200)).toBe(2);
  expect(await refuse(29_800)).toBe(2);
  expect(await refuse(300)).toBe(3);
  expect(await refuse(299_000)).toBe(3);
  expect(await refuse(300_000)).toBe(4);
  // A person need not wait, and what comes after waits as at first.
  asking.now();
  asking.want();
  expect(await pass(0)).toBe(5);
  expect(await refuse(4_900)).toBe(5);
  expect(await refuse(200)).toBe(6);
});

it("starts afresh when an answer changed something, and not because it was the same", async () => {
  const { ask, asking, pass } = questions({ changed: false, settled: false });
  asking.asked();
  asking.want();
  expect(await pass(4_999)).toBe(0);
  expect(await pass(1)).toBe(1);
  expect(await pass(29_999)).toBe(1);
  ask.mockResolvedValueOnce({ changed: true, settled: false });
  expect(await pass(1)).toBe(2);
  expect(await pass(4_999)).toBe(2);
  ask.mockRejectedValueOnce(new Error("Nobody there"));
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await pass(1)).toBe(3);
  expect(warned).toHaveBeenCalledTimes(1);
  warned.mockRestore();
  ask.mockResolvedValueOnce(same);
  expect(await pass(30_000)).toBe(4);
  // Settled: nothing more is asked.
  expect(await pass(3_600_000)).toBe(4);
});

it("asks one question at a time, and at once when the computer comes meanwhile", async () => {
  const { ask, asking, pass } = questions();
  const first = Promise.withResolvers<undefined>();
  ask.mockReturnValueOnce(first.promise);
  asking.want();
  // Nobody to ask for yet.
  expect(await pass(3_600_000)).toBe(0);
  asking.now();
  expect(await pass(0)).toBe(1);
  asking.now();
  asking.want();
  expect(await pass(3_600_000)).toBe(1);
  first.resolve(undefined);
  expect(await pass(0)).toBe(2);
  expect(await pass(3_600_000)).toBe(2);
  // Without anybody to ask for it waits to be told.
  ask.mockResolvedValueOnce(undefined);
  asking.want();
  expect(await pass(0)).toBe(3);
  expect(await pass(3_600_000)).toBe(3);
  asking.now();
  expect(await pass(0)).toBe(4);
});

it("waits for the open question when the Home closes, and asks no other", async () => {
  const { ask, asking, pass } = questions();
  const open = Promise.withResolvers<typeof same>();
  ask.mockReturnValueOnce(open.promise);
  asking.now();
  asking.want();
  await pass(0);
  let closed = false;
  const closing = asking.close().then(() => {
    closed = true;
  });
  await pass(1_000);
  expect(closed).toBe(false);
  open.resolve({ changed: false, settled: true });
  await closing;
  asking.now();
  asking.want();
  expect(await pass(3_600_000)).toBe(1);
});

it("answers whoever waits with a question asked after they did", async () => {
  const { ask, asking, pass } = questions();
  const first = Promise.withResolvers<typeof same>();
  ask.mockReturnValueOnce(first.promise);
  asking.now();
  asking.want();
  expect(await pass(0)).toBe(1);
  let answered = 0;
  const count = () => {
    answered++;
  };
  void asking.fresh().then(count);
  void asking.fresh().then(count);
  // The one under way may be about what was before.
  first.resolve(same);
  expect(await pass(0)).toBe(2);
  expect(answered).toBe(2);
  ask.mockRejectedValueOnce(new Error("Nobody there"));
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  void asking.fresh().then(count);
  await pass(0);
  expect(answered).toBe(3);
  warned.mockRestore();
  // Nobody waits for a Home that closes.
  ask.mockReturnValueOnce(new Promise(() => {}));
  await asking.close();
  await asking.fresh();
});

it("lets go of whoever waits when the Home closes, also behind a question that is under way", async () => {
  const { ask, asking, pass } = questions();
  const first = Promise.withResolvers<typeof same>();
  ask.mockReturnValueOnce(first.promise);
  asking.now();
  asking.want();
  expect(await pass(0)).toBe(1);
  const waits = [asking.fresh()];
  const closing = asking.close();
  waits.push(asking.fresh());
  first.resolve(same);
  await Promise.all([...waits, closing]);
  expect(await pass(0)).toBe(1);
});
