const { spawnSync } = require("node:child_process");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");

const pe = /\.(?:exe|dll|node)$/iu;

// Staging has file modes, the manifest also names programs explicitly. Include DLLs and
// sidecar programs anywhere in the runtime, including PostgreSQL and harness subtrees.
function windowsSignedPrograms(manifest, harnessModes = {}) {
  const programs = new Set([
    ...Object.values(manifest.entrypoints ?? {}),
    ...(manifest.legacyPostgres ? [manifest.legacyPostgres.postgres] : []),
    ...Object.entries(manifest.harnesses ?? {})
      .filter(([kind]) => harnessModes[kind] === "executable")
      .map(([, program]) => program),
    ...manifest.files
      .filter((file) => file.mode === "executable" || pe.test(file.path))
      .map((file) => file.path),
  ]);
  for (const program of programs)
    if (!pe.test(program)) throw new Error(`Windows program ${program} is not a signable PE file.`);
  return [...programs];
}

// PowerShell's -Command parses all trailing arguments as code. Pass the path as data,
// including when the checkout or installer name contains spaces and punctuation.
function powershell(script, file, env) {
  const { windowsPowerShellPath } = require("@opensteer/shared/windowsSystem");
  const result = spawnSync(
    windowsPowerShellPath(env),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; " + script,
    ],
    { encoding: "utf8", windowsHide: true, env: { ...env, OPENSTEER_SIGN_FILE: file } },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`Windows signing or verification failed for ${file}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function authenticodeIdentity(file, env = process.env) {
  const thumbprint = powershell(
    "$signature = Get-AuthenticodeSignature -LiteralPath $env:OPENSTEER_SIGN_FILE; " +
      "if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) { exit 9 }; " +
      "$signature.SignerCertificate.Thumbprint",
    file,
    env,
  );
  if (!/^[A-F0-9]{40,128}$/u.test(thumbprint))
    throw new Error(`Invalid Windows Authenticode identity for ${file}.`);
  return thumbprint;
}

function runSigner(command, args, env, file) {
  const result = spawnSync(command, args, { env, stdio: "inherit", windowsHide: true });
  // Never interpolate the SignTool arguments (which can include a PFX password).
  if (result.error || result.status !== 0)
    throw new Error(`Windows signing failed for ${file} (exit ${result.status ?? "unknown"}).`);
}

async function signWindowsProgram(file, env = process.env) {
  if (env.OPENSTEER_DESKTOP_RELEASE !== "1") return;
  if (!pe.test(file)) throw new Error(`Not a signable Windows program: ${file}`);
  const command = env.OPENSTEER_WINDOWS_SIGN_COMMAND?.trim();
  if (command) {
    // An executable, invoked once per file with the absolute target as its only argument.
    runSigner(command, [path.resolve(file)], env, file);
    return;
  }
  const azure = [
    env.OPENSTEER_AZURE_SIGNING_ENDPOINT,
    env.OPENSTEER_AZURE_SIGNING_ACCOUNT,
    env.OPENSTEER_AZURE_SIGNING_PROFILE,
  ].map((value) => value?.trim());
  if (azure.some(Boolean)) {
    if (!azure.every(Boolean) || !env.OPENSTEER_WINDOWS_PUBLISHER_NAME?.trim())
      throw new Error(
        "Azure Trusted Signing requires the endpoint, account, profile and Windows publisher name.",
      );
    powershell(
      "if (!(Get-Module -ListAvailable TrustedSigning | Where-Object { $_.Version -ge [version]'0.5.0' })) { " +
        "Install-Module TrustedSigning -MinimumVersion 0.5.0 -Force -Repository PSGallery -Scope CurrentUser }; " +
        "Import-Module TrustedSigning -MinimumVersion 0.5.0; " +
        "Invoke-TrustedSigning -Endpoint $env:OPENSTEER_AZURE_SIGNING_ENDPOINT " +
        "-CodeSigningAccountName $env:OPENSTEER_AZURE_SIGNING_ACCOUNT " +
        "-CertificateProfileName $env:OPENSTEER_AZURE_SIGNING_PROFILE " +
        "-FileDigest SHA256 -TimestampDigest SHA256 -TimestampRfc3161 http://timestamp.acs.microsoft.com " +
        "-Files $env:OPENSTEER_SIGN_FILE",
      file,
      env,
    );
    return;
  }

  // Use the same certificate formats and SDK tool as electron-builder in both build phases.
  const link = env.WIN_CSC_LINK?.trim() || env.CSC_LINK?.trim();
  const publisher = env.OPENSTEER_WINDOWS_PUBLISHER_NAME?.trim();
  if (!link && !publisher)
    throw new Error("Windows release signing needs a certificate or signing command.");
  const { getSignToolPath } = require("app-builder-lib/out/toolsets/windows.js");
  const tool = env.SIGNTOOL_PATH || (await getSignToolPath(undefined, true)).path;
  const args = ["sign", "/fd", "SHA256", "/tr", "http://timestamp.digicert.com", "/td", "SHA256"];
  if (!link) {
    runSigner(tool, [...args, "/n", publisher, file], env, file);
    return;
  }
  const { importCertificate } = require("app-builder-lib/out/codeSign/codesign.js");
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-sign-"));
  try {
    const certificate = await importCertificate(
      link,
      { getTempFile: async () => path.join(directory, "signing.p12") },
      path.resolve(__dirname, ".."),
    );
    const password = env.WIN_CSC_KEY_PASSWORD ?? env.CSC_KEY_PASSWORD;
    runSigner(
      tool,
      [...args, "/f", certificate, ...(password ? ["/p", password] : []), file],
      env,
      file,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

module.exports = { authenticodeIdentity, signWindowsProgram, windowsSignedPrograms };
