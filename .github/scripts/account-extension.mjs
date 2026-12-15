// The public release runner has Node, Docker and kubectl, but no workspace install.
// Never accept a Kubernetes patch, a command, or raw key material from the release input.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

class ReleaseError extends Error {}
function requireRelease(condition, message = "Invalid Account extension configuration") {
  if (!condition) throw new ReleaseError(message);
}

const api = "workspace-v1";
const code = "account-extension-code";
const modulePath = "/var/run/opensteer-account-extension";
const clean = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };

// An authorized immutable extension can serve subsequent public revisions. It
// never supplies the Account executable, migration registry or release stamp.
function readConfig(text, source, directory) {
  const { ACCOUNT_ARTIFACT_IMAGE: base, ACCOUNT_GCP_PROJECT: project, VERSION } = process.env;
  requireRelease(Buffer.byteLength(text) <= 8192);
  const data = JSON.parse(text);
  const fields = [
    "api",
    "name",
    "revision",
    "version",
    "image",
    "project",
    "sqlInstance",
    "runtimeSecretVersion",
    "secretProviderClass",
    "keyVersion",
  ];
  const object = (v) => v && typeof v === "object" && !Array.isArray(v);
  requireRelease(
    object(data) &&
      Object.keys(data).length === fields.length + 1 &&
      fields.every((field) => typeof data[field] === "string") &&
      object(data.settings),
  );
  const { name, revision, image, version, keyVersion, settings } = data;
  const entries = Object.entries(settings);
  // All fields are strings except the single nested settings object. Count
  // raw string tokens too, as JSON.parse ignores duplicate member names.
  requireRelease(
    data.api === api &&
      /^[a-z][a-z0-9]{1,19}$/u.test(name) &&
      entries.length <= 32 &&
      entries.every(([, value]) => typeof value === "string") &&
      text.match(/"(?:[^"\\]|\\.)*"/gu)?.length === 1 + 2 * (fields.length + entries.length),
  );
  const releaseVersion = (v) =>
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(v) && v !== "0.0.0";
  const commit = (v) => /^[0-9a-f]{40}$/u.test(v) && v !== "0".repeat(40);
  requireRelease(
    commit(source) &&
      commit(revision) &&
      releaseVersion(version) &&
      releaseVersion(VERSION) &&
      (source !== revision || version === VERSION),
    "Account extension has an invalid release identity",
  );
  if (source !== revision)
    execFileSync(
      "git",
      ["--no-replace-objects", "merge-base", "--is-ancestor", revision, source],
      clean,
    );
  requireRelease(
    /^[a-z][a-z0-9-]*-docker\.pkg\.dev\/[a-z][a-z0-9-]+\/[a-z0-9-]+(?:\/[a-z0-9][a-z0-9._-]*)*\/(?:account|control-plane)$/u.test(
      base,
    ) &&
      /^[a-z][-a-z0-9]{4,28}[a-z0-9]$/u.test(project) &&
      image.split("@")[0] === dirname(base) + "/" + name + "-account" &&
      /^sha256:[0-9a-f]{64}$/u.test(image.slice(image.indexOf("@") + 1)),
  );
  const numbered = (v) => /^[1-9][0-9]{0,18}$/u.test(v);
  requireRelease(
    data.project === project &&
      data.sqlInstance === process.env.ACCOUNT_CLOUD_SQL_INSTANCE &&
      numbered(data.runtimeSecretVersion) &&
      data.runtimeSecretVersion === process.env.ACCOUNT_RUNTIME_SECRET_VERSION &&
      data.secretProviderClass === process.env.ACCOUNT_SECRET_PROVIDER_CLASS &&
      /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u.test(data.secretProviderClass) &&
      numbered(keyVersion),
    "Account extension belongs to a different environment",
  );
  const mountPath = "/var/run/opensteer-" + name;
  const origin = readFileSync(join(directory, "account.env"), "utf8").match(
    /^OPENSTEER_CONTROL_PLANE_PUBLIC_URL=(https:\/\/\S+)$/mu,
  )?.[1];
  const prefix = "OPENSTEER_" + name.toUpperCase() + "_";
  // Optional immutable payload identity. Keep URLs, commands, credentials
  // and arbitrary provider configuration out of the release manifest.
  // Compute image names are scoped to the release build project. The
  // manifest carries no provider image ID or content digest for this VM.
  const imageProject = base.split("/")[1];
  const imageRoot = "projects/" + imageProject + "/global/images/";
  const artifact = prefix + "ARTIFACT_";
  const pins = new Map([
    [artifact + "PROJECT", (value) => /^[a-z][-a-z0-9]{4,28}[a-z0-9]$/u.test(value)],
    [artifact + "SHA256", (value) => /^(?!0{64}$)[0-9a-f]{64}$/u.test(value)],
    [artifact + "REVISION", commit],
    [artifact + "VERSION", releaseVersion],
  ]);
  if (entries.some(([field]) => field.startsWith(artifact)))
    requireRelease(
      [...pins].every(([field, valid]) => Object.hasOwn(settings, field) && valid(settings[field])),
    );
  requireRelease(
    origin &&
      settings[prefix + "KEY_PATH"] === mountPath + "/guest-key" &&
      settings[prefix + "ORIGIN"] === origin &&
      entries.every(
        ([field, value]) =>
          field.startsWith(prefix) &&
          (field === prefix + "KEY_PATH" ||
            field === prefix + "ORIGIN" ||
            pins.has(field) ||
            (field === "OPENSTEER_PCC_IMAGE"
              ? /^[a-z][-a-z0-9]{4,28}[a-z0-9]$/u.test(imageProject) &&
                value.startsWith(imageRoot) &&
                /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/u.test(value.slice(imageRoot.length))
              : !field.startsWith(artifact) &&
                /^[A-Z][A-Z0-9_]{0,62}$/u.test(field.slice(prefix.length)) &&
                /^(?:0|[1-9]\d{0,8})$/u.test(value))),
      ),
  );
  return { ...data, mountPath };
}

