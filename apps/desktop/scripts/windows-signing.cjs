const { execFile, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const jsignVersion = "7.6";
const jsignUrl = `https://github.com/ebourg/jsign/releases/download/${jsignVersion}/jsign-${jsignVersion}.jar`;
const jsignSha256 = "6cf58aa080e7ff82656f320cff8d4a3bff30408df8766806dcba3740dd839fa5";
const jsignTokenEnvName = "OPENSTEER_AZURE_SIGNING_ACCESS_TOKEN";
const azureSigningScope = "https://codesigning.azure.net/.default";
const azureTimestampUrl = "http://timestamp.acs.microsoft.com";
const jsignChildEnvKeys = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "JAVA_HOME",
  "USERPROFILE",
  "HOME",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
]);
let cachedPinnedJarPath;

const pe = /\.(?:exe|dll|node)$/iu;
const codeSigningEku = "1.3.6.1.5.5.7.3.3";
/**
 * The Visual C++ runtime DLLs bundled with PostgreSQL and workerd. Maintained here as the single
 * source of truth for both staging (`build-desktop-installer.ts`) and signing policy so no VC++
 * runtime DLL is ever claimed by an upstream vendor rule.
 */
const windowsVcRuntimeLibraries = Object.freeze([
  "msvcp140.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
]);
const windowsVcRuntimeBasename =
  /^(?:msvcp140(?:_\d+)?|vcruntime140(?:_\d+)?|concrt140|vccorlib140)\.dll$/iu;
const windowsCloudflaredPublishers = Object.freeze([
  'CN="Cloudflare, Inc.", O="Cloudflare, Inc.", C=US',
]);

/**
 * Digest- and lockfile-pinned upstream Windows PE files that already ship with embedded,
 * RFC 3161-timestamped Authenticode signatures from their publishers. Every rule matches an
 * app-root-relative POSIX path (`appOutDir`). Both the rule list (paths) and each rule's
 * `publishers` list are append-only so `launch-tooling` from `main` HEAD can always promote an
 * older Insider build to Stable even after upstream layouts or vendor certificates change. Any PE
 * outside this table — including all Opensteer executables, Electron, NSIS, unsigned third-party
 * tools (`workerd`, `sharp`, `rg.exe`), and all Visual C++ runtime DLLs — must carry the release
 * publisher (`OPENSTEER_WINDOWS_PUBLISHER_NAME`).
 */
const windowsUpstreamPublisherRules = Object.freeze([
  {
    name: "cloudflared",
    match: /^resources\/cloudflared\/cloudflared\.exe$/iu,
    publishers: windowsCloudflaredPublishers,
  },
  {
    name: "node",
    match: /^resources\/personal-runtime\/node\/bin\/node\.exe$/iu,
    publishers: Object.freeze(['CN="OpenJS Foundation", O="OpenJS Foundation", C=US']),
  },
  {
    name: "opencode",
    match: /^resources\/personal-runtime\/bin\/opencode\.exe$/iu,
    publishers: Object.freeze([
      'CN="Anomaly Innovations, Inc https://anoma.ly/", O="Anomaly Innovations, Inc https://anoma.ly/", C=US',
    ]),
  },
  {
    name: "postgres",
    match:
      /^resources\/personal-runtime\/postgres\/(?:bin\/[^/]+\.(?:exe|dll)|lib\/(?:postgresql\/)?[^/]+\.dll)$/iu,
    publishers: Object.freeze([
      'CN="EnterpriseDB Corporation", O="EnterpriseDB Corporation", C=US',
    ]),
  },
  {
    name: "codex",
    match:
      /^resources\/personal-runtime\/codex\/(?:bin|codex-resources(?:\/voice\/bin)?)\/[^/]+\.(?:exe|dll)$/iu,
    publishers: Object.freeze(['CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC", C=US']),
  },
]);

function normalizeRelativePath(relativePath, label) {
  if (typeof relativePath !== "string" || relativePath.length === 0)
    throw new Error(`${label} must be a non-empty relative path.`);
  const normalized = relativePath.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized))
    throw new Error(`${label} must be relative, got ${relativePath}.`);
  const segments = normalized.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === ".." || segment.includes(":"),
    )
  )
    throw new Error(`${label} must not contain empty, '.', '..' or ':' segments: ${relativePath}.`);
  return normalized;
}

/**
 * The append-only list of pinned upstream Authenticode publisher DNs for a Windows PE path
 * relative to `appOutDir`, or `undefined` when the file must be signed by the Desktop release
 * identity. Visual C++ runtime DLLs are excluded before any upstream rule is consulted.
 */
function windowsUpstreamPublishers(appRelativePath) {
  const normalized = normalizeRelativePath(appRelativePath, "Windows package path");
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (windowsVcRuntimeBasename.test(basename)) return undefined;
  return windowsUpstreamPublisherRules.find((rule) => rule.match.test(normalized))?.publishers;
}

