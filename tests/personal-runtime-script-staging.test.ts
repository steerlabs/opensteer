import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "tsup";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  bundleNodeService,
  stageRuntimeTree,
  stageWorkerdWindowsLibraries,
} from "../apps/desktop/scripts/build-personal-runtime.js";
import type { ComputerReplResult } from "../apps/host/src/computer-use/computer-repl/computer-repl-service.js";
import {
  readDefaultPluginSources,
  type DefaultPluginSources,
} from "../apps/host/src/plugins/default-plugin-source.js";
import { hostProcessEntries } from "../apps/host/src/process-entries.js";
import { personalRuntimeLayout } from "../apps/desktop/scripts/personal-runtime-layout.js";

it("omits debugger maps while retaining runnable script code and runtime metadata within the manifest budget", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-script-"));
  try {
    const source = path.join(root, "source");
    const staged = path.join(root, "staged");
    await mkdir(source);
    for (const [name, bytes] of [
      ["cli.js", "console.log('fixture');"],
      ["cli.js.map", "{}"],
      ["package.json", '{"type":"module"}'],
    ] as const)
      await writeFile(path.join(source, name), bytes);
    const artifacts = await stageRuntimeTree(source, staged, "pi", "darwin", {
      shape: "script",
      entryScript: "pi/cli.js",
    });
    expect(artifacts).toEqual(
      expect.arrayContaining([
        { mode: "code", path: "pi/cli.js" },
        { mode: "data", path: "pi/package.json" },
      ]),
    );
    expect(await readdir(path.join(staged, "pi"))).toEqual(["cli.js", "package.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("the desktop runtime's Host bundle", () => {
  // Outside the checkout, so a bundle that reads checkout files cannot find them.
  let root: string;
  let bundled: {
    readonly computer: (code: string) => Promise<ComputerReplResult>;
    readonly browser: (code: string) => Promise<ComputerReplResult>;
    readonly defaultPluginSources: DefaultPluginSources;
    readonly pluginHostArtifact: () => string;
  };
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "runtime-host-"));
    const hostDirectory = path.join(import.meta.dirname, "../apps/host");
    // A stand-in for the Host's main module: the real services, bundled the way
    // the runtime bundles the Host, so they locate their worker from host.mjs.
    const main = path.join(root, "main.ts");
    const source = (file: string) => JSON.stringify(path.join(hostDirectory, "src", file));
    await writeFile(
      main,
      `import { ComputerReplService } from ${source("computer-use/computer-repl/computer-repl-service.ts")};
import { BrowserReplService } from ${source("browser-use/browser-repl-service.ts")};
export { defaultPluginSources } from ${source("plugins/default-plugin-source.ts")};
export { pluginHostArtifact } from ${source("plugins/host/host-process.ts")};
const target = { tabId: "tab", targetId: "target", sessionId: "session" };
async function run(service, execute) {
  try {
    return await execute(service);
  } finally {
    await service.close();
  }
}
export const computer = (code) =>
  run(new ComputerReplService({ invoke: async () => ({ value: [] }) }), (service) =>
    service.execute({ runId: "run_bundle", generation: 1 }, code),
  );
export const browser = (code) =>
  run(
    new BrowserReplService({
      port: {
        listPages: async () => [],
        openPage: async () => target,
        newPage: async () => target,
        command: async (_target, method) =>
          method === "Runtime.evaluate"
            ? JSON.stringify({ result: { type: "string", value: "Bundled" } })
            : "{}",
        subscribe: () => () => {},
      },
    }),
    (service) => service.execute("context", code),
  );`,
    );
    const script = path.join(root, "services", "host.mjs");
    await bundleNodeService(
      script,
      "host",
      main,
      Object.fromEntries(
        Object.entries(hostProcessEntries.workers).map(([name, entry]) => [
          name,
          path.join(hostDirectory, entry),
        ]),
      ),
    );
    bundled = z
      .object({
        computer: z.function(),
        browser: z.function(),
        defaultPluginSources: z.record(z.string(), z.unknown()),
        pluginHostArtifact: z.function(),
      })
      .parse(await import(pathToFileURL(script).href)) as typeof bundled;
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("starts the Host's computer worker", async () => {
    const result = await withTimeout(bundled.computer("return 42"), 2_000, {
      timeoutError: () => new Error("The bundled Host's computer call never finished"),
    });
    expect(result.content).toEqual([{ type: "text", text: "42" }]);
    expect(result.isError).toBeFalsy();
  });

  it("runs a browser script with the guest modules it carries", async () => {
    // openPage and page.cdp come from page.mjs, which imports the other two guest modules.
    const result = await withTimeout(
      bundled.browser(
        'const page = await openPage("tab"); return (await page.cdp("Runtime.evaluate", { expression: "document.title" })).result.value;',
      ),
      2_000,
      { timeoutError: () => new Error("The bundled Host's browser call never finished") },
    );
    expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify("Bundled") }] });
  });

  it("carries the default plugins' source as the checkout has it", () => {
    const sources = readDefaultPluginSources();
    expect(sources.suggestions?.map(({ path }) => path)).toEqual([
      "index.ts",
      "migrations/0001_suggestions.sql",
      "package.json",
    ]);
    expect(bundled.defaultPluginSources).toEqual(sources);
  });

  it("looks for the plugin host's files where the runtime stages them", () => {
    expect(bundled.pluginHostArtifact()).toBe(
      `${path.join(root, ...personalRuntimeLayout.pluginHost.split("/"))}${path.sep}`,
    );
  });
});