function verifyImage({ image, revision: source, version, name }) {
  // Inspect the exact pulled digest, without running the image or logging private metadata.
  execFileSync("docker", ["pull", "--platform", "linux/amd64", image], { stdio: "ignore" });
  const [record] = JSON.parse(
    execFileSync("docker", ["image", "inspect", image], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  const { Labels: labels, Cmd: command, Env: env, Entrypoint: entrypoint } = record.Config;
  const hasPin = (key, value) =>
    isDeepStrictEqual(
      env.filter((item) => item.startsWith(key + "=")),
      [key + "=" + value],
    );
  requireRelease(
    record.Os === "linux" &&
      record.Architecture === "amd64" &&
      Array.isArray(record.RepoDigests) &&
      record.RepoDigests.includes(image) &&
      labels["io.opensteer.upstream"] === source &&
      labels["io.opensteer.account-extension"] === api &&
      labels["org.opencontainers.image.version"] === version &&
      labels["io.opensteer.development"] === "false" &&
      hasPin("OPENSTEER_SOURCE_REVISION", source) &&
      hasPin("OPENSTEER_RELEASE_VERSION", version) &&
      isDeepStrictEqual(entrypoint, [
        "tini",
        "--",
        "node",
        "/usr/local/bin/opensteer-entrypoint.mjs",
      ]) &&
      isDeepStrictEqual(command, ["node", `dist-${name}/${name}-account.js`]),
    "Account extension digest, image role or release identity does not match",
  );
}

const marker = "opensteer.dev/account-extension";
const volume = "account-extension-key";
const installName = "install-account-extension";
function guardLive(live, config) {
  const pod = live.spec.template?.spec;
  const active = live.metadata.annotations?.[marker];
  const expectedKey = live.metadata.annotations?.[marker + "-key"];
  const account = pod?.containers?.find((entry) => entry.name === "account");
  const image = account?.image;
  const base = process.env.ACCOUNT_ARTIFACT_IMAGE;
  const sibling =
    base &&
    image?.startsWith(dirname(base) + "/") &&
    !image.startsWith(base + "@") &&
    !image.startsWith(base + ":") &&
    image.match(/\/([a-z][a-z0-9]*)-account(?:@|:)[^/]+$/u)?.[1];
  const keys = (account?.env ?? []).flatMap(({ name, value }) => {
    const id = /^\/var\/run\/opensteer-([a-z][a-z0-9]*)\/guest-key$/u.exec(value)?.[1];
    return id && name === `OPENSTEER_${id.toUpperCase()}_KEY_PATH` ? [id] : [];
  });
  // Rollout undo can restore the pod template without restoring deployment annotations.
  if (
    active !== undefined ||
    expectedKey !== undefined ||
    sibling ||
    keys.length ||
    account?.env?.some((entry) => entry.name === "OPENSTEER_ACCOUNT_WORKSPACE_API") ||
    pod?.volumes?.some((entry) => entry.name === volume || entry.name === code) ||
    pod?.initContainers?.some(
      (entry) => entry.name === installName || entry.name === "account-extension-migrate",
    )
  ) {
    const mounted = pod?.volumes?.find((entry) => entry.name === volume)?.csi?.volumeAttributes
      ?.secretProviderClass;
    requireRelease(
      config &&
        (mounted ?? expectedKey) === `account-${config.name}-key-v${config.keyVersion}` &&
        (!expectedKey || !mounted || expectedKey === mounted) &&
        (active === undefined || active === config.name) &&
        keys.every((key) => key === config.name) &&
        (!sibling || sibling === config.name),
      "Live Account requires its managed extension. Refusing to replace it.",
    );
  }
}

// Versioned mount names must remain immutable across rollouts and rollback.
// Check only the references in the CSI manifests. No secret values are read.
function verifyMount(name, wanted) {
  const existing = execFileSync(
    "kubectl",
    [
      "-n",
      "opensteer-system",
      "get",
      "secretproviderclass",
      name,
      "--ignore-not-found",
      "-o",
      "json",
    ],
    clean,
  ).trim();
  if (!existing) return;
  const spec = JSON.parse(existing).spec;
  requireRelease(
    spec?.provider === "gke" && spec.parameters?.secrets === wanted,
    "A mounted secret list changed. Select a new SecretProviderClass.",
  );
}

function validateRuntimeMount(config, directory) {
  // This is the literal block in the standard Account manifest. Refuse to
  // infer anything if the template switches to another format.
  const template = readFileSync(join(directory, "account.yaml"), "utf8");
  const block = template.match(/^    secrets: \|\n((?:      [^\n]*\n)+)---$/mu)?.[1];
  requireRelease(block && block.includes("@ACCOUNT_RUNTIME_SECRET_VERSION@"));
  const wanted = block.replace(/^      /gmu, "").replace(/@([A-Z0-9_]+)@/gu, (_, key) => {
    const value = process.env[key];
    requireRelease(
      key === "ACCOUNT_GCP_PROJECT" ? value === config.project : /^[1-9]\d{0,18}$/u.test(value),
    );
    return value;
  });
  verifyMount(config.secretProviderClass, wanted);
}

// The private image check runs the same init command without a cluster.
export function workspaceInstaller(name, image) {
  requireRelease(/^[a-z][a-z0-9]{1,19}$/u.test(name));
  // Copy one reviewed, dependency-free module into a pod-local volume. Only
  // this init container can write it. It has no SQL or secret mounts. Copy
  // through a temporary file because a failed init may be restarted in place.
  return {
    name: installName,
    image,
    command: ["node", "--input-type=module", "--eval"],
    args: [
      `import { copyFileSync, chmodSync, renameSync, rmSync, statSync } from "node:fs";
      const source = "/app/dist-${name}/workspace-v1.mjs";
      const target = "${modulePath}/workspace-v1.mjs";
      const tmp = target + ".tmp";
      const file = statSync(source);
      if (!file.isFile() || !file.size || file.size > 8 * 1024 * 1024) throw Error("Invalid module");
      rmSync(tmp, { force: true });
      copyFileSync(source, tmp);
      chmodSync(tmp, 0o444);
      renameSync(tmp, target);`,
    ],
    volumeMounts: [{ name: code, mountPath: modulePath }],
    resources: {
      requests: { cpu: "50m", memory: "64Mi" },
      limits: { cpu: "500m", memory: "128Mi" },
    },
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    },
  };
}

function stage(work, config) {
  const { name, project, mountPath, keyVersion, image } = config;
  const namespace = "opensteer-system";
  const providerClass = `account-${name}-key-v${keyVersion}`;
  const secret = `projects/${project}/secrets/opensteer-${name}-guest-key/versions/${keyVersion}`;
  const pod = "/spec/template/spec";
  const container = pod + "/containers/0";
  const key = {
    apiVersion: "secrets-store.csi.x-k8s.io/v1",
    kind: "SecretProviderClass",
    metadata: { name: providerClass, namespace },
    spec: {
      provider: "gke",
      parameters: { secrets: `- resourceName: "${secret}"\n  path: "guest-key"\n` },
    },
  };
  verifyMount(providerClass, key.spec.parameters.secrets);
  const install = workspaceInstaller(name, image);
  const patch = [
    { op: "test", path: container + "/name", value: "account" },
    { op: "test", path: pod + "/initContainers/0/name", value: "cloud-sql-proxy" },
    { op: "add", path: "/metadata/annotations/opensteer.dev~1account-extension", value: name },
    {
      op: "add",
      path: "/metadata/annotations/opensteer.dev~1account-extension-key",
      value: providerClass,
    },
    { op: "add", path: pod + "/initContainers/-", value: install },
    {
      op: "add",
      path: container + "/env/-",
      value: { name: "OPENSTEER_ACCOUNT_WORKSPACE_API", value: "1" },
    },
    {
      op: "add",
      path: container + "/env/-",
      value: {
        name: "OPENSTEER_ACCOUNT_WORKSPACE_SETTINGS",
        value: JSON.stringify(config.settings),
      },
    },
    {
      op: "add",
      path: container + "/volumeMounts/-",
      value: { name: code, mountPath: modulePath, readOnly: true },
    },
    {
      op: "add",
      path: pod + "/volumes/-",
      value: { name: code, emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
    },
    {
      op: "add",
      path: container + "/volumeMounts/-",
      value: { name: volume, mountPath, readOnly: true },
    },
    {
      op: "add",
      path: pod + "/volumes/-",
      value: {
        name: volume,
        csi: {
          driver: "secrets-store-gke.csi.k8s.io",
          readOnly: true,
          volumeAttributes: { secretProviderClass: providerClass },
        },
      },
    },
  ];
  const overlay = {
    apiVersion: "kustomize.config.k8s.io/v1beta1",
    kind: "Kustomization",
    resources: ["stage", "key.json"],
    patches: [
      { target: { kind: "Deployment", name: "account", namespace }, patch: JSON.stringify(patch) },
    ],
  };
  writeFileSync(join(work, "key.json"), JSON.stringify(key));
  writeFileSync(join(work, "kustomization.yaml"), JSON.stringify(overlay));
}

function main() {
  const [work, requested, source, directory] = process.argv.slice(2);
  if (work === "--help" || work === "-h") {
    console.log(
      "Usage: node .github/scripts/account-extension.mjs WORK_DIR IMAGE_DIGEST|--release SOURCE_SHA DEPLOY_DIR\n" +
        "Checks the live Account and optional ACCOUNT_EXTENSION_CONFIG before deploy-account.sh applies the release.",
    );
    return;
  }
  const text = process.env.ACCOUNT_EXTENSION_CONFIG;
  delete process.env.ACCOUNT_EXTENSION_CONFIG;
  const config = text ? readConfig(text, source, directory) : undefined;
  const current = readFileSync(join(work, "live.json"), "utf8").trim();
  if (current) guardLive(JSON.parse(current), config);
  if (!config) return;
  requireRelease(
    !process.env.ACCOUNT_DEPLOY_DIR,
    "Account extensions require the standard Account template",
  );
  requireRelease(
    requested === "--release" ||
      requested.startsWith(process.env.ACCOUNT_ARTIFACT_IMAGE + "@sha256:"),
    "Account extension image pin does not match",
  );
  if (requested === "--release") {
    execFileSync("gcloud", ["auth", "configure-docker", config.image.split("/")[0], "--quiet"], {
      stdio: "ignore",
    });
  }
  validateRuntimeMount(config, directory);
  verifyImage(config);
  stage(work, config);
  process.stdout.write(api);
}

if (import.meta.main !== false)
  try {
    main();
  } catch (error) {
    // Child-process errors, bad input and registry replies can include private fields.
    console.error(
      error instanceof ReleaseError ? error.message : "Cannot validate the managed Account release",
    );
    process.exitCode = 1;
  }
