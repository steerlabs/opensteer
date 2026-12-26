import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import {
  auditSigningInvocations,
  isAuditedSigningSource,
} from "../scripts/signing-invocation-guard.js";

const root = path.resolve(import.meta.dirname, "..");
test("every tracked signing and notarization invocation has reviewed keychain routing", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(isAuditedSigningSource)
    .map((file) => ({ file, source: readFileSync(path.join(root, file), "utf8") }));
  expect(auditSigningInvocations(files)).toEqual([]);
});
test("shell verification needs no keychain routing, but a signer on the same line still fails", () => {
  for (const source of [
    '  codesign --verify --deep --strict "$1" 2>/dev/null || return 1',
    "  codesign -dv --verbose=4 \"$1\" 2>&1 | grep -qx 'TeamIdentifier=B47U2LLKHW'",
  ])
    expect(auditSigningInvocations([{ file: "scripts/install.sh", source }])).toEqual([]);
  for (const source of [
    'codesign --verify "$app" && codesign --sign "$identity" "$app"',
    'codesign -dv -s "$identity" "$app"',
    'codesign --force --sign - "$app"',
  ])
    expect(auditSigningInvocations([{ file: "scripts/install.sh", source }])).toHaveLength(1);
});
test("a new bare signer fails regardless of its location or invocation API", () => {
  for (const source of [
    'spawn("/usr/bin/codesign", ["--sign", identity, artifact]);',
    'execFile("codesign", ["--sign", identity, artifact]);',
    'codesign --sign "$identity" "$artifact"',
    "security find-identity -v",
    'run("security", ["find-identity", "-v"]);',
    'run("xcrun", ["notarytool", "submit", artifact]);',
  ]) {
    expect(auditSigningInvocations([{ file: "scripts/new-release-leaf.sh", source }])).toHaveLength(
      1,
    );
  }
});

test("only the contributor packager's exact ad-hoc, unnotarized electron-builder argv is exempt", () => {
  const file = "apps/desktop/scripts/package-contributor-macos.ts";
  const call = (flags: string) => `const electronBuilder = [
    "exec",
    "electron-builder",
    "--mac",
    "--dir",
    process.arch === "arm64" ? "--arm64" : "--x64",
    "--config",
    "electron-builder.yml",
    "-c.directories.output=release/contributor",
    ${flags}
  ];`;
  const reviewed = '"-c.mac.identity=-", "-c.mac.notarize=false", "-c.mac.hardenedRuntime=false",';
  expect(auditSigningInvocations([{ file, source: call(reviewed) }])).toEqual([]);
  for (const flags of [
    '"-c.mac.identity=Developer ID Application: Example", "-c.mac.notarize=false", "-c.mac.hardenedRuntime=false",',
    '"-c.mac.identity=-", "-c.mac.identity=Example", "-c.mac.notarize=false", "-c.mac.hardenedRuntime=false",',
    '"-c.mac.identity=-", "-c.mac.hardenedRuntime=false",',
    // Inactive branches must not satisfy the exemption while runtime values sign and notarize.
    'adhoc ? "-c.mac.identity=-" : `-c.mac.identity=${identity}`, adhoc ? "-c.mac.notarize=false" : "-c.mac.notarize=true", "-c.mac.hardenedRuntime=false",',
    `${reviewed} "--publish", "always",`,
  ])
    expect(auditSigningInvocations([{ file, source: call(flags) }])).toHaveLength(1);
  expect(
    auditSigningInvocations([
      { file: "apps/desktop/scripts/other-packager.ts", source: call(reviewed) },
    ]),
  ).toHaveLength(1);
});

test("native sources, package scripts and extensionless build scripts cannot hide a signer", () => {
  for (const fixture of [
    {
      file: "scripts/signing-invocation-guard.ts",
      source: 'spawn("codesign", ["--sign", identity, artifact]);',
    },
    { file: "native/release.c", source: 'system("codesign --sign signer artifact");' },
    {
      file: "tools/package.json",
      source: '{"scripts":{"release":"codesign --sign signer artifact"}}',
    },
    { file: "scripts/release-leaf", source: 'codesign --sign "$identity" "$artifact"' },
  ])
    expect(auditSigningInvocations([fixture])).toHaveLength(1);
});

