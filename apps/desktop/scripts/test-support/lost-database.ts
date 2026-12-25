import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { delay } from "@opensteer/shared/delay";

const returnsWithinMs = 120_000;

/**
 * Whatever happens to PostgreSQL, a ready Home comes back by itself, and its Runner, with any agent
 * at work, keeps running. Told to stop, or hung, PostgreSQL does not exit: it has to be noticed.
 */
export async function assertHomeSurvivesLostDatabase(home: {
  readonly dataDirectory: string;
  readonly deploymentId: string;
  readonly hostPort: number;
  /** The folder of this app's own services, so no other Opensteer's process is ever looked at. */
  readonly servicesDirectory: string;
}): Promise<void> {
  const lockFile = path.join(
    home.dataDirectory,
    "deployments",
    home.deploymentId,
    "postgres/postmaster.pid",
  );
  const postgres = async () =>
    Number((await readFile(lockFile, "utf8").catch(() => "")).split("\n", 1)[0]);
  const service = (name: string) =>
    Number(
      spawnSync("pgrep", ["-o", "-f", path.join(home.servicesDirectory, `${name}.mjs`)], {
        encoding: "utf8",
      }).stdout,
    );
  const healthy = () =>
    fetch(`http://127.0.0.1:${home.hostPort}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    }).then(
      ({ ok }) => ok,
      () => false,
    );
  for (const signal of ["SIGTERM", "SIGSTOP"] as const) {
    const lost = await postgres();
    const host = service("host");
    const runner = service("runner");
    assert(lost && host && runner, "PostgreSQL, the Host and the Runner run before the check");
    const started = performance.now();
    process.kill(lost, signal);
    const returned = async () => {
      const [database, nextHost] = [await postgres(), service("host")];
      return database && database !== lost && nextHost && nextHost !== host && (await healthy());
    };
    while (!(await returned())) {
      assert(
        performance.now() - started < returnsWithinMs,
        `The Home stayed down after PostgreSQL got ${signal}`,
      );
      await delay(250);
    }
    assert.equal(
      service("runner"),
      runner,
      `The Runner was replaced after PostgreSQL got ${signal}`,
    );
    console.log(
      `The Home came back ${((performance.now() - started) / 1000).toFixed(1)}s after PostgreSQL got ${signal}`,
    );
  }
}
