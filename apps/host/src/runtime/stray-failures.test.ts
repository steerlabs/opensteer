import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

/** A process that leaves a failed promise alone for a moment, then goes on with its work. */
function strayFailure(before: string) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `${before}
      void Promise.reject(new Error("a cloud browser refused to start"));
      setTimeout(() => console.log("still running"), 20);`,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  return { status, stdout, stderr };
}

it("keeps the Home running, and logs why, when work nobody waits for fails", () => {
  const module = JSON.stringify(new URL("./stray-failures.ts", import.meta.url).href);
  const kept = strayFailure(`
    const { surviveStrayFailures } = await import(${module});
    surviveStrayFailures({ error: ({ err }, message) => console.log(message + ": " + err.message) });`);
  expect(kept.stderr).toBe("");
  expect(kept.stdout).toContain(
    "Work that nothing waited for failed: a cloud browser refused to start",
  );
  expect(kept.stdout).toContain("still running");
  expect(kept.status).toBe(0);
});
