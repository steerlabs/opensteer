import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultPluginLockSchema, defaultPlugins } from "@opensteer/plugin-engine-catalog/defaults";
import { strToU8, zipSync } from "fflate";
import { expect, it, type TestContext } from "vitest";
import { apps } from "../packages/database/src/one-plugin-migration.js";
import { macAppBundlePrefix } from "../packages/integration-core/src/local-mcp.js";

const lock = (...arguments_: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "scripts/plugins-lock.ts", ...arguments_], {
    cwd: resolve(import.meta.dirname, ".."),
    encoding: "utf8",
  });

it("carries every default plugin as its folder has it now", () => {
  const { status, stderr } = lock("--check");
  expect(status, stderr).toBe(0);
  // oxlint-disable-next-line opensteer/no-unit-test-timeout -- Starts a script, slow on a busy machine.
}, 60_000);

it("carries the Mac plugins a Home's upgrade installs, each under its released name", () => {
  const carried = defaultPlugins.flatMap(({ entry, document }) =>
    "server" in document ? [[entry.id, document.server.launch.bundleId]] : [],
  );
  // The upgrade stops on one that is missing or named otherwise, and the Home does not start.
  expect(Object.fromEntries(carried)).toEqual(
    Object.fromEntries(apps.map((id) => [id, `${macAppBundlePrefix}${id}`])),
  );
});

/** An archive of a signed app, with Apple's ticket stapled to it or not. */
async function signedApp(id: (typeof apps)[number], stapled: boolean) {
  const about = await readFile(join(import.meta.dirname, "../plugins", id, "catalog.json"), "utf8");
  const contents = `${(JSON.parse(about) as { app: string }).app}.app/Contents`;
  return zipSync({
    [`${contents}/Info.plist`]: strToU8("<plist/>"),
    // Every signed app has this one.
    [`${contents}/_CodeSignature/CodeResources`]: strToU8("<plist/>"),
    ...(stapled ? { [`${contents}/CodeResources`]: strToU8("s8ch") } : {}),
  });
}

/** What `pnpm build:mac-plugins` leaves, without a signing input unless `released`. */
async function builds(
  test: TestContext,
  released?: (id: (typeof apps)[number]) => Promise<Uint8Array>,
) {
  const directory = await mkdtemp(join(tmpdir(), "plugins-lock-"));
  test.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  for (const id of apps) {
    await mkdir(join(directory, id));
    await writeFile(join(directory, id, "app.zip"), released ? await released(id) : id);
    await writeFile(
      join(directory, id, "app.json"),
      JSON.stringify({
        build: 1,
        bundleId: `${macAppBundlePrefix}${id}${released ? "" : "-dev"}`,
        tools: [{ name: "list", inputSchema: { type: "object" } }],
      }),
    );
  }
  return directory;
}

it("keeps development builds out of the lock every Host carries", async (test) => {
  const artifacts = await builds(test);
  // `--check` writes nothing, whatever it finds.
  const refused = lock("--check", "--artifacts", artifacts);
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain("apple-messages is a development build");
  // A development catalog has a lock of its own.
  const out = join(artifacts, "lock.json");
  const site = "http://127.0.0.1:8080/";
  const written = lock("--artifacts", artifacts, "--out", out, "--site", site);
  expect(written.status, written.stderr).toBe(0);
  const { plugins } = DefaultPluginLockSchema.parse(JSON.parse(await readFile(out, "utf8")));
  expect(plugins.find(({ entry }) => entry.id === "apple-calendar")?.document).toMatchObject({
    server: {
      launch: {
        bundleId: "com.opensteer.plugin.apple-calendar-dev",
        url: expect.stringContaining(`${site}blobs/`),
      },
    },
  });
  // oxlint-disable-next-line opensteer/no-unit-test-timeout -- Starts a script twice, slow on a busy machine.
}, 120_000);

it("takes no app without Apple's ticket, which every released Opensteer would refuse", async (test) => {
  // `--check` writes nothing, whatever it finds.
  const one = await builds(test, (id) => signedApp(id, id !== "apple-reminders"));
  const refused = lock("--check", "--artifacts", one);
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain("apple-reminders is not notarized");
  // With all four stapled it goes on, and finds that they are not the ones in the lock.
  const all = await builds(test, (id) => signedApp(id, true));
  const taken = lock("--check", "--artifacts", all);
  expect(taken.stderr).not.toContain("is not notarized");
  expect(taken.stderr).toContain("is not current: run pnpm plugins:lock");
  // oxlint-disable-next-line opensteer/no-unit-test-timeout -- Starts a script twice, slow on a busy machine.
}, 120_000);
