import type { ExecutionSelection } from "@opensteer/client/host";

const attempts = new Map<string, (selection: ExecutionSelection | null) => void>();
let nextAttempt = 0;

/** A Send is tied to one picker visit, not to future execution preferences. */
export function beginFirstMessagePickerAttempt(): {
  readonly id: string;
  readonly result: Promise<ExecutionSelection | null>;
} {
  const id = `first-message-picker:${++nextAttempt}`;
  let resolveResult: (selection: ExecutionSelection | null) => void = () => undefined;
  const result = new Promise<ExecutionSelection | null>((resolve) => {
    resolveResult = resolve;
  });
  attempts.set(id, resolveResult);
  return { id, result };
}

/** Closing the sheet sends on its last choice, or on nothing when none was made. */
export function finishFirstMessagePickerAttempt(
  id: string,
  choice: ExecutionSelection | null,
): void {
  const resolve = attempts.get(id);
  attempts.delete(id);
  resolve?.(choice);
}

/** Editing or leaving the draft withdraws a Send whose picker is still open. */
export function cancelFirstMessagePickerAttempt(id: string): void {
  finishFirstMessagePickerAttempt(id, null);
}