test("only the update journey's exact ad-hoc fixture signer is credential-free", () => {
  const file = "scripts/public-download/eu-journey.ts";
  const source = 'run("codesign", ["--force", "--deep", "--sign", "-", badApp]);';
  expect(auditSigningInvocations([{ file, source }])).toEqual([]);
  expect(
    auditSigningInvocations([{ file, source: source.replace('"-"', "identity") }]),
  ).toHaveLength(1);
  expect(auditSigningInvocations([{ file: "scripts/other.ts", source }])).toHaveLength(1);
});

test.each([
  "apps/desktop/scripts/build-passkeys-addon.ts",
  "apps/desktop/native/passkeys/check-addon.cjs",
  "apps/runner/src/folders/interface-update.ts",
])("ad-hoc exceptions stay specific to their invocation in %s", (file) => {
  const source = readFileSync(path.join(root, file), "utf8");
  expect(auditSigningInvocations([{ file, source }])).toEqual([]);
  const paddedIdentity = source.replace(/("--sign",\s*)"-"/u, '$1"- "');
  expect(auditSigningInvocations([{ file, source: paddedIdentity }])).toHaveLength(1);
  const certificateSigner = source.replace(/("--sign",\s*)"-"/u, "$1identity");
  expect(certificateSigner).not.toBe(source);
  expect(auditSigningInvocations([{ file, source: certificateSigner }])).toHaveLength(1);
  expect(
    auditSigningInvocations([
      {
        file,
        source: `${source}\nspawn("/usr/bin/codesign", ["--sign", identity, otherArtifact]);`,
      },
    ]),
  ).toHaveLength(1);
});

test("the passkey certificate lookup cannot omit its selected keychain", () => {
  const file = "apps/desktop/scripts/passkeys-signing.cjs";
  const source = readFileSync(path.join(root, file), "utf8");
  expect(auditSigningInvocations([{ file, source }])).toEqual([]);
  const omitted = source.replace("...(signing.keychain ? [signing.keychain] : [])", "");
  expect(auditSigningInvocations([{ file, source: omitted }])).toHaveLength(1);
});

test("Windows signers run only through the shared Windows signing module", () => {
  const file = "apps/desktop/scripts/windows-signing.cjs";
  const source = readFileSync(path.join(root, file), "utf8");
  expect(source).toMatch(/Invoke-TrustedSigning/u);
  expect(source).toMatch(/jsign-\$\{jsignVersion\}\.jar/u);
  expect(auditSigningInvocations([{ file, source }])).toEqual([]);
  // A copy elsewhere, or the module without its fail-closed provider selection, is unreviewed.
  expect(
    auditSigningInvocations([{ file: "apps/desktop/scripts/other-signing.cjs", source }]).length,
  ).toBeGreaterThan(0);
  expect(
    auditSigningInvocations([
      { file, source: source.replaceAll("function windowsSigningProvider(", "function pick(") },
    ]).length,
  ).toBeGreaterThan(0);
});

