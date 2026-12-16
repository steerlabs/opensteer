const { execFile, spawnSync } = require("node:child_process");
const {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const pe = /\.(?:exe|dll|node)$/iu;
const codeSigningEku = "1.3.6.1.5.5.7.3.3";
// Reviewed and installed by the release workflow; a build never installs a module itself.
const trustedSigningModuleVersion = "0.5.8";
// `Invoke-TrustedSigning -Files` is one comma-separated string that the module splits into
// SignTool batches of at most 10,000 characters; 80 absolute paths stay well inside that.
const azureBatchSize = 80;
// Waits before the second and third attempt at a batch Azure refused for a transient reason.
const azureRetryDelays = [5_000, 15_000];
const azureSigningTimeoutMs = 25 * 60_000;
const azureLoginTimeoutMs = 3 * 60_000;
// Azure access tokens live ~60-90m; refresh at most once per 10m so per-file electron-builder
// calls reuse the fresh CLI session instead of re-logging in dozens of times, while retries
// always force a fresh token.
const azureOidcRefreshIntervalMs = 10 * 60_000;
const verificationTimeoutMs = 10 * 60_000;
const outputLimit = 16 * 1024 * 1024;
let lastAzureOidcRefresh;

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

/** A variable as Windows reads it, without regard to the case of its name. */
function environmentValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Windows PowerShell 5.1, which every supported Windows has, by absolute path. */
function windowsPowerShellPath(env = process.env) {
  const root = ["SYSTEMROOT", "WINDIR"]
    .map((name) => environmentValue(env, name)?.trim())
    .find((value) => value && path.win32.isAbsolute(value));
  return path.win32.join(
    root ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

/**
 * Environment for Windows PowerShell 5.1. PowerShell 7 (`pwsh`) exports its own `PSModulePath`
 * to child processes without Windows PowerShell's `Documents\WindowsPowerShell\Modules`, so
 * stripping `PSModulePath` lets `powershell.exe` reconstruct its native module search path.
 */
function windowsPowerShellEnvironment(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"),
  );
}

let parseDn;
/**
 * The RFC 2253 parser electron-updater checks a downloaded installer's publisher with, so a
 * release is held to exactly the comparison every installed copy will make.
 */
function parseDistinguishedName(value) {
  parseDn ??= require(
    require.resolve("builder-util-runtime", {
      paths: [
        realpathSync(path.resolve(__dirname, "../node_modules/electron-updater")),
        path.resolve(__dirname, ".."),
        __dirname,
      ],
    }),
  ).parseDn;
  return parseDn(value);
}

function configured(env, name) {
  return Boolean(env[name]?.trim());
}

const azureSigningVariables = [
  "OPENSTEER_AZURE_SIGNING_ENDPOINT",
  "OPENSTEER_AZURE_SIGNING_ACCOUNT",
  "OPENSTEER_AZURE_SIGNING_PROFILE",
];

/**
 * The one signing provider a release is configured for. Partial or competing settings fail
 * closed rather than falling back to whichever certificate happens to be reachable.
 */
function windowsSigningProvider(env = process.env) {
  const azure = azureSigningVariables.filter((name) => configured(env, name));
  const providers = [
    ...(configured(env, "OPENSTEER_WINDOWS_SIGN_COMMAND") ? ["command"] : []),
    ...(azure.length ? ["azure"] : []),
    ...(configured(env, "WIN_CSC_LINK") || configured(env, "WIN_CSC_KEY_PASSWORD") ? ["pfx"] : []),
  ];
  if (providers.length > 1)
    throw new Error(
      `Windows release signing is ambiguous: configure only one of a signing command, Azure Artifact Signing or a certificate (found ${providers.join(", ")}).`,
    );
  const [provider] = providers;
  if (!provider)
    throw new Error(
      "Windows release signing needs a certificate (WIN_CSC_LINK), Azure Artifact Signing or a signing command.",
    );
  if (
    provider === "azure" &&
    (azure.length !== azureSigningVariables.length ||
      !configured(env, "OPENSTEER_WINDOWS_PUBLISHER_NAME"))
  )
    throw new Error(
      "Azure Artifact Signing requires the endpoint, account, certificate profile and Windows publisher name.",
    );
  if (provider === "pfx" && !configured(env, "WIN_CSC_LINK"))
    throw new Error("A Windows signing certificate password was given without WIN_CSC_LINK.");
  return provider;
}

async function signWindowsProgram(file, env = process.env) {
  await signWindowsPrograms([file], env);
}

/** Sign Windows programs in place with the release's one configured provider. */
async function signWindowsPrograms(files, env = process.env) {
  if (env.OPENSTEER_DESKTOP_RELEASE !== "1" || files.length === 0) return;
  for (const file of files) {
    if (!pe.test(file)) throw new Error(`Not a signable Windows program: ${file}`);
    if (file.includes(","))
      throw new Error(`A Windows program to sign must not have a comma in its path: ${file}`);
  }
  const targets = files.map((file) => path.resolve(file));
  switch (windowsSigningProvider(env)) {
    case "command": {
      // An executable, invoked once per file with the absolute target as its only argument.
      const command = env.OPENSTEER_WINDOWS_SIGN_COMMAND.trim();
      for (const target of targets) runSigner(command, [target], env, target);
      return;
    }
    case "azure":
      for (const batch of azureSigningBatches(targets)) await signAzureBatch(batch, env);
      return;
    case "pfx":
      await signWithCertificate(targets, env);
      return;
  }
}

/** The batches of at most `azureBatchSize` programs each `Invoke-TrustedSigning` call signs. */
function azureSigningBatches(files) {
  const batches = [];
  for (let start = 0; start < files.length; start += azureBatchSize)
    batches.push(files.slice(start, start + azureBatchSize));
  return batches;
}

function runSigner(command, args, env, file) {
  const result = spawnSync(command, args, { env, stdio: "inherit", windowsHide: true });
  // Never interpolate the SignTool arguments (which can include a PFX password).
  if (result.error || result.status !== 0)
    throw new Error(`Windows signing failed for ${file} (exit ${result.status ?? "unknown"}).`);
}

// Use the same certificate formats and SDK tool as electron-builder in both build phases.
async function signWithCertificate(files, env) {
  const { getSignToolPath } = require("app-builder-lib/out/toolsets/windows.js");
  const { importCertificate } = require("app-builder-lib/out/codeSign/codesign.js");
  const tool = env.SIGNTOOL_PATH || (await getSignToolPath(undefined, true)).path;
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-sign-"));
  try {
    const certificate = await importCertificate(
      env.WIN_CSC_LINK.trim(),
      { getTempFile: async () => path.join(directory, "signing.p12") },
      path.resolve(__dirname, ".."),
    );
    const password = env.WIN_CSC_KEY_PASSWORD;
    for (const file of files)
      runSigner(
        tool,
        [
          "sign",
          "/fd",
          "SHA256",
          "/tr",
          "http://timestamp.digicert.com",
          "/td",
          "SHA256",
          "/f",
          certificate,
          ...(password ? ["/p", password] : []),
          file,
        ],
        env,
        file,
      );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Every credential but the Azure CLI's is excluded, so a build machine's ambient identity can
// never sign in its place; `refreshAzureOidcLogin` keeps that CLI sign-in fresh.
const trustedSigningScript = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  `Import-Module TrustedSigning -RequiredVersion ${trustedSigningModuleVersion} -ErrorAction Stop`,
  "Invoke-TrustedSigning -Endpoint $env:OPENSTEER_AZURE_SIGNING_ENDPOINT " +
    "-CodeSigningAccountName $env:OPENSTEER_AZURE_SIGNING_ACCOUNT " +
    "-CertificateProfileName $env:OPENSTEER_AZURE_SIGNING_PROFILE " +
    "-Files $env:OPENSTEER_SIGN_FILES -FileDigest SHA256 " +
    "-TimestampRfc3161 http://timestamp.acs.microsoft.com -TimestampDigest SHA256 -Timeout 1200 " +
    "-ExcludeEnvironmentCredential -ExcludeWorkloadIdentityCredential " +
    "-ExcludeManagedIdentityCredential -ExcludeSharedTokenCacheCredential " +
    "-ExcludeVisualStudioCredential -ExcludeVisualStudioCodeCredential " +
    "-ExcludeAzurePowerShellCredential -ExcludeAzureDeveloperCliCredential " +
    "-ExcludeInteractiveBrowserCredential",
].join("; ");

async function signAzureBatch(files, env) {
  const signingEnvironment = {
    ...env,
    ...Object.fromEntries(azureSigningVariables.map((name) => [name, env[name].trim()])),
    OPENSTEER_SIGN_FILES: files.join(","),
  };
  for (let attempt = 1; ; attempt += 1) {
    let failure;
    try {
      await refreshAzureOidcLogin(env, { force: attempt > 1 });
      process.stdout.write(
        `Signing ${files.length} Windows program(s) with Azure Artifact Signing (attempt ${attempt}).\n`,
      );
      const result = await runPowerShell(trustedSigningScript, signingEnvironment, {
        timeout: azureSigningTimeoutMs,
      });
      if (result.ok) return;
      failure = new Error(
        `Azure Artifact Signing failed for ${files.length} Windows program(s) (${result.reason}).\n${diagnostics(result, env)}`,
      );
      // A batch that ran out its own time has spent the build's budget; retrying cannot help.
      if (result.timedOut) throw failure;
    } catch (error) {
      if (error === failure) throw error;
      failure = error;
    }
    if (attempt > azureRetryDelays.length || !transientAzureFailure(failure.message)) throw failure;
    process.stderr.write(
      `Azure Artifact Signing hit a transient failure; retrying in ${azureRetryDelays[attempt - 1] / 1000}s.\n`,
    );
    await sleep(azureRetryDelays[attempt - 1]);
  }
}

/**
 * Throttling, server and network failures are retried; a refused sign-in, a missing module or
 * a rejected input is not, since a second attempt can only fail the same way.
 */
function transientAzureFailure(message) {
  if (/AADSTS\d+|(?<![\w.-])40[13](?![\w.-])|Unauthorized|Forbidden/iu.test(message)) return false;
  return /(?<![\w.-])(?:429|50[0234])(?![\w.-])|TooManyRequests|Too Many Requests|InternalError|InternalServerError|ServiceUnavailable|Service Unavailable|BadGateway|GatewayTimeout|timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up/iu.test(
    message,
  );
}

const azureLoginScript = [
  // The Azure CLI reports through stderr and its exit status, not PowerShell errors.
  "$ErrorActionPreference = 'Continue'",
  "$ProgressPreference = 'SilentlyContinue'",
  "az login --service-principal --username $env:AZURE_CLIENT_ID --tenant $env:AZURE_TENANT_ID " +
    "--federated-token $env:OPENSTEER_AZURE_FEDERATED_TOKEN --allow-no-subscriptions --output none",
  "if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('az login exited with ' + $LASTEXITCODE); exit 1 }",
  "az account get-access-token --resource https://codesigning.azure.net --output none",
  "if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('az account get-access-token exited with ' + $LASTEXITCODE); exit 1 }",
].join("; ");

/**
 * GitHub's federated token expires minutes after the workflow's own Azure sign-in, and the CLI
 * presents it again whenever it needs a new access token; a long build then fails with
 * AADSTS700024. Sign the CLI in again with a fresh token and fetch the signing service's access
 * token at once, so the batch that follows runs on a token minted just before it. Outside
 * GitHub Actions' OIDC this does nothing and the existing CLI sign-in is used.
 */
async function refreshAzureOidcLogin(env = process.env, options = {}) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  const clientId = env.AZURE_CLIENT_ID?.trim();
  const tenantId = env.AZURE_TENANT_ID?.trim();
  if (!requestUrl || !requestToken || !clientId || !tenantId) return false;
  const { force = false, now = Date.now } = options;
  const cacheKey = `${requestUrl}\0${clientId}\0${tenantId}`;
  const currentTime = now();
  if (
    !force &&
    lastAzureOidcRefresh?.key === cacheKey &&
    currentTime - lastAzureOidcRefresh.at < azureOidcRefreshIntervalMs
  )
    return false;
  const url = new URL(requestUrl);
  url.searchParams.set("audience", "api://AzureADTokenExchange");
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json", authorization: `Bearer ${requestToken}` },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `GitHub's federated token request failed (${error?.cause?.code ?? error?.name ?? "network error"}).`,
    );
  }
  if (!response.ok)
    throw new Error(`GitHub refused the federated token request (HTTP ${response.status}).`);
  const token = (await response.json().catch(() => null))?.value;
  if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token))
    throw new Error("GitHub returned an invalid federated token.");
  const result = await (options.run ?? runPowerShell)(
    azureLoginScript,
    {
      ...env,
      AZURE_CLIENT_ID: clientId,
      AZURE_TENANT_ID: tenantId,
      OPENSTEER_AZURE_FEDERATED_TOKEN: token,
    },
    { timeout: azureLoginTimeoutMs },
  );
  if (!result.ok)
    throw new Error(
      `Azure sign-in with a fresh GitHub federated token failed (${result.reason}).\n${diagnostics(result, env, [token])}`,
    );
  lastAzureOidcRefresh = { key: cacheKey, at: now() };
  return true;
}

