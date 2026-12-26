import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleNodeService } from "../apps/desktop/scripts/build-personal-runtime.js";

const repositoryRoot = path.join(import.meta.dirname, "..");
const scriptExecutor = path.join(repositoryRoot, "apps/runner/src/agent/script-executor.ts");
const opensteerCli = path.join(repositoryRoot, "apps/runner/src/agent/opensteer-cli.ts");
const nativeFsHelperBinary = path.join(
  repositoryRoot,
  "apps/runner/native-fs-helper/opensteer-native-fs",
);

// A stand-in for the Runner's main module: the real executor and CLI install,
// bundled the way the runtime bundles the Runner.
const standIn = `import { AutomationScriptExecutor } from ${JSON.stringify(scriptExecutor)};
import { installOpensteerCli } from ${JSON.stringify(opensteerCli)};
export async function run(input) {
  const cli = installOpensteerCli(input.cliDirectory);
  const executor = new AutomationScriptExecutor({
    baseEnvironment: { PATH: input.inheritedPath },
    cli,
    nativeFsHelperBinary: input.nativeFsHelperBinary,
    nodeExecutable: process.execPath,
    privateDirectory: input.privateDirectory,
  });
  const outputs = [];
  for (const [index, text] of input.scripts.entries()) {
    const automationId = "trg_00000000-0000-4000-8000-00000000000" + index;
    const firingId = "tro_00000000-0000-4000-8000-00000000000" + index;
    outputs.push(
      await executor.execute({
        automationId,
        endpoints: { mcp: { token: "token", url: "http://127.0.0.1:9/mcp" } },
        event: { automationId, firedAt: new Date().toISOString(), firingId, kind: "manual" },
        firingId,
        planLaunch: async () => (launch) => launch,
        script: { interpreter: ["/bin/sh"], text },
        signal: new AbortController().signal,
        workspace: { instructions: undefined, path: input.workspace },
      }),
    );
  }
  return { cli, outputs };
}`;

describe.skipIf(process.platform === "win32")("the desktop runtime's Runner bundle", () => {
  let root: string;
  let script: string;

  // Bundling is the slow part; the test bounds only what the bundle does.
  beforeAll(async () => {
    // Outside the checkout, so the CLI's checkout path cannot resolve from the bundle.
    root = await mkdtemp(path.join(tmpdir(), "runtime-runner-cli-"));
    const main = path.join(root, "main.ts");
    await writeFile(main, standIn);
    script = path.join(root, "runtime", "services", "runner.mjs");
    await bundleNodeService(script, "runner", main);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("runs `opensteer` from an automation script", async () => {
    const cliDirectory = path.join(root, "state", "opensteer-cli");
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const inheritedPath = "/usr/bin:/bin";
    const bundled = z
      .object({ run: z.function() })
      .parse(await import(pathToFileURL(script).href)) as {
      readonly run: (input: object) => Promise<{
        readonly cli: { readonly directory: string; readonly scriptPath: string };
        readonly outputs: readonly {
          readonly exitCode: number | null;
          readonly stderr: string;
          readonly stdout: string;
        }[];
      }>;
    };
    const { cli, outputs } = await bundled.run({
      cliDirectory,
      inheritedPath,
      nativeFsHelperBinary,
      privateDirectory: path.join(root, "state", "automation-scripts"),
      scripts: [
        'set -eu\nprintf "PATH=%s\\n" "$PATH"\nopensteer --help 2>&1',
        'set -eu\n"$OPENSTEER_NODE" "$OPENSTEER_CLI" --help 2>&1',
        'set -eu\n"$OPENSTEER_CLI" --help 2>&1',
      ],
      workspace,
    });

    expect(cli).toEqual({
      directory: cliDirectory,
      scriptPath: path.join(cliDirectory, "opensteer-cli.mjs"),
    });
    expect((await readdir(cliDirectory)).sort()).toEqual(["opensteer", "opensteer-cli.mjs"]);
    // Its first line differs, so that the installed one runs with the Runner's own Node.
    const source = await readFile(
      path.join(repositoryRoot, "apps/runner/cli/opensteer-cli.mjs"),
      "utf8",
    );
    const code = source.slice(source.indexOf("\n") + 1);
    expect((await readFile(cli.scriptPath, "utf8")).slice(-code.length)).toBe(code);
    for (const output of outputs) {
      expect(output).toMatchObject({ exitCode: 0, stderr: "" });
      expect(output.stdout).toContain("opensteer tool <name>");
    }
    // Only the Runner's own command precedes what the script inherited.
    expect(outputs[0]!.stdout).toContain(`PATH=${cliDirectory}:${inheritedPath}\n`);
  });
});