test.each([
  ["scripts/release-windows.ts", 'spawnSync("signtool", ["sign", "/f", certificate, file]);'],
  ["scripts/release-windows.ts", 'execFile("signtool.exe", ["sign", "/n", publisher, file]);'],
  ["scripts/release-windows.ts", 'run(tool, ["sign", "/fd", "SHA256", file]); // signtool'],
  [
    "scripts/release-windows.ts",
    'powershell("Invoke-TrustedSigning -Endpoint $e -Files $env:FILES");',
  ],
  ["scripts/release-windows.ts", 'powershell("Invoke-ArtifactSigning -Files $env:FILES");'],
  ["scripts/release-windows.ts", "runSigner(env.OPENSTEER_WINDOWS_SIGN_COMMAND, [file]);"],
  [".github/scripts/sign.ps1", "Set-AuthenticodeSignature -FilePath $file -Certificate $cert"],
  [".github/scripts/sign.ps1", "& $env:OPENSTEER_WINDOWS_SIGN_COMMAND $file"],
  [".github/workflows/release.yml", "        run: signtool sign /f cert.pfx /p $env:PASS app.exe"],
  [".github/workflows/release.yml", "          Invoke-TrustedSigning @parameters"],
  [
    ".github/workflows/release.yml",
    "          signtool verify /pa app.exe; signtool sign /a app.exe",
  ],
  [".github/workflows/release.yml", "      - uses: azure/trusted-signing-action@v0.5.8"],
  [".github/workflows/release.yml", "      - uses: azure/artifact-signing-action@v2"],
  ["scripts/release-windows.ts", 'spawnSync("AzureSignTool.exe", ["sign", file]);'],
  ["scripts/release-windows.ts", 'execFile("osslsigncode", ["sign", "-in", file]);'],
  ["scripts/release-windows.ts", 'execFile("java", ["-jar", "jsign.jar", file]);'],
  ["scripts/release-windows.ts", 'execFile("java", ["-jar", "jsign-7.6.jar", file]);'],
  ["scripts/release-windows.ts", 'execFile("java", ["-jar", "jsign-7.7.jar", file]);'],
  ["scripts/release-windows.ts", 'exec("dotnet sign code trusted-signing " + file);'],
  [".github/workflows/release.yml", "        run: dotnet sign code trusted-signing app.exe"],
  ["apps/desktop/electron-builder.yml", "  azureSignOptions:"],
  ["apps/desktop/electron-builder.yml", "    certificateSha1: ABCDEF"],
  ["apps/desktop/electron-builder.yml", "    certificateSubjectName: TrendUp"],
  [
    "apps/desktop/scripts/package-desktop-installer.ts",
    '"-c.win.signtoolOptions.certificateFile=cert.pfx"',
  ],
  // The auditor names the signers only as patterns; a quoted name here is a real call.
  ["scripts/signing-invocation-guard.ts", 'spawn("signtool", ["sign", "/a", artifact]);'],
  ["scripts/signing-invocation-guard.ts", 'run("powershell", ["Invoke-TrustedSigning -Files x"]);'],
])("a Windows signer in %s is unreviewed: %s", (file, source) => {
  expect(auditSigningInvocations([{ file, source }])).toEqual([
    expect.stringMatching(
      new RegExp(
        `^${file.replaceAll(".", "\\.")}:1: unreviewed [\\w./\\s-]+ invocation; sign Windows`,
        "u",
      ),
    ),
  ]);
});

test.each([
  // Verification and module installation consume no signing credential.
  [".github/workflows/release.yml", "          signtool verify /pa /v Opensteer-win-x64-setup.exe"],
  [".github/workflows/release.yml", '        run: & "$signtool" verify /pa /tw $installer'],
  [
    ".github/workflows/release.yml",
    "          Install-Module TrustedSigning -RequiredVersion 0.5.8",
  ],
  [".github/workflows/release.yml", "          Get-AuthenticodeSignature -LiteralPath $installer"],
  // A whole-line comment runs nothing.
  ["scripts/release-windows.ts", "// windows-signing.cjs runs signtool and Invoke-TrustedSigning."],
  [".github/scripts/sign.ps1", "# Set-AuthenticodeSignature is never used for releases."],
  // Names that merely contain a signer's name are not that signer.
  ["apps/desktop/electron-builder.base.yml", "  signtoolOptions:"],
  ["scripts/release-windows.ts", "const tool = env.SIGNTOOL_PATH || getSignToolPath();"],
  ["scripts/release-windows.ts", "const variable = /^(?:OPENSTEER_WINDOWS_SIGN_)/u;"],
])("a credential-free Windows line in %s is allowed: %s", (file, source) => {
  expect(auditSigningInvocations([{ file, source }])).toEqual([]);
});

test("the Windows packager's electron-builder call stays reviewed with its package name", () => {
  const file = "apps/desktop/scripts/package-desktop-installer.ts";
  const source = readFileSync(path.join(root, file), "utf8");
  expect(source).toContain('"-c.extraMetadata.name=opensteer"');
  expect(auditSigningInvocations([{ file, source }])).toEqual([]);
  expect(
    auditSigningInvocations([
      {
        file,
        source: source.replace(
          'operatingSystem === "win32" ? "--win" : "--linux"',
          'operatingSystem === "win32" ? "--win" : "--mac"',
        ),
      },
    ]),
  ).toHaveLength(1);
});
