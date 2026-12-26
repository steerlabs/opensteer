import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  MACOS_POSTGRES_SPECS,
  POSTGRES_PROOF_FILENAME,
  buildRelocatablePostgres,
  inspectPostgresCompilerEnv,
  prepareMacosPostgres,
  verifyCachedPostgres,
  type MacosPostgresSpec,
} from "../scripts/desktop-postgres-macos.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

it("builds the Home's database for the oldest macOS the app installs on, whatever Mac builds it", async () => {
  const { mac } = parse(await readFile("apps/desktop/electron-builder.base.yml", "utf8")) as {
    mac: { minimumSystemVersion: string };
  };
  const target = `-mmacosx-version-min=${mac.minimumSystemVersion}`;
  for (const pinned of MACOS_POSTGRES_SPECS) {
    const out = await makeTempDir("opensteer-pg-target-");
    const configured: string[] = [];
    await buildRelocatablePostgres({
      out,
      root: out,
      spec: { ...pinned, sha256: createHash("sha256").update("source").digest("hex") },
      run: async (command, args) => {
        if (command === "curl") await writeFile(args[args.indexOf("--output") + 1]!, "source");
        if (path.basename(command) === "configure") configured.push(...args);
        if (args[0] === "install")
          for (const directory of ["bin", "lib"])
            await mkdir(path.join(out, pinned.directoryName, directory), { recursive: true });
        return "";
      },
    });
    expect(configured.find((flag) => flag.startsWith("LDFLAGS="))).toContain(target);
    const compiler = configured.find((flag) => flag.startsWith("CFLAGS="));
    expect(compiler).toContain(target);
    // A call only a newer macOS answers ends the build, not the first start on an older Mac.
    expect(compiler).toContain("-Werror=unguarded-availability-new");
  }
});