function resetAzureOidcRefreshCache() {
  lastAzureOidcRefresh = undefined;
}

function powershellArguments(script) {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", script];
}

/** Run a script whose inputs arrive as variables, collecting both output streams. */
function runPowerShell(script, env, { timeout }) {
  return new Promise((resolve) => {
    const child = execFile(
      windowsPowerShellPath(env),
      powershellArguments(script),
      {
        encoding: "utf8",
        env: windowsPowerShellEnvironment(env),
        maxBuffer: outputLimit,
        timeout,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const timedOut =
          Boolean(error?.killed) && error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolve({
          ok: !error,
          reason: !error
            ? "exit 0"
            : timedOut
              ? `timed out after ${Math.round(timeout / 1000)}s`
              : typeof error.code === "number"
                ? `exit ${error.code}`
                : String(error.code ?? error.signal ?? error.message),
          stderr: stderr ?? "",
          stdout: stdout ?? "",
          timedOut,
        });
      },
    );
    child.stdin?.end();
  });
}

/** Both streams' tails with every secret this environment carries removed. */
function diagnostics(result, env, extraSecrets = []) {
  const secrets = [
    ...extraSecrets,
    ...Object.entries(env)
      .filter(([name]) => /TOKEN|SECRET|PASSWORD|CREDENTIAL|CSC_LINK|_KEY$/iu.test(name))
      .map(([, value]) => value?.trim()),
  ].filter((value) => value && value.length >= 6);
  const redact = (text) =>
    secrets
      .reduce((current, secret) => current.split(secret).join("[redacted]"), text)
      .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/gu, "[redacted token]");
  const tail = (text) => {
    const trimmed = text.trim();
    return trimmed.length > 6_000 ? `...${trimmed.slice(-6_000)}` : trimmed;
  };
  return [
    `stdout:\n${redact(tail(result.stdout)) || "(empty)"}`,
    `stderr:\n${redact(tail(result.stderr)) || "(empty)"}`,
  ].join("\n");
}

