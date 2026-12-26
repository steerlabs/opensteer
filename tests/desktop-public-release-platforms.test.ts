import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { sha256File } from "@opensteer/shared/fileDigest";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { runBounded } from "../scripts/command-runner.js";
import {
  assetNames,
  assetsFor,
  draft,
  manifestSchema,
  addHome,
  mergePreparedReleases,
  releaseFiles,
  notesFor,
  prepareWindows,
  publicFeedURL,
  publish,
  verifyAssets,
  windowsPartManifestSchema,
  type WindowsPreparationTools,
} from "../scripts/desktop-public-release.js";
import {
  COMBINED_PLATFORMS,
  LEGACY_PLATFORMS,
  WINDOWS_BLOCKMAP_NAME,
  WINDOWS_INSTALLER_NAME,
  platformsOf,
  samePlatforms,
  windowsAssetsFor,
  windowsFeedName,
} from "../scripts/release-platforms.cjs";

const require = createRequire(import.meta.url);
const roots: string[] = [];
async function scratch() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "opensteer-platforms-test-")));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const version = "0.1.220";
const sourceSha = "a".repeat(40);
const publisher = "CN=Steer Labs Inc., O=Steer Labs Inc., L=San Francisco, S=California, C=US";
const sevenZip = "C:\\Program Files\\7-Zip\\7z.exe";
type Channel = "stable" | "beta";
const install =
  "```sh\ncurl -fsSL https://github.com/steerlabs/opensteer/releases/latest/download/install.sh | sh\n```";

describe("release platforms", () => {
  it("reads a manifest without platforms as Mac only and refuses every other list", () => {
    expect(platformsOf({})).toEqual(["mac-arm64"]);
    expect(platformsOf({ platforms: ["mac-arm64", "win-x64"] })).toEqual(["mac-arm64", "win-x64"]);
    for (const platforms of [
      ["mac-arm64"],
      ["win-x64"],
      ["win-x64", "mac-arm64"],
      ["mac-arm64", "win-x64", "win-x64"],
      ["mac-arm64", "mac-arm64"],
      [],
      null,
      "mac-arm64,win-x64",
    ])
      expect(() => platformsOf({ platforms }), JSON.stringify(platforms)).toThrow(
        /Unsupported release platforms/u,
      );
    for (const manifest of [undefined, null, [], "release.json"])
      expect(() => platformsOf(manifest)).toThrow(/must be an object/u);
    // The shared lists cannot be changed by a caller, and the parsed lists are copies.
    expect(Object.isFrozen(COMBINED_PLATFORMS) && Object.isFrozen(LEGACY_PLATFORMS)).toBe(true);
    platformsOf({}).push("win-x64");
    expect(LEGACY_PLATFORMS).toEqual(["mac-arm64"]);
    expect(samePlatforms(["mac-arm64"], LEGACY_PLATFORMS)).toBe(true);
    expect(samePlatforms(["mac-arm64"], COMBINED_PLATFORMS)).toBe(false);
    expect(samePlatforms(["win-x64", "mac-arm64"], COMBINED_PLATFORMS)).toBe(false);
  });

  it("names the Windows feed electron-updater reads for each channel", () => {
    expect(windowsFeedName("beta")).toBe("insider.yml");
    expect(windowsFeedName("stable")).toBe("latest.yml");
    expect(() => windowsFeedName("insider" as Channel)).toThrow(/Unknown release channel/u);
    expect(windowsAssetsFor("beta")).toEqual([
      "Opensteer-win-x64-setup.exe",
      "Opensteer-win-x64-setup.exe.blockmap",
      "insider.yml",
    ]);
    expect(windowsAssetsFor("stable")).toEqual([
      WINDOWS_INSTALLER_NAME,
      WINDOWS_BLOCKMAP_NAME,
      "latest.yml",
    ]);
  });

  it("keeps the Mac-only assets and adds the Windows installer, blockmap and feed", () => {
    expect(assetsFor("stable")).toEqual([...assetNames.slice(0, 3), "install.sh", "SHA256SUMS"]);
    expect(assetsFor("stable", LEGACY_PLATFORMS)).toEqual(assetsFor("stable"));
    expect(assetsFor("beta")).toEqual([
      "Opensteer-mac-arm64.zip",
      "Opensteer-mac-arm64.zip.blockmap",
      "insider-mac.yml",
      "SHA256SUMS",
    ]);
    expect(assetsFor("beta", COMBINED_PLATFORMS)).toEqual([
      "Opensteer-mac-arm64.zip",
      "Opensteer-mac-arm64.zip.blockmap",
      "insider-mac.yml",
      "Opensteer-win-x64-setup.exe",
      "Opensteer-win-x64-setup.exe.blockmap",
      "insider.yml",
      "SHA256SUMS",
    ]);
    expect(assetsFor("stable", COMBINED_PLATFORMS)).toEqual([
      "Opensteer-mac-arm64.zip",
      "Opensteer-mac-arm64.zip.blockmap",
      "latest-mac.yml",
      "Opensteer-win-x64-setup.exe",
      "Opensteer-win-x64-setup.exe.blockmap",
      "latest.yml",
      "install.sh",
      "SHA256SUMS",
    ]);
    for (const platforms of [["win-x64"], [], ["win-x64", "mac-arm64"]])
      expect(() => assetsFor("beta", platforms)).toThrow(/Unsupported release platforms/u);
  });

  it("writes the exact Mac-only notes and names both platforms when Windows ships", () => {
    expect(notesFor("beta")).toBe("This is a beta release of Opensteer for Apple silicon Macs.");
    expect(notesFor("stable", LEGACY_PLATFORMS)).toBe(
      `This is an alpha release of Opensteer for Apple silicon Macs.\n\n${install}`,
    );
    expect(notesFor("beta", LEGACY_PLATFORMS, " Known issue.\n")).toBe(
      "This is a beta release of Opensteer for Apple silicon Macs.\n\nKnown issue.",
    );
    for (const channel of ["beta", "stable"] as const) {
      const notes = notesFor(channel, COMBINED_PLATFORMS);
      expect(notes).toContain("Apple silicon Macs and Windows x64");
      expect(notes).toContain("`Opensteer-win-x64-setup.exe`");
      expect(notes.includes(install)).toBe(channel === "stable");
      expect(notes).toMatch(channel === "beta" ? /^This is a beta/u : /^This is an alpha/u);
    }
  });
});

