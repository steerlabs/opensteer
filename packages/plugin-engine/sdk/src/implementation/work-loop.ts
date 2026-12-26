/**
 * How a Node host's background loops wait. While any work is due and not finished, whatever keeps it
 * so, a loop looks again at its own short interval. Once all that is left lies in the future, or
 * nothing is, it sleeps until then or until a commit creates or advances some.
 */
import { Clock, Deferred, Duration, Effect, Queue, Stream } from "effect";
import type { ReactiveStore } from "@opensteer/plugin-engine-reactivity";

/**
 * A commit is announced by the store that made it, so a signal is lost only when the commit's own
 * answer was, as with the connection. A look this often finds what such a commit left.
 */
const recovery = "5 minutes";

/** When unfinished work that is due is next due: past by any clock, also one that is set back. */
export const alreadyDue = new Date(0);

type Commits = Pick<ReactiveStore, "changes">;

/** One pending signal says as much as many. It is looked at, then cleared before the next pass. */
export const wakeSignal = Queue.make<void>({ capacity: 1, strategy: "dropping" });

/** Signals each commit to one of `tables`, from before this succeeds until the scope closes. */
const commitsTo = (store: Commits, tables: readonly string[]) =>
  Effect.gen(function* () {
    const changed = yield* wakeSignal;
    const listening = yield* Deferred.make<void>();
    yield* store.changes.pipe(
      Stream.runForEach((change) =>
        // The first element only says that the stream has begun.
        Deferred.succeed(listening, undefined).pipe(
          Effect.andThen(
            tables.some((table) => change.tables.includes(table))
              ? Queue.offer(changed, undefined)
              : Effect.void,
          ),
        ),
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(listening);
    return changed;
  });

/** A failed pass cannot say that nothing is waiting: it answers as if something were. */
const attempt = <A, E, R>(pass: Effect.Effect<A, E, R>, failure: string, waiting: A) =>
  pass.pipe(
    Effect.catchDefect(Effect.fail),
    Effect.catch(() => Effect.logError(failure).pipe(Effect.as(waiting))),
  );

/**
 * Wait until `time`. Timers stand still while the computer sleeps, so the clock is looked at again
 * every `look`: work that came due meanwhile starts this soon after the computer wakes.
 */
const until = (time: number, look: number) =>
  Effect.gen(function* () {
    while (true) {
      const left = time - (yield* Clock.currentTimeMillis);
      if (left <= 0) return;
      yield* Effect.sleep(Math.min(left, look));
    }
  });

/**
 * A loop over saved work that has deadlines. It passes once at its start, which finds what was
 * saved while no loop ran. Passes never overlap, and a signal during one gives one more.
 */
export const workLoop = <E, R>(
  store: Commits,
  options: {
    /** The tables this work is saved in. Every write that creates or advances it is one of theirs. */
    readonly tables: readonly string[];
    /**
     * Starts what is due and answers when work is next due: `alreadyDue` while any is due and not
     * finished, null when none has a time.
     */
    readonly pass: Effect.Effect<Date | null, E, R>;
    /** What a failed pass is logged as. */
    readonly failure: string;
    /** The time between passes while work is due, and the least there is. */
    readonly every: Duration.Input;
    /** Cuts that short, for a change a person is waiting on. */
    readonly asked?: Queue.Queue<void>;
  },
) =>
  Effect.gen(function* () {
    const changed = yield* commitsTo(store, options.tables);
    const asked = options.asked ?? (yield* wakeSignal);
    while (true) {
      // Cleared before the pass reads, so a signal from here on is for work it may have missed.
      yield* Queue.clear(asked);
      yield* Queue.clear(changed);
      const next = yield* attempt(options.pass, options.failure, alreadyDue);
      yield* Effect.raceFirst(Queue.peek(asked), Effect.sleep(options.every));
      yield* Effect.raceAllFirst([
        Queue.peek(asked),
        Queue.peek(changed),
        // At once for work that is due already.
        next === null ? Effect.never : until(next.getTime(), Duration.toMillis(options.every)),
        Effect.sleep(recovery),
      ]);
    }
  }).pipe(Effect.scoped);

/**
 * A loop over work something else advances without saying so. `look` answers whether any is open:
 * while some is, it looks again `every`, and otherwise waits for a commit to `tables`.
 */
export const watchOpenWork = <E, R>(
  store: Commits,
  options: {
    readonly tables: readonly string[];
    readonly look: Effect.Effect<boolean, E, R>;
    readonly failure: string;
    readonly every: Duration.Input;
  },
) =>
  Effect.gen(function* () {
    const changed = yield* commitsTo(store, options.tables);
    while (true) {
      yield* Queue.clear(changed);
      if (!(yield* attempt(options.look, options.failure, true)))
        yield* Effect.raceFirst(Queue.peek(changed), Effect.sleep(recovery));
      yield* Effect.sleep(options.every);
    }
  }).pipe(Effect.scoped);
