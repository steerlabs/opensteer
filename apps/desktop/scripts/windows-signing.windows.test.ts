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
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { force: true, maxRetries: 10, recursive: true, retryDelay: 100 })),
  );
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
  }, 120_000);

  it("verifies embedded Authenticode signatures directly via WinVerifyTrust and rejects stripped, tampered, and catalog-only files", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "opensteer-win-embedded-"));
    roots.push(scratch);
    const pollutedEnv = {
      ...process.env,
      PSModulePath: "C:\\NotWindowsPowerShell\\Modules",
    };

    const raw = await readFile(process.execPath);

    // Parse the PE Certificate Table (IMAGE_DIRECTORY_ENTRY_SECURITY) so we can construct
    // stripped and PKCS#7-tampered copies of a real signed PE without downloading anything.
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

    // Every read goes through WinVerifyTrust(WTD_CHOICE_FILE) directly, verifying the
    // embedded, timestamped Authenticode signature without relying on Windows catalogs.
    const [nodeSig] = signing.readAuthenticodeSignatures([process.execPath], pollutedEnv);
    expect(nodeSig?.status).toBe("Valid");
    expect(nodeSig?.hresult).toBe("0x00000000");
    expect(nodeSig?.signatureType).toBe("Authenticode");
    expect(nodeSig?.timestamped).toBe(true);
    expect(nodeSig?.timestampError).toBe("0x00000000");
    expect(nodeSig?.ekus).toContain("1.3.6.1.5.5.7.3.3");

    // Stripping the PE Certificate Table removes the embedded signature (while keeping the PE
    // Authenticode hash identical) and must fail closed.
    const strippedCopy = path.join(scratch, "node_stripped.exe");
    const stripped = Buffer.from(raw.subarray(0, certOffset));
    stripped.writeUInt32LE(0, optOffset + 64);
    stripped.writeUInt32LE(0, secDirOffset);
    stripped.writeUInt32LE(0, secDirOffset + 4);
    await writeFile(strippedCopy, stripped);
    const [strippedSig] = signing.readAuthenticodeSignatures([strippedCopy], pollutedEnv);
    expect(strippedSig?.signatureType).not.toBe("Authenticode");
    expect(() =>
      signing.verifyWindowsSignatures([strippedCopy], {
        env: pollutedEnv,
        expectedPublisher: nodeSig!.subject!,
      }),
    ).toThrow(/does not carry a valid Authenticode signature|embedded Authenticode signature/u);

    // Corrupting the embedded PKCS#7 blob preserves the PE body hash, yet
    // WinVerifyTrust(WTD_CHOICE_FILE) must reject it.
    const tamperedCopy = path.join(scratch, "node_tampered_sig.exe");
    const tampered = Buffer.from(raw);
    const winCertLength = tampered.readUInt32LE(certOffset);
    expect(winCertLength).toBeGreaterThan(24);
    expect(certOffset + winCertLength).toBeLessThanOrEqual(tampered.length);
    const flipIndex = certOffset + winCertLength - 16;
    tampered.writeUInt8(tampered.readUInt8(flipIndex) ^ 0xff, flipIndex);
    await writeFile(tamperedCopy, tampered);
    const [tamperedResult] = signing.readAuthenticodeSignatures([tamperedCopy], pollutedEnv);
    expect(tamperedResult?.status).not.toBe("Valid");
    expect(tamperedResult?.hresult).toMatch(/^0x[0-9A-F]{8}$/u);
    expect(tamperedResult?.hresult).not.toBe("0x00000000");
    expect(() =>
      signing.verifyWindowsSignatures([tamperedCopy], {
        env: pollutedEnv,
        expectedPublisher: nodeSig!.subject!,
      }),
    ).toThrow(/WinVerifyTrust 0x[0-9A-F]{8}/u);

    // A catalog-only Windows PowerShell system module (no embedded signature) must still fail closed.
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const catalogScript = path.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "Modules",
      "Microsoft.PowerShell.Utility",
      "Microsoft.PowerShell.Utility.psm1",
    );
    const [catalogScriptSig] = signing.readAuthenticodeSignatures([catalogScript], pollutedEnv);
    expect(catalogScriptSig?.signatureType).not.toBe("Authenticode");
    expect(() =>
      signing.verifyWindowsSignatures([catalogScript], {
        env: pollutedEnv,
        expectedPublisher: catalogScriptSig?.subject ?? "Microsoft Windows",
      }),
    ).toThrow(/does not carry a valid Authenticode signature|embedded Authenticode signature/u);
  }, 120_000);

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
  }, 120_000);
});
