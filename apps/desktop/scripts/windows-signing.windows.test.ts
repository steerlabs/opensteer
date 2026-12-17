import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtProcessSupervisor } from "../../../scripts/process-supervisor-path.js";

const require = createRequire(import.meta.url);
const signing = require("./windows-signing.cjs") as typeof import("./windows-signing.cjs");
const desktopRequire = createRequire(new URL("../package.json", import.meta.url));
const { verifySignature } = desktopRequire(
  "electron-updater/out/windowsExecutableCodeSignatureVerifier.js",
) as {
  readonly verifySignature: (
    publisherNames: string[],
    file: string,
    logger: Record<"info" | "warn" | "error" | "debug", (message: unknown) => void>,
  ) => Promise<string | null>;
};

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("Windows Authenticode verification (real PowerShell 5.1)", () => {
  it("reads and verifies a real signed Windows PE even under a polluted pwsh PSModulePath", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "opensteer-win-sign-"));
    roots.push(scratch);
    const unsignedExe = builtProcessSupervisor(repositoryRoot);
    const malformedExe = path.join(scratch, "malformed.exe");
    await writeFile(malformedExe, Buffer.from("MZ\x90\x00not a valid PE executable"));

    const pollutedEnv = {
      ...process.env,
      PSModulePath: "C:\\NotWindowsPowerShell\\Modules",
    };

    // Single-file read exercises PowerShell 5.1's one-element array JSON serialization.
    const single = signing.readAuthenticodeSignatures([process.execPath], pollutedEnv);
    expect(single).toHaveLength(1);
    const nodeSig = single[0]!;
    expect(nodeSig.path).toBe(process.execPath);
    expect(nodeSig.status).toBe("Valid");
    expect(nodeSig.signatureType).toBe("Authenticode");
    expect(nodeSig.timestamped).toBe(true);
    expect(nodeSig.ekus).toContain("1.3.6.1.5.5.7.3.3");
    expect(typeof nodeSig.subject).toBe("string");
    expect(typeof nodeSig.issuer).toBe("string");

    // Verify our pinned OpenJS Foundation publisher DN matches real node.exe on Windows 5.1.
    const pinnedNodePublishers = signing.personalRuntimeUpstreamPublishers("node/bin/node.exe");
    expect(pinnedNodePublishers).toEqual(['CN="OpenJS Foundation", O="OpenJS Foundation", C=US']);
    expect(
      signing.verifyWindowsSignatures([process.execPath], {
        env: pollutedEnv,
        expectedPublisher: pinnedNodePublishers!,
      }),
    ).toHaveLength(1);

    // Prove PowerShell 5.1's exact SignatureType enum spellings (`Authenticode` vs `Catalog`) and
    // verify that catalog-only signatures fail closed even when the certificate matches.
    const enumRun = spawnSync(
      signing.windowsPowerShellPath(pollutedEnv),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-Command",
        "[Enum]::GetNames([System.Management.Automation.SignatureType]) -join ','",
      ],
      {
        encoding: "utf8",
        env: signing.windowsPowerShellEnvironment(pollutedEnv),
        windowsHide: true,
      },
    );
    expect(enumRun.status).toBe(0);
    expect(enumRun.stdout.trim().split(",")).toEqual(
      expect.arrayContaining(["None", "Authenticode", "Catalog"]),
    );
    expect(() =>
      signing.authenticodeSignerIdentity(
        { ...nodeSig, signatureType: "Catalog" },
        process.execPath,
      ),
    ).toThrow(/embedded Authenticode signature \(got Catalog\)/u);

    // A Windows inbox binary without an embedded Authenticode signature (`cmd.exe` reports
    // `Catalog` on SHA-1 cataloged builds and `NotSigned` on Server 2025's SHA-256-only catalogs)
    // must always fail closed.
    const systemCmd = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    const [cmdSig] = signing.readAuthenticodeSignatures([systemCmd], pollutedEnv);
    expect(cmdSig?.signatureType).not.toBe("Authenticode");
    expect(() =>
      signing.verifyWindowsSignatures([systemCmd], {
        env: pollutedEnv,
        expectedPublisher: cmdSig?.subject ?? "Microsoft Windows",
      }),
    ).toThrow(/does not carry a valid Authenticode signature|embedded Authenticode signature/u);

    const parsed = signing.parseDistinguishedName(nodeSig.subject!);
    const cn = parsed.get("CN");
    expect(cn).toBeTruthy();

    // Full DN and bare CN both pass; a wrong publisher fails closed.
    const [byDn] = signing.verifyWindowsSignatures([process.execPath], {
      env: pollutedEnv,
      expectedPublisher: nodeSig.subject!,
    });
    const [byCn] = signing.verifyWindowsSignatures([process.execPath], {
      env: pollutedEnv,
      expectedPublisher: cn!,
    });
    expect(byDn).toBe(byCn);
    expect(() =>
      signing.verifyWindowsSignatures([process.execPath], {
        env: pollutedEnv,
        expectedPublisher: "Wrong Publisher, Inc.",
      }),
    ).toThrow(/not the Windows publisher Wrong Publisher, Inc\./u);

    // Multi-file read preserves order and fails closed on both unsigned and malformed PEs.
    const multi = signing.readAuthenticodeSignatures(
      [process.execPath, unsignedExe, malformedExe],
      pollutedEnv,
    );
    expect(multi.map((entry) => entry.status)).toEqual(["Valid", "NotSigned", "UnknownError"]);
    expect(() =>
      signing.verifyWindowsSignatures([process.execPath, unsignedExe], {
        env: pollutedEnv,
        expectedPublisher: nodeSig.subject!,
      }),
    ).toThrow(/does not carry a valid Authenticode signature \(NotSigned\)/u);
    expect(() =>
      signing.verifyWindowsSignatures([malformedExe], {
        env: pollutedEnv,
        expectedPublisher: nodeSig.subject!,
      }),
    ).toThrow(/does not carry a valid Authenticode signature \(UnknownError\)/u);

    // electron-updater's verifier accepts the matching full DN and rejects a different publisher.
    const quiet = () => {};
    const logger = { info: quiet, warn: quiet, error: quiet, debug: quiet };
    expect(await verifySignature([nodeSig.subject!], process.execPath, logger)).toBeNull();
    expect(await verifySignature(["Wrong Publisher, Inc."], process.execPath, logger)).toBeTruthy();
  });

  it("verifies embedded Authenticode signatures even when Windows catalogs shadow them", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "opensteer-win-catalog-"));
    roots.push(scratch);
    const pollutedEnv = {
      ...process.env,
      PSModulePath: "C:\\NotWindowsPowerShell\\Modules",
    };

    const electronExe = desktopRequire("electron") as string;
    const d3dcompiler = path.join(path.dirname(electronExe), "d3dcompiler_47.dll");
    const raw = await readFile(d3dcompiler);

    // Parse the PE Certificate Table (IMAGE_DIRECTORY_ENTRY_SECURITY) so we can construct
    // catalog-only and signature-tampered copies with the exact same PE Authenticode hash.
    expect(raw.subarray(0, 2).toString("ascii")).toBe("MZ");
    const peOffset = raw.readUInt32LE(0x3c);
    expect(raw.subarray(peOffset, peOffset + 4).toString("ascii")).toBe("PE\0\0");
    const optOffset = peOffset + 24;
    const magic = raw.readUInt16LE(optOffset);
    expect(magic === 0x10b || magic === 0x20b).toBe(true);
    const secDirOffset = optOffset + (magic === 0x20b ? 112 : 96) + 4 * 8;
    const certOffset = raw.readUInt32LE(secDirOffset);
    const certSize = raw.readUInt32LE(secDirOffset + 4);
    expect(certOffset).toBeGreaterThan(0);
    expect(certSize).toBeGreaterThan(32);

    // Confirm raw Get-AuthenticodeSignature sees this DLL as Catalog-signed on windows-2025,
    // proving the embedded-signature fallback is exercised here.
    const rawPs = spawnSync(
      signing.windowsPowerShellPath(pollutedEnv),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-Command",
        "(Get-AuthenticodeSignature -LiteralPath $env:TEST_TARGET).SignatureType.ToString()",
      ],
      {
        encoding: "utf8",
        env: { ...signing.windowsPowerShellEnvironment(pollutedEnv), TEST_TARGET: d3dcompiler },
        windowsHide: true,
      },
    );
    expect(rawPs.status).toBe(0);
    expect(rawPs.stdout.trim()).toBe("Catalog");

    // Our verifier pierces the catalog shadow via WinVerifyTrust(WTD_CHOICE_FILE) and reads
    // the real embedded, timestamped Authenticode signature.
    const [d3dSig] = signing.readAuthenticodeSignatures([d3dcompiler], pollutedEnv);
    expect(d3dSig?.status).toBe("Valid");
    expect(d3dSig?.signatureType).toBe("Authenticode");
    expect(d3dSig?.timestamped).toBe(true);
    expect(d3dSig?.ekus).toContain("1.3.6.1.5.5.7.3.3");
    expect(signing.parseDistinguishedName(d3dSig?.subject ?? "").get("O")).toBe(
      "Microsoft Corporation",
    );
    expect(
      signing.verifyWindowsSignatures([d3dcompiler], {
        env: pollutedEnv,
        expectedPublisher: d3dSig!.subject!,
      }),
    ).toHaveLength(1);
    expect(() =>
      signing.verifyWindowsSignatures([d3dcompiler], {
        env: pollutedEnv,
        expectedPublisher:
          'CN="TrendUp AI, Inc.", O="TrendUp AI, Inc.", L=Irvine, S=California, C=US',
      }),
    ).toThrow(/not the Windows publisher/u);

    // Stripping the PE Certificate Table preserves the Authenticode hash (so Windows still
    // matches it in CatRoot as `Catalog`), yet must fail closed with no embedded signature.
    const catalogOnly = path.join(scratch, "d3dcompiler_catalog_only.dll");
    const stripped = Buffer.from(raw.subarray(0, certOffset));
    stripped.writeUInt32LE(0, optOffset + 64);
    stripped.writeUInt32LE(0, secDirOffset);
    stripped.writeUInt32LE(0, secDirOffset + 4);
    await writeFile(catalogOnly, stripped);
    const [strippedSig] = signing.readAuthenticodeSignatures([catalogOnly], pollutedEnv);
    expect(strippedSig?.signatureType).toBe("Catalog");
    expect(() =>
      signing.verifyWindowsSignatures([catalogOnly], {
        env: pollutedEnv,
        expectedPublisher: d3dSig!.subject!,
      }),
    ).toThrow(/embedded Authenticode signature \(got Catalog\)/u);

    // Corrupting the embedded PKCS#7 blob also preserves the PE body hash (so CatRoot still
    // reports Valid/Catalog), yet WinVerifyTrust(WTD_CHOICE_FILE) must reject it.
    const tamperedSig = path.join(scratch, "d3dcompiler_tampered_sig.dll");
    const tampered = Buffer.from(raw);
    const winCertLength = tampered.readUInt32LE(certOffset);
    expect(winCertLength).toBeGreaterThan(24);
    expect(certOffset + winCertLength).toBeLessThanOrEqual(tampered.length);
    const flipIndex = certOffset + winCertLength - 16;
    tampered.writeUInt8(tampered.readUInt8(flipIndex) ^ 0xff, flipIndex);
    await writeFile(tamperedSig, tampered);
    expect(() =>
      signing.verifyWindowsSignatures([tamperedSig], {
        env: pollutedEnv,
        expectedPublisher: d3dSig!.subject!,
      }),
    ).toThrow(/does not carry a valid Authenticode signature|embedded Authenticode signature/u);
  });

  it("verifies the release workflow's TrustedSigning SHA-256 tree check on real PowerShell 5.1", async () => {
    const workflow = (
      await readFile(path.join(repositoryRoot, ".github", "workflows", "release.yml"), "utf8")
    ).replace(/\r\n/gu, "\n");
    const start = workflow.indexOf("          $queue = New-Object");
    const endMarker = '            throw "TrustedSigning 0.5.8 content digest mismatch:';
    const endLine = workflow.indexOf(endMarker, start);
    expect(start).toBeGreaterThan(0);
    expect(endLine).toBeGreaterThan(start);
    const closingBrace = workflow.indexOf("\n          }", endLine);
    expect(closingBrace).toBeGreaterThan(endLine);
    const verifyBlock = workflow
      .slice(start, closingBrace + "\n          }".length)
      .split("\n")
      .map((line) => line.replace(/^ {10}/u, ""))
      .join("\n");

    const scratch = await mkdtemp(path.join(tmpdir(), "opensteer-ts-tree-"));
    roots.push(scratch);
    const moduleDir = path.join(scratch, "TrustedSigning", "0.5.8");
    const fixtures: Record<string, string> = {
      "catalog.cat": "signed-catalog-bytes\n",
      "TrustedSigning.psm1": "function Invoke-Example {}\r\n",
      "FileFormat/FileFormat.psd1": "@{ RootModule = 'FileFormat.psm1' }\r\n",
      "Metadata/Metadata.psm1": "function ConvertTo-Example {}\r\n",
    };
    for (const [rel, content] of Object.entries(fixtures)) {
      const target = path.join(moduleDir, ...rel.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    const psgetInfo = path.join(moduleDir, "PSGetModuleInfo.xml");
    await writeFile(psgetInfo, "<Objs/>", "utf8");
    const hideInfo = spawnSync("attrib", ["+h", psgetInfo], { windowsHide: true });
    expect(hideInfo.status).toBe(0);

    const manifest =
      Object.entries(fixtures)
        .map(
          ([rel, content]) =>
            `${rel.toLowerCase()}=${createHash("sha256").update(content, "utf8").digest("hex")}`,
        )
        .sort()
        .join("\n") + "\n";
    const expectedTreeHash = createHash("sha256").update(manifest, "utf8").digest("hex");

    const scriptFile = path.join(scratch, "verify-tree.ps1");
    await writeFile(
      scriptFile,
      [
        "$ErrorActionPreference = 'Stop'",
        "$module = @{ ModuleBase = $env:TEST_MODULE_BASE }",
        "$expectedTreeHash = $env:TEST_EXPECTED_TREE_HASH",
        verifyBlock,
      ].join("\r\n"),
      "utf8",
    );

    const runCheck = () =>
      spawnSync(
        signing.windowsPowerShellPath(),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptFile,
        ],
        {
          encoding: "utf8",
          env: {
            ...signing.windowsPowerShellEnvironment(),
            TEST_MODULE_BASE: moduleDir,
            TEST_EXPECTED_TREE_HASH: expectedTreeHash,
          },
          windowsHide: true,
        },
      );

    const valid = runCheck();
    expect({ status: valid.status, stdout: valid.stdout, stderr: valid.stderr }).toEqual({
      status: 0,
      stdout: "",
      stderr: "",
    });

    // Tampered optional nuspec fails closed.
    const nuspec = path.join(moduleDir, "TrustedSigning.nuspec");
    await writeFile(nuspec, "<package>tampered</package>", "utf8");
    const badNuspec = runCheck();
    expect(badNuspec.status).not.toBe(0);
    expect(`${badNuspec.stdout}\n${badNuspec.stderr}`).toContain(
      "TrustedSigning.nuspec digest mismatch",
    );
    await rm(nuspec);

    // Unexpected hidden file fails closed.
    const hiddenExtra = path.join(moduleDir, "Metadata", ".extra.psm1");
    await writeFile(hiddenExtra, "evil", "utf8");
    expect(spawnSync("attrib", ["+h", hiddenExtra], { windowsHide: true }).status).toBe(0);
    const withHidden = runCheck();
    expect(withHidden.status).not.toBe(0);
    expect(`${withHidden.stdout}\n${withHidden.stderr}`).toContain(
      "TrustedSigning 0.5.8 content digest mismatch",
    );
    await rm(hiddenExtra);

    // Modified module file fails closed.
    await writeFile(path.join(moduleDir, "TrustedSigning.psm1"), "tampered\r\n", "utf8");
    const modified = runCheck();
    expect(modified.status).not.toBe(0);
    expect(`${modified.stdout}\n${modified.stderr}`).toContain(
      "TrustedSigning 0.5.8 content digest mismatch",
    );
  });
});
