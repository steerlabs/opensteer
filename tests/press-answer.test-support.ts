import type { Locator } from "playwright-core";
import { vi } from "vitest";

/** Presses an answer until it counts: a press in the first second after its card is drawn does not. */
export function pressAnswer(answer: Locator, done: () => Promise<unknown>) {
  return vi.waitFor(
    async () => {
      await answer.click({ timeout: 1_000 }).catch(() => undefined);
      await done();
    },
    { timeout: 20_000, interval: 100 },
  );
}
