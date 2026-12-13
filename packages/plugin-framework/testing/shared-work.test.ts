import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { HostInvocation, currentInvocation } from "../src/internal/host.ts";
import * as SharedWork from "../src/internal/shared-work.ts";

it.effect(
  "only requests of one invocation share work, so another never waits on its services",
  () =>
    Effect.gen(function* () {
      const shared = SharedWork.make();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const runs: Array<string | null> = [];
      // The work answers with the invocation whose services it runs with.
      const work = Effect.gen(function* () {
        const invocation = yield* currentInvocation;
        runs.push(invocation);
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return invocation;
      });
      const asked = (invocation: string) =>
        Effect.forkChild(
          shared.run("list tools", work).pipe(Effect.provideService(HostInvocation, invocation)),
        );
      const first = yield* asked("a");
      const second = yield* asked("a");
      const other = yield* asked("b");
      yield* Deferred.await(started);
      // Invocation a ends while its work still runs.
      yield* Fiber.interrupt(first);
      yield* Fiber.interrupt(second);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(other)).toBe("b");
      expect(runs).toEqual(["a", "b"]);
      expect(shared.size()).toBe(0);
    }),
);
