import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseAllDocuments } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const accountNamespace = "opensteer-system";
const runtimeMountPath = "/var/run/opensteer-runtime";
const runtimeSecretPath = `${runtimeMountPath}/secrets/`;
const credentialTests = [
  "apps/desktop/src/secrets/personal-deployment-credentials.test.ts",
  "apps/desktop/src/supervisor/personal-host-spec.test.ts",
  "apps/desktop/src/supervisor/personal-database-snapshot.test.ts",
  "apps/host/src/identity/credential-service.test.ts",
];

function sensitiveName(name) {
  return /(?:^|[_-])(?:secret|password|token|(?:private|state|operation|encryption|wrapping|credential|api)[_-]key|database[_-]url)$/iu.test(
    name.replace(/([a-z])([A-Z])/gu, "$1_$2"),
  );
}

function literalSecret(name, value) {
  if (name === "OPENSTEER_CONTROL_PLANE_DATABASE_URL" && accountProxyUrl(value)) return false;
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    (sensitiveName(name) ||
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(value) ||
      /(?:postgres(?:ql)?|https?):\/\/[^\s/?#]+:[^\s/?#]+@/iu.test(value))
  );
}

function accountProxyUrl(value) {
  // Cloud SQL Auth Proxy takes the service account identity. The rendered URL needs no password.
  if (value === "@ACCOUNT_DATABASE_URL@") return true;
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === "postgresql:" || url.protocol === "postgres:") &&
    url.hostname === "127.0.0.1" &&
    url.port === "5432" &&
    url.password === "" &&
    url.hash === "" &&
    [...url.searchParams.keys()].every((key) => key === "sslmode")
  );
}

export function checkAccountManifests(resources) {
  const failures = [];
  for (const resource of resources) {
    if (
      resource.kind === "Secret" &&
      [resource.data, resource.stringData].some((entries) => Object.keys(entries ?? {}).length)
    ) {
      failures.push("Account manifests contain inline Kubernetes Secret data.");
    }
    if (
      resource.kind === "ConfigMap" &&
      (Object.keys(resource.binaryData ?? {}).length > 0 ||
        Object.entries(resource.data ?? {}).some(([name, value]) => {
          if (literalSecret(name, value)) return true;
          if (!name.endsWith(".json") || typeof value !== "string") return false;
          try {
            return hasNestedSecret(JSON.parse(value));
          } catch {
            return true;
          }
        }))
    ) {
      failures.push("Account manifests contain credential material in a ConfigMap.");
    }
  }
  const deployment = resources.find(
    (resource) =>
      resource.kind === "Deployment" &&
      resource.metadata?.namespace === accountNamespace &&
      resource.metadata?.name === "account",
  );
  if (!deployment) return [...failures, "The Account Deployment is missing."];
  const pod = deployment.spec?.template?.spec;
  const volumes = pod?.volumes ?? [];
  const account = pod?.containers?.find((container) => container.name === "account");
  const expand = pod?.initContainers?.find(
    (container) => container.name === "expand-runtime-secrets",
  );
  const mount = (container) =>
    container?.volumeMounts?.find((volume) => volume.name === "runtime-secrets");
  if (pod?.securityContext?.runAsNonRoot !== true || pod.securityContext.runAsUser === 0) {
    failures.push("The Account pod must run as non-root.");
  }
  if (
    volumes.find((volume) => volume.name === "runtime-secrets")?.emptyDir?.medium !== "Memory" ||
    mount(account)?.readOnly !== true ||
    mount(account)?.mountPath !== runtimeMountPath ||
    mount(expand)?.mountPath !== mount(account)?.mountPath
  ) {
    failures.push(
      "Account must expand runtime secrets into a memory-backed volume and mount it read-only in the service.",
    );
  }
  if (
    volumes.find((volume) => volume.name === "raw-secrets")?.csi?.readOnly !== true ||
    expand?.volumeMounts?.find((volume) => volume.name === "raw-secrets")?.readOnly !== true
  ) {
    failures.push("Account must read source secrets through a read-only CSI mount.");
  }
  for (const container of [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])]) {
    const security = container.securityContext;
    if (
      security?.readOnlyRootFilesystem !== true ||
      security.allowPrivilegeEscalation !== false ||
      security.runAsNonRoot === false ||
      security.runAsUser === 0 ||
      !security.capabilities?.drop?.includes("ALL") ||
      security.capabilities?.add?.length > 0
    ) {
      failures.push(
        "Every Account container must use a read-only root, drop all capabilities, and disallow privilege escalation.",
      );
    }
    for (const entry of container.env ?? []) {
      if (
        literalSecret(entry.name, entry.value) ||
        (sensitiveName(entry.name.replace(/_FILE$/u, "")) &&
          entry.name.endsWith("_FILE") &&
          typeof entry.value === "string" &&
          (!entry.value.startsWith(runtimeSecretPath) ||
            !/^[A-Z_0-9]+$/u.test(entry.value.slice(runtimeSecretPath.length))))
      ) {
        failures.push(
          "Account workloads contain a credential literal or an unexpected credential file location.",
        );
      }
    }
  }
  const labels = deployment.spec?.template?.metadata?.labels ?? {};
  const networkPolicy = resources.find(
    (resource) =>
      resource.kind === "NetworkPolicy" &&
      resource.metadata?.namespace === accountNamespace &&
      resource.metadata?.name === "account",
  );
  const policy = networkPolicy?.spec;
  const selector = Object.entries(policy?.podSelector?.matchLabels ?? {});
  if (
    selector.length === 0 ||
    !selector.every(([name, value]) => labels[name] === value) ||
    policy.podSelector.matchExpressions?.length > 0 ||
    !policy.policyTypes?.includes("Ingress") ||
    !policy.policyTypes?.includes("Egress") ||
    !policy.ingress?.length ||
    !policy.egress?.length ||
    !policy.ingress.every((rule) => rule.ports?.length > 0) ||
    !policy.egress.every((rule) => rule.to?.length > 0 && rule.ports?.length > 0)
  ) {
    failures.push(
      "An ingress and egress NetworkPolicy selecting the Account pods must be included in the deployment.",
    );
  }
  return [...new Set(failures)];
}