/**
 * The append-only list of pinned upstream Authenticode publisher DNs for a Windows PE path
 * relative to `personal-runtime/`, or `undefined` when `build-personal-runtime.ts` must sign it.
 */
function personalRuntimeUpstreamPublishers(runtimeRelativePath) {
  const normalized = normalizeRelativePath(runtimeRelativePath, "Personal runtime path");
  return windowsUpstreamPublishers(`resources/personal-runtime/${normalized}`);
}

/** Partition staged Personal runtime Windows PEs into release-signed vs pinned upstream-signed. */
function partitionWindowsRuntimePrograms(programs) {
  const releaseSigned = [];
  const upstream = [];
  for (const program of programs) {
    const expectedPublishers = personalRuntimeUpstreamPublishers(program);
    if (expectedPublishers) upstream.push({ path: program, expectedPublishers });
    else releaseSigned.push(program);
  }
  return { releaseSigned, upstream };
}

function relativePackagePath(rootDirectory, file) {
  const root = path.resolve(rootDirectory);
  const resolved = path.resolve(file);
  const relative = path.relative(root, resolved);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error(`${file} is outside the Windows package root ${rootDirectory}.`);
  return normalizeRelativePath(relative.split(path.sep).join("/"), "Windows package path");
}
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

function azureSignerMode(env = process.env) {
  const raw = env.OPENSTEER_WINDOWS_SIGNER?.trim() ?? "";
  if (!raw || raw === "trusted-signing") return "trusted-signing";
  if (raw === "pinned-jar") return "pinned-jar";
  throw new Error(`Unsupported OPENSTEER_WINDOWS_SIGNER value: ${raw}`);
}