it("refuses to load a Host bundled without its guest modules", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-host-unembedded-"));
  try {
    const main = path.join(root, "main.ts");
    await writeFile(
      main,
      `export { browserGuestModules } from ${JSON.stringify(
        path.join(import.meta.dirname, "../apps/host/src/browser-use/browser-guest-source.ts"),
      )};`,
    );
    await build({
      config: false,
      entry: { host: main },
      format: ["esm"],
      outDir: root,
      outExtension: () => ({ js: ".mjs" }),
      platform: "node",
      silent: true,
    });
    await expect(import(pathToFileURL(path.join(root, "host.mjs")).href)).rejects.toThrow(
      /carries no browser guest modules/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses to load a Host bundled without its default plugin sources", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-host-no-defaults-"));
  try {
    const main = path.join(root, "main.ts");
    await writeFile(
      main,
      `export { defaultPluginSources } from ${JSON.stringify(
        path.join(import.meta.dirname, "../apps/host/src/plugins/default-plugin-source.ts"),
      )};`,
    );
    await build({
      config: false,
      entry: { host: main },
      format: ["esm"],
      outDir: root,
      outExtension: () => ({ js: ".mjs" }),
      platform: "node",
      silent: true,
    });
    await expect(import(pathToFileURL(path.join(root, "host.mjs")).href)).rejects.toThrow(
      /carries no default plugin sources/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("places Windows workerd's Visual C++ libraries beside the executable and refuses an incomplete source", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-workerd-vc-"));
  try {
    const source = path.join(root, "source");
    const staged = path.join(root, "staged");
    await mkdir(path.join(source, "bin"), { recursive: true });
    await mkdir(path.join(source, "lib"));
    const libraries = ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
    for (const name of libraries)
      await writeFile(path.join(source, "bin", name.toUpperCase()), "reviewed fixture");
    const destination = "services/node_modules/@cloudflare/workerd-windows-64/bin";
    expect(await stageWorkerdWindowsLibraries(source, staged, destination)).toEqual(
      libraries.map((name) => ({ path: `${destination}/${name}`, mode: "code" })),
    );
    await rm(path.join(source, "bin", "VCRUNTIME140_1.DLL"));
    await expect(stageWorkerdWindowsLibraries(source, staged, destination)).rejects.toThrow(
      /vcruntime140_1.dll/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
