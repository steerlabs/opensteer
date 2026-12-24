import pg from "pg";
import { vi } from "vitest";

/** The SQL `action` sent, one entry for each round trip: BEGIN and COMMIT are entries too. */
export async function traceStatements(action: () => Promise<unknown>): Promise<string[]> {
  const statements: string[] = [];
  const prototype: { query(...args: unknown[]): unknown } = pg.Client.prototype;
  const query = prototype.query;
  const spy = vi.spyOn(prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const first = args[0] as string | { readonly text?: string };
    statements.push(typeof first === "string" ? first : (first.text ?? ""));
    return Reflect.apply(query, this, args);
  });
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
  return statements;
}
