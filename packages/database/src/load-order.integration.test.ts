import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);

// A circle of imports can use a value before its file has made it. Node then refuses to start, while
// the test runner goes on with an empty one. So plain Node loads each of these first.
it.each(["index", "background-work-store"])("loads %s in plain Node", async (name) => {
  const script = `await import("./${name}.ts"); process.stdout.write("loaded"); process.exit(0);`;
  const { stdout } = await run(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    { cwd: import.meta.dirname },
  );
  expect(stdout).toBe("loaded");
});
