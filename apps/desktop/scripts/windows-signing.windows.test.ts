import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
});
