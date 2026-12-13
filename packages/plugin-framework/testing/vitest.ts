// The authoring examples target @effect/vitest for Vitest 5. Run the same
// programs on the workspace's Vitest 4 with a fresh clock and scope per test.
import { Effect, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { it as test } from "vitest";

export { afterEach, expect } from "vitest";

type Program = () => Effect.Effect<unknown, unknown, Scope.Scope>;

const run = (live: boolean) => (name: string, program: Program) =>
  test(name, async ({ signal }) => {
    const scoped = Effect.scoped(program());
    await Effect.runPromise(live ? scoped : Effect.provide(scoped, TestClock.layer()), { signal });
  });

export const it = Object.assign((name: string, body: () => void) => test(name, body), {
  effect: run(false),
  live: run(true),
});
