import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "tsup";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  assertLinuxLibraryClosure,
  bundleNodeService,
  launcherLinkerFlags,
  linuxSharedLibraries,
  parseElfDynamic,
  personalRuntimeInterpreter,
  prepareStagedPrograms,
  stagePostgres,
  stageRuntimeTree,
  stageWorkerdWindowsLibraries,
  windowsVcRuntimeDirectories,
  type ElfDynamic,
} from "../apps/desktop/scripts/build-personal-runtime.js";
import type { ComputerReplResult } from "../apps/host/src/computer-use/computer-repl/computer-repl-service.js";
import {
  readDefaultPluginSources,
  type DefaultPluginSources,
} from "../apps/host/src/plugins/default-plugin-source.js";
import { hostProcessEntries } from "../apps/host/src/process-entries.js";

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
    const directories = windowsVcRuntimeDirectories({}, source);
    expect(await stageWorkerdWindowsLibraries(directories, staged, destination)).toEqual(
      libraries.map((name) => ({ path: `${destination}/${name}`, mode: "code" })),
    );
    // An explicit redistributable directory replaces PostgreSQL's copy entirely.
    const redistributable = path.join(root, "vc-redist");
    await mkdir(redistributable);
    for (const name of libraries) await writeFile(path.join(redistributable, name), "redist");
    const explicit = windowsVcRuntimeDirectories(
      { OPENSTEER_WINDOWS_VC_RUNTIME_DIR: redistributable },
      source,
    );
    expect(explicit).toEqual([redistributable]);
    await stageWorkerdWindowsLibraries(explicit, staged, destination);
    expect(
      await readFile(path.join(staged, ...destination.split("/"), "msvcp140.dll"), "utf8"),
    ).toBe("redist");
    await rm(path.join(source, "bin", "VCRUNTIME140_1.DLL"));
    await expect(stageWorkerdWindowsLibraries(directories, staged, destination)).rejects.toThrow(
      /vcruntime140_1.dll/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("pins each launcher to the interpreter the target names, node.exe on Windows", () => {
  expect(personalRuntimeInterpreter("win32")).toMatch(/\/node\.exe$/u);
  expect(personalRuntimeInterpreter("linux")).toBe(personalRuntimeInterpreter("darwin"));
  expect(personalRuntimeInterpreter("linux")).not.toMatch(/\.exe$/u);
  const flags = launcherLinkerFlags(
    { launcher: "bin/opensteer-host.exe", script: "services/host.mjs" },
    "node/bin/node.exe",
  );
  expect(flags).toEqual([
    "-X main.interpreterRelativePath=../node/bin/node.exe",
    "-X main.scriptRelativePath=../services/host.mjs",
  ]);
});

it("reads what the loader needs from readelf's dynamic section, preferring RUNPATH", () => {
  const output = [
    "Dynamic section at offset 0x2dd8 contains 30 entries:",
    "  Tag        Type                         Name/Value",
    " 0x0000000000000001 (NEEDED)             Shared library: [libpq.so.5]",
    " 0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]",
    " 0x000000000000000e (SONAME)             Library soname: [libpq.so.5]",
    " 0x000000000000000f (RPATH)              Library rpath: [/usr/lib]",
    " 0x000000000000001d (RUNPATH)            Library runpath: [$ORIGIN/../lib:/opt/x]",
  ].join("\n");
  expect(parseElfDynamic(output)).toEqual({
    needed: ["libpq.so.5", "libc.so.6"],
    soname: "libpq.so.5",
    runpath: ["$ORIGIN/../lib", "/opt/x"],
  });
  expect(parseElfDynamic("There is no dynamic section in this file.")).toEqual({
    needed: [],
    soname: null,
    runpath: [],
  });
});

/** A fixture PostgreSQL distribution: a shell file stands for each program and library. */
async function postgresFixture(root: string, libraries: Record<string, string>): Promise<string> {
  const source = path.join(root, "postgres");
  for (const directory of ["bin", "lib/postgresql", "share/timezone", "share/doc"])
    await mkdir(path.join(source, ...directory.split("/")), { recursive: true });
  await writeFile(path.join(source, "share", "timezone", "UTC"), "zone");
  await writeFile(path.join(source, "share", "doc", "README"), "docs stay out");
  for (const [relative, content] of Object.entries(libraries))
    await writeFile(path.join(source, ...relative.split("/")), content);
  return source;
}

it.skipIf(process.platform === "win32")(
  "signs staged Windows programs before probing the bytes that the manifest will pin",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "runtime signed & staged-"));
    try {
      const signer = path.join(root, "fixture signer");
      await writeFile(signer, '#!/bin/sh\necho "# signed" >> "$1"\n', { mode: 0o755 });
      const postgres = await postgresFixture(root, {
        "bin/postgres.exe":
          '#!/bin/sh\ngrep -q "^# signed" ./bin/libpq.dll || exit 1\necho "postgres (PostgreSQL) 18.7"\n',
        "bin/libpq.dll": "library\n",
        "bin/script.js": "script",
      });
      await chmod(path.join(postgres, "bin/postgres.exe"), 0o755);
      vi.stubEnv("OPENSTEER_DESKTOP_RELEASE", "1");
      vi.stubEnv("OPENSTEER_WINDOWS_SIGN_COMMAND", signer);
      await prepareStagedPrograms(
        root,
        [
          { path: "postgres/bin/postgres.exe", mode: "executable" },
          { path: "postgres/bin/libpq.dll", mode: "code" },
          { path: "postgres/bin/script.js", mode: "code" },
        ],
        "win32",
        "18.7.0",
      );
      expect(await readFile(path.join(postgres, "bin/postgres.exe"), "utf8")).toMatch(
        /# signed\n$/u,
      );
      expect(await readFile(path.join(postgres, "bin/script.js"), "utf8")).toBe("script");
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "enables every staged Linux executable before the first PostgreSQL probe",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "runtime-linux-probe-"));
    try {
      await postgresFixture(root, {
        "bin/postgres":
          '#!/bin/sh\n[ -x ./bin/psql ] && [ ! -x ./lib/libpq.so ] || exit 1\necho "postgres (PostgreSQL) 18.7"\n',
        "bin/psql": "client",
        "lib/libpq.so": "library",
      });
      expect((await stat(path.join(root, "postgres/bin/postgres"))).mode & 0o111).toBe(0);
      await prepareStagedPrograms(
        root,
        [
          { path: "postgres/bin/postgres", mode: "executable" },
          { path: "postgres/lib/libpq.so", mode: "code" },
          { path: "postgres/bin/psql", mode: "executable" },
        ],
        "linux",
        "18.7.0",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("stages a Linux PostgreSQL's libraries once under their SONAMEs and checks the closure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-postgres-linux-"));
  try {
    const source = await postgresFixture(root, {
      "bin/postgres": "postgres",
      "lib/libpq.so.5.18": "libpq",
      "lib/postgresql/plpgsql.so": "plpgsql",
      "lib/postgresql/dict_snowball.so": "snowball",
    });
    // The versioned name and the link-time alias are links to the one real file.
    await symlink("libpq.so.5.18", path.join(source, "lib", "libpq.so.5"));
    await symlink("libpq.so.5", path.join(source, "lib", "libpq.so"));
    const dynamics: Record<string, ElfDynamic> = {
      postgres: { needed: ["libpq.so.5", "libc.so.6"], soname: null, runpath: ["$ORIGIN/../lib"] },
      libpq: { needed: ["libc.so.6"], soname: "libpq.so.5", runpath: [] },
      plpgsql: { needed: ["libc.so.6"], soname: null, runpath: [] },
      snowball: { needed: [], soname: null, runpath: [] },
    };
    const readDynamic = async (file: string) => dynamics[await readFile(file, "utf8")]!;
    expect([...(await linuxSharedLibraries(path.join(source, "lib"), readDynamic)).keys()]).toEqual(
      ["libpq.so.5"],
    );
    const staging = path.join(root, "staged");
    const artifacts = await stagePostgres(
      source,
      staging,
      "linux",
      { entrypoints: ["postgres"], prefix: "postgres" },
      readDynamic,
    );
    expect(artifacts.map(({ mode, path: file }) => `${mode} ${file}`).sort()).toEqual([
      "code postgres/lib/libpq.so.5",
      "code postgres/lib/postgresql/dict_snowball.so",
      "code postgres/lib/postgresql/plpgsql.so",
      "data postgres/share/timezone/UTC",
      "executable postgres/bin/postgres",
    ]);
    // A library the bundle does not carry on the program's $ORIGIN run path is refused.
    await expect(
      assertLinuxLibraryClosure(staging, artifacts, async (file) =>
        file.endsWith(`${path.sep}postgres`)
          ? { needed: ["libssl.so.3"], soname: null, runpath: ["$ORIGIN/../lib"] }
          : readDynamic(file),
      ),
    ).rejects.toThrow(/needs libssl\.so\.3/u);
    // So is a link out of the distribution.
    await symlink("../share/timezone/UTC", path.join(source, "lib", "libz.so.1"));
    await expect(linuxSharedLibraries(path.join(source, "lib"), readDynamic)).rejects.toThrow(
      /links outside/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("stages a Windows PostgreSQL's DLLs from bin and lib where its programs load them", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-postgres-windows-"));
  try {
    const source = await postgresFixture(root, {
      "bin/postgres.exe": "postgres",
      "bin/libpq.dll": "libpq",
      "bin/libintl-9.dll": "intl",
      "lib/plpgsql.dll": "plpgsql",
      "lib/dict_snowball.dll": "snowball",
      "lib/libpq.lib": "import library stays out",
    });
    const artifacts = await stagePostgres(source, path.join(root, "staged"), "win32", {
      entrypoints: ["postgres"],
      prefix: "postgres",
    });
    expect(artifacts.map(({ mode, path: file }) => `${mode} ${file}`).sort()).toEqual([
      "code postgres/bin/libintl-9.dll",
      "code postgres/bin/libpq.dll",
      "code postgres/lib/dict_snowball.dll",
      "code postgres/lib/plpgsql.dll",
      "data postgres/share/timezone/UTC",
      "executable postgres/bin/postgres.exe",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
