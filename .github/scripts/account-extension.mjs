// The public release runner has Node, Docker and kubectl, but no workspace install.
// Never accept a Kubernetes patch, a command, or raw key material from the release input.
import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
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

// Where Account keeps the way to a service of the extension's, and to a second one apart from it.
// Everything of the second has a name of its own, so the first is rendered as if there were none.
const routes = [
  { field: "connection", volume: "account-extension-connection", file: "connection.json" },
  {
    field: "secondConnection",
    volume: "account-extension-second-connection",
    file: "second-connection.json",
  },
];
const markerOf = ({ volume }) => "opensteer.dev/" + volume;
const fingerprint = (s) => createHash("sha256").update(s).digest("hex").slice(0, 20);

function readConnection({ name, settings, connection, project, secretProviderClass }, directory) {
  if (!connection) return;
  const { slug, origin, domain, egress, withdraw, ...files } = connection;
  if (withdraw !== undefined) {
    requireRelease(Object.keys(connection).length === 1 && /^[0-9a-f]{20}$/u.test(withdraw));
    return { withdraw };
  }
  const validDns = (s) =>
    s && s.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(s);
  const service = new URL(origin);
  const address = egress?.split("/")[0];
  const port = Number(service.port || 443);
  requireRelease(
    slug &&
      /^[a-z][a-z0-9]{1,19}$/u.test(slug) &&
      name !== "account" &&
      service.protocol === "https:" &&
      (service.origin === origin || (!service.port && origin === service.origin + ":443")) &&
      validDns(service.hostname) &&
      port > 0 &&
      validDns(domain) &&
      isIPv4(address) &&
      egress === address + "/32" &&
      address !== process.env.ACCOUNT_CLOUD_SQL_PRIVATE_IP &&
      /^(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./u.test(address),
  );
  const prefix = "OPENSTEER_" + name.toUpperCase() + "_" + slug.toUpperCase() + "_";
  const env = [
    { name: prefix + "CONTROLLER", value: service.origin },
    { name: prefix + "DOMAIN", value: domain },
  ];
  const template =
    readFileSync(join(directory, "account.yaml"), "utf8") +
    readFileSync(join(directory, "account.env"), "utf8");
  requireRelease(env.every((e) => !Object.hasOwn(settings, e.name) && !template.includes(e.name)));

  const refs = Object.entries(files).sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1));
  requireRelease(refs.length >= 1 && refs.length <= 8);
  const resources = new Set();
  let owner;
  let secrets = "";
  const layout = [];
  for (const [key, value] of refs) {
    const leaf = /^file\.([a-z][a-z0-9_-]{0,39}(?:\.[a-z0-9]{1,12})?)$/u.exec(key)?.[1];
    const match =
      /^projects\/([a-z][-a-z0-9]{4,28}[a-z0-9])\/secrets\/([a-z][-a-z0-9]{0,99})\/versions\/[1-9]\d{0,18}$/u.exec(
        value,
      );
    requireRelease(
      leaf &&
        match &&
        match[1] !== project &&
        (!owner || match[1] === owner) &&
        match[2].startsWith(name + "-" + slug + "-") &&
        !match[2].endsWith("-") &&
        !resources.has(match[2]),
    );
    owner = match[1];
    resources.add(match[2]);
    layout.push([leaf, match[2]]);
    secrets += '- resourceName: "' + value + '"\n  path: "' + leaf + '"\n';
  }
  // Pin the destination and resource names across upgrades. Changing only
  // the numeric versions produces a new immutable class for the same route.
  const id = fingerprint(
    JSON.stringify([name, slug, service.origin, domain, egress, owner, layout]),
  );
  const providerClass = "account-connection-" + id + "-" + fingerprint(secrets);
  requireRelease(providerClass !== secretProviderClass);
  return {
    id,
    env,
    providerClass,
    secrets,
    mountPath: "/var/run/opensteer-" + name + "-" + slug,
    rule: {
      to: [{ ipBlock: { cidr: egress } }],
      ports: [{ protocol: "TCP", port }],
    },
  };
}

function stageConnection(work, connection, route, overlay, patch, namespace, pod, container) {
  const { env, id, providerClass, secrets, mountPath, rule } = connection;
  verifyMount(providerClass, secrets);
  const key = {
    apiVersion: "secrets-store.csi.x-k8s.io/v1",
    kind: "SecretProviderClass",
    metadata: { name: providerClass, namespace },
    spec: { provider: "gke", parameters: { secrets } },
  };
  writeFileSync(join(work, route.file), JSON.stringify(key));
  overlay.resources.push(route.file);
  patch.push(
    {
      op: "add",
      path: "/metadata/annotations/" + markerOf(route).replace("/", "~1"),
      value: id,
    },
    ...env.map((value) => ({ op: "add", path: container + "/env/-", value })),
    {
      op: "add",
      path: container + "/volumeMounts/-",
      value: { name: route.volume, mountPath, readOnly: true },
    },
    {
      op: "add",
      path: pod + "/volumes/-",
      value: {
        name: route.volume,
        csi: {
          driver: "secrets-store-gke.csi.k8s.io",
          readOnly: true,
          volumeAttributes: { secretProviderClass: providerClass },
        },
      },
    },
  );
  overlay.patches[0].patch = JSON.stringify(patch);
  overlay.patches.push({
    target: { kind: "NetworkPolicy", name: "account", namespace },
    patch: JSON.stringify([{ op: "add", path: "/spec/egress/-", value: rule }]),
  });
}