export function checkBrowserHeaders(server, browserHttp) {
  const failures = [];
  if (
    !/app\.addHook\(\s*["']onSend["'][^}]*\bsecureBrowserResponse\(reply\)/su.test(server) ||
    !/import\s*\{[^}]*\bsecureBrowserResponse\b[^}]*\}\s*from\s*["']\.\.\/portal\/browser-http\.js["']/su.test(
      server,
    )
  ) {
    failures.push(
      "Account and Portal must share a server-wide response hook for browser security headers.",
    );
  }
  if (
    !/\.header\(["']strict-transport-security["'],\s*["']max-age=(?:31536000|63072000)\b/u.test(
      browserHttp,
    ) ||
    !/\.header\(["']referrer-policy["'],\s*["'](?:no-referrer|same-origin)["']/u.test(
      browserHttp,
    ) ||
    !/\.header\(["']permissions-policy["'],\s*["'][^"']*camera=\(\)[^"']*microphone=\(\)[^"']*geolocation=\(\)/u.test(
      browserHttp,
    ) ||
    !/\.header\(\s*["']content-security-policy["']/u.test(browserHttp) ||
    !/frame-ancestors 'none'/u.test(browserHttp)
  ) {
    failures.push(
      "The shared browser response must enforce HSTS, Referrer-Policy, Permissions-Policy and CSP frame denial.",
    );
  }
  return failures;
}

export function checkGoogleTemplates(templates) {
  if (templates.length === 0) return ["Google OAuth templates are missing."];
  const failures = [];
  if (templates.some((template) => /mail\.google\.com/iu.test(JSON.stringify(template)))) {
    failures.push("Track 2/3 Google templates contain a prohibited mailbox scope.");
  }
  if (templates.some(hasNestedSecret))
    failures.push("Google OAuth templates contain a credential literal.");
  return failures;
}

function hasNestedSecret(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.entries(value).some(
      ([name, child]) => literalSecret(name, child) || hasNestedSecret(child),
    )
  );
}

function parseYaml(source, label) {
  const docs = parseAllDocuments(source);
  if (docs.some((doc) => doc.errors.length)) throw new Error(`Invalid YAML in ${label}.`);
  return docs.map((doc) => doc.toJS()).filter(Boolean);
}

async function loadAccountSource(directory) {
  const read = (name) => readFile(path.join(directory, name), "utf8");
  const [kustomization] = parseYaml(await read("kustomization.yaml"), "Account kustomization");
  const resources = (
    await Promise.all(
      kustomization.resources.map(async (name) =>
        parseYaml(await read(name), "an Account resource"),
      ),
    )
  ).flat();
  const failures = [];
  for (const generator of kustomization.secretGenerator ?? []) {
    if (generator.literals?.length || generator.files?.length || generator.envs?.length) {
      failures.push("Account must source deployment secrets from Secret Manager.");
    }
  }
  for (const generator of kustomization.configMapGenerator ?? []) {
    const lines = [
      ...(generator.literals ?? []),
      ...(
        await Promise.all(
          (generator.envs ?? []).map(async (name) => (await read(name)).split(/\r?\n/u)),
        )
      ).flat(),
    ];
    if (
      lines.some((line) => {
        const delimiter = line.indexOf("=");
        return (
          delimiter >= 0 &&
          !line.trimStart().startsWith("#") &&
          literalSecret(line.slice(0, delimiter).trim(), line.slice(delimiter + 1))
        );
      })
    )
      failures.push("Account configuration contains a credential literal.");
  }
  const names = (await readdir(directory)).filter((name) => /^oauth-google-.*\.json$/u.test(name));
  const templates = await Promise.all(
    names.map(async (name) => {
      try {
        return JSON.parse(await read(name));
      } catch {
        throw new Error("A Google OAuth template could not be parsed.");
      }
    }),
  );
  return [...failures, ...checkAccountManifests(resources), ...checkGoogleTemplates(templates)];
}

const usage = [
  "Usage: node scripts/security/casa-readiness-check.mjs [--rendered-account <yaml>]",
  "",
  "Verifies Account Kustomize manifests, browser security headers, Google OAuth templates,",
  "and runs Host key-custody and restore unit tests. Exits non-zero on any failure.",
  "  --rendered-account <yaml>  Also verify a rendered staging/production Account manifest.",
  "  -h, --help                 Show this help.",
].join("\n");

async function main() {
  const { values } = parseArgs({
    options: {
      "rendered-account": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  const failures = await loadAccountSource(path.join(root, "deploy/account"));
  const [server, browserHttp] = await Promise.all([
    readFile(path.join(root, "apps/control-plane/src/server/server.ts"), "utf8"),
    readFile(path.join(root, "apps/control-plane/src/portal/browser-http.ts"), "utf8"),
  ]);
  failures.push(...checkBrowserHeaders(server, browserHttp));
  if (values["rendered-account"] !== undefined) {
    failures.push(
      ...checkAccountManifests(
        parseYaml(
          await readFile(values["rendered-account"], "utf8"),
          "the rendered Account manifest",
        ),
      ).map((failure) => `Rendered Account. ${failure}`),
    );
  }
  const tests = spawnSync(
    process.execPath,
    [path.join(root, "node_modules/vitest/vitest.mjs"), "run", ...credentialTests],
    { cwd: root, stdio: "inherit" },
  );
  if (tests.status !== 0)
    failures.push("The Host key custody and restore tests failed to complete successfully.");
  for (const failure of new Set(failures)) process.stderr.write(`FAIL ${failure}\n`);
  if (failures.length) process.exitCode = 1;
  else process.stdout.write("CASA repository readiness checks passed.\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    process.stderr.write(
      `CASA readiness check could not complete. ${error.code ?? error.message}\n`,
    );
    process.exitCode = 1;
  });
}
