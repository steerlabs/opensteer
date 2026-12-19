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
  assertWindowsLibraryClosure,
  bundleNodeService,
  launcherLinkerFlags,
  linuxSharedLibraries,
  parseElfDynamic,
  personalRuntimeInterpreter,
  prepareStagedPrograms,
  signUniqueWindowsPrograms,
  stagePostgres,
  stageRuntimeTree,
  stageWorkerdWindowsLibraries,
  windowsVcRuntimeDirectories,
  type ElfDynamic,
} from "../apps/desktop/scripts/build-personal-runtime.js";
import { buildSyntheticPe } from "../apps/desktop/scripts/test-support/synthetic-pe.js";
import { PE_MACHINE_AMD64, type PeImports } from "../apps/desktop/scripts/windows-pe-imports.cjs";
import edb187Imports from "../apps/desktop/scripts/test-support/edb-postgres-18.7-imports.json" with { type: "json" };
import type { ComputerReplResult } from "../apps/host/src/computer-use/computer-repl/computer-repl-service.js";
import {
  readDefaultPluginSources,
  type DefaultPluginSources,
} from "../apps/host/src/plugins/default-plugin-source.js";
import { readVisualFont } from "../apps/host/src/visuals/font.js";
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
    readonly visualFont: string;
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
export { visualFont } from ${source("visuals/font.ts")};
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
        visualFont: z.string(),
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

  it("carries the typeface visuals are set in", () => {
    expect(bundled.visualFont).toMatch(/^d09GMg/u);
    expect(bundled.visualFont === readVisualFont()).toBe(true);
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
async function postgresFixture(
  root: string,
  libraries: Record<string, Buffer | string>,
): Promise<string> {
  const source = path.join(root, "postgres");
  for (const directory of ["bin", "lib/postgresql", "share/timezone", "share/doc"])
    await mkdir(path.join(source, ...directory.split("/")), { recursive: true });
  await writeFile(path.join(source, "share", "timezone", "UTC"), "zone");
  await writeFile(path.join(source, "share", "doc", "README"), "docs stay out");
  for (const [relative, content] of Object.entries(libraries)) {
    const filePath = path.join(source, ...relative.split("/"));
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  }
  return source;
}

it.skipIf(process.platform === "win32")(
  "verifies pinned upstream Windows programs and signs release-owned programs before probing",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "runtime signed & staged-"));
    try {
      const signer = path.join(root, "fixture signer");
      await writeFile(signer, '#!/bin/sh\necho "# signed" >> "$1"\n', { mode: 0o755 });
      const postgres = await postgresFixture(root, {
        "bin/postgres.exe":
          '#!/bin/sh\ngrep -q "^# signed" ./bin/vcruntime140.dll || exit 1\necho "postgres (PostgreSQL) 18.7"\n',
        "bin/libpq.dll": "edb-upstream-library\n",
        "bin/vcruntime140.dll": "vc-runtime\n",
        "bin/script.js": "script",
      });
      await mkdir(path.join(root, "bin"), { recursive: true });
      await writeFile(path.join(root, "bin", "opensteer-host.exe"), "host-launcher\n");
      await chmod(path.join(postgres, "bin/postgres.exe"), 0o755);
      vi.stubEnv("OPENSTEER_DESKTOP_RELEASE", "1");
      vi.stubEnv("OPENSTEER_WINDOWS_SIGN_COMMAND", signer);
      const verifiedUpstream: {
        readonly file: string;
        readonly expectedPublisher?: string | readonly string[];
      }[] = [];
      await prepareStagedPrograms(
        root,
        [
          { path: "bin/opensteer-host.exe", mode: "executable" },
          { path: "postgres/bin/postgres.exe", mode: "executable" },
          { path: "postgres/bin/libpq.dll", mode: "code" },
          { path: "postgres/bin/vcruntime140.dll", mode: "code" },
          { path: "postgres/bin/script.js", mode: "code" },
        ],
        "win32",
        "18.7.0",
        {
          verifyUpstreamSignatures: (specs) => {
            verifiedUpstream.push(...specs);
            return specs.map(() => "upstream");
          },
        },
      );
      // Release-owned PEs (opensteer-host.exe and vcruntime140.dll) were signed before the probe.
      expect(await readFile(path.join(root, "bin/opensteer-host.exe"), "utf8")).toMatch(
        /# signed\n$/u,
      );
      expect(await readFile(path.join(postgres, "bin/vcruntime140.dll"), "utf8")).toMatch(
        /# signed\n$/u,
      );
      // Pinned upstream EDB PostgreSQL PEs were verified, never re-signed.
      expect(await readFile(path.join(postgres, "bin/libpq.dll"), "utf8")).toBe(
        "edb-upstream-library\n",
      );
      expect(verifiedUpstream).toEqual([
        {
          file: path.join(postgres, "bin", "postgres.exe"),
          expectedPublisher: ['CN="EnterpriseDB Corporation", O="EnterpriseDB Corporation", C=US'],
        },
        {
          file: path.join(postgres, "bin", "libpq.dll"),
          expectedPublisher: ['CN="EnterpriseDB Corporation", O="EnterpriseDB Corporation", C=US'],
        },
      ]);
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

it("signs byte-identical Windows PE copies once and copies the signed bytes to siblings", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-win-dedup-"));
  try {
    const postgresVc = path.join(root, "postgres", "bin", "msvcp140.dll");
    const workerdVc = path.join(root, "workerd", "bin", "msvcp140.dll");
    const uniqueExe = path.join(root, "postgres", "bin", "postgres.exe");
    await mkdir(path.dirname(postgresVc), { recursive: true });
    await mkdir(path.dirname(workerdVc), { recursive: true });
    await writeFile(postgresVc, "identical-vc-runtime-bytes");
    await writeFile(workerdVc, "identical-vc-runtime-bytes");
    await writeFile(uniqueExe, "unique-postgres-bytes");

    const signedTargets: string[] = [];
    const summary = await signUniqueWindowsPrograms(
      [postgresVc, workerdVc, uniqueExe],
      async (targets) => {
        signedTargets.push(...targets);
        for (const target of targets) {
          const original = await readFile(target, "utf8");
          await writeFile(target, `${original}::signed`);
        }
      },
    );

    expect(summary).toEqual({ total: 3, unique: 2, reused: 1 });
    expect(signedTargets).toEqual([path.resolve(postgresVc), path.resolve(uniqueExe)]);
    expect(await readFile(postgresVc, "utf8")).toBe("identical-vc-runtime-bytes::signed");
    expect(await readFile(workerdVc, "utf8")).toBe("identical-vc-runtime-bytes::signed");
    expect(await readFile(uniqueExe, "utf8")).toBe("unique-postgres-bytes::signed");

    // Empty input never invokes the signer; duplicate paths in input collapse cleanly.
    const emptySigner = vi.fn(async () => undefined);
    expect(await signUniqueWindowsPrograms([], emptySigner)).toEqual({
      total: 0,
      unique: 0,
      reused: 0,
    });
    expect(emptySigner).not.toHaveBeenCalled();

    const dedupPathSigner = vi.fn(async () => undefined);
    expect(await signUniqueWindowsPrograms([uniqueExe, uniqueExe], dedupPathSigner)).toEqual({
      total: 1,
      unique: 1,
      reused: 0,
    });
    expect(dedupPathSigner).toHaveBeenCalledTimes(1);

    // Failed signing leaves duplicate siblings untouched.
    const first = path.join(root, "fail-a.dll");
    const second = path.join(root, "fail-b.dll");
    await writeFile(first, "unsigned-identical");
    await writeFile(second, "unsigned-identical");
    await expect(
      signUniqueWindowsPrograms([first, second], async () => {
        throw new Error("azure refused batch");
      }),
    ).rejects.toThrow(/azure refused batch/u);
    expect(await readFile(second, "utf8")).toBe("unsigned-identical");

    // Symlinks are refused before any signing runs.
    const link = path.join(root, "link.dll");
    await symlink(uniqueExe, link);
    await expect(signUniqueWindowsPrograms([link], emptySigner)).rejects.toThrow(
      /real regular file/u,
    );
    expect(emptySigner).not.toHaveBeenCalled();

    // Preserves file permissions on copied siblings (Unix mode bits).
    if (process.platform !== "win32") {
      const src = path.join(root, "mode-a.dll");
      const dst = path.join(root, "mode-b.dll");
      await writeFile(src, "same-bytes", { mode: 0o644 });
      await writeFile(dst, "same-bytes", { mode: 0o755 });
      await signUniqueWindowsPrograms([src, dst], async (targets) => {
        for (const target of targets) await writeFile(target, "same-bytes::signed");
      });
      expect((await stat(dst)).mode & 0o777).toBe(0o755);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("stages Windows PostgreSQL from real PE32+ import closures, pruning unused DLLs, contrib extensions, and NLS locales", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-postgres-windows-pe-"));
  try {
    const source = await postgresFixture(root, {
      "bin/postgres.exe": buildSyntheticPe({
        imports: ["libintl-9.dll", "KERNEL32.dll", "VCRUNTIME140.dll"],
        delayImports: ["libzstd.dll"],
      }),
      "bin/libintl-9.dll": buildSyntheticPe({
        imports: ["libiconv-2.dll", "KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll"],
      }),
      "bin/libiconv-2.dll": buildSyntheticPe({ imports: ["KERNEL32.dll"] }),
      "bin/libzstd.dll": buildSyntheticPe({ imports: ["KERNEL32.dll"] }),
      "bin/libpq.dll": buildSyntheticPe({ imports: ["KERNEL32.dll", "WS2_32.dll"] }),
      "bin/vcruntime140.dll": buildSyntheticPe({
        imports: ["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll"],
      }),
      // Unused GUI and client DLLs stay out of the signed bundle.
      "bin/wxbase3212u_vc_custom.dll": buildSyntheticPe({ imports: ["KERNEL32.dll"] }),
      "bin/libcurl.dll": buildSyntheticPe({ imports: ["IPHLPAPI.DLL", "KERNEL32.dll"] }),
      "bin/libecpg.dll": buildSyntheticPe({ imports: ["libpq.dll", "KERNEL32.dll"] }),
      // Core server modules + BKI conversion module ship; contrib modules stay out.
      "lib/plpgsql.dll": buildSyntheticPe({
        imports: ["postgres.exe", "libintl-9.dll", "KERNEL32.dll"],
      }),
      "lib/dict_snowball.dll": buildSyntheticPe({ imports: ["postgres.exe", "KERNEL32.dll"] }),
      "lib/libpqwalreceiver.dll": buildSyntheticPe({
        imports: ["postgres.exe", "libpq.dll", "KERNEL32.dll"],
      }),
      "lib/pgoutput.dll": buildSyntheticPe({ imports: ["postgres.exe", "KERNEL32.dll"] }),
      "lib/utf8_and_win.dll": buildSyntheticPe({ imports: ["postgres.exe", "KERNEL32.dll"] }),
      "lib/dblink.dll": buildSyntheticPe({ imports: ["postgres.exe", "libpq.dll"] }),
      "lib/plperl.dll": buildSyntheticPe({ imports: ["postgres.exe", "perl542.dll"] }),
      "lib/libpq.lib": "import library stays out",
      // Share tree: postgres.bki names utf8_and_win; contrib extensions and locale catalogs drop.
      "share/postgres.bki": "DATA(insert ( win_to_utf8 '$libdir/utf8_and_win' ));\n",
      "share/snowball_create.sql":
        "CREATE FUNCTION dsnowball_init(internal) AS '$libdir/dict_snowball';\n",
      "share/extension/plpgsql.control":
        "default_version = '1.0'\nmodule_pathname = '$libdir/plpgsql'\n",
      "share/extension/plpgsql--1.0.sql":
        "CREATE FUNCTION plpgsql_call_handler() LANGUAGE c AS 'MODULE_PATHNAME';\n",
      "share/extension/dblink.control":
        "default_version = '1.2'\nmodule_pathname = '$libdir/dblink'\n",
      "share/extension/dblink--1.2.sql":
        "CREATE FUNCTION dblink() LANGUAGE c AS 'MODULE_PATHNAME';\n",
      "share/extension/intagg.control": "default_version = '1.1'\nrelocatable = true\n",
      "share/extension/intagg--1.1.sql": "CREATE FUNCTION int_agg_state() LANGUAGE INTERNAL;\n",
      "share/locale/fr/LC_MESSAGES/postgres-18.mo": "nls catalog stays out",
    });

    const staging = path.join(root, "staged");
    const artifacts = await stagePostgres(source, staging, "win32", {
      architecture: "amd64",
      entrypoints: ["postgres"],
      prefix: "postgres",
    });

    expect(artifacts.map(({ mode, path: file }) => `${mode} ${file}`).sort()).toEqual([
      "code postgres/bin/libiconv-2.dll",
      "code postgres/bin/libintl-9.dll",
      "code postgres/bin/libpq.dll",
      "code postgres/bin/libzstd.dll",
      "code postgres/bin/vcruntime140.dll",
      "code postgres/lib/dict_snowball.dll",
      "code postgres/lib/libpqwalreceiver.dll",
      "code postgres/lib/pgoutput.dll",
      "code postgres/lib/plpgsql.dll",
      "code postgres/lib/utf8_and_win.dll",
      "data postgres/share/extension/plpgsql--1.0.sql",
      "data postgres/share/extension/plpgsql.control",
      "data postgres/share/postgres.bki",
      "data postgres/share/snowball_create.sql",
      "data postgres/share/timezone/UTC",
      "executable postgres/bin/postgres.exe",
    ]);

    // Post-staging closure catches a binary whose dependency was not staged.
    await expect(
      assertWindowsLibraryClosure(staging, artifacts, "postgres", async (file) =>
        file.endsWith(`${path.sep}postgres.exe`)
          ? { machine: PE_MACHINE_AMD64, imports: ["missing.dll"], delayImports: [] }
          : { machine: PE_MACHINE_AMD64, imports: ["kernel32.dll"], delayImports: [] },
      ),
    ).rejects.toThrow(/postgres\/bin\/postgres\.exe imports missing\.dll/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("enforces fail-closed Windows PostgreSQL closure rules for VC runtime, host imports, system collisions, and share references", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-postgres-windows-fail-"));
  try {
    const baseFiles = (): Record<string, string> => ({
      "bin/postgres.exe": "postgres",
      "bin/vcruntime140.dll": "vcruntime140",
      "lib/plpgsql.dll": "plpgsql",
      "lib/dict_snowball.dll": "dict_snowball",
      "lib/libpqwalreceiver.dll": "libpqwalreceiver",
      "lib/pgoutput.dll": "pgoutput",
      "share/postgres.bki": "# no extra conversions\n",
      "share/extension/plpgsql.control": "module_pathname = '$libdir/plpgsql'\n",
      "share/extension/plpgsql--1.0.sql": "AS 'MODULE_PATHNAME';\n",
    });
    const baseGraph = (): Record<string, PeImports> => ({
      postgres: {
        machine: PE_MACHINE_AMD64,
        imports: ["VCRUNTIME140.DLL", "KERNEL32.dll"],
        delayImports: [],
      },
      vcruntime140: {
        machine: PE_MACHINE_AMD64,
        imports: ["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll"],
        delayImports: [],
      },
      plpgsql: { machine: PE_MACHINE_AMD64, imports: ["postgres.exe"], delayImports: [] },
      dict_snowball: { machine: PE_MACHINE_AMD64, imports: ["postgres.exe"], delayImports: [] },
      libpqwalreceiver: { machine: PE_MACHINE_AMD64, imports: ["postgres.exe"], delayImports: [] },
      pgoutput: { machine: PE_MACHINE_AMD64, imports: ["postgres.exe"], delayImports: [] },
    });
    const reader = (graph: Record<string, PeImports>) => async (file: string) =>
      graph[await readFile(file, "utf8")]!;

    // 1. Missing VC runtime DLL fails closed (never treated as a Windows system DLL).
    const missingVcRoot = path.join(root, "missing-vc");
    const missingVc = await postgresFixture(missingVcRoot, baseFiles());
    await rm(path.join(missingVc, "bin", "vcruntime140.dll"));
    await expect(
      stagePostgres(missingVc, path.join(missingVcRoot, "staged"), "win32", {
        entrypoints: ["postgres"],
        prefix: "postgres",
        readPeImports: reader(baseGraph()),
      }),
    ).rejects.toThrow(/postgres\/bin\/postgres\.exe imports vcruntime140\.dll/u);

    // 2. A bin/ program importing postgres.exe fails closed (only lib/ modules may import the host).
    const binHostRoot = path.join(root, "bin-host");
    const binHost = await postgresFixture(binHostRoot, {
      ...baseFiles(),
      "bin/psql.exe": "psql",
    });
    await expect(
      stagePostgres(binHost, path.join(binHostRoot, "staged"), "win32", {
        entrypoints: ["postgres", "psql"],
        prefix: "postgres",
        readPeImports: reader({
          ...baseGraph(),
          psql: { machine: PE_MACHINE_AMD64, imports: ["postgres.exe"], delayImports: [] },
        }),
      }),
    ).rejects.toThrow(/postgres\/bin\/psql\.exe imports postgres\.exe/u);

    // 3. A bin/ DLL colliding with an allowed Windows system DLL fails closed.
    const collisionRoot = path.join(root, "sys-collision");
    const collision = await postgresFixture(collisionRoot, {
      ...baseFiles(),
      "bin/KERNEL32.dll": "shadow",
    });
    await expect(
      stagePostgres(collision, path.join(collisionRoot, "staged"), "win32", {
        entrypoints: ["postgres"],
        prefix: "postgres",
        readPeImports: reader(baseGraph()),
      }),
    ).rejects.toThrow(/KERNEL32\.dll, which collides with a Windows system DLL/u);

    // 4. A staged share/ file referencing an unstaged $libdir module fails closed.
    const danglingShareRoot = path.join(root, "dangling-share");
    const danglingShare = await postgresFixture(danglingShareRoot, {
      ...baseFiles(),
      "share/custom.sql": "CREATE FUNCTION bad() AS '$libdir/unshipped_mod';\n",
    });
    await expect(
      stagePostgres(danglingShare, path.join(danglingShareRoot, "staged"), "win32", {
        entrypoints: ["postgres"],
        prefix: "postgres",
        readPeImports: reader(baseGraph()),
      }),
    ).rejects.toThrow(/references \$libdir\/unshipped_mod, which is not staged/u);

    // 5. Missing delay-load DLL fails closed.
    const missingDelayRoot = path.join(root, "missing-delay");
    const missingDelay = await postgresFixture(missingDelayRoot, baseFiles());
    await expect(
      stagePostgres(missingDelay, path.join(missingDelayRoot, "staged"), "win32", {
        entrypoints: ["postgres"],
        prefix: "postgres",
        readPeImports: reader({
          ...baseGraph(),
          postgres: {
            machine: PE_MACHINE_AMD64,
            imports: ["VCRUNTIME140.DLL", "KERNEL32.dll"],
            delayImports: ["missing_delay.dll"],
          },
        }),
      }),
    ).rejects.toThrow(/postgres\/bin\/postgres\.exe imports missing_delay\.dll/u);

    // 6. MODULE_PATHNAME outside share/extension/ fails closed.
    const strayModulePathnameRoot = path.join(root, "stray-module-pathname");
    const strayModulePathname = await postgresFixture(strayModulePathnameRoot, {
      ...baseFiles(),
      "share/stray.sql": "CREATE FUNCTION stray() AS 'MODULE_PATHNAME';\n",
    });
    await expect(
      stagePostgres(strayModulePathname, path.join(strayModulePathnameRoot, "staged"), "win32", {
        entrypoints: ["postgres"],
        prefix: "postgres",
        readPeImports: reader(baseGraph()),
      }),
    ).rejects.toThrow(/uses MODULE_PATHNAME outside share\/extension\//u);

    // 7. Missing share/extension when initdb is staged, and missing plpgsql.control, fail closed.
    const noExtRoot = path.join(root, "no-ext");
    const noExtFiles: Record<string, string> = { ...baseFiles(), "bin/initdb.exe": "initdb" };
    delete noExtFiles["share/extension/plpgsql.control"];
    delete noExtFiles["share/extension/plpgsql--1.0.sql"];
    const noExt = await postgresFixture(noExtRoot, noExtFiles);
    await expect(
      stagePostgres(noExt, path.join(noExtRoot, "staged"), "win32", {
        entrypoints: ["initdb", "postgres"],
        prefix: "postgres",
        readPeImports: reader({
          ...baseGraph(),
          initdb: { machine: PE_MACHINE_AMD64, imports: ["KERNEL32.dll"], delayImports: [] },
        }),
      }),
    ).rejects.toThrow(/missing share\/extension/u);

    const noPlpgsqlControlRoot = path.join(root, "no-plpgsql-control");
    const noPlpgsqlControlFiles: Record<string, string> = {
      ...baseFiles(),
      "share/extension/dblink.control": "module_pathname = '$libdir/dblink'\n",
    };
    delete noPlpgsqlControlFiles["share/extension/plpgsql.control"];
    delete noPlpgsqlControlFiles["share/extension/plpgsql--1.0.sql"];
    const noPlpgsqlControl = await postgresFixture(noPlpgsqlControlRoot, noPlpgsqlControlFiles);
    await expect(
      stagePostgres(noPlpgsqlControl, path.join(noPlpgsqlControlRoot, "staged"), "win32", {
        entrypoints: ["postgres"],
        prefix: "postgres",
        readPeImports: reader(baseGraph()),
      }),
    ).rejects.toThrow(/missing a staged plpgsql\.control/u);

    // 8. Nested lib/postgresql/ layout works; duplicate module in both lib/ and lib/postgresql/ fails closed.
    const nestedRoot = path.join(root, "nested-lib");
    const nestedFiles = { ...baseFiles() };
    delete nestedFiles["lib/plpgsql.dll"];
    nestedFiles["lib/postgresql/plpgsql.dll"] = "plpgsql";
    const nested = await postgresFixture(nestedRoot, nestedFiles);
    const nestedArtifacts = await stagePostgres(nested, path.join(nestedRoot, "staged"), "win32", {
      entrypoints: ["postgres"],
      prefix: "postgres",
      readPeImports: reader(baseGraph()),
    });
    expect(nestedArtifacts).toContainEqual({
      mode: "code",
      path: "postgres/lib/postgresql/plpgsql.dll",
    });

    const dupModuleRoot = path.join(root, "dup-module");
    const dupModule = await postgresFixture(dupModuleRoot, {
      ...baseFiles(),
      "lib/postgresql/plpgsql.dll": "plpgsql",
    });
    await expect(
      stagePostgres(dupModule, path.join(dupModuleRoot, "staged"), "win32", {
        entrypoints: ["postgres"],
        prefix: "postgres",
        readPeImports: reader(baseGraph()),
      }),
    ).rejects.toThrow(/exists in both lib\/ and lib\/postgresql\//u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("matches the EDB PostgreSQL 18.7 golden closure: exactly 21 bin PEs and 28 core lib modules", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-postgres-edb187-"));
  try {
    const fixtureFiles: Record<string, string> = {
      "share/postgres.bki": edb187Imports.bkiModules
        .map((module) => `DATA(insert ( conv '$libdir/${module}' ));`)
        .join("\n"),
      "share/snowball_create.sql": "AS '$libdir/dict_snowball';\n",
      "share/extension/plpgsql.control": "module_pathname = '$libdir/plpgsql'\n",
      "share/extension/plpgsql--1.0.sql": "AS 'MODULE_PATHNAME';\n",
      "share/extension/dblink.control": "module_pathname = '$libdir/dblink'\n",
      "share/extension/dblink--1.2.sql": "AS 'MODULE_PATHNAME';\n",
      "share/extension/intagg.control": "relocatable = true\n",
      "share/extension/intagg--1.1.sql": "LANGUAGE INTERNAL;\n",
      "share/locale/de/LC_MESSAGES/postgres-18.mo": "nls",
    };
    for (const relative of Object.keys(edb187Imports.files)) fixtureFiles[relative] = relative;

    const source = await postgresFixture(root, fixtureFiles);
    const graph = edb187Imports.files as Record<
      string,
      { readonly imports: readonly string[]; readonly delayImports: readonly string[] }
    >;
    const artifacts = await stagePostgres(source, path.join(root, "staged"), "win32", {
      architecture: "amd64",
      entrypoints: ["initdb", "pg_dump", "pg_isready", "pg_restore", "postgres", "psql"],
      prefix: "postgres",
      readPeImports: async (file) => {
        const key = await readFile(file, "utf8");
        const entry = graph[key];
        if (!entry) throw new Error(`Missing golden import graph entry for ${key}`);
        return {
          machine: PE_MACHINE_AMD64,
          imports: entry.imports.map((name) => name.toLowerCase()),
          delayImports: entry.delayImports.map((name) => name.toLowerCase()),
        };
      },
    });

    const binFiles = artifacts
      .filter((artifact) => artifact.path.startsWith("postgres/bin/"))
      .map((artifact) => artifact.path.slice("postgres/bin/".length))
      .sort();
    const libFiles = artifacts
      .filter((artifact) => artifact.path.startsWith("postgres/lib/"))
      .map((artifact) => artifact.path.slice("postgres/lib/".length))
      .sort();
    const shareFiles = artifacts
      .filter((artifact) => artifact.path.startsWith("postgres/share/"))
      .map((artifact) => artifact.path.slice("postgres/share/".length))
      .sort();

    expect(binFiles).toEqual([
      "icudt77.dll",
      "icuin77.dll",
      "icuuc77.dll",
      "initdb.exe",
      "libcrypto-3-x64.dll",
      "libiconv-2.dll",
      "libintl-9.dll",
      "liblz4.dll",
      "libpq.dll",
      "libssl-3-x64.dll",
      "libxml2.dll",
      "libzstd.dll",
      "msvcp140.dll",
      "pg_dump.exe",
      "pg_isready.exe",
      "pg_restore.exe",
      "postgres.exe",
      "psql.exe",
      "vcruntime140.dll",
      "vcruntime140_1.dll",
      "zlib1.dll",
    ]);
    expect(binFiles).toHaveLength(21);
    expect(libFiles).toHaveLength(28);
    expect(libFiles).toContain("plpgsql.dll");
    expect(libFiles).toContain("dict_snowball.dll");
    expect(libFiles).toContain("libpqwalreceiver.dll");
    expect(libFiles).toContain("pgoutput.dll");
    expect(libFiles).toContain("utf8_and_win.dll");
    expect(libFiles).toContain("utf8_and_iso8859_1.dll");
    expect(libFiles).not.toContain("dblink.dll");
    expect(libFiles).not.toContain("plperl.dll");
    expect(shareFiles).toEqual([
      "extension/plpgsql--1.0.sql",
      "extension/plpgsql.control",
      "postgres.bki",
      "snowball_create.sql",
      "timezone/UTC",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