// Paths go to PowerShell in a file and results come back in one: no command line limit, and
// no console code page between Node and a path or a certificate name.
const authenticodeScript = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "Remove-TypeData System.Array -ErrorAction SilentlyContinue",
  "$files = [IO.File]::ReadAllText($env:OPENSTEER_AUTHENTICODE_INPUT, [Text.Encoding]::UTF8) | ConvertFrom-Json",
  "$results = foreach ($file in $files) { " +
    "$signature = Get-AuthenticodeSignature -LiteralPath $file; " +
    "$certificate = $signature.SignerCertificate; " +
    "$ekus = [string[]]@(); $subject = $null; $issuer = $null; " +
    "if ($null -ne $certificate) { " +
    "$subject = $certificate.Subject; $issuer = $certificate.Issuer; " +
    "$ekus = [string[]]@($certificate.Extensions | " +
    "Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] } | " +
    "ForEach-Object { $_.EnhancedKeyUsages } | ForEach-Object { $_.Value }) }; " +
    "[pscustomobject]@{ path = [string]$file; status = [string]$signature.Status; " +
    "subject = $subject; issuer = $issuer; " +
    "timestamped = ($null -ne $signature.TimeStamperCertificate); ekus = $ekus } }",
  "$json = ConvertTo-Json -InputObject ([object[]]@($results)) -Depth 4 -Compress",
  "[IO.File]::WriteAllText($env:OPENSTEER_AUTHENTICODE_OUTPUT, $json, [Text.UTF8Encoding]::new($false))",
].join("; ");

