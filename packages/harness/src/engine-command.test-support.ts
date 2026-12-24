import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** An engine's command line that gives recorded answers, each by the arguments it is asked with. */
export async function writeEngineCommand(
  directory: string,
  answers: Readonly<
    Record<string, { readonly exit?: number; readonly json?: unknown; readonly text?: string }>
  >,
): Promise<string> {
  const path = join(directory, "engine.mjs");
  await writeFile(
    path,
    `#!/usr/bin/env node
const answer = ${JSON.stringify(answers)}[process.argv.slice(2).join(" ")];
if (!answer) { console.error("unexpected arguments: " + process.argv.slice(2).join(" ")); process.exit(9); }
if (answer.text) console.log(answer.text);
if (answer.json) console.log(JSON.stringify(answer.json));
process.exitCode = answer.exit ?? 0;
`,
    { mode: 0o755 },
  );
  return path;
}