// {"withdraw":"<name>"} in place of a configuration takes the live extension out again. A live
// connection has to be withdrawn before: guardLive refuses it here.
function readWithdrawal(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || data.withdraw === undefined) return;
  requireRelease(
    Object.keys(data).length === 1 &&
      typeof data.withdraw === "string" &&
      /^[a-z][a-z0-9]{1,19}$/u.test(data.withdraw) &&
      text.match(/"(?:[^"\\]|\\.)*"/gu)?.length === 2,
    "Invalid withdrawal of the Account extension",
  );
  return data.withdraw;
}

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
  const present = routes.map(({ field }) => field).filter((field) => Object.hasOwn(data, field));
  requireRelease(
    object(data) &&
      Object.keys(data).length === fields.length + 1 + present.length &&
      present.every((field) => object(data[field])) &&
      fields.every((field) => typeof data[field] === "string") &&
      object(data.settings),
  );
  const { name, revision, image, version, keyVersion, settings } = data;
  const entries = Object.entries(settings);
  const connections = present.flatMap((field) => Object.values(data[field]));
  // Only settings and the optional connections are flat maps. Count
  // raw string tokens too, as JSON.parse ignores duplicate member names.
  requireRelease(
    data.api === api &&
      /^[a-z][a-z0-9]{1,19}$/u.test(name) &&
      entries.length <= 32 &&
      connections.every((value) => typeof value === "string") &&
      entries.every(([, value]) => typeof value === "string") &&
      text.match(/"(?:[^"\\]|\\.)*"/gu)?.length ===
        1 + present.length + 2 * (fields.length + entries.length + connections.length),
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
  // Compute image names are scoped to one project: that of the pinned payload, which the images
  // are made from, or the release build project without one. The manifest carries no provider
  // image ID or content digest for this VM.
  const imageProject = settings[artifact + "PROJECT"] ?? base.split("/")[1];
  const imageRoot = "projects/" + imageProject + "/global/images/";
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
  const [first, second] = routes.map(({ field }) =>
    readConnection({ ...data, connection: data[field] }, directory),
  );
  // The second is there only beside the first, shares no name with it, and goes before it.
  requireRelease(
    !second ||
      (first?.id &&
        (second.withdraw ||
          ["slug", "origin", "domain", "egress"].every(
            (key) => data.connection[key] !== data.secondConnection[key],
          ))),
  );
  return { ...data, mountPath, connection: first, secondConnection: second };
}

// How the Account's own image starts (node-runtime in deploy/container/Containerfile), and how it
// did until its programs were named by path. An extension's image may be of either time.
const imageStarts = [
  ["/usr/bin/tini", "--", "/usr/local/bin/node", "/usr/local/bin/opensteer-entrypoint.mjs"],
  ["tini", "--", "node", "/usr/local/bin/opensteer-entrypoint.mjs"],
];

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
      imageStarts.some((start) => isDeepStrictEqual(entrypoint, start)) &&
      isDeepStrictEqual(command, ["node", `dist-${name}/${name}-account.js`]),
    "Account extension digest, image role or release identity does not match",
  );
}

const marker = "opensteer.dev/account-extension";
const volume = "account-extension-key";
const installName = "install-account-extension";
const keyClass = /^account-([a-z][a-z0-9]{1,19})-key-v[1-9]\d{0,18}$/u;
function guardLive(live, config, withdraw) {
  const pod = live.spec.template?.spec;
  // An undo restores the template independently of the Deployment's
  // annotations. Each surviving reference must agree with the reviewed
  // route. An already completed withdrawal is safe to repeat.
  for (const route of routes) {
    const announced = live.metadata.annotations?.[markerOf(route)];
    const connection = pod?.volumes?.find((entry) => entry.name === route.volume);
    if (announced === undefined && !connection) continue;
    const mounted = connection?.csi?.volumeAttributes?.secretProviderClass;
    const id = /^account-connection-([a-f0-9]{20})-[a-f0-9]{20}$/u.exec(mounted)?.[1];
    const selected = config?.[route.field]?.id ?? config?.[route.field]?.withdraw;
    requireRelease(
      selected &&
        (announced === undefined || announced === selected) &&
        (!connection || id === selected),
      "Live Account connection differs. Review the connection before replacement.",
    );
  }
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
    // Named, it may go. Account itself refuses to start without it while anybody's computer
    // needs it, and the pods that have it then serve on. Everything live that names an extension
    // has to name this one, and something has to: after a rollout undo only the mount may be left.
    if (withdraw) {
      const installer = pod?.initContainers?.find((entry) => entry.name === installName)?.image;
      const named = [
        active,
        sibling,
        ...keys,
        ...[mounted, expectedKey].map((key) => key && (keyClass.exec(key)?.[1] ?? "?")),
        installer && (/\/([a-z][a-z0-9]*)-account(?:@|:)[^/]+$/u.exec(installer)?.[1] ?? "?"),
      ].filter(Boolean);
      requireRelease(
        named.length > 0 && named.every((name) => name === withdraw),
        "Live Account has another extension than the one to withdraw.",
      );
      return;
    }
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
  for (const route of routes)
    if (config[route.field]?.id)
      stageConnection(work, config[route.field], route, overlay, patch, namespace, pod, container);
  // Omit the policy from the first apply. A rollout undo restores only
  // the pod template, so the old pods must keep their live egress rule.
  // Withdrawing the second takes its rule at once and leaves the first's:
  // what is applied after a withdrawal has no rule for either.
  if (config.connection?.withdraw)
    overlay.patches.push({
      patch: JSON.stringify({
        $patch: "delete",
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "account", namespace },
      }),
    });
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
  const withdraw = text ? readWithdrawal(text) : undefined;
  const config = text && !withdraw ? readConfig(text, source, directory) : undefined;
  const current = readFileSync(join(work, "live.json"), "utf8").trim();
  if (current) guardLive(JSON.parse(current), config, withdraw);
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
  process.stdout.write(config.connection?.withdraw ? "withdraw" : api);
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