/** Each file's Authenticode signature as Windows reports it, in one PowerShell run. */
function readAuthenticodeSignatures(files, env = process.env) {
  if (files.length === 0) return [];
  for (const file of files) {
    let metadata;
    try {
      metadata = lstatSync(file);
    } catch {
      throw new Error(`${file} does not exist, so its Authenticode signature cannot be checked.`);
    }
    if (!metadata.isFile())
      throw new Error(`${file} must be a regular file to check its signature.`);
  }
  const directory = mkdtempSync(path.join(tmpdir(), "opensteer-authenticode-"));
  try {
    const input = path.join(directory, "files.json");
    const output = path.join(directory, "signatures.json");
    writeFileSync(input, JSON.stringify(files));
    const result = spawnSync(windowsPowerShellPath(env), powershellArguments(authenticodeScript), {
      encoding: "utf8",
      env: {
        ...windowsPowerShellEnvironment(env),
        OPENSTEER_AUTHENTICODE_INPUT: input,
        OPENSTEER_AUTHENTICODE_OUTPUT: output,
      },
      maxBuffer: outputLimit,
      timeout: verificationTimeoutMs,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(
        `Reading the Authenticode signatures of ${files.length} file(s) failed (exit ${result.status ?? "unknown"}).\n${diagnostics({ stdout: result.stdout ?? "", stderr: result.stderr ?? "" }, env)}`,
      );
    const signatures = JSON.parse(readFileSync(output, "utf8").replace(/^\uFEFF/u, ""));
    if (!Array.isArray(signatures) || signatures.length !== files.length)
      throw new Error("PowerShell did not report one Authenticode signature per file.");
    // Windows PowerShell writes a one-element array as its element.
    return signatures.map((signature) => ({ ...signature, ekus: [signature.ekus ?? []].flat() }));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Canonical subject DN so quoting/escaping differences and intermediate CA rotations match. */
function canonicalSubject(subject) {
  const parts = parseDistinguishedName(subject);
  if (parts.size === 0) return `subject=${subject}`;
  return `subject=${[...parts]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(",")}`;
}

/**
 * The signer a valid, timestamped code signing signature names, as its canonical subject DN.
 * Neither the leaf certificate nor its intermediate CA is pinned: Azure Artifact Signing renews
 * certificates daily and may rotate intermediate CAs mid-build, while `Status === "Valid"` and
 * the code signing EKU already validate the full trust chain. An expected publisher is a full
 * distinguished name, every part of which must match, or a bare common name, matched as
 * electron-updater matches an installer's `publisherName`.
 */
function authenticodeSignerIdentity(signature, file, policy = {}) {
  const { expectedPublisher, requireCodeSigningEku = true, requireTimestamp = true } = policy;
  if (!signature || signature.path !== file)
    throw new Error(`No Authenticode signature was reported for ${file}.`);
  if (signature.status !== "Valid")
    throw new Error(
      `${file} does not carry a valid Authenticode signature (${signature.status || "no status"}).`,
    );
  if (typeof signature.subject !== "string" || typeof signature.issuer !== "string")
    throw new Error(`${file} has no Authenticode signer certificate.`);
  if (requireTimestamp && signature.timestamped !== true)
    throw new Error(
      `${file} has no RFC 3161 timestamp, so its signature expires with its certificate.`,
    );
  const ekus = Array.isArray(signature.ekus) ? signature.ekus : [];
  if ((requireCodeSigningEku || ekus.length > 0) && !ekus.includes(codeSigningEku))
    throw new Error(`${file} was not signed with a code signing certificate.`);
  if (expectedPublisher !== undefined) {
    const expected = parseDistinguishedName(expectedPublisher);
    const subject = parseDistinguishedName(signature.subject);
    const matches = expected.size
      ? [...expected].every(([key, value]) => subject.get(key) === value)
      : subject.get("CN") === expectedPublisher;
    if (!matches)
      throw new Error(
        `${file} is signed by ${signature.subject}, not the Windows publisher ${expectedPublisher}.`,
      );
  }
  return canonicalSubject(signature.subject);
}

/**
 * Check many files' Authenticode signatures with one PowerShell run, returning each file's
 * signer identity in order. Each must be valid, timestamped, made with a code signing
 * certificate and, when a publisher is expected (by default the release's
 * `OPENSTEER_WINDOWS_PUBLISHER_NAME`), name that publisher.
 */
function verifyWindowsSignatures(files, options = {}) {
  const env = options.env ?? process.env;
  const expectedPublisher =
    (options.expectedPublisher ?? env.OPENSTEER_WINDOWS_PUBLISHER_NAME)?.trim() || undefined;
  const signatures = (options.read ?? readAuthenticodeSignatures)(files, env);
  if (signatures.length !== files.length)
    throw new Error("Authenticode verification must report one signature per file.");
  return files.map((file, index) =>
    authenticodeSignerIdentity(signatures[index], file, {
      expectedPublisher,
      requireCodeSigningEku: options.requireCodeSigningEku,
      requireTimestamp: options.requireTimestamp,
    }),
  );
}

/**
 * One file's signer identity from a valid, timestamped code signing signature, whoever signed
 * it: resource staging checks Cloudflare's cloudflared with it as well as the release's own
 * programs, so it names no publisher. The packaging gates check the publisher.
 */
function authenticodeIdentity(file, env = process.env) {
  return authenticodeSignerIdentity(readAuthenticodeSignatures([file], env)[0], file);
}

/** cloudflared is Cloudflare's reviewed distribution and keeps its publisher's signature. */
function verifyCloudflaredSignature(file, env = process.env, options = {}) {
  return verifyWindowsSignatures([file], {
    ...options,
    env,
    expectedPublisher: "Cloudflare, Inc.",
  })[0];
}

module.exports = {
  authenticodeIdentity,
  azureSigningBatches,
  authenticodeSignerIdentity,
  parseDistinguishedName,
  readAuthenticodeSignatures,
  refreshAzureOidcLogin,
  resetAzureOidcRefreshCache,
  signWindowsProgram,
  signWindowsPrograms,
  transientAzureFailure,
  verifyCloudflaredSignature,
  verifyWindowsSignatures,
  windowsPowerShellEnvironment,
  windowsPowerShellPath,
  windowsSignedPrograms,
  windowsSigningProvider,
};