/** Sign Windows programs in place with the release's one configured provider. */
async function signWindowsPrograms(files, env = process.env) {
  if (env.OPENSTEER_DESKTOP_RELEASE !== "1" || files.length === 0) return;
  const provider = windowsSigningProvider(env);
  const signerMode = provider === "azure" ? azureSignerMode(env) : undefined;
  for (const file of files) {
    if (!pe.test(file)) throw new Error(`Not a signable Windows program: ${file}`);
    if (provider === "azure" && signerMode === "trusted-signing" && file.includes(","))
      throw new Error(`A Windows program to sign must not have a comma in its path: ${file}`);
    if (provider === "azure" && signerMode === "pinned-jar" && /[\r\n"]/u.test(file))
      throw new Error(`A Windows program path cannot contain quotes or newlines: ${file}`);
  }
  const targets = files.map((file) => path.resolve(file));
  switch (provider) {
    case "command": {
      // An executable, invoked once per file with the absolute target as its only argument.
      const command = env.OPENSTEER_WINDOWS_SIGN_COMMAND.trim();
      for (const target of targets) runSigner(command, [target], env, target);
      return;
    }
    case "azure":
      if (signerMode === "pinned-jar") {
        for (const batch of azureSigningBatches(targets)) await signAzurePinnedJarBatch(batch, env);
      } else {
        for (const batch of azureSigningBatches(targets)) await signAzureBatch(batch, env);
      }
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
  "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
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
      if (result.ok) {
        const combined = `${result.stdout}\n${result.stderr}`;
        if (
          /(?:SignTool\s+(?:Warning|Error)|Number of (?:warnings|errors):\s*[1-9])/iu.test(combined)
        ) {
          process.stderr.write(
            `Azure Artifact Signing reported warnings for ${files.length} Windows program(s):\n${diagnostics(result, env)}\n`,
          );
        }
        return;
      }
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
  cachedPinnedJarPath = undefined;
}

function javaExecutablePath(env = process.env) {
  const javaHome = environmentValue(env, "JAVA_HOME")?.trim();
  if (javaHome) {
    const candidate = path.join(
      javaHome,
      "bin",
      process.platform === "win32" ? "java.exe" : "java",
    );
    if (existsSync(candidate)) return candidate;
  }
  return "java";
}

function pinnedJarChildEnvironment(env, accessToken) {
  const stripped = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && jsignChildEnvKeys.has(name.toUpperCase())) stripped[name] = value;
  }
  stripped[jsignTokenEnvName] = accessToken;
  return stripped;
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Download jsign over HTTPS into a private temp directory and verify its pinned SHA-256
 * digest before every signing invocation.
 */
async function ensurePinnedJsignJar(options = {}) {
  const expectedSha256 = options.expectedSha256 ?? jsignSha256;
  const fetchImpl = options.fetch ?? fetch;
  const candidate = options.jarPath ?? cachedPinnedJarPath;
  if (candidate && existsSync(candidate)) {
    const digest = sha256Hex(await readFile(candidate));
    if (digest !== expectedSha256)
      throw new Error(
        `Pinned Windows signing tool SHA-256 mismatch (expected ${expectedSha256}, got ${digest}).`,
      );
    return candidate;
  }
  const url = new URL(options.url ?? jsignUrl);
  if (url.protocol !== "https:")
    throw new Error(`Pinned Windows signing tool URL must use HTTPS: ${url.href}`);
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: "application/octet-stream" },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(
      `Downloading pinned Windows signing tool failed (${error?.cause?.code ?? error?.name ?? "network error"}).`,
    );
  }
  if (!response.ok)
    throw new Error(`Downloading pinned Windows signing tool failed (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = sha256Hex(bytes);
  if (digest !== expectedSha256)
    throw new Error(
      `Pinned Windows signing tool SHA-256 mismatch (expected ${expectedSha256}, got ${digest}).`,
    );
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-win-signer-"));
  const jarPath = path.join(directory, `jsign-${jsignVersion}.jar`);
  await writeFile(jarPath, bytes, { mode: 0o600 });
  if (!options.jarPath) cachedPinnedJarPath = jarPath;
  return jarPath;
}

/**
 * Mint a short-lived Azure Artifact Signing access token directly from GitHub Actions OIDC
 * via Microsoft Entra's OAuth 2.0 federated client-assertion endpoint (no Azure CLI).
 */
async function fetchAzureSigningAccessToken(env = process.env, options = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  const clientId = env.AZURE_CLIENT_ID?.trim();
  const tenantId = env.AZURE_TENANT_ID?.trim();
  if (!requestUrl || !requestToken || !clientId || !tenantId)
    throw new Error(
      "Direct Azure OIDC signing requires ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, AZURE_CLIENT_ID and AZURE_TENANT_ID.",
    );
  if (!/^[A-Za-z0-9.-]+$/u.test(tenantId))
    throw new Error("AZURE_TENANT_ID must be a valid tenant GUID or domain.");

  const oidcUrl = new URL(requestUrl);
  oidcUrl.searchParams.set("audience", "api://AzureADTokenExchange");
  let oidcResponse;
  try {
    oidcResponse = await fetchImpl(oidcUrl, {
      headers: { accept: "application/json", authorization: `Bearer ${requestToken}` },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `GitHub's federated token request failed (${error?.cause?.code ?? error?.name ?? "network error"}).`,
    );
  }
  if (!oidcResponse.ok)
    throw new Error(`GitHub refused the federated token request (HTTP ${oidcResponse.status}).`);
  const federatedToken = (await oidcResponse.json().catch(() => null))?.value;
  if (typeof federatedToken !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(federatedToken))
    throw new Error("GitHub returned an invalid federated token.");

  const tokenUrl = new URL(
    `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
  );
  const body = new URLSearchParams({
    client_id: clientId,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: federatedToken,
    grant_type: "client_credentials",
    scope: azureSigningScope,
  });
  let entraResponse;
  try {
    entraResponse = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `Azure Entra token exchange failed (${error?.cause?.code ?? error?.name ?? "network error"}).`,
    );
  }
  const payload = await entraResponse.json().catch(() => null);
  if (!entraResponse.ok) {
    const rawDescription =
      typeof payload?.error_description === "string" ? payload.error_description : "";
    const aadsts = /AADSTS\d+/u.exec(rawDescription)?.[0];
    const errorCode =
      aadsts ??
      (typeof payload?.error === "string" && /^[\w-]+$/u.test(payload.error)
        ? payload.error
        : undefined);
    throw new Error(
      `Azure Entra token exchange failed (HTTP ${entraResponse.status}${errorCode ? `, ${errorCode}` : ""}).`,
    );
  }
  const accessToken = payload?.access_token;
  if (typeof accessToken !== "string" || !accessToken.trim() || /\s/u.test(accessToken))
    throw new Error("Azure Entra returned an invalid access token.");
  return accessToken;
}

function runJavaSigner(executable, args, env, { timeout }) {
  return new Promise((resolve) => {
    const child = execFile(
      executable,
      args,
      {
        encoding: "utf8",
        env,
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

async function signAzurePinnedJarBatch(files, env = process.env, options = {}) {
  const jarPath = await ensurePinnedJsignJar(options);
  const endpoint = env.OPENSTEER_AZURE_SIGNING_ENDPOINT.trim();
  const account = env.OPENSTEER_AZURE_SIGNING_ACCOUNT.trim();
  const profile = env.OPENSTEER_AZURE_SIGNING_PROFILE.trim();
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-win-filelist-"));
  const filelistPath = path.join(directory, "files.txt");
  await writeFile(filelistPath, `${files.map((file) => `"${file}"`).join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  const args = [
    "-jar",
    jarPath,
    "--storetype",
    "TRUSTEDSIGNING",
    "--keystore",
    endpoint,
    "--alias",
    `${account}/${profile}`,
    "--storepass",
    `env:${jsignTokenEnvName}`,
    "--alg",
    "SHA-256",
    "--tsaurl",
    azureTimestampUrl,
    "--tsmode",
    "RFC3161",
    "--replace",
    `@${filelistPath}`,
  ];
  const executable = options.javaPath ?? javaExecutablePath(env);
  const run = options.run ?? runJavaSigner;
  const fetchToken = options.fetchToken ?? ((e) => fetchAzureSigningAccessToken(e, options));
  const delays = options.retryDelays ?? azureRetryDelays;
  try {
    for (let attempt = 1; ; attempt += 1) {
      let failure;
      let accessToken = "";
      try {
        accessToken = await fetchToken(env);
        process.stdout.write(
          `Signing ${files.length} Windows program(s) with pinned Azure Artifact Signing jar (attempt ${attempt}).\n`,
        );
        const result = await run(executable, args, pinnedJarChildEnvironment(env, accessToken), {
          timeout: azureSigningTimeoutMs,
        });
        if (result.ok) return;
        failure = new Error(
          `Azure Artifact Signing (pinned jar) failed for ${files.length} Windows program(s) (${result.reason}).\n${diagnostics(result, env, [accessToken])}`,
        );
        if (result.timedOut) throw failure;
      } catch (error) {
        if (error === failure) throw error;
        failure = error;
      }
      if (attempt > delays.length || !transientAzureFailure(failure.message)) throw failure;
      process.stderr.write(
        `Azure Artifact Signing (pinned jar) hit a transient failure; retrying in ${delays[attempt - 1] / 1000}s.\n`,
      );
      await sleep(delays[attempt - 1]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

// Verify embedded Authenticode signatures directly through Win32 `WinVerifyTrust`
// (`WTD_CHOICE_FILE`, no catalog lookup) so Windows system catalogs (`CatRoot`) never
// shadow or override an embedded signature (PowerShell#8401 / #23820). Only when no
// embedded signature exists (`TRUST_E_NOSIGNATURE`) do we fall back to
// `Get-AuthenticodeSignature` to classify unsigned vs catalog-only vs malformed files
// (and never allow that fallback to report `Authenticode`).
const embeddedAuthenticodeSource = [
  "using System;",
  "using System.Collections.Generic;",
  "using System.Runtime.InteropServices;",
  "using System.Security.Cryptography;",
  "using System.Security.Cryptography.X509Certificates;",
  "",
  "public sealed class OpensteerEmbeddedSignature {",
  "  public bool NoEmbeddedSignature;",
  "  public string Status;",
  "  public string HResult;",
  "  public string Subject;",
  "  public string Issuer;",
  "  public bool Timestamped;",
  "  public string TimestampError;",
  "  public string[] Ekus;",
  "}",
  "",
  "public static class OpensteerEmbeddedAuthenticode {",
  '  private static readonly Guid WINTRUST_ACTION_GENERIC_VERIFY_V2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");',
  "  private const uint WTD_UI_NONE = 2;",
  "  private const uint WTD_REVOKE_NONE = 0;",
  "  private const uint WTD_CHOICE_FILE = 1;",
  "  private const uint WTD_STATEACTION_VERIFY = 1;",
  "  private const uint WTD_STATEACTION_CLOSE = 2;",
  "  private const uint TRUST_E_NOSIGNATURE = 0x800B0100u;",
  "  private const uint TRUST_E_BAD_DIGEST = 0x80096010u;",
  "  private const uint TRUST_E_EXPLICIT_DISTRUST = 0x800B0111u;",
  "  private const uint TRUST_E_SUBJECT_NOT_TRUSTED = 0x800B0004u;",
  "  private const uint CERT_E_UNTRUSTEDROOT = 0x800B0109u;",
  "  private const uint CERT_E_UNTRUSTEDTESTROOT = 0x800B010Du;",
  "  private const uint CERT_E_CHAINING = 0x800B010Au;",
  "",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  private struct WINTRUST_FILE_INFO {",
  "    public uint cbStruct;",
  "    public IntPtr pcwszFilePath;",
  "    public IntPtr hFile;",
  "    public IntPtr pgKnownSubject;",
  "  }",
  "",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  private struct WINTRUST_DATA {",
  "    public uint cbStruct;",
  "    public IntPtr pPolicyCallbackData;",
  "    public IntPtr pSIPClientData;",
  "    public uint dwUIChoice;",
  "    public uint fdwRevocationChecks;",
  "    public uint dwUnionChoice;",
  "    public IntPtr pFile;",
  "    public uint dwStateAction;",
  "    public IntPtr hWVTStateData;",
  "    public IntPtr pwszURLReference;",
  "    public uint dwProvFlags;",
  "    public uint dwUIContext;",
  "  }",
  "",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  private struct CRYPT_PROVIDER_SGNR {",
  "    public uint cbStruct;",
  "    public System.Runtime.InteropServices.ComTypes.FILETIME sftVerifyAsOf;",
  "    public uint csCertChain;",
  "    public IntPtr pasCertChain;",
  "    public uint dwSignerType;",
  "    public IntPtr psSigner;",
  "    public uint dwError;",
  "    public uint csCounterSigners;",
  "    public IntPtr pasCounterSigners;",
  "    public IntPtr pChainContext;",
  "  }",
  "",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  private struct CRYPT_PROVIDER_CERT {",
  "    public uint cbStruct;",
  "    public IntPtr pCert;",
  "  }",
  "",
  '  [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]',
  "  private static extern uint WinVerifyTrust(IntPtr hWnd, ref Guid pgActionID, ref WINTRUST_DATA pWVTData);",
  "",
  '  [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]',
  "  private static extern IntPtr WTHelperProvDataFromStateData(IntPtr hStateData);",
  "",
  '  [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]',
  "  private static extern IntPtr WTHelperGetProvSignerFromChain(",
  "    IntPtr pProvData,",
  "    uint idxSigner,",
  "    [MarshalAs(UnmanagedType.Bool)] bool fCounterSigner,",
  "    uint idxCounterSigner",
  "  );",
  "",
  '  [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]',
  "  private static extern IntPtr WTHelperGetProvCertFromChain(IntPtr pSgnr, uint idxCert);",
  "",
  "  private static string MapStatus(uint code) {",
  '    if (code == 0u) return "Valid";',
  '    if (code == TRUST_E_NOSIGNATURE) return "NotSigned";',
  '    if (code == TRUST_E_BAD_DIGEST) return "HashMismatch";',
  "    if (",
  "      code == TRUST_E_EXPLICIT_DISTRUST ||",
  "      code == TRUST_E_SUBJECT_NOT_TRUSTED ||",
  "      code == CERT_E_UNTRUSTEDROOT ||",
  "      code == CERT_E_UNTRUSTEDTESTROOT ||",
  "      code == CERT_E_CHAINING",
  '    ) return "NotTrusted";',
  '    return "UnknownError";',
  "  }",
  "",
  "  private static X509Certificate2 ReadCert(IntPtr pSigner) {",
  "    if (pSigner == IntPtr.Zero) return null;",
  "    IntPtr pProvCert = WTHelperGetProvCertFromChain(pSigner, 0u);",
  "    if (pProvCert == IntPtr.Zero) return null;",
  "    CRYPT_PROVIDER_CERT provCert = (CRYPT_PROVIDER_CERT)Marshal.PtrToStructure(pProvCert, typeof(CRYPT_PROVIDER_CERT));",
  "    if (provCert.pCert == IntPtr.Zero) return null;",
  "    return new X509Certificate2(provCert.pCert);",
  "  }",
  "",
  "  public static OpensteerEmbeddedSignature Read(string filePath) {",
  "    IntPtr pathPtr = Marshal.StringToHGlobalUni(filePath);",
  "    IntPtr fileInfoPtr = IntPtr.Zero;",
  "    WINTRUST_DATA data = new WINTRUST_DATA();",
  "    bool hasState = false;",
  "    try {",
  "      WINTRUST_FILE_INFO fileInfo = new WINTRUST_FILE_INFO();",
  "      fileInfo.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO));",
  "      fileInfo.pcwszFilePath = pathPtr;",
  "      fileInfoPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));",
  "      Marshal.StructureToPtr(fileInfo, fileInfoPtr, false);",
  "",
  "      data.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA));",
  "      data.dwUIChoice = WTD_UI_NONE;",
  "      data.fdwRevocationChecks = WTD_REVOKE_NONE;",
  "      data.dwUnionChoice = WTD_CHOICE_FILE;",
  "      data.pFile = fileInfoPtr;",
  "      data.dwStateAction = WTD_STATEACTION_VERIFY;",
  "",
  "      Guid action = WINTRUST_ACTION_GENERIC_VERIFY_V2;",
  "      uint error = WinVerifyTrust(IntPtr.Zero, ref action, ref data);",
  "      hasState = data.hWVTStateData != IntPtr.Zero;",
  "",
  "      OpensteerEmbeddedSignature result = new OpensteerEmbeddedSignature();",
  "      result.NoEmbeddedSignature = (error == TRUST_E_NOSIGNATURE);",
  "      result.Status = MapStatus(error);",
  '      result.HResult = string.Format("0x{0:X8}", error);',
  "      result.Ekus = new string[0];",
  "",
  "      if (hasState) {",
  "        IntPtr pProvData = WTHelperProvDataFromStateData(data.hWVTStateData);",
  "        if (pProvData != IntPtr.Zero) {",
  "          IntPtr pSigner = WTHelperGetProvSignerFromChain(pProvData, 0u, false, 0u);",
  "          if (pSigner != IntPtr.Zero) {",
  "            using (X509Certificate2 signer = ReadCert(pSigner)) {",
  "              if (signer != null) {",
  "                result.Subject = signer.Subject;",
  "                result.Issuer = signer.Issuer;",
  "                List<string> ekus = new List<string>();",
  "                foreach (X509Extension ext in signer.Extensions) {",
  "                  X509EnhancedKeyUsageExtension ekuExt = ext as X509EnhancedKeyUsageExtension;",
  "                  if (ekuExt != null) {",
  "                    foreach (Oid oid in ekuExt.EnhancedKeyUsages) {",
  "                      if (!string.IsNullOrEmpty(oid.Value)) ekus.Add(oid.Value);",
  "                    }",
  "                  }",
  "                }",
  "                result.Ekus = ekus.ToArray();",
  "              }",
  "            }",
  "            IntPtr pCounter = WTHelperGetProvSignerFromChain(pProvData, 0u, true, 0u);",
  "            if (pCounter != IntPtr.Zero) {",
  "              CRYPT_PROVIDER_SGNR counterSgnr = (CRYPT_PROVIDER_SGNR)Marshal.PtrToStructure(pCounter, typeof(CRYPT_PROVIDER_SGNR));",
  '              result.TimestampError = string.Format("0x{0:X8}", counterSgnr.dwError);',
  "              using (X509Certificate2 timestamper = ReadCert(pCounter)) {",
  "                result.Timestamped = (timestamper != null && counterSgnr.dwError == 0u);",
  "              }",
  "            }",
  "          }",
  "        }",
  "      }",
  "      return result;",
  "    } finally {",
  "      if (hasState) {",
  "        data.dwStateAction = WTD_STATEACTION_CLOSE;",
  "        Guid closeAction = WINTRUST_ACTION_GENERIC_VERIFY_V2;",
  "        WinVerifyTrust(IntPtr.Zero, ref closeAction, ref data);",
  "      }",
  "      if (fileInfoPtr != IntPtr.Zero) Marshal.FreeHGlobal(fileInfoPtr);",
  "      if (pathPtr != IntPtr.Zero) Marshal.FreeHGlobal(pathPtr);",
  "    }",
  "  }",
  "}",
].join("\r\n");

// Paths go to PowerShell in a file and results come back in one: no command line limit, and
// no console code page between Node and a path or a certificate name.
const authenticodeScript = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "Remove-TypeData System.Array -ErrorAction SilentlyContinue",
  "$embeddedSource = @'",
  embeddedAuthenticodeSource,
  "'@",
  "Add-Type -TypeDefinition $embeddedSource -ErrorAction Stop",
  "$files = [IO.File]::ReadAllText($env:OPENSTEER_AUTHENTICODE_INPUT, [Text.Encoding]::UTF8) | ConvertFrom-Json",
  "$results = foreach ($file in $files) {",
  "  $embedded = [OpensteerEmbeddedAuthenticode]::Read([string]$file)",
  "  if (-not $embedded.NoEmbeddedSignature) {",
  "    $status = [string]$embedded.Status",
  "    $hresult = $embedded.HResult",
  "    $signatureType = if ($null -ne $embedded.Subject) { 'Authenticode' } else { 'None' }",
  "    $subject = $embedded.Subject",
  "    $issuer = $embedded.Issuer",
  "    $timestamped = [bool]$embedded.Timestamped",
  "    $timestampError = $embedded.TimestampError",
  "    $ekus = [string[]]@($embedded.Ekus)",
  "  } else {",
  "    $signature = Get-AuthenticodeSignature -LiteralPath $file",
  "    $status = [string]$signature.Status",
  "    $hresult = $embedded.HResult",
  "    $signatureType = [string]$signature.SignatureType",
  "    if ($signatureType -eq 'Authenticode') { $signatureType = 'None' }",
  "    $certificate = $signature.SignerCertificate",
  "    $ekus = [string[]]@()",
  "    $subject = $null",
  "    $issuer = $null",
  "    $timestamped = ($null -ne $signature.TimeStamperCertificate)",
  "    $timestampError = $null",
  "    if ($null -ne $certificate) {",
  "      $subject = $certificate.Subject",
  "      $issuer = $certificate.Issuer",
  "      $ekus = [string[]]@($certificate.Extensions |",
  "        Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] } |",
  "        ForEach-Object { $_.EnhancedKeyUsages } | ForEach-Object { $_.Value })",
  "    }",
  "  }",
  "  [pscustomobject]@{ path = [string]$file; status = $status; hresult = $hresult; signatureType = $signatureType; subject = $subject; issuer = $issuer; timestamped = $timestamped; timestampError = $timestampError; ekus = $ekus }",
  "}",
  "$json = ConvertTo-Json -InputObject ([object[]]@($results)) -Depth 4 -Compress",
  "[IO.File]::WriteAllText($env:OPENSTEER_AUTHENTICODE_OUTPUT, $json, [Text.UTF8Encoding]::new($false))",
].join("\r\n");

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
    const scriptFile = path.join(directory, "read-signatures.ps1");
    writeFileSync(input, JSON.stringify(files));
    writeFileSync(scriptFile, authenticodeScript, "utf8");
    const result = spawnSync(
      windowsPowerShellPath(env),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptFile,
      ],
      {
        encoding: "utf8",
        env: {
          ...windowsPowerShellEnvironment(env),
          OPENSTEER_AUTHENTICODE_INPUT: input,
          OPENSTEER_AUTHENTICODE_OUTPUT: output,
        },
        maxBuffer: outputLimit,
        timeout: verificationTimeoutMs,
        windowsHide: true,
      },
    );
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

function subjectMatchesPublisher(subject, expectedPublisher) {
  const expected = parseDistinguishedName(expectedPublisher);
  const parsedSubject = parseDistinguishedName(subject);
  return expected.size
    ? [...expected].every(([key, value]) => parsedSubject.get(key) === value)
    : parsedSubject.get("CN") === expectedPublisher;
}

/**
 * The signer a valid, timestamped code signing signature names, as its canonical subject DN.
 * Neither the leaf certificate nor its intermediate CA is pinned: Azure Artifact Signing renews
 * certificates daily and may rotate intermediate CAs mid-build, while `Status === "Valid"` and
 * the code signing EKU already validate the full trust chain. An expected publisher is a full
 * distinguished name, every part of which must match, or a bare common name, matched as
 * electron-updater matches an installer's `publisherName` (or an array of accepted publishers).
 */
function authenticodeSignerIdentity(signature, file, policy = {}) {
  const {
    expectedPublisher,
    requireCodeSigningEku = true,
    requireEmbeddedSignature = true,
    requireTimestamp = true,
  } = policy;
  if (!signature || signature.path !== file)
    throw new Error(`No Authenticode signature was reported for ${file}.`);
  if (signature.status !== "Valid") {
    const code = signature.hresult ? ` [WinVerifyTrust ${signature.hresult}]` : "";
    throw new Error(
      `${file} does not carry a valid Authenticode signature (${signature.status || "no status"})${code}.`,
    );
  }
  if (requireEmbeddedSignature && signature.signatureType !== "Authenticode")
    throw new Error(
      `${file} must carry an embedded Authenticode signature (got ${signature.signatureType || "none"}).`,
    );
  if (typeof signature.subject !== "string" || typeof signature.issuer !== "string")
    throw new Error(`${file} has no Authenticode signer certificate.`);
  if (requireTimestamp && signature.timestamped !== true) {
    const detail =
      signature.timestampError && signature.timestampError !== "0x00000000"
        ? ` [timestamp error ${signature.timestampError}]`
        : "";
    throw new Error(
      `${file} has no RFC 3161 timestamp, so its signature expires with its certificate${detail}.`,
    );
  }
  const ekus = Array.isArray(signature.ekus) ? signature.ekus : [];
  if ((requireCodeSigningEku || ekus.length > 0) && !ekus.includes(codeSigningEku))
    throw new Error(`${file} was not signed with a code signing certificate.`);
  if (expectedPublisher !== undefined) {
    const allowed = Array.isArray(expectedPublisher) ? expectedPublisher : [expectedPublisher];
    if (
      allowed.length === 0 ||
      allowed.some((candidate) => typeof candidate !== "string" || candidate.trim().length === 0)
    )
      throw new Error(`No valid expected Windows publisher was provided for ${file}.`);
    if (!allowed.some((candidate) => subjectMatchesPublisher(signature.subject, candidate))) {
      const label = allowed.length === 1 ? allowed[0] : allowed.join(" or ");
      throw new Error(
        `${file} is signed by ${signature.subject}, not the Windows publisher ${label}.`,
      );
    }
  }
  return canonicalSubject(signature.subject);
}

function readAndVerifySignatureSpecs(specs, options = {}) {
  if (specs.length === 0) return [];
  const env = options.env ?? process.env;
  const files = specs.map((spec) => spec.file);
  const signatures = (options.read ?? readAuthenticodeSignatures)(files, env);
  if (signatures.length !== files.length)
    throw new Error("Authenticode verification must report one signature per file.");
  return specs.map((spec, index) => {
    const signature = signatures[index];
    const identity = authenticodeSignerIdentity(signature, spec.file, {
      expectedPublisher: spec.expectedPublisher,
      requireCodeSigningEku: options.requireCodeSigningEku,
      requireEmbeddedSignature: options.requireEmbeddedSignature,
      requireTimestamp: options.requireTimestamp,
    });
    return { identity, subject: signature.subject };
  });
}

/**
 * Check many files' Authenticode signatures against per-file expected publishers in one
 * PowerShell run, returning each file's canonical signer identity in order.
 */
function verifyWindowsSignatureSpecs(specs, options = {}) {
  return readAndVerifySignatureSpecs(specs, options).map((entry) => entry.identity);
}

/**
 * Check many files' Authenticode signatures with one PowerShell run, returning each file's
 * signer identity in order. Each must be valid, embedded, timestamped, made with a code signing
 * certificate and, when a publisher is expected (by default the release's
 * `OPENSTEER_WINDOWS_PUBLISHER_NAME`), name that publisher.
 */
function verifyWindowsSignatures(files, options = {}) {
  const env = options.env ?? process.env;
  const expectedPublisher =
    options.expectedPublisher !== undefined
      ? Array.isArray(options.expectedPublisher)
        ? options.expectedPublisher.map((entry) => entry.trim())
        : options.expectedPublisher.trim() || undefined
      : env.OPENSTEER_WINDOWS_PUBLISHER_NAME?.trim() || undefined;
  return verifyWindowsSignatureSpecs(
    files.map((file) => ({ file, expectedPublisher })),
    options,
  );
}

/**
 * Verify every PE file inside a packaged Windows app root (`appOutDir` or extracted NSIS payload)
 * in one Authenticode run: pinned upstream third-party binaries must match their exact pinned
 * upstream publisher DN(s), and every other PE must share one identical Desktop release identity
 * matching `expectedPublisher` (`OPENSTEER_WINDOWS_PUBLISHER_NAME`). When
 * `allowReleaseIdentityForUpstream` is true (used by `launch-tooling` from `main` HEAD when
 * verifying older Stable promotion builds), an allowlisted path may also carry that same Desktop
 * release identity.
 */
function verifyWindowsPackageSignatures(rootDirectory, files, options = {}) {
  const env = options.env ?? process.env;
  const allowReleaseIdentityForUpstream = options.allowReleaseIdentityForUpstream === true;
  const releasePublisher = (
    options.expectedPublisher ?? env.OPENSTEER_WINDOWS_PUBLISHER_NAME
  )?.trim();
  if (!releasePublisher)
    throw new Error("OPENSTEER_WINDOWS_PUBLISHER_NAME is required to verify a Windows release.");
  const entries = files.map((file) => {
    const relative = relativePackagePath(rootDirectory, file);
    const upstreamPublishers = windowsUpstreamPublishers(relative);
    const expectedPublisher = upstreamPublishers
      ? allowReleaseIdentityForUpstream
        ? [...upstreamPublishers, releasePublisher]
        : upstreamPublishers
      : releasePublisher;
    return {
      file,
      relative,
      expectedPublisher,
      upstreamPublishers,
    };
  });
  const verified = readAndVerifySignatureSpecs(entries, options);
  const identities = verified.map((entry) => entry.identity);
  let releaseIdentity;
  let releaseCount = 0;
  let upstreamCount = 0;
  entries.forEach((entry, index) => {
    const { identity, subject } = verified[index];
    const matchedUpstream =
      entry.upstreamPublishers !== undefined &&
      entry.upstreamPublishers.some((publisher) => subjectMatchesPublisher(subject, publisher));
    if (matchedUpstream) {
      upstreamCount += 1;
      return;
    }
    releaseCount += 1;
    if (releaseIdentity === undefined) releaseIdentity = identity;
    else if (identity !== releaseIdentity)
      throw new Error(`${entry.file} was not signed by the Desktop release identity.`);
  });
  if (releaseCount === 0)
    throw new Error("Windows package verification found no release-signed programs.");
  return { identities, releaseCount, upstreamCount };
}

/**
 * Verify only the pinned upstream-signed PE files inside a packaged Windows app root in one
 * Authenticode run. Used by unsigned PR CI on real Windows so upstream publisher changes or
 * broken vendor signatures fail before merging to main.
 */
function verifyWindowsUpstreamSignatures(rootDirectory, files, options = {}) {
  const upstreamSpecs = [];
  let releaseCount = 0;
  for (const file of files) {
    const relative = relativePackagePath(rootDirectory, file);
    const expectedPublisher = windowsUpstreamPublishers(relative);
    if (expectedPublisher) upstreamSpecs.push({ file, expectedPublisher });
    else releaseCount += 1;
  }
  const identities = verifyWindowsSignatureSpecs(upstreamSpecs, options);
  return { identities, releaseCount, upstreamCount: upstreamSpecs.length };
}

/**
 * One file's signer identity from a valid, embedded, timestamped code signing signature, whoever
 * signed it. The packaging gates check the pinned publisher.
 */
function authenticodeIdentity(file, env = process.env) {
  return authenticodeSignerIdentity(readAuthenticodeSignatures([file], env)[0], file);
}

/** cloudflared is Cloudflare's reviewed distribution and keeps its publisher's signature. */
function verifyCloudflaredSignature(file, env = process.env, options = {}) {
  return verifyWindowsSignatures([file], {
    ...options,
    env,
    expectedPublisher: windowsCloudflaredPublishers,
  })[0];
}

module.exports = {
  authenticodeIdentity,
  azureSignerMode,
  azureSigningBatches,
  authenticodeSignerIdentity,
  ensurePinnedJsignJar,
  fetchAzureSigningAccessToken,
  parseDistinguishedName,
  partitionWindowsRuntimePrograms,
  personalRuntimeUpstreamPublishers,
  pinnedJarChildEnvironment,
  readAuthenticodeSignatures,
  refreshAzureOidcLogin,
  resetAzureOidcRefreshCache,
  signAzurePinnedJarBatch,
  signWindowsProgram,
  signWindowsPrograms,
  transientAzureFailure,
  verifyCloudflaredSignature,
  verifyWindowsPackageSignatures,
  verifyWindowsSignatureSpecs,
  verifyWindowsSignatures,
  verifyWindowsUpstreamSignatures,
  windowsPowerShellEnvironment,
  windowsPowerShellPath,
  windowsSignedPrograms,
  windowsSigningProvider,
  windowsUpstreamPublishers,
  windowsVcRuntimeLibraries,
};
