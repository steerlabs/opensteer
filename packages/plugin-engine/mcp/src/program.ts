import { CodeMode, Tool } from "@opencode-ai/codemode";
import { Effect } from "effect";
import { defaultMcpLimits } from "./contracts/execute.ts";

/** Confined interpreter for an externally driven program. The driver owns the deadline
 * because time spent waiting for a person does not count against the execution budget. */
export function runProgram(
  code: string,
  names: readonly string[],
  invoke: (name: string, input: unknown) => Promise<unknown>,
) {
  const call = (name: string, input: unknown) =>
    Effect.tryPromise({ try: () => invoke(name, input), catch: (error) => error });
  const tools = Object.fromEntries(
    [...names, "search", "search.describe"].map((name) => [
      name,
      Tool.make({
        description: name,
        input: { type: "object" },
        output: {},
        execute: (input) => call(name, input),
      }),
    ]),
  );
  return Effect.runPromise(
    CodeMode.execute({
      code,
      tools,
      search: (input) =>
        call("search.global", input) as Effect.Effect<CodeMode.SearchPage, unknown>,
      limits: { maxToolCalls: defaultMcpLimits.maxToolCalls },
    }),
  );
}
