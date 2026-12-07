import { idleTaskWork, type TaskWork } from "@opensteer/core";

export interface SequencedTaskWork<T extends TaskWork | undefined> {
  readonly value: T;
  readonly sequence: string;
}

// Work is derived in the feed's cut, independently of when the task row last changed.
export function reconcileTaskWork<T extends TaskWork | undefined>(
  previous: SequencedTaskWork<T> | undefined,
  incoming: SequencedTaskWork<T>,
): SequencedTaskWork<T> {
  if (!previous) return incoming;
  if (BigInt(incoming.sequence) < BigInt(previous.sequence)) return previous;
  if (!sameTaskWork(previous.value, incoming.value)) return incoming;
  return incoming.sequence === previous.sequence
    ? previous
    : { sequence: incoming.sequence, value: previous.value };
}

export function reconcileTaskWorkRow<
  T extends { readonly revision: string; readonly work?: TaskWork | undefined },
>(previous: T | undefined, previousSequence: string | undefined, incoming: T, sequence: string) {
  if (!previous) return { row: incoming, sequence };
  const held =
    previousSequence === undefined
      ? undefined
      : { value: previous.work, sequence: previousSequence };
  const work = reconcileTaskWork(held, { value: incoming.work, sequence });
  const row = BigInt(incoming.revision) > BigInt(previous.revision) ? incoming : previous;
  // Publish a newer work cut even when its value is unchanged so older cuts from other scopes lose.
  return {
    row:
      row.work === work.value && (row !== previous || work === held)
        ? row
        : { ...row, work: work.value },
    sequence: work.sequence,
  };
}

function sameTaskWork(left = idleTaskWork, right = idleTaskWork): boolean {
  return (
    left === right ||
    (left.phase === right.phase &&
      left.subagents === right.subagents &&
      left.commands === right.commands &&
      left.tasks.working === right.tasks.working &&
      left.tasks.needsYou === right.tasks.needsYou &&
      left.tasks.stalled === right.tasks.stalled)
  );
}