describe("macOS PostgreSQL release cache", () => {
  it("refuses ambient compiler overrides and allows bounded CPPFLAGS include flags", () => {
    expect(inspectPostgresCompilerEnv({})).toEqual({ cacheable: true, cppflags: "" });
    expect(
      inspectPostgresCompilerEnv({ CPPFLAGS: "  -I/opt/homebrew/opt/openjdk/include  " }),
    ).toEqual({ cacheable: true, cppflags: "-I/opt/homebrew/opt/openjdk/include" });
    expect(inspectPostgresCompilerEnv({ OPENSTEER_POSTGRES_BUILD_CACHE: "off" })).toMatchObject({
      cacheable: false,
    });
    for (const key of ["CC", "CFLAGS", "LDFLAGS", "SDKROOT", "MACOSX_DEPLOYMENT_TARGET"]) {
      expect(inspectPostgresCompilerEnv({ [key]: "override" })).toMatchObject({ cacheable: false });
    }
    expect(inspectPostgresCompilerEnv({ CPPFLAGS: "-O3" })).toMatchObject({ cacheable: false });
  });

  it("writes a verified proof on miss, reuses on hit, and rebuilds on tamper or input mismatch", async () => {
    const scratch = await makeTempDir("opensteer-pg-cache-");
    const out = path.join(scratch, "macos-build");
    const recipePath = path.join(scratch, "recipe.ts");
    await writeFile(recipePath, "// recipe v1\n", "utf8");

    const toolchain = { xcode: "Xcode 26.0", clang: "Apple clang 17.0", osBuild: "25A1" };
    const builtSpecs: string[] = [];
    const buildSpec = async (spec: MacosPostgresSpec) => {
      builtSpecs.push(spec.directoryName);
      const binDir = path.join(out, spec.directoryName, "bin");
      await mkdir(binDir, { recursive: true });
      await writeFile(path.join(binDir, "postgres"), `fake-${spec.directoryName}-v1`, "utf8");
    };

    const first = await prepareMacosPostgres({
      out,
      root: scratch,
      env: {},
      recipePath,
      arch: "arm64",
      readToolchain: async () => toolchain,
      buildSpec,
    });
    expect(first).toEqual({ cacheHit: false, cacheable: true });
    expect(builtSpecs).toEqual(["postgres", "postgres-17"]);

    const second = await prepareMacosPostgres({
      out,
      root: scratch,
      env: {},
      recipePath,
      arch: "arm64",
      readToolchain: async () => toolchain,
      buildSpec,
    });
    expect(second).toEqual({ cacheHit: true, cacheable: true });
    expect(builtSpecs).toEqual(["postgres", "postgres-17"]);

    // Tampering with a cached binary invalidates the proof and triggers a clean rebuild
    // that also clears any previously extracted source trees so stale objects are not reused.
    const staleObjDir = path.join(out, "postgresql-18.7");
    await mkdir(staleObjDir, { recursive: true });
    await writeFile(path.join(staleObjDir, "stale.o"), "old", "utf8");
    await writeFile(path.join(out, "postgres", "bin", "postgres"), "tampered", "utf8");
    const tamperCheck = await verifyCachedPostgres({
      out,
      recipePath,
      toolchain,
      arch: "arm64",
      cppflags: "",
    });
    expect(tamperCheck.valid).toBe(false);

    const rebuiltAfterTamper = await prepareMacosPostgres({
      out,
      root: scratch,
      env: {},
      recipePath,
      arch: "arm64",
      readToolchain: async () => toolchain,
      buildSpec,
    });
    expect(rebuiltAfterTamper).toEqual({ cacheHit: false, cacheable: true });
    await expect(readFile(path.join(staleObjDir, "stale.o"), "utf8")).rejects.toThrow();
    expect(builtSpecs).toEqual(["postgres", "postgres-17", "postgres", "postgres-17"]);
    expect(await readFile(path.join(out, "postgres", "bin", "postgres"), "utf8")).toBe(
      "fake-postgres-v1",
    );

    // Changing the toolchain or recipe digest invalidates the cached proof.
    expect(
      (
        await verifyCachedPostgres({
          out,
          recipePath,
          toolchain: { ...toolchain, xcode: "Xcode 26.1" },
          arch: "arm64",
          cppflags: "",
        })
      ).valid,
    ).toBe(false);

    await writeFile(recipePath, "// recipe v2\n", "utf8");
    expect(
      (
        await verifyCachedPostgres({
          out,
          recipePath,
          toolchain,
          arch: "arm64",
          cppflags: "",
        })
      ).valid,
    ).toBe(false);

    // Changing a header under an allowed CPPFLAGS include root invalidates the proof.
    const includeDir = path.join(scratch, "include");
    await mkdir(includeDir, { recursive: true });
    await writeFile(path.join(includeDir, "header.h"), "#define V 1\n", "utf8");
    const cppflags = `-I${includeDir}`;
    await prepareMacosPostgres({
      out,
      root: scratch,
      env: { CPPFLAGS: cppflags },
      recipePath,
      arch: "arm64",
      readToolchain: async () => toolchain,
      buildSpec,
    });
    expect(
      (
        await verifyCachedPostgres({
          out,
          recipePath,
          toolchain,
          arch: "arm64",
          cppflags,
        })
      ).valid,
    ).toBe(true);
    await writeFile(path.join(includeDir, "header.h"), "#define V 2\n", "utf8");
    expect(
      (
        await verifyCachedPostgres({
          out,
          recipePath,
          toolchain,
          arch: "arm64",
          cppflags,
        })
      ).valid,
    ).toBe(false);

    // Ambient compiler overrides disable cache reuse and remove postgres-proof.json.
    const uncacheable = await prepareMacosPostgres({
      out,
      root: scratch,
      env: { CC: "/usr/local/bin/gcc" },
      recipePath,
      arch: "arm64",
      readToolchain: async () => toolchain,
      buildSpec,
    });
    expect(uncacheable).toEqual({ cacheHit: false, cacheable: false });
    await expect(readFile(path.join(out, POSTGRES_PROOF_FILENAME), "utf8")).rejects.toThrow();
  });
});