async function writeAssets(dir: string, names: readonly string[], bytes = (name: string) => name) {
  await mkdir(dir, { recursive: true });
  for (const name of names.filter((name) => name !== "SHA256SUMS"))
    await writeFile(path.join(dir, name), bytes(name));
  if (names.includes("SHA256SUMS"))
    await writeFile(
      path.join(dir, "SHA256SUMS"),
      (
        await Promise.all(
          names
            .filter((name) => name !== "SHA256SUMS")
            .map(async (name) => `${await sha256File(path.join(dir, name))}  ${name}\n`),
        )
      ).join(""),
    );
  return Object.fromEntries(
    await Promise.all(names.map(async (name) => [name, await sha256File(path.join(dir, name))])),
  ) as Record<string, string>;
}

function baseManifest(channel: Channel) {
  return {
    channel,
    prerelease: channel === "beta",
    tag: channel === "stable" ? `desktop-v${version}` : `v${version}-insider`,
    title: channel === "stable" ? `Opensteer ${version} (Alpha)` : `Opensteer ${version}`,
    version,
    sourceSha,
    feedURL:
      channel === "stable" ? publicFeedURL : "https://github.com/steerlabs/opensteer#insider",
    launchCheck: "passed" as const,
    privateFeed: false,
  };
}

/** The Mac build's prepared directory, as `prepare` writes it. */
async function macPart(root: string, channel: Channel, notes = notesFor(channel)) {
  const dir = path.join(root, `mac-${channel}`);
  const assets = await writeAssets(dir, assetsFor(channel), (name) => `mac ${name}`);
  const manifest = manifestSchema.parse({ ...baseManifest(channel), notes, assets });
  await writeFile(path.join(dir, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, manifest };
}

const sha512 = (bytes: Buffer | string) => createHash("sha512").update(bytes).digest("base64");

interface FakeWindows {
  installerEntries?: string[];
  appEntries?: string[];
  extraFiles?: readonly string[];
  appUpdate?: Record<string, unknown>;
  packageJson?: Record<string, unknown>;
  publisherEnv?: string;
  filePublisher?: (file: string) => string;
  signatureType?: (file: string) => string;
  refuseSignature?: (file: string) => boolean;
  refuseCloudflaredSignature?: boolean;
  updaterRefusal?: string | null;
}
/**
 * A built Windows release, as `pnpm desktop:build-release:windows` leaves it, with fakes for
 * every Windows tool: 7-Zip, Authenticode and electron-updater checks, and the asar reader.
 */
async function windowsBuild(root: string, channel: Channel, fake: FakeWindows = {}) {
  const build = path.join(root, `build-${channel}`);
  await mkdir(build, { recursive: true });
  const installer = path.join(build, WINDOWS_INSTALLER_NAME);
  const bytes = Buffer.from(`signed ${channel} installer bytes`);
  await writeFile(installer, bytes);
  const feed = path.join(build, windowsFeedName(channel));
  const packageVersion = version + (channel === "beta" ? "-insider" : "");
  const feedBody = {
    version: packageVersion,
    files: [{ url: WINDOWS_INSTALLER_NAME, sha512: sha512(bytes), size: bytes.length }],
    path: WINDOWS_INSTALLER_NAME,
    sha512: sha512(bytes),
    releaseDate: "2026-12-01T00:00:00.000Z",
  };
  await writeFile(feed, stringifyYaml(feedBody));
  const appUpdate = fake.appUpdate ?? {
    provider: "github",
    owner: "steerlabs",
    repo: "opensteer",
    publisherName: [publisher],
    updaterCacheDirName: "opensteer-updater",
  };
  const packageJson = fake.packageJson ?? {
    name: "opensteer",
    productName: "Opensteer",
    version: packageVersion,
    opensteerBuild: { version, sourceRevision: sourceSha },
  };
  const signatures: string[] = [];
  const signatureBatches: string[][] = [];
  const commands: string[][] = [];
  const listing = (archive: string, entries: readonly string[]) =>
    `7-Zip 26.05 (x64)\n\nListing archive: ${archive}\n\n--\nPath = ${archive}\nType = 7z\n\n----------\n` +
    entries.map((entry) => `Path = ${entry}\nSize = 1\n`).join("\n");
  const run: typeof runBounded = async (exe, args, options) => {
    expect(exe).toBe(sevenZip);
    expect(options?.timeoutMs).toBeGreaterThanOrEqual(600_000);
    commands.push([...args]);
    const output = args.find((arg) => arg.startsWith("-o"))?.slice(2);
    if (args[0] === "l")
      return args.at(-1)!.endsWith(".exe")
        ? listing(
            args.at(-1)!,
            fake.installerEntries ?? [
              "$PLUGINSDIR\\app-64.7z",
              "$PLUGINSDIR\\System.dll",
              "$PLUGINSDIR\\nsis7z.dll",
            ],
          )
        : listing(
            args.at(-1)!,
            fake.appEntries ?? [
              "Opensteer.exe",
              "resources\\app.asar",
              "resources\\app-update.yml",
            ],
          );
    if (args[0] === "e") {
      await writeFile(path.join(output!, "app-64.7z"), "app package");
      return "";
    }
    if (args[0] === "x") {
      await mkdir(path.join(output!, "resources", "cloudflared"), { recursive: true });
      await writeFile(path.join(output!, "Opensteer.exe"), "app executable");
      await writeFile(path.join(output!, "resources", "elevate.exe"), "elevate helper");
      await writeFile(
        path.join(output!, "resources", "cloudflared", "cloudflared.exe"),
        "cloudflared binary",
      );
      await writeFile(
        path.join(output!, "resources", "app-update.yml"),
        Object.entries(appUpdate)
          .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
          .join(""),
      );
      await writeFile(path.join(output!, "resources", "app.asar"), "asar");
      for (const relative of fake.extraFiles ?? []) {
        const target = path.join(output!, ...relative.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, `binary:${relative}`);
      }
      return "";
    }
    throw new Error(`Unexpected 7-Zip command ${args.join(" ")}`);
  };
  const cloudflareSubject = 'CN="Cloudflare, Inc.", O="Cloudflare, Inc.", C=US';
  const defaultSubjectFor = (file: string) => {
    const normalized = file.replaceAll("\\", "/");
    if (normalized.endsWith("/resources/cloudflared/cloudflared.exe")) {
      return fake.refuseCloudflaredSignature
        ? 'CN="Untrusted, Inc.", O="Untrusted, Inc.", C=US'
        : cloudflareSubject;
    }
    return publisher;
  };
  const tools: WindowsPreparationTools = {
    platform: "win32",
    env: { OPENSTEER_WINDOWS_PUBLISHER_NAME: fake.publisherEnv ?? publisher },
    sevenZip,
    // Feeds the real `windows-signing.cjs` verifier (`verifyWindowsSignatures` and
    // `verifyWindowsPackageSignatures`) so tests exercise production verification verbatim.
    readSignatures: (files) => {
      signatureBatches.push([...files]);
      return files.map((file) => {
        signatures.push(file);
        if (fake.refuseSignature?.(file)) {
          return {
            path: file,
            status: "NotSigned",
            signatureType: "None",
            subject: null,
            issuer: null,
            timestamped: false,
            ekus: [],
          };
        }
        return {
          path: file,
          status: "Valid",
          signatureType: fake.signatureType?.(file) ?? "Authenticode",
          subject: fake.filePublisher?.(file) ?? defaultSubjectFor(file),
          issuer: "CN=Microsoft ID Verified CS EOC CA 01, O=Microsoft Corporation, C=US",
          timestamped: true,
          ekus: ["1.3.6.1.5.5.7.3.3"],
        };
      });
    },
    // Like electron-updater: null when it would install the file, otherwise why not.
    verifyUpdaterSignature: async (names, file) => {
      signatures.push(`updater:${path.basename(file)}`);
      if (names.length !== 1 || names[0] !== (fake.publisherEnv ?? publisher))
        return `publisherNames: ${names.join()}`;
      return fake.updaterRefusal ?? null;
    },
    readAsarFile: (archive, file) => {
      expect(path.basename(archive)).toBe("app.asar");
      expect(file).toBe("package.json");
      return Buffer.from(JSON.stringify(packageJson));
    },
  };
  return { installer, feed, bytes, run, tools, signatures, signatureBatches, commands, feedBody };
}

async function windowsPart(root: string, channel: Channel, fake: FakeWindows = {}) {
  const built = await windowsBuild(root, channel, fake);
  const out = path.join(root, `windows-${channel}`);
  const part = await prepareWindows(
    {
      channel,
      installer: built.installer,
      feed: built.feed,
      version,
      sourceSha,
      out,
      launchCheckPassed: true,
      releaseDate: "2026-12-02T00:00:00.000Z",
    },
    built.run,
    built.tools,
  );
  return { ...built, out, part };
}

describe("prepare-windows", () => {
  it.each(["beta", "stable"] as const)(
    "freezes the %s installer, checks it and the app it installs, and writes windows.json",
    async (channel) => {
      const root = await scratch();
      const { out, part, bytes, signatures, signatureBatches, commands } = await windowsPart(
        root,
        channel,
      );
      expect((await readdir(out)).sort()).toEqual(
        [...windowsAssetsFor(channel), "windows.json"].sort(),
      );
      expect(await readFile(path.join(out, WINDOWS_INSTALLER_NAME))).toEqual(bytes);
      // Every check ran on the frozen copy and every PE extracted from it (including NSIS's elevate.exe)
      // in one batched Authenticode read.
      expect(signatureBatches).toHaveLength(2);
      expect(signatureBatches[0]).toEqual([path.join(out, WINDOWS_INSTALLER_NAME)]);
      expect(signatureBatches[1]).toEqual([
        expect.stringMatching(/[/\\]app[/\\]Opensteer\.exe$/u),
        expect.stringMatching(/[/\\]app[/\\]resources[/\\]cloudflared[/\\]cloudflared\.exe$/u),
        expect.stringMatching(/[/\\]app[/\\]resources[/\\]elevate\.exe$/u),
      ]);
      expect(signatures).toEqual([
        path.join(out, WINDOWS_INSTALLER_NAME),
        `updater:${WINDOWS_INSTALLER_NAME}`,
        expect.stringMatching(/[/\\]app[/\\]Opensteer\.exe$/u),
        expect.stringMatching(/[/\\]app[/\\]resources[/\\]cloudflared[/\\]cloudflared\.exe$/u),
        expect.stringMatching(/[/\\]app[/\\]resources[/\\]elevate\.exe$/u),
        "updater:Opensteer.exe",
      ]);
      expect(commands.map((args) => args[0])).toEqual(["l", "e", "l", "x"]);
      expect(commands[0]!.at(-1)).toBe(path.join(out, WINDOWS_INSTALLER_NAME));
      expect(commands[1]!.slice(-2)).toEqual([
        path.join(out, WINDOWS_INSTALLER_NAME),
        "$PLUGINSDIR\\app-64.7z",
      ]);
      const feed = parseYaml(await readFile(path.join(out, windowsFeedName(channel)), "utf8"));
      expect(feed).toEqual({
        version: version + (channel === "beta" ? "-insider" : ""),
        files: [{ url: WINDOWS_INSTALLER_NAME, sha512: sha512(bytes), size: bytes.length }],
        path: WINDOWS_INSTALLER_NAME,
        sha512: sha512(bytes),
        releaseDate: "2026-12-02T00:00:00.000Z",
        releaseName: channel === "beta" ? `Opensteer ${version}` : `Opensteer ${version} (Alpha)`,
      });
      expect((await readFile(path.join(out, WINDOWS_BLOCKMAP_NAME))).length).toBeGreaterThan(0);
      expect(part).toEqual({
        platform: "win-x64",
        channel,
        version,
        sourceSha,
        launchCheck: "passed",
        privateFeed: false,
        publisherName: publisher,
        assets: Object.fromEntries(
          await Promise.all(
            windowsAssetsFor(channel).map(async (name) => [
              name,
              await sha256File(path.join(out, name)),
            ]),
          ),
        ),
      });
      expect(
        windowsPartManifestSchema.parse(
          JSON.parse(await readFile(path.join(out, "windows.json"), "utf8")),
        ),
      ).toEqual(part);
    },
  );

  it("checks pinned upstream runtime binaries, enforces single release identity, and allows legacy release-signed allowlisted paths for Stable promotions", async () => {
    const root = await scratch();
    const expectedBySuffix: ReadonlyArray<readonly [string, string]> = [
      [
        "/resources/cloudflared/cloudflared.exe",
        'CN="Cloudflare, Inc.", O="Cloudflare, Inc.", C=US',
      ],
      [
        "/resources/personal-runtime/node/bin/node.exe",
        'CN="OpenJS Foundation", O="OpenJS Foundation", C=US',
      ],
      [
        "/resources/personal-runtime/postgres/bin/postgres.exe",
        'CN="EnterpriseDB Corporation", O="EnterpriseDB Corporation", C=US',
      ],
      [
        "/resources/personal-runtime/codex/bin/codex.exe",
        'CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC", C=US',
      ],
      [
        "/resources/personal-runtime/bin/opencode.exe",
        'CN="Anomaly Innovations, Inc https://anoma.ly/", O="Anomaly Innovations, Inc https://anoma.ly/", C=US',
      ],
    ];
    const extraFiles = [
      "resources/personal-runtime/node/bin/node.exe",
      "resources/personal-runtime/postgres/bin/postgres.exe",
      "resources/personal-runtime/postgres/bin/vcruntime140.dll",
      "resources/personal-runtime/codex/bin/codex.exe",
      "resources/personal-runtime/codex/codex-path/rg.exe",
      "resources/personal-runtime/bin/opencode.exe",
      "resources/personal-runtime/bin/workerd.exe",
    ];
    const filePublisher = (file: string) => {
      const normalized = file.replaceAll("\\", "/");
      const match = expectedBySuffix.find(([suffix]) => normalized.endsWith(suffix));
      return match ? match[1] : publisher;
    };
    const { signatureBatches } = await windowsPart(root, "beta", {
      extraFiles,
      filePublisher,
    });
    expect(signatureBatches).toHaveLength(2);
    expect(signatureBatches[1]).toHaveLength(3 + extraFiles.length);

    // An unpinned file (e.g. vcruntime140.dll or rg.exe) signed by an upstream vendor fails closed.
    const unpinnedRoot = await scratch();
    await expect(
      windowsPart(unpinnedRoot, "beta", {
        extraFiles: ["resources/personal-runtime/postgres/bin/vcruntime140.dll"],
        filePublisher: (file) =>
          file.endsWith("vcruntime140.dll")
            ? 'CN="EnterpriseDB Corporation", O="EnterpriseDB Corporation", C=US'
            : filePublisher(file),
      }),
    ).rejects.toThrow(/not the Windows publisher/u);

    // A pinned upstream file signed by an unrelated third party fails closed.
    const foreignRoot = await scratch();
    await expect(
      windowsPart(foreignRoot, "beta", {
        extraFiles: ["resources/personal-runtime/node/bin/node.exe"],
        filePublisher: (file) =>
          file.endsWith("node.exe")
            ? 'CN="Someone Else", O="Someone Else", C=US'
            : filePublisher(file),
      }),
    ).rejects.toThrow(/OpenJS Foundation/u);

    // Cross-commit Stable promotion: an older Insider that signed an allowlisted path with the
    // Desktop release identity still verifies cleanly under main's launch-tooling.
    const legacyPromotionRoot = await scratch();
    await windowsPart(legacyPromotionRoot, "stable", {
      extraFiles: ["resources/personal-runtime/node/bin/node.exe"],
      filePublisher: (file) => (file.endsWith("node.exe") ? publisher : filePublisher(file)),
    });

    // Two release-signed files with different canonical DNs (even sharing the bare CN) fail closed.
    const mismatchedReleaseRoot = await scratch();
    await expect(
      windowsPart(mismatchedReleaseRoot, "beta", {
        publisherEnv: "Steer Labs Inc.",
        appUpdate: {
          provider: "github",
          owner: "steerlabs",
          repo: "opensteer",
          publisherName: ["Steer Labs Inc."],
          updaterCacheDirName: "opensteer-updater",
        },
        filePublisher: (file) =>
          file.endsWith("elevate.exe")
            ? "CN=Steer Labs Inc., O=Different Org, C=US"
            : filePublisher(file),
      }),
    ).rejects.toThrow(/elevate\.exe was not signed by the Desktop release identity/u);

    // An OS catalog-only signature on any extracted binary fails closed.
    const catalogRoot = await scratch();
    await expect(
      windowsPart(catalogRoot, "beta", {
        signatureType: (file) => (file.endsWith("elevate.exe") ? "Catalog" : "Authenticode"),
      }),
    ).rejects.toThrow(/embedded Authenticode signature \(got Catalog\)/u);
  });

  it("refuses before touching anything off Windows, without evidence or without a publisher", async () => {
    const root = await scratch();
    const built = await windowsBuild(root, "beta");
    const out = path.join(root, "out");
    const input = {
      channel: "beta" as const,
      installer: built.installer,
      feed: built.feed,
      version,
      sourceSha,
      out,
      launchCheckPassed: true,
    };
    await expect(
      prepareWindows(input, built.run, { ...built.tools, platform: "linux" }),
    ).rejects.toThrow(/requires Windows/u);
    await expect(
      prepareWindows({ ...input, launchCheckPassed: false }, built.run, built.tools),
    ).rejects.toThrow(/launch-check-passed/u);
    await expect(prepareWindows(input, built.run, { ...built.tools, env: {} })).rejects.toThrow(
      /Authenticode publisher/u,
    );
    // A publisher named on the command line wins over the environment.
    await expect(
      prepareWindows({ ...input, publisherName: "CN=Someone Else" }, built.run, built.tools),
    ).rejects.toThrow(/not the Windows publisher CN=Someone Else/u);
    const renamed = path.join(root, "opensteer-1.2.3-x64-setup.exe");
    await copyFile(built.installer, renamed);
    await expect(
      prepareWindows({ ...input, installer: renamed }, built.run, built.tools),
    ).rejects.toThrow(/must be Opensteer-win-x64-setup\.exe/u);
    await expect(
      prepareWindows(
        { ...input, installer: "relative/Opensteer-win-x64-setup.exe" },
        built.run,
        built.tools,
      ),
    ).rejects.toThrow();
    await expect(
      prepareWindows({ ...input, feed: path.join(root, "missing.yml") }, built.run, built.tools),
    ).rejects.toThrow(/regular file/u);
    await expect(readdir(out)).rejects.toThrow(/ENOENT/u);
    // Prior release evidence is never overwritten or removed.
    await mkdir(out);
    await writeFile(path.join(out, "evidence"), "kept");
    await expect(prepareWindows(input, built.run, built.tools)).rejects.toThrow(/EEXIST/u);
    expect(await readFile(path.join(out, "evidence"), "utf8")).toBe("kept");
  });

  it("refuses unsigned bytes, a foreign app and an updater that would install elsewhere, leaving nothing", async () => {
    const cases: Array<
      [
        string,
        FakeWindows | ((built: Awaited<ReturnType<typeof windowsBuild>>) => Promise<void>),
        RegExp,
      ]
    > = [
      [
        "unsigned installer",
        { refuseSignature: (file) => path.basename(file) === WINDOWS_INSTALLER_NAME },
        /does not carry a valid Authenticode signature \(NotSigned\)/u,
      ],
      [
        "unsigned app",
        { refuseSignature: (file) => file.endsWith(`${path.sep}Opensteer.exe`) },
        /does not carry a valid Authenticode signature \(NotSigned\)/u,
      ],
      [
        "unsigned NSIS elevate.exe",
        { refuseSignature: (file) => file.endsWith(`${path.sep}elevate.exe`) },
        /does not carry a valid Authenticode signature \(NotSigned\)/u,
      ],
      [
        "untrusted cloudflared.exe",
        { refuseCloudflaredSignature: true },
        /not the Windows publisher CN="Cloudflare, Inc\."/u,
      ],
      ["updater refusal", { updaterRefusal: "publisherNames: wrong" }, /updater would refuse/u],
      [
        "no x64 package",
        { installerEntries: ["$PLUGINSDIR\\app-arm64.7z"] },
        /exactly one x64 app package/u,
      ],
      [
        "two packages",
        { installerEntries: ["$PLUGINSDIR\\app-64.7z", "$PLUGINSDIR\\app-32.7z"] },
        /exactly one x64 app package/u,
      ],
      [
        "escaping app path",
        { appEntries: ["Opensteer.exe", "..\\evil.dll"] },
        /Unsafe archive paths/u,
      ],
      ["absolute app path", { appEntries: ["C:\\Windows\\evil.dll"] }, /Unsafe archive paths/u],
      [
        "wrong publisher in the updater",
        {
          appUpdate: {
            provider: "github",
            owner: "steerlabs",
            repo: "opensteer",
            publisherName: ["CN=Other"],
            updaterCacheDirName: "opensteer-updater",
          },
        },
        /"publisherName"/u,
      ],
      [
        "updater without a publisher",
        {
          appUpdate: {
            provider: "github",
            owner: "steerlabs",
            repo: "opensteer",
            updaterCacheDirName: "opensteer-updater",
          },
        },
        /"publisherName"/u,
      ],
      [
        "another repository",
        {
          appUpdate: {
            provider: "github",
            owner: "steerlabs",
            repo: "fork",
            publisherName: [publisher],
            updaterCacheDirName: "opensteer-updater",
          },
        },
        /"repo"/u,
      ],
      [
        "private host",
        {
          appUpdate: {
            provider: "github",
            owner: "steerlabs",
            repo: "opensteer",
            host: "mirror.example",
            publisherName: [publisher],
            updaterCacheDirName: "opensteer-updater",
          },
        },
        /--allow-private-feed/u,
      ],
      [
        "another app version",
        {
          packageJson: {
            name: "opensteer",
            version: "0.1.219-insider",
            opensteerBuild: { version, sourceRevision: sourceSha },
          },
        },
        /App versions disagree/u,
      ],
      [
        "a Stable package in a Beta",
        {
          packageJson: {
            name: "opensteer",
            version,
            opensteerBuild: { version, sourceRevision: sourceSha },
          },
        },
        /App versions disagree/u,
      ],
      [
        "another source",
        {
          packageJson: {
            name: "opensteer",
            version: `${version}-insider`,
            opensteerBuild: { version, sourceRevision: "b".repeat(40) },
          },
        },
        /Source revision disagrees/u,
      ],
      [
        "another package name",
        {
          packageJson: {
            name: "@opensteer/desktop",
            version: `${version}-insider`,
            opensteerBuild: { version, sourceRevision: sourceSha },
          },
        },
        /"name"/u,
      ],
      [
        "a feed for other bytes",
        async (built) => {
          await writeFile(
            built.feed,
            stringifyYaml({ ...built.feedBody, sha512: sha512("other") }),
          );
        },
        /does not describe this installer/u,
      ],
      [
        "a feed for another size",
        async (built) => {
          await writeFile(
            built.feed,
            stringifyYaml({ ...built.feedBody, files: [{ ...built.feedBody.files[0], size: 1 }] }),
          );
        },
        /does not describe this installer/u,
      ],
      [
        "a feed for another version",
        async (built) => {
          await writeFile(built.feed, stringifyYaml({ ...built.feedBody, version }));
        },
        /"version"/u,
      ],
      [
        "a feed naming another installer",
        async (built) => {
          await writeFile(
            built.feed,
            stringifyYaml({
              ...built.feedBody,
              files: [{ ...built.feedBody.files[0], url: "opensteer-0.1.220-x64-setup.exe" }],
            }),
          );
        },
        /"url"/u,
      ],
    ];
    for (const [name, change, error] of cases) {
      const root = await scratch();
      const built = await windowsBuild(root, "beta", typeof change === "function" ? {} : change);
      if (typeof change === "function") await change(built);
      const out = path.join(root, "out");
      await expect(
        prepareWindows(
          {
            channel: "beta",
            installer: built.installer,
            feed: built.feed,
            version,
            sourceSha,
            out,
            launchCheckPassed: true,
          },
          built.run,
          built.tools,
        ),
        name,
      ).rejects.toThrow(error);
      await expect(readdir(out), name).rejects.toThrow(/ENOENT/u);
    }
  });

  it("marks a private updater host only when allowed, and accepts only the installer's own blockmap", async () => {
    const root = await scratch();
    const built = await windowsBuild(root, "stable", {
      appUpdate: {
        provider: "github",
        owner: "steerlabs",
        repo: "opensteer",
        host: "mirror.example",
        publisherName: [publisher],
        updaterCacheDirName: "opensteer-updater",
      },
    });
    const input = {
      channel: "stable" as const,
      installer: built.installer,
      feed: built.feed,
      version,
      sourceSha,
      launchCheckPassed: true,
      allowPrivateFeed: true,
    };
    const part = await prepareWindows(
      { ...input, out: path.join(root, "private") },
      built.run,
      built.tools,
    );
    expect(part.privateFeed).toBe(true);
    const blockmap = path.join(root, "supplied.blockmap");
    await copyFile(path.join(root, "private", WINDOWS_BLOCKMAP_NAME), blockmap);
    await prepareWindows(
      { ...input, out: path.join(root, "again"), blockmap },
      built.run,
      built.tools,
    );
    await writeFile(blockmap, "another blockmap");
    await expect(
      prepareWindows(
        { ...input, out: path.join(root, "refused"), blockmap },
        built.run,
        built.tools,
      ),
    ).rejects.toThrow(/not the installer's/u);
  });
});

describe("merge", () => {
  it.each(["beta", "stable"] as const)(
    "folds the checked Mac and Windows %s parts into one release naming both platforms",
    async (channel) => {
      const root = await scratch();
      const mac = await macPart(root, channel, notesFor(channel, LEGACY_PLATFORMS, "Known issue."));
      const windows = await windowsPart(root, channel);
      const out = path.join(root, "prepared");
      const manifest = await mergePreparedReleases({
        macDir: mac.dir,
        windowsDir: windows.out,
        out,
      });
      const names = assetsFor(channel, COMBINED_PLATFORMS);
      expect((await readdir(out)).sort()).toEqual([...names, "release.json"].sort());
      expect(manifest.platforms).toEqual(["mac-arm64", "win-x64"]);
      expect(manifest.notes).toBe(`${notesFor(channel, COMBINED_PLATFORMS)}\n\nKnown issue.`);
      const { platforms: _platforms, notes: _notes, assets: _assets, ...identity } = manifest;
      const { notes: _macNotes, assets: _macAssets, ...macIdentity } = mac.manifest;
      expect(identity).toEqual(macIdentity);
      for (const name of names.filter((name) => name !== "SHA256SUMS"))
        expect(manifest.assets[name]).toBe(mac.manifest.assets[name] ?? windows.part.assets[name]);
      expect(
        manifestSchema.parse(JSON.parse(await readFile(path.join(out, "release.json"), "utf8"))),
      ).toEqual(manifest);
      await verifyAssets(out, manifest);
      const sums = (await readFile(path.join(out, "SHA256SUMS"), "utf8")).trimEnd().split("\n");
      expect(sums.map((row) => row.split("  ")[1])).toEqual(
        names.filter((name) => name !== "SHA256SUMS"),
      );
    },
  );

  it("refuses parts that are not exactly what their manifests record, and never reuses a directory", async () => {
    const refusals: ReadonlyArray<
      readonly [string, (parts: { mac: string; windows: string }) => Promise<void>, RegExp]
    > = [
      [
        "Mac part already combined",
        async ({ mac }) => {
          const manifest = JSON.parse(await readFile(path.join(mac, "release.json"), "utf8"));
          await writeFile(
            path.join(mac, "release.json"),
            JSON.stringify({ ...manifest, platforms: ["mac-arm64", "win-x64"] }),
          );
        },
        /Manifest assets disagree/u,
      ],
      [
        "Mac part without launch evidence",
        async ({ mac }) => {
          const { launchCheck: _launchCheck, ...manifest } = JSON.parse(
            await readFile(path.join(mac, "release.json"), "utf8"),
          );
          await writeFile(path.join(mac, "release.json"), JSON.stringify(manifest));
        },
        /launch-check evidence/u,
      ],
      [
        "extra Mac file",
        async ({ mac }) => writeFile(path.join(mac, "extra"), "x"),
        /Unexpected or missing/u,
      ],
      [
        "missing Mac file",
        async ({ mac }) => rm(path.join(mac, "insider-mac.yml")),
        /Unexpected or missing/u,
      ],
      [
        "Mac symlink",
        async ({ mac }) => {
          await rm(path.join(mac, "insider-mac.yml"));
          await symlink(path.join(mac, "SHA256SUMS"), path.join(mac, "insider-mac.yml"));
        },
        /Unexpected or missing/u,
      ],
      [
        "changed Mac asset",
        async ({ mac }) => writeFile(path.join(mac, "Opensteer-mac-arm64.zip"), "tampered"),
        /Asset differs/u,
      ],
      [
        "changed Windows installer",
        async ({ windows }) => writeFile(path.join(windows, WINDOWS_INSTALLER_NAME), "tampered"),
        /Windows asset differs/u,
      ],
      [
        "extra Windows file",
        async ({ windows }) => writeFile(path.join(windows, "release.json"), "{}"),
        /Unexpected or missing/u,
      ],
      [
        "missing Windows blockmap",
        async ({ windows }) => rm(path.join(windows, WINDOWS_BLOCKMAP_NAME)),
        /Unexpected or missing/u,
      ],
      ...(["version", "sourceSha", "privateFeed"] as const).map(
        (key) =>
          [
            `Windows ${key}`,
            async ({ windows }: { windows: string }) => {
              const part = JSON.parse(await readFile(path.join(windows, "windows.json"), "utf8"));
              part[key] = { version: "0.1.221", sourceSha: "b".repeat(40), privateFeed: true }[key];
              await writeFile(path.join(windows, "windows.json"), JSON.stringify(part));
            },
            /disagree on channel\/version\/source\/feed/u,
          ] as const,
      ),
      [
        "Windows part of another channel",
        async ({ windows }) => {
          const part = JSON.parse(await readFile(path.join(windows, "windows.json"), "utf8"));
          await writeFile(
            path.join(windows, "windows.json"),
            JSON.stringify({ ...part, channel: "stable" }),
          );
        },
        /Windows assets disagree|Unexpected or missing/u,
      ],
      [
        "Windows part without launch evidence",
        async ({ windows }) => {
          const { launchCheck: _launchCheck, ...part } = JSON.parse(
            await readFile(path.join(windows, "windows.json"), "utf8"),
          );
          await writeFile(path.join(windows, "windows.json"), JSON.stringify(part));
        },
        /"launchCheck"/u,
      ],
      [
        "Windows feed for other bytes",
        async ({ windows }) => {
          const feed = path.join(windows, "insider.yml");
          const body = parseYaml(await readFile(feed, "utf8"));
          await writeFile(feed, stringifyYaml({ ...body, sha512: sha512("other") }));
          const part = JSON.parse(await readFile(path.join(windows, "windows.json"), "utf8"));
          part.assets["insider.yml"] = await sha256File(feed);
          await writeFile(path.join(windows, "windows.json"), JSON.stringify(part));
        },
        /does not describe its installer/u,
      ],
      [
        "Mac notes rewritten",
        async ({ mac }) => {
          const manifest = JSON.parse(await readFile(path.join(mac, "release.json"), "utf8"));
          await writeFile(
            path.join(mac, "release.json"),
            JSON.stringify({ ...manifest, notes: "Other notes" }),
          );
        },
        /not the Mac release notes/u,
      ],
    ];
    for (const [name, change, error] of refusals) {
      const root = await scratch();
      const mac = await macPart(root, "beta");
      const windows = await windowsPart(root, "beta");
      await change({ mac: mac.dir, windows: windows.out });
      const out = path.join(root, "prepared");
      await expect(
        mergePreparedReleases({ macDir: mac.dir, windowsDir: windows.out, out }),
        name,
      ).rejects.toThrow(error);
      await expect(readdir(out), name).rejects.toThrow(/ENOENT/u);
    }
    const root = await scratch();
    const mac = await macPart(root, "beta");
    const windows = await windowsPart(root, "beta");
    const stable = await windowsPart(root, "stable");
    await expect(
      mergePreparedReleases({ macDir: mac.dir, windowsDir: stable.out, out: path.join(root, "x") }),
    ).rejects.toThrow(/disagree on channel/u);
    const out = path.join(root, "prepared");
    await mkdir(out);
    await writeFile(path.join(out, "evidence"), "kept");
    await expect(
      mergePreparedReleases({ macDir: mac.dir, windowsDir: windows.out, out }),
    ).rejects.toThrow(/EEXIST/u);
    expect(await readdir(out)).toEqual(["evidence"]);
  });

  it("drafts the merged directory with every asset of both platforms", async () => {
    const root = await scratch();
    const mac = await macPart(root, "beta");
    const windows = await windowsPart(root, "beta");
    const out = path.join(root, "prepared");
    const manifest = await mergePreparedReleases({ macDir: mac.dir, windowsDir: windows.out, out });
    const uploads: string[] = [];
    await draft(out, "steerlabs/opensteer", async (exe, args, options) => {
      expect(exe).toBe("gh");
      if (args[1] === "graphql") return "";
      expect(args.slice(0, 3)).toEqual(["release", "create", manifest.tag]);
      expect(options?.timeoutMs).toBe(900_000);
      uploads.push(...args.filter((arg) => arg.startsWith(`${out}${path.sep}`)));
      return "";
    });
    expect(uploads.map((file) => path.basename(file)).sort()).toEqual(
      [...assetsFor("beta", COMBINED_PLATFORMS), "release.json"].sort(),
    );

    // Preview drafts write to preview-<tag>-<run>-<attempt> and remain unpublishable via publish().
    const previewArgs: string[][] = [];
    await draft(
      out,
      "steerlabs/opensteer",
      async (exe, args) => {
        expect(exe).toBe("gh");
        if (args[1] === "graphql") return "";
        previewArgs.push([...args]);
        return "";
      },
      undefined,
      { preview: "98765-1" },
    );
    expect(previewArgs).toHaveLength(1);
    expect(previewArgs[0]!.slice(0, 3)).toEqual([
      "release",
      "create",
      `preview-${manifest.tag}-98765-1`,
    ]);
    expect(previewArgs[0]).toContain("--draft");
    expect(previewArgs[0]).toContain("--prerelease");
    expect(previewArgs[0]).toContain("--latest=false");
    let publishRunnerCalled = false;
    await expect(
      publish("steerlabs/opensteer", `preview-${manifest.tag}-98765-1`, async () => {
        publishRunnerCalled = true;
        return "";
      }),
    ).rejects.toThrow(/Invalid string/u);
    expect(publishRunnerCalled).toBe(false);
  });
});

describe("add-home", () => {
  const digest = (character: string) => `sha256:${character.repeat(64)}`;
  const image = (name: string, character: string) =>
    `ghcr.io/steerlabs/opensteer-home-${name}:${version}@${digest(character)}`;
  const images = {
    host: image("host", "a"),
    gateway: image("gateway", "b"),
    "channel-runtime": image("channel-runtime", "c"),
  };
  async function homePart(root: string, change: Record<string, unknown> = {}) {
    const dir = await mkdtemp(path.join(root, "home-"));
    await writeFile(path.join(dir, "opensteer-home.sh"), "#!/usr/bin/env bash\n");
    const installerSha256 = await sha256File(path.join(dir, "opensteer-home.sh"));
    await writeFile(
      path.join(dir, "home.json"),
      JSON.stringify({ version, sourceSha, images, installerSha256, ...change }),
    );
    return dir;
  }

  it("names the Home's images and carries its installer beside the unchanged apps", async () => {
    const root = await scratch();
    const mac = await macPart(root, "beta");
    const windows = await windowsPart(root, "beta");
    const dir = path.join(root, "apps");
    const apps = await mergePreparedReleases({
      macDir: mac.dir,
      windowsDir: windows.out,
      out: dir,
    });
    const out = path.join(root, "prepared");
    const restore = { database: "0269_a_step", postgres: `postgres:18-alpine@${digest("e")}` };
    const manifest = await addHome({ dir, homeDir: await homePart(root, { restore }), out });
    expect(manifest).toEqual({ ...apps, home: { images, restore }, assets: manifest.assets });
    expect(Object.keys(manifest.assets)).toEqual(assetsFor("beta", COMBINED_PLATFORMS, true));
    for (const name of assetsFor("beta", COMBINED_PLATFORMS))
      if (name !== "SHA256SUMS") expect(manifest.assets[name]).toBe(apps.assets[name]);
    expect((await readdir(out)).sort()).toEqual(releaseFiles(manifest).sort());
    expect(
      manifestSchema.parse(JSON.parse(await readFile(path.join(out, "release.json"), "utf8"))),
    ).toEqual(manifest);

    const uploads: string[] = [];
    await draft(out, "steerlabs/opensteer", async (_exe, args) => {
      uploads.push(...args.filter((arg) => arg.startsWith(`${out}${path.sep}`)));
      return "";
    });
    expect(uploads.map((file) => path.basename(file)).sort()).toEqual(
      releaseFiles(manifest).sort(),
    );
    await expect(
      addHome({ dir: out, homeDir: await homePart(root), out: path.join(root, "x") }),
    ).rejects.toThrow(/already names its Home/u);
  });

  it("refuses a Home of another source, other names and a changed installer, leaving nothing", async () => {
    const root = await scratch();
    const { dir } = await macPart(root, "beta");
    const out = path.join(root, "prepared");
    for (const [change, refusal] of [
      [{ sourceSha: "f".repeat(40) }, /disagree on version\/source/u],
      [{ version: "9.9.9" }, /disagree on version\/source/u],
      [{ installerSha256: "0".repeat(64) }, /Asset differs: opensteer-home\.sh/u],
      [{ images: { ...images, host: image("gateway", "a") } }, /Home images disagree/u],
      [{ images: { ...images, host: image("host", "b") } }, /Home images disagree/u],
      [
        { images: { ...images, host: images.host.replace(version, "9.9.9") } },
        /Home images disagree/u,
      ],
      [{ images: { ...images, host: images.host.split("@")[0] } }, /host/u],
      [{ images: { ...images, host: images.host.replace("ghcr.io", "example.com") } }, /host/u],
      [{ images: { ...images, runner: image("runner", "d") } }, /runner/u],
      [{ restore: { database: "0269_a_step", postgres: "postgres:18-alpine" } }, /postgres/u],
    ] as const) {
      await expect(addHome({ dir, homeDir: await homePart(root, change), out })).rejects.toThrow(
        refusal,
      );
      expect(await readdir(root)).not.toContain("prepared");
    }
    const homeDir = await homePart(root);
    await writeFile(path.join(homeDir, "extra"), "");
    await expect(addHome({ dir, homeDir, out })).rejects.toThrow(/Unexpected or missing/u);
  });

  it("refuses a manifest whose Home and files disagree", async () => {
    const root = await scratch();
    const { dir } = await macPart(root, "beta");
    const apps = JSON.parse(await readFile(path.join(dir, "release.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(manifestSchema.safeParse(apps).success).toBe(true);
    expect(manifestSchema.safeParse({ ...apps, home: { images } }).success).toBe(false);
  });
});

describe("the Windows release job's Agent Phone check", () => {
  it("refuses a receipt other than the one the Agent Phone job produced", async () => {
    const root = await scratch();
    const receipt = path.join(root, "agent-phone-release.json");
    await writeFile(receipt, "{}\n");
    const cli = (digest: string | undefined) =>
      spawnSync(
        process.execPath,
        [path.resolve("scripts/release-agent-phone.cjs"), root, receipt],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            OPENSTEER_AGENT_PHONE_RELEASE_RECEIPT_SHA256: digest,
            OPENSTEER_SOURCE_REVISION: sourceSha,
            OPENSTEER_RELEASE_VERSION: version,
          },
        },
      );
    const changed = cli("0".repeat(64));
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toMatch(/changed from the trusted digest/u);
    expect(cli(undefined).status).not.toBe(0);
  });

  it("runs apksigner's jar on Java, which Windows starts without a shell", () => {
    const { apksignerInvocation } = require("../scripts/release-agent-phone.cjs") as {
      apksignerInvocation?: (
        buildTools: string,
        args: readonly string[],
        platform?: NodeJS.Platform,
        environment?: Record<string, string>,
      ) => { command: string; args: readonly string[] };
    };
    expect(typeof apksignerInvocation).toBe("function");
    const tools = "C:\\Android\\build-tools\\36.0.0";
    expect(
      apksignerInvocation!(tools, ["verify", "app.apk"], "win32", { JAVA_HOME: "C:\\jdk" }),
    ).toEqual({
      command: "C:\\jdk\\bin\\java.exe",
      args: ["-jar", "C:\\Android\\build-tools\\36.0.0\\lib\\apksigner.jar", "verify", "app.apk"],
    });
  });
});
