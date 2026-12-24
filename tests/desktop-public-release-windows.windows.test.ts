import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { prepareWindows } from "../scripts/desktop-public-release.js";
import { WINDOWS_BLOCKMAP_NAME, WINDOWS_INSTALLER_NAME } from "../scripts/release-platforms.cjs";

const require = createRequire(import.meta.url);
const signing =
  require("../apps/desktop/scripts/windows-signing.cjs") as typeof import("../apps/desktop/scripts/windows-signing.cjs");
const desktopRequire = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const { createPackage } = desktopRequire("@electron/asar") as {
  readonly createPackage: (src: string, dest: string) => Promise<void>;
};
const { verifySignature } = desktopRequire(
  "electron-updater/out/windowsExecutableCodeSignatureVerifier.js",
) as {
  readonly verifySignature: (
    publisherNames: string[],
    file: string,
    logger: Record<"info" | "warn" | "error" | "debug", (message: unknown) => void>,
  ) => Promise<string | null>;
};

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const sevenZip = path.join(process.env.ProgramFiles || "C:\\Program Files", "7-Zip", "7z.exe");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { force: true, maxRetries: 10, recursive: true, retryDelay: 100 })),
  );
});

describe("Windows release preparation (real Windows tools)", () => {
  it("accepts Windows paths via pnpm exec tsx and rejects drive roots and doubled backslashes", async () => {
    const scratch = realpathSync.native(
      await mkdtemp(path.join(tmpdir(), "opensteer-prepare-win-cli-")),
    );
    roots.push(scratch);

    const installer = path.join(scratch, WINDOWS_INSTALLER_NAME);
    const feed = path.join(scratch, "insider.yml");
    const out = path.join(scratch, "prepared-windows");
    await writeFile(installer, Buffer.from("MZ\x90\x00unsigned-installer"));
    await writeFile(feed, "version: 0.1.965-insider\n");

    const sourceSha = "a".repeat(40);
    const publisherName = 'CN="OpenJS Foundation", O="OpenJS Foundation", C=US';

    // Drive roots and pnpm-doubled backslashes must fail normalized-path validation.
    await expect(
      prepareWindows({
        channel: "beta",
        version: "0.1.965",
        sourceSha,
        installer,
        feed,
        out: path.parse(scratch).root,
        publisherName,
        launchCheckPassed: true,
      }),
    ).rejects.toThrow(/Use a normalized absolute non-root path/u);

    await expect(
      prepareWindows({
        channel: "beta",
        version: "0.1.965",
        sourceSha,
        installer: installer.replaceAll("\\", "\\\\"),
        feed,
        out,
        publisherName,
        launchCheckPassed: true,
      }),
    ).rejects.toThrow(/Use a normalized absolute non-root path/u);

    // Invoking through `pnpm exec tsx` under PowerShell (as release.yml does) preserves single
    // backslashes so all three normalized-path checks pass and execution reaches the
    // `--launch-check-passed` guard without spawning PowerShell Authenticode compilation.
    const cli = spawnSync(
      "pwsh",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "pnpm exec tsx scripts/desktop-public-release.ts prepare-windows " +
          "--channel beta --version 0.1.965 --source-sha $env:TEST_SOURCE_SHA " +
          "--installer $env:TEST_INSTALLER --feed $env:TEST_FEED --out $env:TEST_OUT",
      ],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          OPENSTEER_WINDOWS_PUBLISHER_NAME: publisherName,
          TEST_SOURCE_SHA: sourceSha,
          TEST_INSTALLER: installer,
          TEST_FEED: feed,
          TEST_OUT: out,
        },
        windowsHide: true,
      },
    );

    const output = `${cli.stdout}\n${cli.stderr}`;
    expect(cli.status).not.toBe(0);
    expect(output).not.toContain("Use a normalized absolute non-root path");
    expect(output).toContain("Set --launch-check-passed only after the launch check passed");
  }, 120_000);

  it("extracts and verifies a real 7z payload and canonicalizes short temp paths for electron-updater", async () => {
    const scratch = realpathSync.native(
      await mkdtemp(path.join(tmpdir(), "opensteer-prepare-win-e2e-")),
    );
    roots.push(scratch);

    const [nodeSig] = signing.readAuthenticodeSignatures([process.execPath]);
    expect(nodeSig?.status).toBe("Valid");
    expect(nodeSig?.subject).toBeTruthy();
    const publisherName = nodeSig!.subject!;
    const version = "0.1.965";
    const packageVersion = `${version}-insider`;
    const sourceSha = "b".repeat(40);

    // Build a real app.asar and a real inner app-64.7z containing a real signed PE (`node.exe` as
    // `Opensteer.exe`), then wrap it inside `$PLUGINSDIR\app-64.7z` with 7-Zip.
    const asarSource = path.join(scratch, "asar-src");
    await mkdir(asarSource, { recursive: true });
    await writeFile(
      path.join(asarSource, "package.json"),
      JSON.stringify({
        name: "opensteer",
        version: packageVersion,
        opensteerBuild: { version, sourceRevision: sourceSha },
      }),
    );

    const appStage = path.join(scratch, "app-stage");
    const resourcesDir = path.join(appStage, "resources");
    await mkdir(resourcesDir, { recursive: true });
    await copyFile(process.execPath, path.join(appStage, "Opensteer.exe"));
    await writeFile(
      path.join(resourcesDir, "app-update.yml"),
      stringifyYaml({
        provider: "github",
        owner: "steerlabs",
        repo: "opensteer",
        publisherName: [publisherName],
        updaterCacheDirName: "opensteer-updater",
      }),
    );
    await createPackage(asarSource, path.join(resourcesDir, "app.asar"));

    const outerStage = path.join(scratch, "outer-stage");
    const pluginsDir = path.join(outerStage, "$PLUGINSDIR");
    await mkdir(pluginsDir, { recursive: true });
    const innerArchive = path.join(pluginsDir, "app-64.7z");
    const packInner = spawnSync(
      sevenZip,
      ["a", "-t7z", "-mx=0", innerArchive, "Opensteer.exe", "resources"],
      { cwd: appStage, encoding: "utf8", windowsHide: true },
    );
    expect(packInner.status).toBe(0);

    const installer = path.join(scratch, WINDOWS_INSTALLER_NAME);
    const packOuter = spawnSync(sevenZip, ["a", "-t7z", "-mx=0", installer, "$PLUGINSDIR"], {
      cwd: outerStage,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(packOuter.status).toBe(0);

    const installerBytes = await readFile(installer);
    const installerSha512 = createHash("sha512").update(installerBytes).digest("base64");
    const installerSize = (await stat(installer)).size;
    const feed = path.join(scratch, "insider.yml");
    await writeFile(
      feed,
      stringifyYaml({
        version: packageVersion,
        files: [{ url: WINDOWS_INSTALLER_NAME, sha512: installerSha512, size: installerSize }],
        path: WINDOWS_INSTALLER_NAME,
        sha512: installerSha512,
        releaseDate: "2026-12-17T00:00:00.000Z",
      }),
    );

    const out = path.join(scratch, "prepared-windows");
    const quiet = () => {};
    const logger = { info: quiet, warn: quiet, error: quiet, debug: quiet };
    let verifiedExtractedExecutable = false;

    const part = await prepareWindows(
      {
        channel: "beta",
        version,
        sourceSha,
        installer,
        feed,
        out,
        publisherName,
        launchCheckPassed: true,
      },
      undefined,
      {
        // Only the synthetic outer `.7z` wrapper cannot be Authenticode-signed in CI; every
        // extracted binary inside `$PLUGINSDIR\app-64.7z` runs through the real Windows verifiers.
        readSignatures: (files, env) => {
          if (files.length === 1 && path.basename(files[0]!) === WINDOWS_INSTALLER_NAME) {
            return [
              {
                path: files[0]!,
                status: "Valid",
                signatureType: "Authenticode",
                subject: publisherName,
                issuer: nodeSig!.issuer,
                timestamped: true,
                ekus: [...nodeSig!.ekus],
              },
            ];
          }
          return signing.readAuthenticodeSignatures(files, env);
        },
        verifyUpdaterSignature: async (publisherNames, file) => {
          if (path.basename(file) === WINDOWS_INSTALLER_NAME) return null;
          verifiedExtractedExecutable = true;
          return verifySignature(publisherNames, file, logger);
        },
      },
    );

    expect(verifiedExtractedExecutable).toBe(true);
    expect(part.platform).toBe("win-x64");
    expect(part.version).toBe(version);
    expect(part.sourceSha).toBe(sourceSha);
    expect(part.publisherName).toBe(publisherName);
    expect(Object.keys(part.assets).sort()).toEqual(
      [WINDOWS_INSTALLER_NAME, WINDOWS_BLOCKMAP_NAME, "insider.yml"].sort(),
    );
    expect((await stat(path.join(out, WINDOWS_BLOCKMAP_NAME))).size).toBeGreaterThan(0);
    expect(JSON.parse(await readFile(path.join(out, "windows.json"), "utf8"))).toEqual(part);
  }, 120_000);
});
