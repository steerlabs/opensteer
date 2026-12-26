import { execFile, execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { unwrapRpcResult } from "@opensteer/client/host";
import {
  hostApiVersion,
  interfaceEpoch,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import { activate, page, publish, withHome, writeStamp } from "./ui-builds.test-support.js";

it("asks before switching a checkout and before returning to the exact prior interface", async ({
  onTestFinished,
}) => {
  const source = await mkdtemp(join(tmpdir(), "try-ui-"));
  onTestFinished(() => rm(source, { recursive: true, force: true }));
  const app = join(source, "apps/web");
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "index.html"), "<title>Checkout</title>");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(source, ".gitignore"), "apps/web/public\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "First");
  const uiRelease = {
    hostApiVersion,
    minimumHostApiVersion,
    interfaceEpoch,
    sourceRevision: git("rev-parse", "HEAD"),
  };
  await mkdir(join(app, "public"));
  await writeFile(
    join(app, "public/opensteer-interface.json"),
    JSON.stringify({ ...uiRelease, customRevision: uiRelease.sourceRevision }),
  );
  await withHome(
    async (host, home) => {
      const cwd = join(home, "ui/opensteer");
      await cp(source, cwd, { recursive: true });
      await writeStamp(join(home, "prior"), uiRelease);
      await writeFile(join(home, "prior/index.html"), "<title>Prior</title>");
      const prior = await publish(host, "prior");
      const { ownerId } = await host.host.store.database
        .selectFrom("personalSettings")
        .select("ownerId")
        .executeTakeFirstOrThrow();
      const agent = await connectAgent(
        { origin: host.hostOrigin, ownerId, store: host.host.store },
        { scope: "everything" },
      );
      try {
        const run = (...args: string[]) =>
          promisify(execFile)(
            process.execPath,
            [resolve(import.meta.dirname, "../../../../scripts/try.mjs"), "web", ...args],
            {
              cwd,
              env: {
                ...process.env,
                OPENSTEER_MCP_URL: new URL("/mcp", host.hostOrigin).href,
                OPENSTEER_MCP_TOKEN: agent.token,
              },
            },
          );
        const { stdout } = await run();
        const web = async () => unwrapRpcResult(await host.api["ui.get"]({})).platforms.web;
        const trial = (await web()).builds[0]!;
        expect(trial.replaces).toBe(prior.buildId);
        expect(stdout).toContain("person-action");
        expect(stdout).toContain("web back " + trial.buildId);
        expect((await web()).active?.buildId).toBe(prior.buildId);
        await activate(host, trial.buildId);
        expect(await (await page(host)).text()).toContain("Checkout");
        expect((await run("back", trial.buildId)).stdout).toContain("person-action");
        expect((await web()).active?.buildId).toBe(trial.buildId);
        await activate(host, prior.buildId);
        expect(await (await page(host)).text()).toContain("Prior");
        await expect(run("back", trial.buildId)).rejects.toThrow(/no longer active/u);
      } finally {
        await agent.close();
      }
    },
    { uiRelease },
  );
});
